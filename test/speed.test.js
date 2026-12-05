import assert from 'node:assert/strict'
import test from 'node:test'

import { rememberSpeed, summarizeSpeed, teeUsage, usageSample } from '../index.js'

test('generated tokens are output only (reasoning is a subset of output)', () => {
  const sample = usageSample({}, { inputTokens: 100, outputTokens: 30, reasoningTokens: 20 }, 0)
  // DSH 把 reasoning 定义为 output 的子集，叠加会重复计数
  assert.equal(sample.generated, 30)
  // TPM 口径：输入 + 输出，不含缓存命中
  assert.equal(sample.tokens, 130)
  assert.equal(sample.reasoning, 20)
})

test('TPM basis excludes cache hits but counts cache writes', () => {
  const sample = usageSample({}, {
    inputTokens: 12,
    outputTokens: 8,
    cacheReadTokens: 5_000,
    cacheWriteTokens: 300,
  }, 0)
  assert.equal(sample.tokens, 12 + 300 + 8)
  assert.equal(sample.cacheRead, 5_000)
})

test('teeUsage times generation from the first output block to usage settlement', async () => {
  const recorded = []
  const clock = { now: 1_000 }
  const original = Date.now
  Date.now = () => clock.now
  try {
    async function* stream() {
      yield { type: 'block-start' }
      clock.now = 1_500
      yield { type: 'text-delta', text: 'x' }
      clock.now = 2_500
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 30, reasoningTokens: 20 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    let passed = 0
    for await (const _ of teeUsage({ provider: 'a', model: 'm' }, stream(), (options, usage, timing) => {
      recorded.push(usageSample(options, usage, Date.now(), timing))
    })) {
      passed += 1 // 流必须原样透传
    }
    assert.equal(passed, 4)
  } finally {
    Date.now = original
  }
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].genMs, 1_500)
  assert.equal(recorded[0].generated, 30)
  assert.equal(recorded[0].tokens, 130)
})

test('teeUsage settles once per stream even when the adapter emits two usage chunks', async () => {
  const recorded = []
  async function* stream() {
    yield { type: 'text-delta', text: 'x' }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
  }
  for await (const _ of teeUsage({ provider: 'a', model: 'm' }, stream(), (options, usage, timing) => {
    recorded.push(usageSample(options, usage, 0, timing))
  })) { /* drain */ }
  assert.equal(recorded.length, 1)
})

test('speed keeps the most recent observation instead of averaging across calls', () => {
  const map = new Map()
  // 先慢后快：读数应是最后一次，而不是两次的加权平均
  rememberSpeed(map, { provider: 'a', model: 'x', ts: 1_000, generated: 100, genMs: 2_000 })
  rememberSpeed(map, { provider: 'a', model: 'x', ts: 2_000, generated: 300, genMs: 1_000 })
  const [x] = summarizeSpeed(map)
  assert.equal(x.throughput, 300) // 300 token / 1 秒
  assert.equal(x.ts, 2_000)
  assert.equal(x.generated, 300)
  assert.equal(x.genMs, 1_000)
})

test('calls without observed generation do not overwrite a usable reading', () => {
  const map = new Map()
  rememberSpeed(map, { provider: 'a', model: 'x', ts: 1_000, generated: 100, genMs: 1_000 })
  rememberSpeed(map, { provider: 'a', model: 'x', ts: 2_000, generated: 0, genMs: 0 }) // 没观察到输出块
  rememberSpeed(map, { provider: 'a', model: 'x', ts: 3_000, generated: 0, genMs: 900 }) // 零生成量
  const [x] = summarizeSpeed(map)
  assert.equal(x.throughput, 100)
  assert.equal(x.ts, 1_000)
})

test('out-of-order observations never move a reading backwards', () => {
  const map = new Map()
  rememberSpeed(map, { provider: 'a', model: 'x', ts: 5_000, generated: 200, genMs: 1_000 })
  rememberSpeed(map, { provider: 'a', model: 'x', ts: 4_000, generated: 10, genMs: 1_000 })
  const [x] = summarizeSpeed(map)
  assert.equal(x.ts, 5_000)
  assert.equal(x.throughput, 200)
})

test('routes are independent and listed newest first', () => {
  const map = new Map()
  rememberSpeed(map, { provider: 'a', model: 'x', ts: 1_000, generated: 50, genMs: 1_000 })
  rememberSpeed(map, { provider: 'b', model: 'y', ts: 9_000, generated: 80, genMs: 2_000 })
  const list = summarizeSpeed(map)
  assert.deepEqual(list.map((item) => `${item.provider}/${item.model}`), ['b/y', 'a/x'])
  assert.equal(list[0].throughput, 40)
  assert.equal(list[1].throughput, 50)
})
