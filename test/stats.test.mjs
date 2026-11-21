import { test } from "node:test"
import assert from "node:assert/strict"
import { percentile, recommend } from "../stats.mjs"

const row = (id, e2e, speed, ttft) => ({ id, e2eSpeed: e2e, speed, ttft, tokens: 100, total: 1000 })

test("percentile interpolates the middle and the tail", () => {
  assert.equal(percentile([10], 95), 10)
  assert.equal(percentile([10, 30], 50), 20)
  assert.equal(percentile([10, 20, 40], 95), 38)
})

test("summary picks fastest end-to-end, lowest first text, and fastest typing", () => {
  const rows = [
    row("jlt/kimi-k3.1-pro", 30, 80, 2000),
    row("jlt/deepseek/deepseek-flash", 90, 300, 400),
    row("codex/gpt-6.2-sol", 50, 120, 900)
  ]
  const result = recommend(rows)
  assert.equal(result.fastestE2e.id, "jlt/deepseek/deepseek-flash")
  assert.equal(result.lowestTtft.id, "jlt/deepseek/deepseek-flash")
  assert.equal(result.typewriter.id, "jlt/deepseek/deepseek-flash")
  assert.equal(result.combined.id, "jlt/deepseek/deepseek-flash")
})

test("combined winner balances typing speed and first-text latency", () => {
  const rows = [
    row("a/pro", 40, 100, 200),
    row("b/max", 40, 400, 2000)
  ]
  assert.equal(recommend(rows).combined.id, "a/pro")
})
