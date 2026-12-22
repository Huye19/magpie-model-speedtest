import { createServer } from "node:http"
import { randomBytes, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { readFileSync, writeFileSync } from "node:fs"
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

// 监听 127.0.0.1:<port>。插件宿主重载时（更新、开关、magpie 重启）magpie 先起新的
// 宿主进程，再停掉旧的；旧宿主在交接完成前一直握着这个端口。所以这里不能直接把
// EADDRINUSE 抛给宿主（那会让整个插件加载失败，而旧宿主还活着，下一次重试照样失败），
// 也不该死等端口（宿主给一次插件加载的时间只有 20 秒）。做法是两步：
// 1. 宿主交接：每个实例启动时把自己的随机 nonce 写进临时目录的认领文件，旧实例每
//    500ms 看一眼，发现 nonce 不是自己的就主动关掉监听让位，交接是秒级的。
// 2. 兜底重试：端口还被占着（比如持有者是不认识认领文件的旧版本）时，每 500ms 重试
//    一次，最多 30 分钟；加载本身最多等 GRACE_MS 就先返回，不拖着宿主超时。
const RETRY_MS = 500
const RETRY_LIMIT = 3600
const GRACE_MS = 5000

function listenShared(target, port) {
  const nonce = randomUUID()
  const claimFile = join(tmpdir(), `magpie-model-speedtest-${port}.claim`)
  let tries = 0
  let retry
  let yielded = false
  let settled = false
  let finish
  const ready = new Promise((resolve, reject) => (finish = { resolve, reject }))
  const settle = (error) => {
    if (settled) return
    settled = true
    if (error) finish.reject(error)
    else finish.resolve()
  }
  const claim = () => {
    try { writeFileSync(claimFile, JSON.stringify({ nonce, pid: process.pid, at: Date.now() })) } catch { /* 写不了认领文件就只靠重试 */ }
  }
  const watch = setInterval(() => {
    let current
    try { current = JSON.parse(readFileSync(claimFile, "utf8")) } catch { return }
    if (!current?.nonce || current.nonce === nonce) return
    yielded = true
    clearInterval(watch)
    clearTimeout(retry)
    console.log(`[magpie-model-speedtest] 新宿主接手了 127.0.0.1:${port}，旧服务让出端口`)
    if (target.listening) target.close()
    settle()
  }, RETRY_MS)
  watch.unref?.()
  claim()
  target.on("error", (error) => {
    if (yielded) return
    if (error?.code === "EADDRINUSE" && tries++ < RETRY_LIMIT) {
      if (tries === 1) setTimeout(() => settle(), GRACE_MS).unref?.()
      claim()
      retry = setTimeout(() => target.listen(port, "127.0.0.1"), RETRY_MS)
      return
    }
    if (!settled) settle(error)
    else console.error(`[magpie-model-speedtest] 127.0.0.1:${port} 起不来：${error?.message || error}`)
  })
  target.on("listening", () => {
    claim()
    settle()
  })
  target.listen(port, "127.0.0.1")
  return ready
}

let server
let theme = "impeccable"
const themes = new Set(["impeccable", "signal", "editorial"])
export default {
  id: "magpie-model-speedtest",
  async server(input, options = {}) {
    if (server?.listening) return {}
    const port = Number(options.port || 3487)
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
    await listenShared(server, port)
    return {}
  }
}
