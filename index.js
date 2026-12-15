/**
 * 模型智能切换（dsh-model-smart-switch）
 *
 * 当前选中的模型请求失败时，按配置顺序自动切换到备选模型（可配置多个）并继续生成。
 *
 * 机制（全部基于 DSH 公开扩展点，不修改内核）：
 * 1. 监听 `agent/error`（一个 turn 以失败结束）并识别 LLM 失败码；
 * 2. 从 `fallbacks` 中选出下一个尚未尝试的备选路由，调用 `agent.model.select()`
 *    记录切换（持久化为 `model/selection`，下一步生效；DSH 会自动插入“模型已切换”提示）；
 * 3. 等 agent 空闲后，投递一条空内容、`source.kind === 'retry'` 的消息唤醒 agent，
 *    让下一个 turn 用备选模型继续——与内置“继续生成”走同一条路径。
 *
 * 内置 `llm-retry` 负责同一模型的重试（限流/超时/服务端错误等会先重试若干次），
 * 本插件只在其放弃之后接管，因此两者天然互补。
 */
import { randomUUID } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 构造与 DSH 消息结构一致的不可变用户消息：
 * 新 UUID 作为 id、role 为 user，并深度冻结克隆结果。
 * 本地实现，避免插件静态导入 @deepseek-ai/dsh-llm 而被迫声明 DSH 版本要求。
 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const key of Reflect.ownKeys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

function createUserMessage(input) {
  return deepFreeze(structuredClone({ ...input, role: 'user', id: randomUUID() }))
}

export const name = 'model-smart-switch'

/** 写入 retry 消息 source 的插件标识，便于日志与排查。 */
export const PLUGIN_ID = 'dsh-model-smart-switch'

/** 调用量统计的窗口（毫秒）、样本保留时长与柱状图数量。 */
export const USAGE_WINDOW_MS = 60_000
export const USAGE_RETENTION_MS = 10 * 60_000
export const USAGE_BUCKETS = 12
/** 浏览器端轮询调用量数据的路径（由本插件注册的匿名只读路由提供）。 */
export const USAGE_PATH = '/plugins/dsh-model-smart-switch/stats'
/** 浏览器端读取可选模型目录（提供方 → 模型 → 推理强度）的路径。 */
export const MODELS_PATH = '/plugins/dsh-model-smart-switch/models'
/** 浏览器端读/写会话级开关的路径。 */
export const SESSION_FLAGS_PATH_ROUTE = '/plugins/dsh-model-smart-switch/session-flags'
/** 模型目录缓存时长；目录变化会通过 llm/models-updated 主动失效，这里只是兜底。 */
export const MODELS_TTL_MS = 30_000

/** 会话级开关状态文件的存放位置（DSH_HOME 下的插件数据目录）。 */
export const SESSION_FLAGS_DIR = join(
  process.env.DSH_HOME ?? join(process.env.HOME ?? '', '.dsh'),
  'model-smart-switch',
)
/** 会话级开关状态文件本身。 */
export const SESSION_FLAGS_PATH = join(SESSION_FLAGS_DIR, 'session-flags.json')

/**
 * 读写会话级开关状态（离线对话列表持久化在 DSH_HOME 下，与插件配置解耦）。
 * 读取失败（首次运行、文件损坏）按全量开启处理；写入失败只打日志不影响主流程。
 */
export function readSessionFlags() {
  try {
    const raw = JSON.parse(readFileSync(SESSION_FLAGS_PATH, 'utf8'))
    if (raw !== null && typeof raw === 'object' && typeof raw.off === 'object') {
      const off = new Set()
      for (const [key, value] of Object.entries(raw.off)) {
        if (typeof key === 'string' && value === true) off.add(key)
      }
      return off
    }
  } catch { /* 无文件或文件损坏：按全量开启处理 */ }
  return new Set()
}

/** 把会话级开关状态写回磁盘（目录不存在则创建）。 */
export function writeSessionFlags(off) {
  try {
    mkdirSync(SESSION_FLAGS_DIR, { recursive: true })
    const record = {}
    for (const id of off) record[id] = true
    writeFileSync(SESSION_FLAGS_PATH, `${JSON.stringify({ off: record }, null, 2)}\n`, 'utf8')
  } catch (error) {
    console.warn(`[模型智能切换] 写入会话开关状态失败：${String(error)}`)
  }
}

/** 默认不触发切换的失败码：用户取消、内容策略拒绝、内部调用状态错误等。 */
export const DEFAULT_IGNORE_CODES = Object.freeze([
  'ABORTED',
  'CONTENT_REFUSED',
  'INVALID_PREPARED_CALL',
  'REGISTRATION_DISPOSED',
  'CLIENT_UPGRADE_REQUIRED',
])

const fallbackSchema = z.object({
  provider: z.string().required().description('备选模型的提供方 ID，例如 qianfan'),
  model: z.string().required().description('备选模型 ID，例如 deepseek-v4.1-flash-1017'),
  reasoningEffort: z.string().description('可选：该备选模型使用的推理强度，留空则用适配器默认值'),
})

export const Config = z.object({
  fallbacks: z.array(fallbackSchema)
    .description('备选模型列表，按顺序依次尝试；可配置多个')
    .volatile()
    .default([]),
  triggerCodes: z.array(z.string())
    .description('触发切换的失败码；* 表示全部失败码，HTTP_* 表示所有 HTTP 状态码')
    .default(['*']),
  ignoreCodes: z.array(z.string())
    .description('永不触发切换的失败码（优先级高于 triggerCodes）')
    .default([...DEFAULT_IGNORE_CODES]),
  resetOnSuccess: z.boolean()
    .description('备选模型成功回复后，是否在 agent 空闲时切回原来的模型')
    .volatile()
    .default(true),
  includeSubagents: z.boolean()
    .description('是否对子代理（subagent）也启用自动切换')
    .volatile()
    .default(false),
})

/** 列表匹配：精确匹配、通配 * 或 HTTP_* 前缀。 */
function codeMatches(list, code) {
  return list.includes('*') || list.includes(code)
    || (list.includes('HTTP_*') && typeof code === 'string' && code.startsWith('HTTP_'))
}

function shouldSwitch(codes, code) {
  if (typeof code !== 'string' || code.length === 0) return false
  if (codeMatches(codes.ignoreCodes, code)) return false
  return codeMatches(codes.triggerCodes, code)
}

/** 从 turn 级错误中按结构提取 LLM 失败信息；非 LLM 错误返回 undefined。 */
function failureOf(error) {
  if (error !== null && typeof error === 'object') {
    const failure = error.failure
    if (failure !== null && typeof failure === 'object' && typeof failure.code === 'string') return failure
    // 跨模块实例兜底：按名称与 code 识别 LlmError
    if (error.name === 'LlmError' && typeof error.code === 'string') {
      return { message: String(error.message), code: error.code }
    }
  }
  return undefined
}

function routeOf(selection) {
  return `${selection.provider}/${selection.model}`
}

function sameRoute(left, right) {
  return left !== undefined && right !== undefined
    && left.provider === right.provider && left.model === right.model
}

function toSelection(fallback) {
  const effort = typeof fallback.reasoningEffort === 'string' && fallback.reasoningEffort.length > 0
    ? fallback.reasoningEffort
    : undefined
  return effort === undefined
    ? { provider: fallback.provider, model: fallback.model }
    : { provider: fallback.provider, model: fallback.model, reasoningEffort: effort }
}

/**
 * 把一次 usage 折算成样本。两个数字各有用途，口径因此不同：
 *
 * - `tokens`（TPM 口径）= 未命中缓存的输入 + 缓存写入 + 输出。**排除缓存命中**
 *   （cacheRead）：供应商的 TPM 限流按实际处理的 token 计，命中缓存的部分不计入，
 *   把它算进去会让“离限流还有多远”的判断偏保守到失真。
 * - `generated`（速度口径）= 输出。DSH 把 reasoning 定义为 output 的子集
 *   （dsh-token-meter 校验 `reasoningTokens > outputTokens` 即判非法），
 *   所以这里不再叠加 reasoning，否则会重复计数。
 *
 * 生成耗时 `timing.genMs` 由 teeUsage 从首个输出块计到 usage 结算；没观察到输出块时为 0。
 */
export function usageSample(options, usage, now = Date.now(), timing = {}) {
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
  const input = num(usage?.inputTokens)
  const output = num(usage?.outputTokens)
  const cacheRead = num(usage?.cacheReadTokens)
  const cacheWrite = num(usage?.cacheWriteTokens)
  const reasoning = num(usage?.reasoningTokens)
  return {
    ts: now,
    provider: String(options?.provider ?? '?'),
    model: String(options?.model ?? '?'),
    tokens: input + cacheWrite + output,
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    generated: output,
    genMs: num(timing.genMs),
  }
}

/**
 * 统计最近窗口内的调用量、token 量（TPM 口径，不含缓存命中）与按模型分布。
 * 每个模型自带与顶层 series 对齐的逐桶 token 序列，即该模型自己的 TPM 曲线。
 */
export function summarizeUsage(samples, now = Date.now(), windowMs = USAGE_WINDOW_MS, buckets = USAGE_BUCKETS) {
  const since = now - windowMs
  const step = windowMs / buckets
  const series = Array.from({ length: buckets }, (_, index) => ({
    start: since + index * step,
    tokens: 0,
    calls: 0,
  }))
  const totals = { calls: 0, tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const models = new Map()
  for (const sample of samples) {
    if (typeof sample?.ts !== 'number' || sample.ts < since || sample.ts > now) continue
    const tokens = typeof sample.tokens === 'number' ? sample.tokens : 0
    totals.calls += 1
    totals.tokens += tokens
    totals.input += sample.input ?? 0
    totals.output += sample.output ?? 0
    totals.cacheRead += sample.cacheRead ?? 0
    totals.cacheWrite += sample.cacheWrite ?? 0
    const index = Math.min(buckets - 1, Math.max(0, Math.floor((sample.ts - since) / step)))
    series[index].tokens += tokens
    series[index].calls += 1
    const key = `${sample.provider}/${sample.model}`
    const entry = models.get(key) ?? {
      provider: sample.provider,
      model: sample.model,
      calls: 0,
      tokens: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      /** 该模型在每个时间桶内的 token 数（与顶层 series 对齐）。 */
      series: new Array(buckets).fill(0),
    }
    entry.calls += 1
    entry.tokens += tokens
    entry.input += sample.input ?? 0
    entry.output += sample.output ?? 0
    entry.cacheRead += sample.cacheRead ?? 0
    entry.cacheWrite += sample.cacheWrite ?? 0
    entry.series[index] += tokens
    models.set(key, entry)
  }
  return {
    ...totals,
    now,
    windowSeconds: windowMs / 1000,
    bucketSeconds: windowMs / buckets / 1000,
    series,
    models: [...models.values()].sort((left, right) => right.tokens - left.tokens),
  }
}

/** 标志模型开始产出内容的块：生成耗时从这里开始计，不含排队与首字等待。 */
const GENERATING_CHUNKS = new Set(['block-start', 'text-delta', 'reasoning-delta', 'tool-call-delta'])

/** 透传模型流，在 usage 块上记录一次调用及其生成耗时（绝不截断、缓冲或改写流）。 */
export async function* teeUsage(options, stream, record) {
  let firstAt
  let settled = false
  for await (const chunk of stream) {
    if (chunk !== null && typeof chunk === 'object') {
      if (firstAt === undefined && GENERATING_CHUNKS.has(chunk.type)) firstAt = Date.now()
      // 一条流只结算一次：部分适配器在正常与失败两条路径上都会产出 usage 块
      if (!settled && chunk.type === 'usage') {
        settled = true
        record(options, chunk.usage, { genMs: firstAt === undefined ? 0 : Date.now() - firstAt })
      }
    }
    yield chunk
  }
}

/**
 * 记下某个路由最近一次可用的生成速率观测。
 *
 * 这里刻意不做任何跨调用平均：tokens/秒 的用途是“此刻哪个模型更快、要不要切过去”，
 * 平均会被历史调用冻住而失去实时性。只保留最近一次观测，并在 payload 里带上 `ts`
 * 让界面能判断这份读数是否已经过期。没观察到输出块或零生成量的调用不覆盖上一次读数
 * （那是一次没有生成内容的调用，不代表模型变慢）。
 */
export function rememberSpeed(map, sample) {
  if (!(sample?.genMs > 0) || !(sample?.generated > 0)) return map
  const key = `${sample.provider}/${sample.model}`
  const previous = map.get(key)
  if (previous !== undefined && previous.ts > sample.ts) return map
  map.set(key, {
    provider: sample.provider,
    model: sample.model,
    ts: sample.ts,
    generated: sample.generated,
    genMs: sample.genMs,
  })
  return map
}

/**
 * 速度读数折算成对外列表：throughput = 最近一次调用的 生成 token ÷ 生成耗时，
 * 单位 tokens/秒；按观测时间从新到旧排列。
 */
export function summarizeSpeed(map) {
  return [...map.values()].map((entry) => ({
    provider: entry.provider,
    model: entry.model,
    throughput: entry.generated / (entry.genMs / 1000),
    generated: entry.generated,
    genMs: entry.genMs,
    ts: entry.ts,
  })).sort((left, right) => right.ts - left.ts)
}

/**
 * 把 LLM 注册表整理成浏览器端选择备选模型用的目录：提供方 → 模型 → 可选推理强度。
 * 某个提供方读取失败只记进 failures，不影响其它提供方；单个模型的元数据读取失败
 * 时它仍然出现在目录里（只是没有推理强度可选项）。
 */
export async function describeCatalog(llm) {
  if (llm === undefined || llm === null || typeof llm.listProviders !== 'function') {
    return { groups: [], failures: [] }
  }
  const providers = llm.listProviders()
  const results = await Promise.all(providers.map(async (provider) => {
    try {
      const models = await llm.listModels(provider.id)
      const entries = await Promise.all(models.map(async (model) => {
        let reasoning
        try {
          const resolved = await llm.resolveModelInfo(provider.id, model.id)
          if (resolved?.reasoning !== undefined && Array.isArray(resolved.reasoning.efforts)) {
            reasoning = {
              efforts: resolved.reasoning.efforts.map((effort) => ({ id: effort.id, name: effort.name })),
              ...(resolved.reasoning.defaultEffort === undefined
                ? {}
                : { defaultEffort: resolved.reasoning.defaultEffort }),
            }
          }
        } catch {
          // 元数据不可用不影响该模型出现在目录里
        }
        return {
          id: model.id,
          name: model.name,
          ...(model.description === undefined ? {} : { description: model.description }),
          ...(reasoning === undefined ? {} : { reasoning }),
        }
      }))
      return { kind: 'group', group: { id: provider.id, name: provider.name, models: entries } }
    } catch (error) {
      return {
        kind: 'failure',
        failure: {
          id: provider.id,
          name: provider.name,
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }))
  return {
    groups: results
      .flatMap((item) => (item.kind === 'group' ? [item.group] : []))
      .filter((group) => group.models.length > 0),
    failures: results.flatMap((item) => (item.kind === 'failure' ? [item.failure] : [])),
  }
}

/** 刚刚失败的路由：优先取会话里最近一次请求头记录的 provider/model。 */
function failedRoute(agent) {
  const header = agent.session.requestHeader()
  const config = header?.config
  if (config !== undefined && config.provider !== undefined && config.model !== undefined) {
    return { provider: config.provider, model: config.model }
  }
  const current = agent.model.current()
  return current ?? { provider: '?', model: '?' }
}

function isSubagent(agent) {
  return agent.session.header?.origin === 'subagent'
}

function hasPendingInput(agent) {
  return agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0
}

/**
 * @param ctx - cordis 上下文
 * @param rawConfig - 插件配置（经 Config 校验）
 */
export function apply(ctx, rawConfig) {
  // 带 `.volatile()` 的字段是设置页可实时改写的：Host 会在原地更新同一个引用，
  // 因此每次使用都必须现场 `.get()` 取值，且绝不能再对配置做一次 Config() 校验
  // （那会重建引用，丢掉之后的所有更新）。
  const config = rawConfig ?? {}
  const live = (value) => (value !== null && typeof value === 'object' && typeof value.get === 'function'
    ? value.get()
    : value)
  const fallbacks = () => live(config.fallbacks) ?? []
  const flags = () => ({
    resetOnSuccess: live(config.resetOnSuccess) ?? true,
    includeSubagents: live(config.includeSubagents) ?? false,
  })
  const codes = () => ({
    triggerCodes: live(config.triggerCodes) ?? ['*'],
    ignoreCodes: live(config.ignoreCodes) ?? [...DEFAULT_IGNORE_CODES],
  })
  const log = ctx.logger
  let disposed = false
  ctx.effect(() => () => {
    disposed = true
  })

  // ---------------------------------------------------------------- 会话级开关
  /** 显式关闭智能切换的会话（以根会话 ID 为键）；磁盘初始值 + 运行期覆盖。 */
  const sessionFlags = { off: readSessionFlags() }
  const rootIdOf = (agent) => {
    if (agent === null || typeof agent !== 'object') return undefined
    // 子代理会话只有 parentSession（逐级指向直接创建者），没有直接的 root 字段。
    // 沿链向上走到根会话，让整棵子代理树跟随对话级开关；无法解析时退回自身。
    let session = agent.session
    let agentsSvc
    try { agentsSvc = ctx.get('agents') } catch { agentsSvc = undefined }
    const visited = new Set()
    while (session?.header?.origin === 'subagent' && session.header.parentSession !== undefined) {
      const parentId = session.header.parentSession
      if (visited.has(parentId)) break
      visited.add(parentId)
      const parentSession = agentsSvc?.get?.(parentId)?.session
      if (parentSession === undefined) break
      session = parentSession
    }
    return session?.id
  }
  const isSessionEnabled = (agent) => {
    const root = rootIdOf(agent)
    if (root === undefined || root === null) return true
    return !sessionFlags.off.has(root)
  }

  /** 会话开关的 HTTP 读写路由：GET 返回关闭集合，POST { sessionId, off } 写入。 */
  const flagsRoute = () => ({
    kind: 'exact',
    path: SESSION_FLAGS_PATH_ROUTE,
    auth: 'anonymous',
    handler: (request, response) => {
      const reply = (status, body) => {
        response.statusCode = status
        response.setHeader('content-type', 'application/json; charset=utf-8')
        response.setHeader('cache-control', 'no-store')
        response.end(JSON.stringify(body))
      }
      if (request.method === 'GET' || request.method === 'HEAD') {
        reply(200, { off: [...sessionFlags.off] })
        return
      }
      if (request.method === 'POST') {
        let raw = ''
        request.on('data', (chunk) => { raw += chunk })
        request.on('end', () => {
          try {
            const body = JSON.parse(raw || '{}')
            const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
            if (sessionId === '') {
              reply(400, { error: 'sessionId is required' })
              return
            }
            if (body.off === true) sessionFlags.off.add(sessionId)
            else if (body.off === false) sessionFlags.off.delete(sessionId)
            else {
              reply(400, { error: 'off must be a boolean' })
              return
            }
            writeSessionFlags(sessionFlags.off)
            reply(200, { ok: true, off: body.off })
          } catch (error) {
            reply(400, { error: String(error) })
          }
        })
        return
      }
      reply(405, { error: 'method not allowed' })
    },
  })

  // ---------------------------------------------------------------- 调用量统计
  /** 最近的 usage 样本（只服务 TPM 展示，不参与切换决策），保留 10 分钟。 */
  const samples = []
  /** 按路由保留的最近一次生成速率观测（不随 10 分钟窗口过期，界面用 ts 判断新鲜度）。 */
  const speed = new Map()
  const record = (options, usage, timing) => {
    if (usage === null || typeof usage !== 'object') return
    const sample = usageSample(options, usage, Date.now(), timing)
    samples.push(sample)
    rememberSpeed(speed, sample)
    const cutoff = sample.ts - USAGE_RETENTION_MS
    while (samples.length > 0 && samples[0].ts < cutoff) samples.shift()
  }
  ctx.on('llm/stream', (options, next) => teeUsage(options, next(), record))

  /**
   * 浏览器端主面板每 2 秒轮询的只读统计路由。和 /plugins 下的制品路由一样取
   * anonymous（本机回环地址），否则页面里的 fetch 会被鉴权拒绝。
   */
  const statsRoute = () => ({
    kind: 'exact',
    path: USAGE_PATH,
    auth: 'anonymous',
    handler: (request, response) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.statusCode = 405
        response.setHeader('allow', 'GET, HEAD')
        response.end()
        return
      }
      const body = JSON.stringify({ ...summarizeUsage(samples), speed: summarizeSpeed(speed) })
      response.statusCode = 200
      response.setHeader('content-type', 'application/json; charset=utf-8')
      response.setHeader('cache-control', 'no-store')
      if (request.method === 'HEAD') response.end()
      else response.end(body)
    },
  })

  /** 模型目录缓存：目录可能在每次请求时都读一遍适配器，缓存 30 秒即可。 */
  const catalogCache = { at: 0, body: undefined }
  const invalidateCatalog = () => {
    catalogCache.at = 0
    catalogCache.body = undefined
  }
  const modelsRoute = () => ({
    kind: 'exact',
    path: MODELS_PATH,
    auth: 'anonymous',
    handler: async (request, response) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.statusCode = 405
        response.setHeader('allow', 'GET, HEAD')
        response.end()
        return
      }
      try {
        if (catalogCache.body === undefined || Date.now() - catalogCache.at > MODELS_TTL_MS) {
          catalogCache.body = JSON.stringify(await describeCatalog(ctx.get('llm')))
          catalogCache.at = Date.now()
        }
        response.statusCode = 200
        response.setHeader('content-type', 'application/json; charset=utf-8')
        response.setHeader('cache-control', 'no-store')
        if (request.method === 'HEAD') response.end()
        else response.end(catalogCache.body)
      } catch (error) {
        response.statusCode = 500
        response.setHeader('content-type', 'application/json; charset=utf-8')
        response.end(JSON.stringify({ groups: [], failures: [], error: String(error) }))
      }
    },
  })
  const serveStats = (scope) => {
    if (scope === null || typeof scope !== 'object' || typeof scope.get !== 'function') return
    const web = scope.get('webServer')
    if (web === undefined || typeof web.register !== 'function') return
    scope.effect(() => web.register(statsRoute()))
    scope.effect(() => web.register(modelsRoute()))
    scope.effect(() => web.register(flagsRoute()))
  }
  if (typeof ctx.inject === 'function') ctx.inject(['webServer'], serveStats)
  else serveStats(ctx)

  /** agent → 本次切换链状态 */
  const chains = new WeakMap()
  /** session → agent（session/event 只带 session） */
  const agents = new WeakMap()
  /** 当前不在模型目录中的备选路由 */
  const unavailable = new Set()

  /** 刷新备选路由在模型目录中的可用性（目录可能晚于插件激活才就绪）。 */
  const refreshCatalog = async () => {
    const llm = ctx.get('llm')
    const list = fallbacks()
    if (llm === undefined || list.length === 0) return
    for (const fallback of list) {
      const key = routeOf(fallback)
      try {
        if (await llm.isModelInCatalog(fallback.provider, fallback.model)) unavailable.delete(key)
        else unavailable.add(key)
      } catch {
        // 目录暂不可用时保持原状，下一次 llm/models-updated 再试
      }
    }
  }
  void refreshCatalog()
  ctx.on('llm/models-updated', () => {
    invalidateCatalog()
    void refreshCatalog()
  })
  ctx.on('llm/adapters-updated', () => {
    invalidateCatalog()
  })

  /** 子代理模式下需同时满足“允许的子代理路由”设置。 */
  const allowedRoutesFor = (agent) => {
    if (!isSubagent(agent)) return undefined
    try {
      return ctx.get('subagentModelSelection')?.allowedRoutes()
    } catch {
      return undefined
    }
  }

  const pickNext = (agent, chain) => {
    const allowed = allowedRoutesFor(agent)
    return fallbacks().find((fallback) => {
      const key = routeOf(fallback)
      if (chain.tried.has(key) || unavailable.has(key)) return false
      if (allowed === undefined) return true
      return allowed.some((route) => route.provider === fallback.provider && route.model === fallback.model)
    })
  }

  /** agent 空闲后执行切换：记录新路由并唤醒 agent 用备选模型继续。 */
  const resume = (agent) => {
    const chain = chains.get(agent)
    if (disposed || chain === undefined || chain.next === undefined) return
    const next = chain.next
    chain.next = undefined
    if (agent.status !== 'idle') {
      log.info(`[模型智能切换] ${agent.id} 已被新的输入唤醒，本次不切换到 ${routeOf(next)}。`)
      return
    }
    agent.model.select(toSelection(next))
    const message = createUserMessage({
      content: [],
      source: {
        kind: 'retry',
        plugin: PLUGIN_ID,
        reason: 'model-fallback',
        from: routeOf(chain.failedRoute),
        to: routeOf(next),
        failureCode: chain.failureCode,
      },
    })
    // 已有排队的输入时，把空唤醒消息并入同一步，避免多跑一个空 turn
    if (hasPendingInput(agent)) agent.send(message, 'next-step', true)
    else agent.followup(message)
  }

  ctx.on('agent/error', ({ agent, error }) => {
    agents.set(agent.session, agent)
    const failure = failureOf(error)
    const enabled = flags()
    if (failure === undefined || !shouldSwitch(codes(), failure.code)) return
    if (!enabled.includeSubagents && isSubagent(agent)) return
    if (fallbacks().length === 0) return
    // 会话级开关：该对话（含其子代理树）被显式关闭时不切换
    if (!isSessionEnabled(agent)) {
      log.info(`[模型智能切换] 会话 ${agent.session.id} 已关闭智能切换，保留原始错误。`)
      return
    }

    const failed = failedRoute(agent)
    let chain = chains.get(agent)
    if (chain === undefined) {
      const primary = agent.model.current()
      chain = {
        primary: primary ?? failed,
        tried: new Set([routeOf(failed)]),
        failedRoute: failed,
        failureCode: failure.code,
        next: undefined,
        succeeded: false,
        exhausted: false,
      }
      chains.set(agent, chain)
    } else {
      chain.tried.add(routeOf(failed))
      chain.failedRoute = failed
      chain.failureCode = failure.code
    }

    const next = pickNext(agent, chain)
    if (next === undefined) {
      chain.exhausted = true
      chain.next = undefined
      log.warn(
        `[模型智能切换] ${routeOf(failed)} 请求失败（${failure.code}），没有剩余可用的备选模型，保留原始错误。`,
      )
      return
    }
    chain.next = next
    chain.exhausted = false
    log.info(
      `[模型智能切换] ${routeOf(failed)} 请求失败（${failure.code}），`
      + `空闲后切换到 ${routeOf(next)} 继续。`,
    )
    void agent.whenIdle().then(() => resume(agent)).catch((cause) => {
      log.warn(`[模型智能切换] 等待 agent 空闲失败：${String(cause)}`)
    })
  })

  ctx.on('session/event', (session, event) => {
    const agent = agents.get(session)
    if (agent === undefined) return
    const chain = chains.get(agent)
    if (chain === undefined) return
    if (event.type === 'assistant/message') {
      // 备选模型成功回复：按 resetOnSuccess 在空闲时切回或就地结束本条切换链
      chain.succeeded = true
      return
    }
    if (event.type === 'user/message') {
      const kind = event.data.source?.kind
      // 内置“继续生成”与本插件的唤醒消息都是 retry 来源，不算新的用户请求
      if (kind === 'retry' || kind === 'model-selection') return
      // 新的用户请求：切换链从头开始（当前路由会在失败时重新记为已尝试）
      chain.tried = new Set()
      chain.exhausted = false
    }
  })

  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return
    const chain = chains.get(agent)
    // 失败后的空闲由 resume 负责；这里只处理成功后的收尾
    if (chain === undefined || chain.next !== undefined || !chain.succeeded) return
    if (flags().resetOnSuccess) {
      const current = agent.model.current()
      if (current !== undefined && !sameRoute(current, chain.primary)) {
        agent.model.select(chain.primary)
        log.info(`[模型智能切换] 备选模型已成功回复，切回 ${routeOf(chain.primary)}。`)
      }
      chains.delete(agent)
    } else {
      // 保持当前备选模型；清空已尝试记录，下次失败时从头尝试备选列表
      const current = agent.model.current()
      chain.tried = new Set([routeOf(current ?? chain.primary)])
      chain.succeeded = false
    }
  })

  log.info(
    `[模型智能切换] 已启用：${fallbacks().length} 个备选模型，`
    + `失败后${flags().resetOnSuccess ? '成功即切回' : '保持备选'}。`,
  )
}

// 注意：不要 `export default`。DSH 加载器优先取 default 导出（exports.default ?? exports），
// 那样会丢掉具名导出的 Config，插件页就不会出现「配置」入口。
