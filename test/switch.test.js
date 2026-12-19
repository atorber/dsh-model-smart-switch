import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import {
  apply,
  Config,
  MAX_FLAGS_BODY,
  MODELS_PATH,
  PLUGIN_ID,
  RATE_LIMIT_CODES,
  SESSION_FLAGS_PATH_ROUTE,
  SPEED_FRESH_MS,
  USAGE_PATH,
  cooldownFor,
  effectiveTriggerCodes,
  isRateLimitCode,
  isSameOriginRequest,
  isTpmRateLimit,
  rankCandidates,
  retryAfterOf,
} from '../index.js'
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
  const routes = []
  const prepends = []
  const ctx = {
    logger: {
      info: (message) => log.push(['info', message]),
      warn: (message) => log.push(['warn', message]),
    },
    on(type, handler, options) {
      if (options === true || options?.prepend === true) prepends.push(type)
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
      if (name === 'webServer') return { register: (route) => { routes.push(route) } }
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
    routes,
    prepends,
    emit(type, ...args) {
      const set = listeners.get(type)
      assert.ok(set, `no listener for ${type}`)
      for (const handler of set) handler(...args)
    },
    /** 逐个调用监听器并返回它们的返回值（瀑布流监听器测试用；返回值会被等待）。 */
    invoke(type, ...args) {
      const set = listeners.get(type)
      assert.ok(set, `no listener for ${type}`)
      return Promise.all([...set].map((handler) => handler(...args)))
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

/** 带提供方 Retry-After 的限流错误（普通对象，failureOf 按结构识别）。 */
function rateLimited(retryAfterMs) {
  return { failure: { message: 'rate limited', code: 'RATE_LIMIT', providerRetryAfterMs: retryAfterMs } }
}

/** 提供方的每分钟 token 限流：原生错误码在失败文案里，归一后的失败码是 RATE_LIMIT。 */
function tpmFailure(extra = {}) {
  return {
    message: '429: {"code":"tpm_rate_limit_exceeded","message":"Rate limit reached for TPM","type":"rate_limit_exceeded"}',
    code: 'RATE_LIMIT',
    status: 429,
    ...extra,
  }
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

const failWith = (h, agent, error) => h.emit('agent/error', { agent, turn: 1, step: 1, error })
const fail = (h, agent, code) => failWith(h, agent, llmFailure(code))

/** 用假的 request/response 调一次注册路由，返回 { status, body, destroyed }。 */
async function callRoute(route, { method = 'GET', headers = {}, body } = {}) {
  const request = new EventEmitter()
  request.method = method
  request.url = route.path
  request.headers = headers
  let destroyed = false
  request.destroy = () => { destroyed = true }
  const result = { status: 0, body: '', destroyed: false, headers: {} }
  const response = {
    statusCode: 0,
    setHeader: (name, value) => { result.headers[name] = value },
    end: (chunk, callback) => {
      result.status = response.statusCode
      result.body = typeof chunk === 'string' ? chunk : ''
      if (typeof callback === 'function') callback()
      else if (typeof chunk === 'function') chunk()
    },
  }
  const finished = route.handler(request, response)
  if (body !== undefined) {
    for (const chunk of body) request.emit('data', chunk)
    request.emit('end')
  }
  await finished
  await flush()
  result.destroyed = destroyed
  return result
}

const routeOfPath = (h, path) => h.routes.find((route) => route.path === path)
const readFlags = async (h) => JSON.parse((await callRoute(routeOfPath(h, SESSION_FLAGS_PATH_ROUTE))).body)

test('switches to the first fallback after a failed turn and resumes', async () => {
  const h = createHarness()
  const { agent, calls } = createAgent()
  fail(h, agent, 'RATE_LIMIT')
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
  assert.equal(message.source.failureCode, 'RATE_LIMIT')
  assert.ok(message.source.pick.includes('fresh-provider'))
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

test('strategy=order follows the list strictly; the default smart strategy skips a provider that already failed', async () => {
  // 同一份列表：qianfan 的两个模型排在 qianfan02 之前。第一次失败时两者都选第一个；
  // 第一个（qianfan）也失败后，智能选择会换到没失败过的 qianfan02，按顺序则仍走列表里的下一项。
  const fallbacks = [
    { provider: 'qianfan', model: 'glm-5.4' },
    { provider: 'qianfan', model: 'deepseek-v4.1-flash-1017' },
    { provider: 'qianfan02', model: 'deepseek-v4.1-flash-1017' },
  ]
  const ordered = createHarness({ strategy: 'order', fallbacks })
  const orderedAgent = createAgent()
  fail(ordered, orderedAgent.agent, 'SERVER')
  await flush()
  assert.deepEqual(orderedAgent.calls.select.at(-1), fallbacks[0])
  fail(ordered, orderedAgent.agent, 'SERVER')
  await flush()
  assert.deepEqual(orderedAgent.calls.select.at(-1), fallbacks[1], 'order ignores provider health')
  assert.ok(orderedAgent.calls.followup.at(-1).source.pick.includes('order'))
  assert.ok(ordered.log.some(([, message]) => message.includes('依据：配置顺序')))
  ordered.dispose()

  const smart = createHarness({ fallbacks })
  const smartAgent = createAgent()
  fail(smart, smartAgent.agent, 'SERVER')
  await flush()
  assert.deepEqual(smartAgent.calls.select.at(-1), fallbacks[0])
  fail(smart, smartAgent.agent, 'SERVER')
  await flush()
  assert.deepEqual(smartAgent.calls.select.at(-1), fallbacks[2], 'smart prefers a provider that has not failed')
  smart.dispose()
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
  // 当前路由是最后一个备选（qianfan/glm-5.4）。新的用户请求清空“本链已失败的提供方”，
  // 重新选路时提供方仍健康的 qianfan02 排在同提供方的 qianfan/deepseek 之前
  assert.deepEqual(calls.select.at(-1), FALLBACKS[1])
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

test('an exhausted chain does not switch back to the primary model', async () => {
  const h = createHarness()
  const { agent, calls } = createAgent()
  fail(h, agent, 'SERVER')
  await flush()
  // 备选只产出了部分内容就又失败了：之前的“成功”不算数
  h.emit('session/event', agent.session, { type: 'assistant/message', data: {} })
  for (let i = 0; i < 3; i += 1) {
    fail(h, agent, 'SERVER')
    await flush()
  }
  assert.equal(calls.select.length, 3)
  h.emit('agent/status', { agent, status: 'idle' })
  assert.equal(calls.select.length, 3, 'nothing succeeded after the last failure')
  assert.deepEqual(calls.select.at(-1), FALLBACKS[2])
})

test('ignoreCodes beat triggerCodes and non-LLM errors are skipped', () => {
  const h = createHarness({ mode: 'all', ignoreCodes: ['RATE_LIMIT'] })
  const { agent, calls } = createAgent()
  h.emit('agent/error', { agent, turn: 1, step: 1, error: new TypeError('boom') })
  fail(h, agent, 'RATE_LIMIT')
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

test('HTTP_5* matches server errors but not 4xx', async () => {
  const h = createHarness({ triggerCodes: ['HTTP_5*'] })
  const { agent, calls } = createAgent()
  fail(h, agent, 'HTTP_404')
  await flush()
  assert.equal(calls.select.length, 0)
  fail(h, agent, 'HTTP_502')
  await flush()
  assert.equal(calls.select.length, 1)
})

test('the default preset only triggers on rate-limit/availability failures; mode=all triggers on any code', async () => {
  const h = createHarness()
  const { agent, calls } = createAgent()
  fail(h, agent, 'AUTH')
  await flush()
  assert.equal(calls.select.length, 0, 'credential failures do not trigger a switch by default')
  fail(h, agent, 'HTTP_503')
  await flush()
  assert.equal(calls.select.length, 1)

  const h2 = createHarness({ mode: 'all' })
  const second = createAgent()
  fail(h2, second.agent, 'AUTH')
  await flush()
  assert.equal(second.calls.select.length, 1)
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
  fail(h, agent, 'RATE_LIMIT')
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

test('the selection strategy is re-read on every switch', async () => {
  let strategy = 'order'
  const fallbacks = [
    { provider: 'qianfan', model: 'glm-5.4' },
    { provider: 'qianfan', model: 'deepseek-v4.1-flash-1017' },
    { provider: 'qianfan02', model: 'deepseek-v4.1-flash-1017' },
  ]
  const h = createHarness({
    fallbacks: { get: () => fallbacks },
    triggerCodes: { get: () => ['*'] },
    ignoreCodes: { get: () => ['ABORTED'] },
    strategy: { get: () => strategy },
    resetOnSuccess: { get: () => true },
    includeSubagents: { get: () => false },
  }, null, { raw: true })
  const { agent, calls } = createAgent()
  fail(h, agent, 'SERVER')
  await flush()
  fail(h, agent, 'SERVER')
  await flush()
  assert.deepEqual(calls.select.at(-1), fallbacks[1], 'order takes the next list entry')

  // 设置页切到智能选择：下一次失败立刻按打分挑提供方，无需重启插件
  strategy = 'smart'
  h.emit('session/event', agent.session, {
    type: 'user/message',
    data: { id: 'u1', role: 'user', content: [], source: { kind: 'user' } },
  })
  fail(h, agent, 'SERVER')
  await flush()
  assert.deepEqual(calls.select.at(-1), fallbacks[2])
})

test('a short Retry-After waits and retries the same model before switching', async () => {
  const h = createHarness()
  const { agent, calls } = createAgent()
  failWith(h, agent, rateLimited(5))
  await sleep(40)
  assert.equal(calls.select.length, 0, 'stays on the same model')
  assert.equal(calls.followup.length, 1)
  assert.equal(calls.followup[0].source.to, 'tc/deepseek-v4.1-flash-1017')
  assert.ok(h.log.some(([level, message]) => level === 'info' && message.includes('先原地等待')))
  // 同一条件再次限流：不再原地等待，改为切换
  failWith(h, agent, rateLimited(5))
  await flush()
  assert.equal(calls.select.length, 1)
  assert.deepEqual(calls.select.at(-1), FALLBACKS[0])
})

test('waiting is skipped when disabled or when the provider asks for a long wait', async () => {
  const disabled = createHarness({ maxWaitRetries: 0 })
  const first = createAgent()
  failWith(disabled, first.agent, rateLimited(5))
  await flush()
  assert.equal(first.calls.select.length, 1)

  const long = createHarness()
  const second = createAgent()
  failWith(long, second.agent, rateLimited(60_000))
  await flush()
  assert.equal(second.calls.select.length, 1)
})

test('a TPM rate limit skips the built-in retry and switches immediately', async () => {
  const h = createHarness()
  assert.ok(h.prepends.includes('agent/request-error'), 'the veto listener runs before the built-in retry')
  const { agent, calls } = createAgent()
  let delegated = 0
  const [action] = await h.invoke('agent/request-error', { agent, turn: 1, step: 1, provider: 'tc', failure: tpmFailure() }, async () => {
    delegated += 1
    return { kind: 'retry' }
  })
  assert.equal(action, undefined, 'nothing is returned, so the loop closes the step instead of retrying')
  assert.equal(delegated, 0, 'the built-in same-model retry never runs')
  assert.ok(h.log.some(([, message]) => message.includes('跳过内置的同模型重试')))

  // 提供方只要求等 5ms 也不原地等待，直接切到备选
  failWith(h, agent, { failure: tpmFailure({ providerRetryAfterMs: 5 }) })
  await flush()
  assert.deepEqual(calls.select, [FALLBACKS[0]])
  assert.equal(calls.followup.length, 1)
})

test('other failures are handed to the built-in retry unchanged', async () => {
  const h = createHarness()
  const { agent, calls } = createAgent()
  const retry = async () => ({ kind: 'retry' })
  // 普通限流（非 TPM）
  assert.deepEqual(
    await h.invoke('agent/request-error', { agent, provider: 'tc', failure: { message: 'rate limit exceeded (RPM)', code: 'RATE_LIMIT' } }, retry),
    [{ kind: 'retry' }],
  )
  // 非限流失败
  assert.deepEqual(
    await h.invoke('agent/request-error', { agent, provider: 'tc', failure: { message: 'boom', code: 'SERVER' } }, retry),
    [{ kind: 'retry' }],
  )
  // 短暂限流的原地等待照常生效
  failWith(h, agent, rateLimited(5))
  await sleep(40)
  assert.equal(calls.select.length, 0, 'stays on the same model')
  assert.equal(calls.followup.length, 1)
})

test('skipRetryOnTpm=false keeps the built-in retry for TPM limits', async () => {
  const h = createHarness({ skipRetryOnTpm: false })
  const { agent, calls } = createAgent()
  assert.deepEqual(
    await h.invoke('agent/request-error', { agent, provider: 'tc', failure: tpmFailure({ providerRetryAfterMs: 5 }) }, async () => ({ kind: 'retry' })),
    [{ kind: 'retry' }],
  )
  failWith(h, agent, { failure: tpmFailure({ providerRetryAfterMs: 5 }) })
  await sleep(40)
  assert.equal(calls.select.length, 0, 'the same-model wait still happens when the feature is off')
  assert.equal(calls.followup.length, 1)
})

test('the TPM veto is withheld when the plugin cannot leave the failed provider', async () => {
  const retry = async () => ({ kind: 'retry' })
  const run = (h, agent, failure = tpmFailure()) => h.invoke('agent/request-error', { agent, provider: 'tc', failure }, retry)
  // 备选里只有同一提供方的模型：留在原模型等内置重试更划算
  const same = createHarness({ fallbacks: [{ provider: 'tc', model: 'other' }] })
  assert.deepEqual(await run(same, createAgent().agent), [{ kind: 'retry' }])
  // 没有备选
  assert.deepEqual(await run(createHarness({ fallbacks: [] }), createAgent().agent), [{ kind: 'retry' }])
  // 失败码被忽略
  assert.deepEqual(await run(createHarness({ ignoreCodes: ['RATE_LIMIT'] }), createAgent().agent), [{ kind: 'retry' }])
  // 子代理默认不切换
  assert.deepEqual(await run(createHarness(), createAgent({ origin: 'subagent' }).agent), [{ kind: 'retry' }])

  // 备选全部试过
  const exhausted = createHarness()
  const { agent, calls } = createAgent()
  for (let i = 0; i < 4; i += 1) {
    fail(exhausted, agent, 'SERVER')
    await flush()
  }
  assert.equal(calls.select.length, 3)
  assert.deepEqual(await run(exhausted, agent), [{ kind: 'retry' }])
})

test('a rate-limited primary provider is not switched back to until its cooldown expires', async () => {
  const h = createHarness({ cooldownMs: 20 })
  const { agent, calls } = createAgent()
  fail(h, agent, 'RATE_LIMIT')
  await flush()
  assert.equal(calls.select.length, 1)
  h.emit('session/event', agent.session, { type: 'assistant/message', data: {} })
  h.emit('agent/status', { agent, status: 'idle' })
  assert.equal(calls.select.length, 1, 'primary provider is cooling down, stay on the fallback')
  await sleep(40)
  h.emit('agent/status', { agent, status: 'idle' })
  assert.deepEqual(calls.select.at(-1), PRIMARY)
})

test('quota failures cool the provider for quotaCooldownMs', async () => {
  const h = createHarness({ cooldownMs: 0, quotaCooldownMs: 20 })
  const { agent, calls } = createAgent()
  fail(h, agent, 'QUOTA')
  await flush()
  assert.equal(calls.select.length, 1)
  h.emit('session/event', agent.session, { type: 'assistant/message', data: {} })
  h.emit('agent/status', { agent, status: 'idle' })
  assert.equal(calls.select.length, 1)
  await sleep(40)
  h.emit('agent/status', { agent, status: 'idle' })
  assert.deepEqual(calls.select.at(-1), PRIMARY)
})

test('a manual model change during the cooldown hold is respected', async () => {
  const h = createHarness({ cooldownMs: 60_000 })
  const { agent, calls } = createAgent()
  fail(h, agent, 'RATE_LIMIT')
  await flush()
  h.emit('session/event', agent.session, { type: 'assistant/message', data: {} })
  h.emit('agent/status', { agent, status: 'idle' })
  assert.equal(calls.select.length, 1)
  agent.model.select({ provider: 'other', model: 'manual' })
  h.emit('agent/status', { agent, status: 'idle' })
  assert.deepEqual(calls.select.at(-1), { provider: 'other', model: 'manual' })
})

test('a cooling provider is skipped in favour of a different provider', async () => {
  const h = createHarness({
    fallbacks: [
      { provider: 'qianfan', model: 'a' },
      { provider: 'qianfan', model: 'b' },
      { provider: 'qianfan02', model: 'c' },
    ],
  })
  const { agent, calls } = createAgent()
  fail(h, agent, 'RATE_LIMIT')
  await flush()
  assert.deepEqual(calls.select.at(-1), { provider: 'qianfan', model: 'a' })
  fail(h, agent, 'RATE_LIMIT')
  await flush()
  assert.deepEqual(calls.select.at(-1), { provider: 'qianfan02', model: 'c' })
})

test('a fallback that cannot be selected is skipped and the next one is used', async () => {
  const h = createHarness()
  const { agent, calls } = createAgent()
  const original = agent.model.select
  let first = true
  agent.model.select = (selection) => {
    if (first) {
      first = false
      throw new Error('model unavailable')
    }
    original(selection)
  }
  fail(h, agent, 'SERVER')
  await flush()
  assert.deepEqual(calls.select, [FALLBACKS[1]])
  assert.equal(calls.followup.length, 1)
  assert.equal(calls.followup[0].source.to, 'qianfan02/deepseek-v4.1-flash-1017')
  assert.ok(h.log.some(([level, message]) => level === 'warn' && message.includes('顺延到下一个备选')))
})

test('an unreadable inbox does not strand the agent on the failed model', async () => {
  const h = createHarness()
  const { agent, calls } = createAgent()
  Object.defineProperty(agent, 'inbox', { get() { throw new Error('inbox gone') } })
  fail(h, agent, 'SERVER')
  await flush()
  assert.equal(calls.select.length, 1)
  assert.equal(calls.followup.length, 1)
  assert.ok(h.log.some(([level, message]) => level === 'warn' && message.includes('排队输入失败')))
})

test('always-mode llm retry is warned about once per session', async () => {
  const h = createHarness()
  const { agent } = createAgent()
  h.emit('session/event', agent.session, { type: 'llm/retry', data: { mode: 'always', provider: 'tc' } })
  h.emit('session/event', agent.session, { type: 'llm/retry', data: { mode: 'always', provider: 'tc' } })
  h.emit('session/event', agent.session, { type: 'llm/retry', data: { mode: 'normal', provider: 'tc' } })
  const warnings = h.log.filter(([level, message]) => level === 'warn' && message.includes('始终重试'))
  assert.equal(warnings.length, 1)
})

test('rankCandidates prefers fresh providers, then measured speed, then lower TPM, then config order', () => {
  const candidates = [
    { fallback: { provider: 'a', model: 'm1' }, index: 0 },
    { fallback: { provider: 'b', model: 'm1' }, index: 1 },
    { fallback: { provider: 'b', model: 'm2' }, index: 2 },
  ]
  const now = 10_000
  const speed = new Map([
    ['a/m1', { ts: now - 1000, generated: 100, genMs: 1000 }],
    ['b/m1', { ts: now - 1000, generated: 300, genMs: 1000 }],
    ['b/m2', { ts: now - 1000, generated: 200, genMs: 1000 }],
  ])
  let ranked = rankCandidates(candidates, { now, speed })
  assert.deepEqual(ranked.map((entry) => entry.key), ['b/m1', 'b/m2', 'a/m1'])
  assert.ok(ranked[0].reasons.includes('speed:300.0t/s'))

  // 本链内失败过的提供方即使更快也排在没失败过的之后
  ranked = rankCandidates(candidates, { now, speed, failedProviders: new Set(['b']), currentProvider: 'b' })
  assert.equal(ranked[0].key, 'a/m1')

  // 过期的速度读数不参与打分
  const stale = new Map([['b/m1', { ts: now - SPEED_FRESH_MS - 1, generated: 300, genMs: 1000 }]])
  ranked = rankCandidates(candidates, { now, speed: stale })
  assert.equal(ranked[0].key, 'a/m1')

  // 繁忙的路由被扣分
  ranked = rankCandidates(candidates, { now, recentTokens: new Map([['a/m1', 150_000]]) })
  assert.equal(ranked[0].key, 'b/m1')
})

test('rankCandidates puts cooling providers last and prefers the earliest expiry when all are cooling', () => {
  const candidates = [
    { fallback: { provider: 'a', model: 'm' }, index: 0 },
    { fallback: { provider: 'b', model: 'm' }, index: 1 },
  ]
  const now = 1_000
  const ranked = rankCandidates(candidates, { now, cooldowns: new Map([['a', { until: now + 30_000 }]]) })
  assert.equal(ranked.length, 1, 'cooling candidates are dropped while a ready one exists')
  assert.equal(ranked[0].fallback.provider, 'b')

  const all = rankCandidates(candidates, {
    now,
    cooldowns: new Map([['a', { until: now + 30_000 }], ['b', { until: now + 5_000 }]]),
  })
  assert.deepEqual(all.map((entry) => entry.fallback.provider), ['b', 'a'])
  assert.ok(all[0].cooling)
})

test('rankCandidates with strategy=order ignores health, speed and TPM but still honours cooldowns', () => {
  const candidates = [
    { fallback: { provider: 'a', model: 'm1' }, index: 0 },
    { fallback: { provider: 'b', model: 'm1' }, index: 1 },
    { fallback: { provider: 'b', model: 'm2' }, index: 2 },
  ]
  const now = 10_000
  const speed = new Map([
    ['a/m1', { ts: now - 1000, generated: 100, genMs: 1000 }],
    ['b/m1', { ts: now - 1000, generated: 300, genMs: 1000 }],
    ['b/m2', { ts: now - 1000, generated: 200, genMs: 1000 }],
  ])
  const ranked = rankCandidates(candidates, {
    strategy: 'order',
    now,
    speed,
    failedProviders: new Set(['a']),
    currentProvider: 'a',
    recentTokens: new Map([['a/m1', 150_000]]),
  })
  assert.deepEqual(ranked.map((entry) => entry.key), ['a/m1', 'b/m1', 'b/m2'])
  assert.deepEqual(ranked[0].reasons, ['order'])

  // 冷却与策略无关：有未冷却候选时丢弃冷却中的
  const cooling = rankCandidates(candidates, {
    strategy: 'order',
    now,
    cooldowns: new Map([['a', { until: now + 30_000 }]]),
  })
  assert.deepEqual(cooling.map((entry) => entry.key), ['b/m1', 'b/m2'])

  // 全部冷却时取最早到期的
  const all = rankCandidates(candidates, {
    strategy: 'order',
    now,
    cooldowns: new Map([['a', { until: now + 30_000 }], ['b', { until: now + 5_000 }]]),
  })
  assert.deepEqual(all.map((entry) => entry.fallback.provider), ['b', 'b', 'a'])
  assert.ok(all[0].cooling)
  assert.deepEqual(all[0].reasons, ['order', 'cooldown:5s'])
})

test('cooldownFor, effectiveTriggerCodes and the rate-limit helpers', () => {
  assert.equal(cooldownFor({ code: 'RATE_LIMIT' }, { cooldownMs: 60_000 }), 60_000)
  assert.equal(cooldownFor({ code: 'RATE_LIMIT', providerRetryAfterMs: 120_000 }, { cooldownMs: 60_000 }), 120_000)
  assert.equal(cooldownFor({ code: 'HTTP_429' }, { cooldownMs: 60_000 }), 60_000)
  assert.equal(cooldownFor({ code: 'QUOTA' }, { cooldownMs: 60_000, quotaCooldownMs: 900_000 }), 900_000)
  assert.equal(cooldownFor({ code: 'ACCOUNT_QUOTA' }, { quotaCooldownMs: 900_000 }), 900_000)
  assert.equal(cooldownFor({ code: 'SERVER' }, { cooldownMs: 60_000 }), 0)
  assert.equal(cooldownFor(undefined, { cooldownMs: 60_000 }), 0)

  assert.deepEqual(effectiveTriggerCodes(undefined, undefined), [...RATE_LIMIT_CODES])
  assert.deepEqual(effectiveTriggerCodes([], 'all'), ['*'])
  assert.deepEqual(effectiveTriggerCodes(['*'], 'all'), ['*'])
  assert.deepEqual(effectiveTriggerCodes(['*'], 'rate-limit'), [...RATE_LIMIT_CODES])
  assert.deepEqual(effectiveTriggerCodes(['HTTP_*'], 'rate-limit'), ['HTTP_*'])
  assert.deepEqual(effectiveTriggerCodes(['AUTH', ''], 'all'), ['AUTH'])

  assert.ok(isRateLimitCode('RATE_LIMIT') && isRateLimitCode('HTTP_429') && !isRateLimitCode('SERVER'))
  assert.equal(retryAfterOf({ providerRetryAfterMs: 5 }), 5)
  assert.equal(retryAfterOf({ providerRetryAfterMs: -1 }), 0)
  assert.equal(retryAfterOf(undefined), 0)
})

test('isTpmRateLimit recognises the provider TPM limit by raw code or wording', () => {
  assert.ok(isTpmRateLimit({ code: 'RATE_LIMIT', message: tpmFailure().message }))
  assert.ok(isTpmRateLimit({ code: 'tpm_rate_limit_exceeded', message: '' }))
  assert.ok(isTpmRateLimit({ code: 'RATE_LIMIT', message: 'Rate limit reached for TPM' }))
  assert.ok(isTpmRateLimit({ code: 'RATE_LIMIT', message: 'TPM limit exceeded, please retry after 20s' }))
  assert.ok(isTpmRateLimit({ code: 'RATE_LIMIT', message: 'Rate limit for tokens per minute reached' }))
  assert.equal(isTpmRateLimit({ code: 'RATE_LIMIT', message: 'Rate limit reached for RPM' }), false)
  assert.equal(isTpmRateLimit({ code: 'RATE_LIMIT', message: 'Too many requests' }), false)
  assert.equal(isTpmRateLimit({ code: 'QUOTA', message: 'insufficient balance' }), false)
  assert.equal(isTpmRateLimit({}), false)
  assert.equal(isTpmRateLimit(undefined), false)
})

test('isSameOriginRequest only lets same-origin browser requests through', () => {
  assert.equal(isSameOriginRequest(undefined), true)
  assert.equal(isSameOriginRequest({}), true)
  assert.equal(isSameOriginRequest({ 'sec-fetch-site': 'same-origin' }), true)
  assert.equal(isSameOriginRequest({ 'sec-fetch-site': 'none' }), true)
  assert.equal(isSameOriginRequest({ 'sec-fetch-site': 'cross-site' }), false)
  assert.equal(isSameOriginRequest({ 'sec-fetch-site': 'same-site' }), false)
  assert.equal(isSameOriginRequest({ origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080' }), true)
  assert.equal(isSameOriginRequest({ origin: 'http://evil.example', host: '127.0.0.1:3080' }), false)
  assert.equal(isSameOriginRequest({ origin: 'not a url' }), false)
})

test('the anonymous routes refuse cross-site requests', async () => {
  const h = createHarness()
  for (const path of [USAGE_PATH, MODELS_PATH, SESSION_FLAGS_PATH_ROUTE]) {
    const refused = await callRoute(routeOfPath(h, path), { headers: { 'sec-fetch-site': 'cross-site' } })
    assert.equal(refused.status, 403, path)
    assert.equal(JSON.parse(refused.body).error, 'cross-site request refused')
  }
  const stats = await callRoute(routeOfPath(h, USAGE_PATH), { headers: { 'sec-fetch-site': 'same-origin' } })
  assert.equal(stats.status, 200)
})

test('session flags POST requires a same-origin JSON request', async () => {
  const h = createHarness()
  const route = routeOfPath(h, SESSION_FLAGS_PATH_ROUTE)
  // 会话开关的初始值来自真实 DSH_HOME，这里只断言“被拒绝的请求什么都没写”
  const before = await readFlags(h)

  const crossSite = await callRoute(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: [JSON.stringify({ sessionId: 's1', off: true })],
  })
  assert.equal(crossSite.status, 403)

  const foreignOrigin = await callRoute(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.example', host: '127.0.0.1:3080' },
    body: [JSON.stringify({ sessionId: 's1', off: true })],
  })
  assert.equal(foreignOrigin.status, 403)

  const wrongType = await callRoute(route, {
    method: 'POST',
    headers: { 'content-type': 'text/plain', 'sec-fetch-site': 'same-origin' },
    body: [JSON.stringify({ sessionId: 's1', off: true })],
  })
  assert.equal(wrongType.status, 415)

  const invalid = await callRoute(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8', 'sec-fetch-site': 'same-origin' },
    body: ['{}'],
  })
  assert.equal(invalid.status, 400)
  assert.deepEqual(await readFlags(h), before, 'nothing was written')
})

test('session flags POST rejects an oversized body and closes the request', async () => {
  const h = createHarness()
  const before = await readFlags(h)
  const result = await callRoute(routeOfPath(h, SESSION_FLAGS_PATH_ROUTE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: ['x'.repeat(MAX_FLAGS_BODY + 1)],
  })
  assert.equal(result.status, 413)
  assert.equal(result.destroyed, true)
  assert.deepEqual(await readFlags(h), before)
})
