import assert from 'node:assert/strict'
import test from 'node:test'

import { summarizeUsage, usageSample, USAGE_BUCKETS } from '../index.js'

test('per-model series align with the window buckets', () => {
  const now = 1_000_000
  const x1 = usageSample({ provider: 'a', model: 'x' }, { outputTokens: 10, cacheReadTokens: 90 }, now - 59_000)
  const x2 = usageSample({ provider: 'a', model: 'x' }, { outputTokens: 20 }, now - 1_000)
  const y1 = usageSample({ provider: 'b', model: 'y' }, { outputTokens: 5 }, now - 30_000)
  const stats = summarizeUsage([x1, x2, y1], now)

  assert.equal(stats.calls, 3)
  // 命中缓存的 90 个 token 不计入 TPM（限流口径）
  assert.equal(stats.tokens, 35)
  assert.deepEqual(
    stats.models.map((model) => [model.model, model.calls, model.tokens]),
    [['x', 2, 30], ['y', 1, 5]],
  )

  const x = stats.models[0]
  assert.equal(x.input, 0)
  assert.equal(x.output, 30)
  assert.equal(x.cacheRead, 90) // 仍然上报，便于排查“为什么 TPM 比预期低”
  assert.equal(x.series.length, USAGE_BUCKETS)
  assert.equal(x.series[0], 10)
  assert.equal(x.series[11], 20)

  const y = stats.models[1]
  assert.equal(y.series[6], 5)

  // 顶层序列 = 各模型序列之和
  assert.equal(stats.series[0].tokens, 10)
  assert.equal(stats.series[6].tokens, 5)
  assert.equal(stats.series[11].tokens, 20)
  assert.equal(stats.series.reduce((sum, point) => sum + point.tokens, 0), stats.tokens)
})

test('samples outside the window are excluded', () => {
  const now = 1_000_000
  const old = usageSample({ provider: 'a', model: 'x' }, { outputTokens: 500 }, now - 61_000)
  const fresh = usageSample({ provider: 'a', model: 'x' }, { outputTokens: 7 }, now - 500)
  const stats = summarizeUsage([old, fresh], now)
  assert.equal(stats.calls, 1)
  assert.equal(stats.tokens, 7)
})
