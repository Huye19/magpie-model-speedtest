import { test } from "node:test"
import assert from "node:assert/strict"
import { readStream } from "../benchmark.mjs"

const event = (delta, extra = {}) => `data: ${JSON.stringify({ choices: [{ delta }], ...extra })}\r\n\r\n`
const end = "data: [DONE]\r\n\r\n"
const frames = values => values.map(value => Buffer.from(value))
function read(values) {
  let clock = 0
  return readStream(frames(values), 0, "provider/model", () => clock += 100)
}
test("separates reasoning, coalesced first text, usage and trailing time", async () => {
  const result = await read([event({ reasoning_content: "hidden" }), event({ content: "ab" }) + event({ content: "cd" }),
    event({ content: "efgh" }), event({}, { usage: { completion_tokens: 12, completion_tokens_details: { reasoning_tokens: 4 } } }) + end])
  assert.equal(result.ttft, 200)
  assert.equal(result.tokens, 8)
  assert.equal(result.speed, 40)
  assert.equal(result.e2eSpeed, 16)
  assert.equal(result.total, 500)
})
test("single delivery, split SSE frames and unknown reasoning usage", async () => {
  const frame = event({ content: "abcdefgh" })
  const result = await read([frame.slice(0, 12), frame.slice(12) + end])
  assert.equal(result.speed, null)
  assert.ok(Math.abs(result.e2eSpeed - 20 / 3) < 1e-6)
  assert.equal(result.tokens, 2)
  assert.equal(result.exact, false)
})
test("rejects truncated, error and reasoning-only streams", async () => {
  await assert.rejects(read([event({ content: "partial" })]), /中断/)
  await assert.rejects(read(['data: {"error":{"code":"rate_limit","message":"slow down"}}\n\n']), error => {
    assert.match(error.message, /rate_limit/)
    assert.match(error.detail.body, /slow down/)
    return true
  })
  await assert.rejects(read([event({ reasoning_content: "thinking" }) + end]), /没有可见正文/)
})
