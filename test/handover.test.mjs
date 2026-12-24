import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { once } from "node:events"
import { createServer } from "node:net"

// 回归测试：magpie 重载插件时先起新宿主、后停旧宿主，旧宿主会握着端口直到交出。
// 新的宿主必须能把端口接过来，而不是抛 EADDRINUSE 让整个插件加载失败。

const pluginUrl = new URL("../index.mjs", import.meta.url).href

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const port = probe.address().port
      probe.close(() => resolve(port))
    })
  })
}

function startChild(entryUrl, directory, port) {
  const script = [
    `const mod = await import(${JSON.stringify(entryUrl)})`,
    `await mod.default.server({ directory: ${JSON.stringify(directory)} }, { port: ${port} })`,
    `console.log("READY")`,
  ].join(";")
  return spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, TMPDIR: directory, TMP: directory, TEMP: directory },
  })
}

function waitForReady(child, ms = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`child did not become ready in time:\n${stderr}`)), ms)
    let buffer = ""
    let stderr = ""
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.stdout.on("data", (chunk) => {
      buffer += chunk
      if (buffer.includes("READY")) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.on("exit", (code) => {
      clearTimeout(timer)
      reject(new Error(`child exited with ${code} before becoming ready:\n${stderr}`))
    })
  })
}

async function sessionToken(port) {
  const response = await fetch(`http://127.0.0.1:${port}/`)
  const html = await response.text()
  const match = html.match(/<meta name="session" content="([0-9a-f]+)">/)
  return match?.[1] ?? null
}

test("a newer host takes over the port from an older host", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "magpie-speedtest-test-"))
  writeFileSync(join(directory, "gateway.json"), JSON.stringify({ addr: "127.0.0.1:9999" }))
  const port = await freePort()

  const first = startChild(pluginUrl, directory, port)
  let second
  t.after(() => {
    first.kill()
    second?.kill()
    try { rmSync(directory, { recursive: true, force: true }) } catch { /* 已删 */ }
  })

  // 生产的失败场景：旧宿主已经把端口占住，magpie 这时才拉起新宿主。
  await waitForReady(first)
  const before = await sessionToken(port)
  assert.ok(before, "the first host should serve the page with a session token")

  second = startChild(pluginUrl, directory, port)

  // 第二个宿主拿到端口后，页面的会话 token 会变化，证明端口已经易主。
  await waitForReady(second)
  // The load hook must not return until the new HTTP service is actually ready.
  const after = await sessionToken(port)
  assert.ok(after, "the newer host should eventually serve the page")
  assert.notEqual(after, before, "the newer host should own the port")
})
test("a permanently occupied port must reject load, never report READY", { timeout: 15000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "magpie-speedtest-test-"))
  const foreign = createServer()
  await new Promise((resolve, reject) => foreign.once("error", reject).listen(0, "127.0.0.1", resolve))
  const port = foreign.address().port
  const child = startChild(pluginUrl, directory, port)
  t.after(() => { child.kill(); foreign.close(); rmSync(directory, { recursive: true, force: true }) })
  const exited = once(child, "exit")
  await assert.rejects(waitForReady(child, 12000), /EADDRINUSE/)
  const [code] = await exited
  assert.equal(code, 1, "failed host exits without a background retry loop")
  assert.equal(foreign.listening, true, "unrelated listener must not be stopped")
})

test("an old listener without a claim can release the port during startup", { timeout: 12000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "magpie-speedtest-test-"))
  const legacy = createServer()
  await new Promise((resolve, reject) => legacy.once("error", reject).listen(0, "127.0.0.1", resolve))
  const port = legacy.address().port
  const child = startChild(pluginUrl, directory, port)
  t.after(() => { child.kill(); legacy.close(); rmSync(directory, { recursive: true, force: true }) })
  let loaded = false
  const ready = waitForReady(child).then(() => { loaded = true })
  await new Promise(resolve => setTimeout(resolve, 1000))
  assert.equal(loaded, false, "a busy port cannot report a ready host")
  await new Promise((resolve, reject) => legacy.close(error => error ? reject(error) : resolve()))
  await ready
  assert.ok(await sessionToken(port), "the ready host must serve the real plugin page")
})

test("a superseded pending host cannot reclaim the port from the newest host", { timeout: 12000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "magpie-speedtest-test-"))
  const foreign = createServer()
  await new Promise((resolve, reject) => foreign.once("error", reject).listen(0, "127.0.0.1", resolve))
  const port = foreign.address().port
  const first = startChild(pluginUrl, directory, port)
  let second
  t.after(() => { first.kill(); second?.kill(); foreign.close(); rmSync(directory, { recursive: true, force: true }) })
  const displaced = assert.rejects(waitForReady(first), /已被更新的宿主接管/)
  // Wait for the first claim file instead of assuming spawn scheduling.
  const claimPath = join(directory, `magpie-model-speedtest-${port}.claim`)
  const { readFile } = await import("node:fs/promises")
  const deadline = Date.now() + 4000
  while (true) {
    try { await readFile(claimPath); break } catch (error) {
      if (Date.now() > deadline) throw error
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  second = startChild(pluginUrl, directory, port)
  const ready = waitForReady(second)
  await displaced
  await new Promise(resolve => foreign.close(resolve))
  await ready
  assert.ok(await sessionToken(port))
})
