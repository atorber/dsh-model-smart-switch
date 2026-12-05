import assert from 'node:assert/strict'
import test from 'node:test'

import { apply, Config, PLUGIN_ID } from '../index.js'
import { createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'

const PRIMARY = { provider: 'tc', model: 'deepseek-v4.1-flash-1017' }
const FALLBACKS = [
  { provider: 'qianfan', model: 'deepseek-v4.1-flash-1017' },
  { provider: 'qianfan02', model: 'deepseek-v4.1-flash-1017' },
  { provider: 'qianfan', model: 'glm-5.4' },
]

/** 极简 cordis ctx 替身：只实现插件用到的 surface。 */
function createHarness(config = {}, catalog = null, { raw = false } = {}) {
  const listeners = new Map()
  const log = []
  const disposers = []
  const ctx = {
    logger: {
      info: (message) => log.push(['info', message]),
      warn: (message) => log.push(['warn', message]),
    },
    on(type, handler) {
      const set = listeners.get(type) ?? new Set()
      set.add(handler)
      listeners.set(type, set)
      return () => set.delete(handler)
    },
    effect(execute) {
      const dispose = execute()
      disposers.push(dispose)
      return dispose
    },
    get(name) {
      if (name === 'llm' && catalog !== null) {
        return {
          async isModelInCatalog(provider, model) {
            return catalog.has(`${provider}/${model}`)
          },
        }
      }
      return undefined
    },
  }
  apply(ctx, raw ? config : Config({ fallbacks: FALLBACKS, ...config }))
  return {
    log,
    emit(type, ...args) {
      const set = listeners.get(type)
      assert.ok(set, `no listener for ${type}`)
      for (const handler of set) handler(...args)
    },
    dispose() {
      for (const dispose of disposers) dispose?.()
    },
  }
}

/** 极简 agent 替身：记录 select / followup / send；whenIdle 立即 resolve。 */
function createAgent({ route = PRIMARY, origin } = {}) {
  const calls = { select: [], followup: [], send: [] }
  const current = () => calls.select.at(-1) ?? route
  const session = {
    header: origin === undefined ? {} : { origin },
    requestHeader: () => ({ config: current() }),
  }
  const agent = {
    id: 'agent-1',
    session,
    status: 'idle',
    model: { current, select: (selection) => calls.select.push(selection) },
    inbox: { nextTurn: [], nextStep: [] },
    whenIdle: () => Promise.resolve(),
    followup: (message) => calls.followup.push(message),
    send: (message, target, wakeup) => calls.send.push({ message, target, wakeup }),
  }
  return { agent, calls }
}

function llmFailure(code = 'SERVER') {
  return new LlmError(`request failed (${code})`, code)
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

const fail = (h, agent, code) => h.emit('agent/error', { agent, turn: 1, step: 1, error: llmFailure(code) })

test('switches to the first fallback after a failed turn and resumes', async () => {
  const h = createHarness()
  const { agent, calls } = createAgent()
  fail(h, agent, 'AUTH')
  await flush()
  assert.deepEqual(calls.select, [{ provider: 'qianfan', model: 'deepseek-v4.1-flash-1017' }])
  assert.equal(calls.followup.length, 1)
  const message = calls.followup[0]
  assert.ok(message.role === 'user')
  assert.deepEqual(message.content, [])
  assert.equal(message.source.kind, 'retry')
  assert.equal(message.source.plugin, PLUGIN_ID)
  assert.equal(message.source.from, 'tc/deepseek-v4.1-flash-1017')
  assert.equal(message.source.to, 'qianfan/deepseek-v4.1-flash-1017')
  assert.equal(message.source.failureCode, 'AUTH')
})

test('walks the fallback list in order and stops after exhaustion', async () => {
  const h = createHarness()
  const { agent, calls } = createAgent()
  const expected = [
    { provider: 'qianfan', model: 'deepseek-v4.1-flash-1017' },
    { provider: 'qianfan02', model: 'deepseek-v4.1-flash-1017' },
    { provider: 'qianfan', model: 'glm-5.4' },
  ]
  for (const route of expected) {
    fail(h, agent, 'SERVER')
    await flush()
    assert.deepEqual(calls.select.at(-1), route)
  }
  fail(h, agent, 'SERVER')
  await flush()
  assert.equal(calls.select.length, 3, 'no further switch once exhausted')
  assert.equal(calls.followup.length, 3)
  assert.ok(h.log.some(([level, message]) => level === 'warn' && message.includes('没有剩余可用的备选模型')))
})

test('resetOnSuccess switches back to the primary model after a fallback reply', async () => {
  const h = createHarness()
  const { agent, calls } = createAgent()
  fail(h, agent, 'SERVER')
  await flush()
  h.emit('session/event', agent.session, { type: 'assistant/message', data: {} })
  h.emit('agent/status', { agent, status: 'idle' })
  assert.deepEqual(calls.select.at(-1), PRIMARY)
  // 回到主模型后再次失败：重新从第一个备选开始
  fail(h, agent, 'SERVER')
  await flush()
  assert.deepEqual(calls.select.at(-1), FALLBACKS[0])
})

test('resetOnSuccess=false keeps the fallback model and continues from the next one', async () => {
  const h = createHarness({ resetOnSuccess: false })
  const { agent, calls } = createAgent()
  fail(h, agent, 'SERVER')
  await flush()
  h.emit('session/event', agent.session, { type: 'assistant/message', data: {} })
  h.emit('agent/status', { agent, status: 'idle' })
  assert.equal(calls.select.length, 1, 'stays on the fallback')
  fail(h, agent, 'SERVER')
  await flush()
  assert.deepEqual(calls.select.at(-1), FALLBACKS[1])
})

test('a new user message restarts an exhausted chain', async () => {
  const h = createHarness()
  const { agent, calls } = createAgent()
  for (let i = 0; i < 4; i += 1) {
    fail(h, agent, 'SERVER')
    await flush()
  }
  assert.equal(calls.select.length, 3)
  h.emit('session/event', agent.session, {
    type: 'user/message',
    data: { id: 'u1', role: 'user', content: [], source: { kind: 'user' } },
  })
  fail(h, agent, 'SERVER')
  await flush()
  // 当前路由是最后一个备选，因此从头尝试时落到第一个备选
  assert.deepEqual(calls.select.at(-1), FALLBACKS[0])
  assert.equal(calls.select.length, 4)
})

test('a new user message makes an earlier healthy fallback eligible again', async () => {
  const h = createHarness({ resetOnSuccess: false })
  const { agent, calls } = createAgent()
  fail(h, agent, 'SERVER')
  await flush()
  h.emit('session/event', agent.session, { type: 'assistant/message', data: {} })
  h.emit('agent/status', { agent, status: 'idle' })
  agent.model.select(PRIMARY) // 用户手动切回主模型
  h.emit('session/event', agent.session, {
    type: 'user/message',
    data: { id: 'u1', role: 'user', content: [], source: { kind: 'user' } },
  })
  fail(h, agent, 'SERVER')
  await flush()
  assert.deepEqual(calls.select.at(-1), FALLBACKS[0], 'the chain restarts from the first fallback')
})

test('ignoreCodes beat triggerCodes and non-LLM errors are skipped', () => {
  const h = createHarness({ ignoreCodes: ['AUTH'] })
  const { agent, calls } = createAgent()
  h.emit('agent/error', { agent, turn: 1, step: 1, error: new TypeError('boom') })
  fail(h, agent, 'AUTH')
  assert.equal(calls.select.length, 0)
})

test('triggerCodes restrict switching; HTTP_* matches status codes', async () => {
  const h = createHarness({ triggerCodes: ['HTTP_*'] })
  const { agent, calls } = createAgent()
  fail(h, agent, 'SERVER')
  await flush()
  assert.equal(calls.select.length, 0)
  fail(h, agent, 'HTTP_502')
  await flush()
  assert.equal(calls.select.length, 1)
})

test('subagents are skipped unless includeSubagents=true', async () => {
  const h = createHarness()
  const child = createAgent({ origin: 'subagent' })
  fail(h, child.agent, 'SERVER')
  await flush()
  assert.equal(child.calls.select.length, 0)

  const h2 = createHarness({ includeSubagents: true })
  const child2 = createAgent({ origin: 'subagent' })
  fail(h2, child2.agent, 'SERVER')
  await flush()
  assert.equal(child2.calls.select.length, 1)
})

test('fallbacks missing from the model catalog are skipped', async () => {
  const catalog = new Set([
    'tc/deepseek-v4.1-flash-1017',
    'qianfan02/deepseek-v4.1-flash-1017',
    'qianfan/glm-5.4',
  ])
  const h = createHarness({}, catalog)
  await flush() // 目录刷新是异步的
  const { agent, calls } = createAgent()
  fail(h, agent, 'AUTH')
  await flush()
  assert.deepEqual(calls.select, [FALLBACKS[1]])
})

test('pending user input is merged into the same step instead of an extra turn', async () => {
  const h = createHarness()
  const { agent, calls } = createAgent()
  agent.inbox.nextTurn.push(createUserMessage({ content: [], source: { kind: 'user' } }))
  fail(h, agent, 'SERVER')
  await flush()
  assert.equal(calls.followup.length, 0)
  assert.equal(calls.send.length, 1)
  assert.equal(calls.send[0].target, 'next-step')
  assert.equal(calls.send[0].wakeup, true)
})

test('no switch happens when the agent was re-woken by other input before resume', async () => {
  const h = createHarness()
  const { agent, calls } = createAgent()
  agent.whenIdle = () => Promise.resolve().then(() => { agent.status = 'running' })
  fail(h, agent, 'SERVER')
  await flush()
  assert.equal(calls.select.length, 0)
  assert.equal(calls.followup.length, 0)
})

test('dispose cancels a pending resume', async () => {
  const h = createHarness()
  const { agent, calls } = createAgent()
  let release
  agent.whenIdle = () => new Promise((resolve) => { release = resolve })
  fail(h, agent, 'SERVER')
  h.dispose()
  release()
  await flush()
  assert.equal(calls.select.length, 0)
  assert.equal(calls.followup.length, 0)
})

test('volatile config fields are re-read on every use', async () => {
  let fallbacks = [{ provider: 'qianfan', model: 'deepseek-v4.1-flash-1017' }]
  const h = createHarness({
    fallbacks: { get: () => fallbacks },
    triggerCodes: { get: () => ['*'] },
    ignoreCodes: { get: () => ['ABORTED'] },
    resetOnSuccess: { get: () => true },
    includeSubagents: { get: () => false },
  }, null, { raw: true })
  const { agent, calls } = createAgent()
  fail(h, agent, 'SERVER')
  await flush()
  assert.deepEqual(calls.select.at(-1), { provider: 'qianfan', model: 'deepseek-v4.1-flash-1017' })

  // 设置页改了列表：下一次失败立刻用新列表，无需重启插件
  fallbacks = [{ provider: 'qianfan02', model: 'deepseek-v4.1-flash-1017' }]
  h.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  fail(h, agent, 'SERVER')
  await flush()
  assert.deepEqual(calls.select.at(-1), { provider: 'qianfan02', model: 'deepseek-v4.1-flash-1017' })
})
