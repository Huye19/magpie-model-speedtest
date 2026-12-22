import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { createServer } from "node:net"

// 回归测试：magpie 重载插件时先起新宿主、后停旧宿主，旧宿主会握着端口直到交出。
// 新的宿主必须能把端口接过来，而不是抛 EADDRINUSE 让整个插件加载失败。

const pluginUrl = pathToFileURL(new URL("../index.mjs", import.meta.url).pathname).href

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
  const deadline = Date.now() + 5000
  let after = null
  while (Date.now() < deadline) {
    try {
      after = await sessionToken(port)
    } catch { /* 交接中的短暂拒绝属于正常现象 */ }
    if (after && after !== before) break
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  assert.ok(after, "the newer host should eventually serve the page")
  assert.notEqual(after, before, "the newer host should own the port")
})