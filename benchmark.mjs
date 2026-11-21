export function httpFailure(status, statusText, body) {
  const error = new Error(`HTTP ${status} ${statusText}`.trim())
  error.detail = { status, statusText, body: String(body || "").slice(0, 1200) }
  return error
}

const prompt = `Copy the passage below verbatim. Begin with The.

The path from the house to the river runs through a quiet garden. Small birds rest on the fence and watch the water. In the morning I walk slowly past the old apple tree and turn left at the wooden gate. A narrow bridge leads to a field of green grass. Beyond the field a small boat is waiting at the edge of the river. The water is clear enough to see stones on the river bed. I sit on a flat rock and listen to the wind in the trees.`
const headers = { authorization: "Bearer magpie-model-speedtest", "content-type": "application/json" }

export async function catalog(base) {
  const response = await fetch(`${base}/v1/models`, { headers, signal: AbortSignal.timeout(10000), redirect: "error" })
  if (!response.ok) throw new Error(`模型目录 HTTP ${response.status}`)
  const { data } = await response.json()
  if (!Array.isArray(data)) throw new Error("网关未返回模型目录")
  return data.filter(model => typeof model.id === "string" && (!model.modalities?.output || model.modalities.output.includes("text")))
    .map(model => ({
      id: model.id, group: model.id.startsWith("group/"),
      effort: ["none", "minimal", "low"].find(level => model.reasoning_levels?.includes(level)),
      cap: Math.min(256, model.max_output_tokens || 256)
    }))
}

export async function measure(base, model, signal) {
  const started = performance.now()
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST", headers, redirect: "error", signal,
    body: JSON.stringify({ model: model.id, messages: [{ role: "user", content: prompt }], stream: true,
      stream_options: { include_usage: true }, max_tokens: model.cap, reasoning_effort: model.effort })
  })
  if (!response.ok) {
    const body = await response.text().catch(() => "")
    throw httpFailure(response.status, response.statusText, body)
  }
  const routed = response.headers.get("x-magpie-model")
  if (response.headers.get("content-type")?.includes("application/json")) {
    const reply = await response.json()
    if (reply.error || !reply.choices?.[0]?.message?.content) throw new Error("网关未返回可见正文")
    const total = performance.now() - started
    const text = reply.choices[0].message.content
    const reasoning = reply.usage?.completion_tokens_details?.reasoning_tokens
    const exact = Number.isInteger(reasoning) && reasoning >= 0 && Number.isInteger(reply.usage?.completion_tokens) && reply.usage.completion_tokens > reasoning
    const tokens = exact ? reply.usage.completion_tokens - reasoning : Math.max(1, Math.round(Buffer.byteLength(text) / 4))
    const e2eSpeed = total >= 10 && tokens > 0 ? tokens * 1000 / total : null
    return { actual: routed || reply.model, total, ttft: total, speed: null, e2eSpeed, tokens, exact, note: "整段返回" }
  }
  return readStream(response.body, started, routed)
}

export async function readStream(body, started, routed, now = () => performance.now()) {
  const decoder = new TextDecoder()
  let buffer = "", first, last, firstBytes = 0, bytes = 0, model, usage, finished = false, done = false
  for await (const chunk of body) {
    const arrival = now()
    buffer += decoder.decode(chunk, { stream: true })
    const frames = buffer.split(/\r?\n\r?\n/)
    buffer = frames.pop()
    for (const frame of frames) {
      const payload = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n")
      if (!payload) continue
      if (payload === "[DONE]") { done = true; break }
      const event = JSON.parse(payload)
      if (event.error) {
        const error = new Error(`网关流错误${event.error.code ? ` (${String(event.error.code).slice(0, 60)})` : ""}`)
        error.detail = { body: JSON.stringify(event.error).slice(0, 800) }
        throw error
      }
      model = event.model || model
      usage = event.usage || usage
      const choice = event.choices?.[0]
      if (choice?.finish_reason === "error" || choice?.finish_reason === "content_filter") throw new Error(`生成终止 (${choice.finish_reason})`)
      finished ||= !!choice?.finish_reason
      const text = choice?.delta?.content
      if (typeof text !== "string" || !text) continue
      bytes += Buffer.byteLength(text)
      first ??= arrival
      last = arrival
      if (first === arrival) firstBytes = bytes
    }
    if (done) break
  }
  if (!done && (!finished || buffer.trim())) throw new Error("流提前中断")
  if (!bytes) throw new Error("没有可见正文（可能已用完输出预算）")
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens
  const exact = Number.isInteger(reasoning) && reasoning >= 0 && Number.isInteger(usage?.completion_tokens) && usage.completion_tokens > reasoning
  const tokens = exact ? usage.completion_tokens - reasoning : Math.max(1, Math.round(bytes / 4))
  const window = last - first
  const speed = window >= 10 ? tokens * (1 - firstBytes / bytes) * 1000 / window : null
  const total = now() - started
  const e2eSpeed = total >= 10 && tokens > 0 ? tokens * 1000 / total : null
  return { actual: routed || model, total, ttft: first - started, speed, e2eSpeed, tokens, exact,
    note: speed === null ? "正文集中到达" : exact ? "用量计数，速率为估算" : "按英文正文约 4 字节/token 估算" }
}
