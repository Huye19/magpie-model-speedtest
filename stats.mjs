export function mean(values) {
  const nums = values.filter(value => Number.isFinite(value))
  if (!nums.length) return null
  return nums.reduce((sum, value) => sum + value, 0) / nums.length
}

export function percentile(values, p) {
  const nums = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b)
  if (!nums.length) return null
  if (nums.length === 1) return nums[0]
  const rank = (p / 100) * (nums.length - 1)
  const low = Math.floor(rank)
  const high = Math.ceil(rank)
  return nums[low] + (nums[high] - nums[low]) * (rank - low)
}

function stat(rows, key) {
  const values = rows.map(row => row[key]).filter(value => Number.isFinite(value))
  return { n: values.length, mean: mean(values), p50: percentile(values, 50), p95: percentile(values, 95) }
}

export function summarize(rows) {
  const grouped = new Map()
  for (const row of rows || []) {
    if (!row?.id || String(row.id).startsWith("group/")) continue
    if (!grouped.has(row.id)) grouped.set(row.id, [])
    grouped.get(row.id).push(row)
  }
  return [...grouped].map(([id, samples]) => {
    const ok = samples.filter(row => !row.error)
    return {
      id,
      samples: samples.length, ok: ok.length,
      errors: samples.filter(row => row.error),
      e2e: stat(ok, "e2eSpeed"), speed: stat(ok, "speed"), ttft: stat(ok, "ttft"),
      tokens: stat(ok, "tokens"), total: stat(ok, "total")
    }
  })
}

export function recommend(rows) {
  const models = summarize(rows).filter(model => model.ok > 0 && model.e2e.p50 != null)
  const fastestE2e = [...models].sort((a, b) => b.e2e.p50 - a.e2e.p50)[0] || null
  const lowestTtft = models.filter(model => model.ttft.p50 != null).sort((a, b) => a.ttft.p50 - b.ttft.p50)[0] || null
  const typed = models.filter(model => model.speed.p50 != null && model.ttft.p50 != null)
  let combined = null
  if (typed.length) {
    const fastest = Math.max(...typed.map(model => model.speed.p50))
    const quickest = Math.min(...typed.map(model => model.ttft.p50))
    combined = typed.map(model => ({
      ...model,
      typeScore: model.speed.p50 / fastest,
      ttftScore: quickest / model.ttft.p50,
      score: 0.5 * (model.speed.p50 / fastest) + 0.5 * (quickest / model.ttft.p50)
    })).sort((a, b) => b.score - a.score || b.speed.p50 - a.speed.p50)[0]
  }
  const typewriter = models.filter(model => model.speed.p50 != null).sort((a, b) => b.speed.p50 - a.speed.p50)[0] || null
  return { fastestE2e, lowestTtft, typewriter, combined }
}
