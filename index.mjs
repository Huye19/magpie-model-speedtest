import { createServer } from "node:http"
import { randomBytes, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { readFileSync, writeFileSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { catalog, measure } from "./benchmark.mjs"

async function gateway(directory) {
  const { addr } = JSON.parse(await readFile(join(directory, "gateway.json"), "utf8"))
  const port = new URL(`http://${addr}`).port
  if (!port) throw new Error("无法读取 Magpie 网关端口")
  return `http://127.0.0.1:${port}`
}

function corsHeaders(origin) {
  const allow = (origin === "null" || origin?.startsWith("http://127.0.0.1:") || origin?.startsWith("http://localhost:"))
    ? origin
    : (origin || "null")
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Requested-With, Origin, Accept",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  }
}

function chosenModels(available, args) {
  const ids = Array.isArray(args.ids) ? args.ids.filter(id => typeof id === "string") : []
  if (ids.length) return available.filter(model => ids.includes(model.id))
  if (typeof args.id === "string" && args.id) return available.filter(model => model.id === args.id)
  return available.filter(model => args.groups === true || !model.group)
}

function roundsOf(value) {
  const rounds = Number(value)
  return rounds === 3 || rounds === 5 ? rounds : 1
}

// 新宿主先启动，旧宿主后退出。每次启动只认领一次，避免两个重试中的
// 实例相互抢回认领文件。只有真正监听成功才向 Magpie 报告就绪。
const RETRY_MS = 200
const STARTUP_TIMEOUT_MS = 8000

function listenShared(target, port, onRetire) {
  const nonce = randomUUID()
  const claimFile = join(tmpdir(), `magpie-model-speedtest-${port}.claim`)
  const temporary = `${claimFile}.${nonce}.tmp`
  let retry, watch, deadline
  let stopped = false
  let ready = false

  return new Promise((resolve, reject) => {
    const clearTimers = () => {
      clearTimeout(retry)
      clearInterval(watch)
      clearTimeout(deadline)
    }
    const stop = (error) => {
      if (stopped) return
      stopped = true
      clearTimers()
      onRetire()
      // close also cancels an in-flight listen. Never touch another listener.
      target.close(() => {})
      if (!ready) reject(error)
    }
    const stillOwner = () => {
      try {
        const current = JSON.parse(readFileSync(claimFile, "utf8"))
        return current?.nonce === nonce
      } catch (error) {
        // Missing claim cannot tell us who owns the port. Stop instead of
        // silently racing another instance or overwriting their claim.
        return false
      }
    }
    const superseded = () => new Error(`测速服务 127.0.0.1:${port} 已被更新的宿主接管`)
    const tryListen = () => {
      if (stopped) return
      if (!stillOwner()) return stop(superseded())
      try { target.listen(port, "127.0.0.1") } catch (error) { stop(error) }
    }
    // Atomic publish; retries never rewrite a newer claim.
    try {
      writeFileSync(temporary, JSON.stringify({ nonce, pid: process.pid, at: Date.now() }), { mode: 0o600, flag: "wx" })
      renameSync(temporary, claimFile)
    } catch (error) {
      try { rmSync(temporary, { force: true }) } catch {}
      return stop(error)
    }

    target.on("error", (error) => {
      if (stopped) return
      if (!ready && error?.code === "EADDRINUSE") {
        retry = setTimeout(tryListen, RETRY_MS)
        return
      }
      if (ready) console.error(`[magpie-model-speedtest] 服务异常：${error.message}`)
      stop(error)
    })
    target.on("listening", () => {
      if (stopped) return target.close(() => {})
      if (!stillOwner()) return stop(superseded())
      ready = true
      clearTimeout(deadline)
      clearTimeout(retry)
      resolve()
    })
    target.once("close", () => {
      if (!stopped) stop(new Error(`测速服务 127.0.0.1:${port} 已关闭`))
    })
    watch = setInterval(() => {
      if (!stillOwner()) stop(superseded())
    }, RETRY_MS)
    watch.unref?.()
    deadline = setTimeout(() => {
      const error = new Error(`EADDRINUSE: 测速服务端口 127.0.0.1:${port} 持续被占用。若刚从旧版升级，请完整重启 Magpie 网关一次；否则请选择空闲端口。`)
      error.code = "EADDRINUSE"
      stop(error)
    }, STARTUP_TIMEOUT_MS)
    tryListen()
  })
}

let server
let loading
let theme = "impeccable"
const themes = new Set(["impeccable", "signal", "editorial"])
export default {
  id: "magpie-model-speedtest",
  async server(input, options = {}) {
    if (loading) return loading
    if (server?.listening) return {}
    const port = Number(options.port ?? 3487)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("无效的测速服务端口")
    const token = randomBytes(32).toString("hex")
    let state = { rows: [], count: 0, completed: 0, running: false }
    let control
    async function measureOne(base, model, round, signal) {
      const row = {
        id: model.id, round,
        request: { model: model.id, maxTokens: model.cap, effort: model.effort || null }
      }
      try {
        const deadline = AbortSignal.timeout(60000)
        Object.assign(row, await measure(base, model, AbortSignal.any([signal, deadline])))
      } catch (error) {
        if (signal.aborted) return null
        row.error = error.name === "TimeoutError" ? "60 秒超时" : error.message
        row.detail = error.detail || null
      }
      return row
    }
    async function run(base, models, rounds, signal, keep = []) {
      state.rows = [...keep]
      try {
        for (let round = 1; round <= rounds; round++) {
          for (const model of models) {
            if (signal.aborted) return
            state.current = model.id
            const row = await measureOne(base, model, keep.length ? state.rows.filter(item => item.id === model.id).length + 1 : round, signal)
            if (!row) return
            state.rows.push(row)
            state.completed++
          }
        }
      } finally {
        state.running = false
        state.current = null
        state.stopped = signal.aborted
        control = undefined
      }
    }
    server = createServer(async (req, res) => {
      const path = req.url?.split("?")[0]
      const origin = req.headers.origin
      const reply = (status, value) => {
        res.writeHead(status, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          ...corsHeaders(origin)
        })
        res.end(JSON.stringify(value))
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204, { "Cache-Control": "no-store", ...corsHeaders(origin) })
        return res.end()
      }
      const host = req.headers.host || ""
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return reply(403, { error: "只允许本机访问" })
      if (origin && origin !== "null" && !origin.startsWith("http://127.0.0.1:") && !origin.startsWith("http://localhost:")) {
        return reply(403, { error: "来源不受信任" })
      }
      try {
        if (req.method === "GET" && (path === "/" || path === "/app.js" || path === "/stats.mjs")) {
          const file = path === "/" ? "./app/index.html" : path === "/app.js" ? "./app/app.js" : "./stats.mjs"
          const body = await readFile(new URL(file, import.meta.url))
          const type = path === "/" ? "text/html; charset=utf-8" : "application/javascript; charset=utf-8"
          res.writeHead(200, {
            "Content-Type": type,
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            ...(path === "/" ? { "Content-Security-Policy": `default-src 'none'; script-src 'self' http://${host}; connect-src 'self' http://${host}; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data:; frame-ancestors 'self' wails://localhost http://wails.localhost https://wails.localhost` } : {}),
            ...corsHeaders(origin)
          })
          return res.end(path === "/" ? body.toString("utf8").replace("__SESSION__", token) : body)
        }
        if (req.method !== "POST") return reply(405, { error: "仅支持 POST" })
        let text = ""
        for await (const part of req) {
          text += part
          if (text.length > 65536) return reply(413, { error: "请求体过大" })
        }
        let args = {}
        if (text) {
          try { args = JSON.parse(text) } catch { return reply(400, { error: "无效的 JSON" }) }
        }
        if (args?.token !== token) return reply(403, { error: "口令已过期", reload: true })
        if (path === "/state") return reply(200, { ...state, theme })
        if (path === "/theme") {
          if (!themes.has(args.theme)) return reply(400, { error: "没有这个主题" })
          theme = args.theme
          return reply(200, { theme })
        }
        if (path === "/stop") { control?.abort(); return reply(200, {}) }
        const base = await gateway(input.directory)
        if (path === "/models") return reply(200, await catalog(base))
        if (state.running) return reply(409, { error: "已有测速正在运行" })
        const available = await catalog(base)
        if (path === "/retest") {
          const model = available.find(item => item.id === args.id)
          if (!model) return reply(400, { error: "没有这个模型" })
          control = new AbortController()
          const kept = state.rows
          state = { ...state, rows: kept, running: true, stopped: false, count: kept.length + 1, completed: kept.length, current: model.id }
          void run(base, [model], 1, control.signal, kept)
          return reply(200, state)
        }
        if (path !== "/start") return reply(404, { error: "路径不存在" })
        const models = chosenModels(available, args)
        if (!models.length) return reply(400, { error: "当前没有符合条件的模型" })
        const rounds = roundsOf(args.rounds)
        control = new AbortController()
        state = { rows: [], running: true, count: models.length * rounds, completed: 0, rounds }
        void run(base, models, rounds, control.signal)
        reply(200, state)
      } catch (error) {
        if (!res.headersSent) reply(502, { error: error.message })
        else res.end()
      }
    })
    const target = server
    loading = listenShared(target, port, () => {
      control?.abort()
      if (server === target) server = undefined
    }).then(() => ({}))
    try {
      return await loading
    } finally {
      loading = undefined
    }
  }
}
