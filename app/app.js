import { recommend, summarize } from "./stats.mjs"

const byId = id => document.getElementById(id)
const token = document.querySelector('meta[name="session"]').content
const groups = byId("groups")
const roundsInput = byId("rounds")
const filterInput = byId("filter")
const startBtn = byId("start")
const stopBtn = byId("stop")

let models = []
let busy = false
let pending = false
let rawMode = false
let latestState = { rows: [], count: 0, completed: 0, running: false }
let sortColumn = "e2eSpeed"
let sortAscending = false

async function api(path, params = {}) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...params, token }),
    signal: AbortSignal.timeout(20000)
  })
  const data = await response.json().catch(() => ({}))
  if (response.status === 403 && data.reload) {
    location.reload()
    return data
  }
  if (!response.ok) throw new Error(data.error || `服务返回 HTTP ${response.status}`)
  return data
}

function showToast(message) {
  const toast = byId("toast")
  toast.textContent = message
  toast.classList.add("show")
  setTimeout(() => toast.classList.remove("show"), 2400)
}

function selectedIds() {
  return [...document.querySelectorAll("#picker-list input:checked")].map(input => input.value)
}

function plannedModels() {
  const ids = selectedIds()
  if (ids.length) return models.filter(model => ids.includes(model.id))
  return models.filter(model => groups.checked || !model.group)
}

function updateControls() {
  const count = plannedModels().length * Number(roundsInput.value || 1)
  startBtn.disabled = pending || busy || !count
  stopBtn.hidden = !busy
  roundsInput.disabled = busy || pending
  groups.disabled = busy || pending || selectedIds().length > 0
  byId("picker-count").textContent = selectedIds().length ? `已选 ${selectedIds().length} 个` : "未自选时测全部"
  byId("plan-text").textContent = `预计 ${count} 次请求 · ${roundsInput.value} 轮 · 串行 · 每次上限 256 输出 token`
}

function formatMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return "—"
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(2)} s`
}

function formatSpeed(value) {
  return Number.isFinite(value) ? `${value.toFixed(1)} tok/s` : "—"
}

function parseProvider(id) {
  const parts = id.split("/")
  if (parts.length < 2) return { tag: "model", label: "模型", name: id }
  const provider = parts[0].toLowerCase()
  const name = parts.slice(1).join("/")
  if (provider === "group") return { tag: "group", label: "路由组", name }
  return { tag: provider.replace(/[^a-z0-9-]/g, "") || "provider", label: parts[0], name }
}

function tail(stat, format) {
  if (!stat || stat.n < 3 || stat.p95 == null || stat.mean == null) return ""
  return `均值 ${format(stat.mean)} · P95 ${format(stat.p95)}`
}

function fillSummary(textId, subId, title, sub) {
  byId(textId).textContent = title || "—"
  byId(subId).textContent = sub || ""
}

function renderSummary() {
  const result = recommend(latestState.rows)
  const visible = Boolean(result.fastestE2e || result.lowestTtft || result.typewriter || result.combined)
  byId("summary").hidden = !visible
  if (!visible) return
  fillSummary("sum-e2e", "sum-e2e-sub", result.fastestE2e?.id, result.fastestE2e ? `端到端 P50 ${formatSpeed(result.fastestE2e.e2e.p50)}` : "")
  fillSummary("sum-ttft", "sum-ttft-sub", result.lowestTtft?.id, result.lowestTtft ? `首字 P50 ${formatMs(result.lowestTtft.ttft.p50)}` : "")
  fillSummary("sum-type", "sum-type-sub", result.typewriter?.id, result.typewriter ? `正文 P50 ${formatSpeed(result.typewriter.speed.p50)}` : "正文没有分开到达")
  fillSummary("sum-combo", "sum-combo-sub", result.combined?.id, result.combined
    ? `得分 ${(result.combined.score * 100).toFixed(0)} · 打字 ${(result.combined.typeScore * 100).toFixed(0)} · 首字 ${(result.combined.ttftScore * 100).toFixed(0)}`
    : "需要同时有正文流速和首字延迟")
  byId("sum-note").textContent = "综合第一把正文流速和首字延迟各自归一后各占一半。速度取 P50。"
}

function updateKpis(rows, state) {
  const stats = summarize(rows)
  byId("kpi-count").textContent = state.count ? `${state.completed} / ${state.count}` : (models.length ? `${models.length} 款` : "—")
  byId("kpi-count-sub").textContent = busy ? `正在测试: ${state.current || "准备中"}` : (state.completed ? (state.stopped ? "测试已停止" : "测试完成") : "就绪")
  const best = (list, read, better) => list.filter(item => read(item) != null).sort((a, b) => better(read(a), read(b)))[0]
  const e2e = best(stats, item => item.e2e.p50, (a, b) => b - a)
  const stream = best(stats, item => item.speed.p50, (a, b) => b - a)
  const ttft = best(stats, item => item.ttft.p50, (a, b) => a - b)
  byId("kpi-top-e2e").textContent = e2e ? formatSpeed(e2e.e2e.p50) : "—"
  byId("kpi-top-e2e-name").textContent = e2e?.id || "等待测速数据"
  byId("kpi-top-stream").textContent = stream ? formatSpeed(stream.speed.p50) : "—"
  byId("kpi-top-stream-name").textContent = stream?.id || "等待测速数据"
  byId("kpi-best-ttft").textContent = ttft ? formatMs(ttft.ttft.p50) : "—"
  byId("kpi-best-ttft-name").textContent = ttft?.id || "等待测速数据"
}

function viewOf(row) {
  return {
    id: row.id, e2e: row.e2eSpeed ?? null, speed: row.speed ?? null, ttft: row.ttft ?? null,
    tokens: row.tokens ?? null, total: row.total ?? null, samples: 1, ok: row.error ? 0 : 1,
    errors: row.error ? [row] : [], raw: row, exact: row.exact
  }
}

function viewOfModel(model) {
  return {
    id: model.id, e2e: model.e2e.p50, speed: model.speed.p50, ttft: model.ttft.p50,
    tokens: model.tokens.p50, total: model.total.p50, samples: model.samples, ok: model.ok,
    errors: model.errors, stat: model, exact: model.tokens.n > 0
  }
}

function currentViews() {
  const filter = filterInput.value.trim().toLowerCase()
  const views = rawMode ? latestState.rows.map(viewOf) : summarize(latestState.rows).map(viewOfModel)
  return views.filter(view => !filter || view.id.toLowerCase().includes(filter) || (view.raw?.actual || "").toLowerCase().includes(filter))
}

function sortViews(views) {
  const valueOf = view => {
    if (sortColumn === "id") return view.id
    if (sortColumn === "speed") return view.speed ?? -1
    if (sortColumn === "ttft") return view.ttft ?? 999999
    if (sortColumn === "tokens") return view.tokens ?? -1
    if (sortColumn === "total") return view.total ?? 999999
    return view.e2e ?? -1
  }
  return [...views].sort((a, b) => {
    const left = valueOf(a)
    const right = valueOf(b)
    if (typeof left === "string") return sortAscending ? left.localeCompare(right) : right.localeCompare(left)
    return sortAscending ? left - right : right - left
  })
}

function metricCell(cell, value, text, sub) {
  cell.className = "num"
  cell.replaceChildren()
  if (!Number.isFinite(value)) {
    cell.textContent = "—"
    return
  }
  const main = document.createElement("div")
  main.textContent = text
  cell.append(main)
  if (sub) {
    const note = document.createElement("span")
    note.className = "metric-sub"
    note.textContent = sub
    cell.append(note)
  }
}

function statusButton(view) {
  const button = document.createElement("button")
  button.type = "button"
  button.className = view.errors.length ? "btn-stop row-button" : "btn-ghost row-button"
  if (view.errors.length && view.ok) button.textContent = `${view.ok} 成功 / ${view.errors.length} 失败`
  else if (view.errors.length) button.textContent = view.errors[0].error
  else button.textContent = view.samples > 1 ? `✓ ${view.samples} 次` : "✓ 成功"
  button.onclick = () => openDetail(view)
  return button
}

function openDetail(view) {
  const rows = view.errors.length ? view.errors : [view.raw || view.stat?.errors?.[0]].filter(Boolean)
  const source = rows.length ? rows : latestState.rows.filter(row => row.id === view.id)
  byId("overlay-title").textContent = view.id
  byId("overlay-image").hidden = true
  byId("overlay-copy").hidden = true
  byId("overlay-body").hidden = false
  byId("overlay-body").textContent = source.map(row => [
    `第 ${row.round || "?"} 轮`,
    row.request ? `请求：max_tokens=${row.request.maxTokens}，effort=${row.request.effort || "默认"}` : "",
    row.error ? `错误：${row.error}` : `结果：${row.note || "成功"} ${row.actual ? `· 命中 ${row.actual}` : ""}`,
    row.detail?.status ? `HTTP ${row.detail.status} ${row.detail.statusText || ""}`.trim() : "",
    row.detail?.body ? `响应：\n${row.detail.body}` : ""
  ].filter(Boolean).join("\n")).join("\n\n") || "这次没有返回错误正文。"
  byId("overlay").hidden = false
}

function renderTable() {
  const views = sortViews(currentViews())
  const body = byId("table-body")
  body.replaceChildren()
  if (!views.length) {
    const row = document.createElement("tr")
    const cell = document.createElement("td")
    cell.colSpan = 8
    cell.style.cssText = "text-align:center;color:var(--text-muted);padding:36px"
    cell.textContent = latestState.rows.length ? "没有匹配的记录" : "暂无测试结果。选择范围后点「开始测速」。"
    row.append(cell)
    body.append(row)
    return
  }
  for (const view of views) {
    const row = document.createElement("tr")
    const modelCell = document.createElement("td")
    const parsed = parseProvider(view.id)
    const tag = document.createElement("span")
    tag.className = `provider-tag ${parsed.tag}`
    tag.textContent = parsed.label
    const name = document.createElement("span")
    name.className = "model-name"
    name.textContent = parsed.name
    const wrap = document.createElement("div")
    wrap.className = "model-cell"
    wrap.append(tag, name)
    modelCell.append(wrap)
    if (view.raw?.round > 1 || (view.raw?.actual && view.raw.actual !== view.id)) {
      const meta = document.createElement("span")
      meta.className = "model-meta"
      meta.textContent = [view.raw.round > 1 ? `第 ${view.raw.round} 轮` : "", view.raw.actual && view.raw.actual !== view.id ? `命中 ${view.raw.actual}` : ""].filter(Boolean).join(" · ")
      modelCell.append(meta)
    }
    const e2e = document.createElement("td")
    const speed = document.createElement("td")
    const ttft = document.createElement("td")
    const tokens = document.createElement("td")
    const total = document.createElement("td")
    metricCell(e2e, view.e2e, formatSpeed(view.e2e), tail(view.stat?.e2e, formatSpeed))
    metricCell(speed, view.speed, formatSpeed(view.speed), tail(view.stat?.speed, formatSpeed))
    metricCell(ttft, view.ttft, formatMs(view.ttft), tail(view.stat?.ttft, formatMs))
    metricCell(tokens, view.tokens, Number.isFinite(view.tokens) ? `${view.exact ? "" : "≈ "}${Math.round(view.tokens)}` : "—", "")
    metricCell(total, view.total, formatMs(view.total), tail(view.stat?.total, formatMs))
    const status = document.createElement("td")
    status.append(statusButton(view))
    const action = document.createElement("td")
    const retest = document.createElement("button")
    retest.type = "button"
    retest.className = "btn-ghost row-button"
    retest.textContent = "重测"
    retest.disabled = busy || pending
    retest.onclick = () => retestModel(view.id)
    action.append(retest)
    row.append(modelCell, e2e, speed, ttft, tokens, total, status, action)
    body.append(row)
  }
}

let scatterHits = []

function drawScatter() {
  const canvas = byId("scatter")
  const width = canvas.clientWidth || 640
  const height = 300
  const ratio = window.devicePixelRatio || 1
  canvas.width = Math.round(width * ratio)
  canvas.height = Math.round(height * ratio)
  const ctx = canvas.getContext("2d")
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  const styles = getComputedStyle(document.documentElement)
  const ink = styles.getPropertyValue("--text-primary").trim() || "#111"
  const muted = styles.getPropertyValue("--text-muted").trim() || "#888"
  const line = styles.getPropertyValue("--border-subtle").trim() || "#ccc"
  const teal = styles.getPropertyValue("--brand-teal").trim() || "#0d9488"
  ctx.clearRect(0, 0, width, height)
  const points = summarize(latestState.rows).filter(model => model.speed.p50 != null && model.ttft.p50 != null)
  ctx.fillStyle = muted
  ctx.font = "12px sans-serif"
  if (points.length < 2) {
    scatterHits = []
    hideScatterTip()
    ctx.fillText("至少两个同时有正文流速和首字延迟的模型后，这里画出四象限。", 16, 36)
    return
  }
  const pad = { left: 48, right: 16, top: 16, bottom: 32 }
  const xs = points.map(point => point.ttft.p50)
  const ys = points.map(point => point.speed.p50)
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  const span = (min, max) => max - min || Math.max(max, 1)
  const xOf = value => pad.left + ((value - minX) / span(minX, maxX)) * (width - pad.left - pad.right)
  const yOf = value => height - pad.bottom - ((value - minY) / span(minY, maxY)) * (height - pad.top - pad.bottom)
  const midX = xOf(percentileOf(xs))
  const midY = yOf(percentileOf(ys))
  ctx.strokeStyle = line
  ctx.strokeRect(pad.left, pad.top, width - pad.left - pad.right, height - pad.top - pad.bottom)
  ctx.beginPath()
  ctx.moveTo(midX, pad.top)
  ctx.lineTo(midX, height - pad.bottom)
  ctx.moveTo(pad.left, midY)
  ctx.lineTo(width - pad.right, midY)
  ctx.stroke()
  ctx.fillStyle = muted
  ctx.fillText("起步快", pad.left + 4, pad.top + 14)
  ctx.fillText("打字快", width - pad.right - 48, pad.top + 14)
  ctx.fillText("首字更慢 →", width - pad.right - 78, height - 10)
  const result = recommend(latestState.rows)
  const marked = new Set([result.fastestE2e?.id, result.lowestTtft?.id, result.typewriter?.id, result.combined?.id])
  for (const point of points) {
    ctx.beginPath()
    ctx.fillStyle = marked.has(point.id) ? teal : ink
    ctx.arc(xOf(point.ttft.p50), yOf(point.speed.p50), marked.has(point.id) ? 5 : 3.5, 0, Math.PI * 2)
    ctx.fill()
    if (marked.has(point.id) || points.length <= 8) {
      ctx.fillStyle = ink
      ctx.fillText(point.id.split("/").slice(-1)[0], xOf(point.ttft.p50) + 7, yOf(point.speed.p50) - 6)
    }
  }
  scatterHits = points.map(point => ({
    id: point.id,
    x: xOf(point.ttft.p50),
    y: yOf(point.speed.p50)
  }))
}

function hideScatterTip() {
  const tip = byId("scatter-tip")
  tip.hidden = true
  tip.textContent = ""
}

function scatterPointAt(x, y) {
  let nearest = null
  let nearestDistance = 14
  for (const hit of scatterHits) {
    const distance = Math.hypot(hit.x - x, hit.y - y)
    if (distance <= nearestDistance) {
      nearest = hit
      nearestDistance = distance
    }
  }
  return nearest
}

function showScatterTip(hit) {
  const tip = byId("scatter-tip")
  const canvas = byId("scatter")
  tip.hidden = false
  tip.textContent = hit.id
  const left = Math.min(Math.max(8, hit.x + 12), Math.max(8, canvas.clientWidth - tip.offsetWidth - 8))
  const top = Math.max(8, hit.y - tip.offsetHeight - 8)
  tip.style.left = `${left}px`
  tip.style.top = `${top}px`
}

function percentileOf(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor((sorted.length - 1) / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid] + sorted[mid + 1]) / 2
}

function draw(state) {
  latestState = state
  busy = Boolean(state.running)
  updateControls()
  const progress = byId("progress-container")
  const dot = byId("status-dot")
  if (busy || state.count > 0) {
    progress.hidden = false
    byId("status").textContent = busy ? `[${state.completed} / ${state.count}] 正在测 ${state.current || "..."}` : (state.stopped ? "测试已停止" : "测速已完成")
    byId("progress-bar").style.width = `${state.count ? Math.round((state.completed / state.count) * 100) : 0}%`
    dot.className = `dot-live ${busy ? "" : state.stopped ? "stopped" : "completed"}`
  } else {
    progress.hidden = true
    byId("status").textContent = "准备就绪"
    dot.className = "dot-live idle"
  }
  byId("target-summary").textContent = busy ? "测速中" : (state.completed ? (state.stopped ? "已停止" : "已完成") : "就绪")
  byId("table-summary-info").textContent = `已采集 ${state.rows.length} 条 · ${rawMode ? "每一轮" : "按模型显示 P50"}`
  updateKpis(state.rows, state)
  renderSummary()
  renderTable()
  drawScatter()
}

function renderPicker() {
  const selected = new Set(selectedIds())
  const list = byId("picker-list")
  list.replaceChildren()
  for (const model of models) {
    const label = document.createElement("label")
    const input = document.createElement("input")
    input.type = "checkbox"
    input.value = model.id
    input.checked = selected.has(model.id)
    input.onchange = updateControls
    label.append(input, document.createTextNode(model.id))
    list.append(label)
  }
}

async function loadModels() {
  models = await api("models")
  renderPicker()
  updateControls()
}

async function retestModel(id) {
  pending = true
  updateControls()
  try {
    draw(await api("retest", { id }))
  } catch (error) {
    showToast(`重测失败: ${error.message}`)
  } finally {
    pending = false
    updateControls()
  }
}

async function copyText(text, ok) {
  try {
    await navigator.clipboard.writeText(text)
    showToast(ok)
    return true
  } catch {
    const area = document.createElement("textarea")
    area.value = text
    area.setAttribute("readonly", "")
    area.style.position = "fixed"
    area.style.left = "-9999px"
    document.body.append(area)
    area.select()
    const copied = document.execCommand("copy")
    area.remove()
    showToast(copied ? ok : "复制失败")
    return copied
  }
}

function copyMarkdown() {
  const views = sortViews(currentViews())
  if (!views.length) return showToast("当前暂无数据可复制")
  const lines = ["| 模型 | 端到端 | 正文流速 | 首字 | Token | 总耗时 |", "|---|---:|---:|---:|---:|---:|"]
  for (const view of views) {
    lines.push(`| \`${view.id}\` | ${formatSpeed(view.e2e)} | ${formatSpeed(view.speed)} | ${formatMs(view.ttft)} | ${Number.isFinite(view.tokens) ? Math.round(view.tokens) : "—"} | ${formatMs(view.total)} |`)
  }
  copyText(lines.join("\n"), "已复制 Markdown 表格")
}

function copyJson() {
  if (!latestState.rows.length) return showToast("当前暂无数据可复制")
  copyText(JSON.stringify(latestState, null, 2), "已复制 JSON")
}

async function renderPoster() {
  const result = recommend(latestState.rows)
  const canvas = document.createElement("canvas")
  canvas.width = 1080
  canvas.height = 1680
  const ctx = canvas.getContext("2d")
  ctx.fillStyle = "#f4f7f6"
  ctx.fillRect(0, 0, 1080, 1680)
  ctx.fillStyle = "#10211f"
  ctx.font = "700 48px sans-serif"
  ctx.fillText("Magpie 模型测速", 64, 92)
  ctx.font = "24px sans-serif"
  ctx.fillStyle = "#52615f"
  ctx.fillText(new Date().toLocaleString("zh-CN", { hour12: false }), 64, 136)
  const cards = [
    ["最快端到端", result.fastestE2e?.id || "—", result.fastestE2e ? formatSpeed(result.fastestE2e.e2e.p50) : ""],
    ["最低首字", result.lowestTtft?.id || "—", result.lowestTtft ? formatMs(result.lowestTtft.ttft.p50) : ""],
    ["最快打字机", result.typewriter?.id || "—", result.typewriter ? formatSpeed(result.typewriter.speed.p50) : ""],
    ["综合第一", result.combined?.id || "—", result.combined ? `得分 ${(result.combined.score * 100).toFixed(0)}` : ""]
  ]
  cards.forEach((card, index) => {
    const x = 64 + (index % 2) * 480
    const y = 180 + Math.floor(index / 2) * 150
    ctx.fillStyle = "#ffffff"
    ctx.fillRect(x, y, 456, 130)
    ctx.fillStyle = "#60716e"
    ctx.font = "22px sans-serif"
    ctx.fillText(card[0], x + 24, y + 38)
    ctx.fillStyle = "#10211f"
    ctx.font = "600 26px sans-serif"
    ctx.fillText(card[1].slice(0, 28), x + 24, y + 78)
    ctx.fillStyle = "#0f766e"
    ctx.font = "22px sans-serif"
    ctx.fillText(card[2], x + 24, y + 110)
  })
  ctx.fillStyle = "#10211f"
  ctx.font = "700 28px sans-serif"
  ctx.fillText("端到端速度", 64, 530)
  ctx.font = "22px sans-serif"
  const ranked = summarize(latestState.rows).filter(model => model.e2e.p50 != null).sort((a, b) => b.e2e.p50 - a.e2e.p50).slice(0, 12)
  ranked.forEach((model, index) => {
    const y = 580 + index * 72
    ctx.fillStyle = index % 2 ? "#ffffff" : "#e7eeec"
    ctx.fillRect(64, y - 36, 952, 64)
    ctx.fillStyle = "#10211f"
    ctx.fillText(model.id.slice(0, 42), 84, y)
    ctx.fillStyle = "#0f766e"
    ctx.fillText(`${formatSpeed(model.e2e.p50)}   正文 ${formatSpeed(model.speed.p50)}   首字 ${formatMs(model.ttft.p50)}`, 84, y + 28)
  })
  ctx.fillStyle = "#60716e"
  ctx.font = "20px sans-serif"
  ctx.fillText("综合分：正文流速和首字延迟各自归一后各占 50%。速度取 P50。", 64, 1600)
  const copied = await copyImage(new Promise(resolve => canvas.toBlob(resolve, "image/png")))
  if (copied) return
  canvas.toBlob(blob => {
    if (!blob) return showToast("复制失败")
    posterBlob = blob
    const image = byId("overlay-image")
    image.src = URL.createObjectURL(blob)
    image.hidden = false
    byId("overlay-body").hidden = true
    byId("overlay-copy").hidden = false
    byId("overlay-title").textContent = "测速长图"
    byId("overlay").hidden = false
    showToast("窗口没有直接收下图片，请再点一次复制")
  }, "image/png")
}

let posterBlob = null

async function copyImage(blob) {
  try {
    if (typeof ClipboardItem !== "function" || !navigator.clipboard?.write) return false
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })])
    showToast("已复制长图")
    return true
  } catch {
    return false
  }
}

roundsInput.onchange = groups.onchange = updateControls
filterInput.oninput = () => { renderTable(); drawScatter() }
byId("picker-toggle").onclick = () => { byId("picker").hidden = !byId("picker").hidden }
byId("picker-all").onclick = () => {
  document.querySelectorAll("#picker-list input").forEach(input => { input.checked = true })
  updateControls()
}
byId("picker-none").onclick = () => {
  document.querySelectorAll("#picker-list input").forEach(input => { input.checked = false })
  updateControls()
}
byId("raw-toggle").onclick = () => {
  rawMode = !rawMode
  byId("raw-toggle").textContent = rawMode ? "按模型" : "每一轮"
  renderTable()
}
byId("overlay-close").onclick = () => { byId("overlay").hidden = true }
byId("btn-copy-md").onclick = copyMarkdown
byId("btn-export-json").onclick = copyJson
byId("btn-poster").onclick = renderPoster
byId("overlay-copy").onclick = async () => {
  if (!posterBlob) return
  if (!await copyImage(posterBlob)) showToast("复制失败")
}
startBtn.onclick = async () => {
  pending = true
  updateControls()
  try {
    await loadModels()
    const ids = selectedIds()
    draw(await api("start", { ids, groups: groups.checked, rounds: Number(roundsInput.value) }))
  } catch (error) {
    showToast(`启动失败: ${error.message}`)
  } finally {
    pending = false
    updateControls()
  }
}
stopBtn.onclick = async () => {
  try {
    stopBtn.disabled = true
    await api("stop")
    draw(await api("state"))
    showToast("已停止测速")
  } catch (error) {
    showToast(`停止失败: ${error.message}`)
  } finally {
    stopBtn.disabled = false
  }
}
document.querySelectorAll("th[data-col]").forEach(header => {
  header.onclick = () => {
    const column = header.dataset.col
    if (sortColumn === column) sortAscending = !sortAscending
    else {
      sortColumn = column
      sortAscending = column === "ttft" || column === "total" || column === "id"
    }
    document.querySelectorAll("th[data-col]").forEach(item => {
      item.classList.remove("sort-active")
      item.removeAttribute("data-sort-arrow")
    })
    header.classList.add("sort-active")
    header.dataset.sortArrow = sortAscending ? "▲" : "▼"
    renderTable()
  }
})
const themeChoices = ["impeccable", "signal", "editorial"]
function applyTheme(name) {
  const theme = themeChoices.includes(name) ? name : "impeccable"
  document.documentElement.dataset.theme = theme
  document.querySelectorAll("[data-theme-choice]").forEach(button => {
    button.setAttribute("aria-pressed", String(button.dataset.themeChoice === theme))
  })
  drawScatter()
  return theme
}
document.querySelectorAll("[data-theme-choice]").forEach(button => {
  button.onclick = async () => {
    const theme = applyTheme(button.dataset.themeChoice)
    try { await api("theme", { theme }) } catch {}
  }
})
const scatter = byId("scatter")
scatter.onpointermove = event => {
  const hit = scatterPointAt(event.offsetX, event.offsetY)
  scatter.style.cursor = hit ? "pointer" : "default"
  if (hit) showScatterTip(hit)
  else hideScatterTip()
}
scatter.onpointerleave = () => {
  scatter.style.cursor = "default"
  hideScatterTip()
}
window.addEventListener("resize", drawScatter)

async function poll() {
  try {
    const next = await api("state")
    if (!document.documentElement.dataset.theme) applyTheme(next.theme)
    if (!models.length) await loadModels()
    if (!pending) draw(next)
  } catch (error) {
    byId("status").textContent = `读取失败: ${error.message}`
  }
  setTimeout(poll, busy ? 600 : 2000)
}

poll()
