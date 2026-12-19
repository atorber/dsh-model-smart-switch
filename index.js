/**
 * 模型智能切换（dsh-model-smart-switch）
 *
 * 当前选中的模型请求失败时，自动切换到备选模型（可配置多个）并继续生成。
 *
 * 机制（全部基于 DSH 公开扩展点，不修改内核）：
 * 1. 监听 `agent/error`（一个 turn 以失败结束）并识别 LLM 失败码；
 * 2. 默认只对「限流 / 配额 / 服务不可用」类失败生效（凭据、模型不存在、上下文超限等
 *    换模型也救不了的失败不触发）；失败码可用 `triggerCodes` / `ignoreCodes` 调整；
 * 3. 限流且提供方要求的等待时间很短时，先原地等待再重试同一模型；否则从 `fallbacks`
 *    中按「不同提供方优先 → 不在冷却期 → 实测更快 / TPM 更低 → 配置顺序」打分选出
 *    下一个备选，调用 `agent.model.select()`
 *    记录切换（持久化为 `model/selection`，下一步生效；DSH 会自动插入“模型已切换”提示）；
 * 4. 等 agent 空闲后，投递一条空内容、`source.kind === 'retry'` 的消息唤醒 agent，
 *    让下一个 turn 用备选模型继续——与内置“继续生成”走同一条路径。
 *
 * 内置 `llm-retry` 负责同一模型的重试（限流/超时/服务端错误等会先重试若干次），
 * 本插件只在其放弃之后接管，因此两者天然互补。
 * 例外是提供方的 TPM 限流（tpm_rate_limit_exceeded）：每分钟的 token 配额已经用完，
 * 重试原模型多半照样失败，所以跳过内置重试，直接切到其它提供方的模型。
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

/**
 * 「限流/可用性」预设：默认只对这些失败码触发切换。
 * 凭据失效、模型不存在、上下文超限这类失败换模型也救不了，不在预设里。
 * `HTTP_5*` 覆盖所有 5xx；`HTTP_429` 是没有归一成 RATE_LIMIT 的限流。
 */
export const RATE_LIMIT_CODES = Object.freeze([
  'RATE_LIMIT',
  'QUOTA',
  'ACCOUNT_QUOTA',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'STREAM_CLOSED',
  'EMPTY_RESPONSE',
  'HTTP_429',
  'HTTP_5*',
])

/** 生成速度读数多久以内算新鲜（毫秒）；超过就不参与选路打分。 */
export const SPEED_FRESH_MS = 180_000

/** 会话开关 POST 的请求体上限（字节）。 */
export const MAX_FLAGS_BODY = 4096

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
    .description('触发切换的失败码；留空或只填 * 时按「触发范围」取值。支持精确值与前缀通配（如 HTTP_*、HTTP_5*）')
    .default(['*']),
  ignoreCodes: z.array(z.string())
    .description('永不触发切换的失败码（优先级高于 triggerCodes）')
    .default([...DEFAULT_IGNORE_CODES]),
  mode: z.union([z.const('rate-limit'), z.const('all')])
    .description('触发范围：rate-limit=仅限流/配额/服务不可用类失败；all=任何失败码（triggerCodes 填了具体错误码时以填写值为准）')
    .volatile()
    .default('rate-limit'),
  strategy: z.union([z.const('order'), z.const('smart')])
    .description('备选选择策略：order=按备选列表顺序取第一个还没试过的；smart=按提供方健康度、实测速度、最近 TPM 打分选择。冷却在两种策略下都生效')
    .volatile()
    .default('smart'),
  skipRetryOnTpm: z.boolean()
    .description('TPM 限流（tpm_rate_limit_exceeded）时跳过内置的同模型重试，直接切换到其它提供方的模型')
    .volatile()
    .default(true),
  cooldownMs: z.number().min(0)
    .description('限流（RATE_LIMIT / HTTP_429）后该提供方的冷却时长（毫秒）：冷却期内跳过同提供方的备选，也不切回主模型')
    .volatile()
    .default(60_000),
  quotaCooldownMs: z.number().min(0)
    .description('配额耗尽（QUOTA / ACCOUNT_QUOTA）后该提供方的冷却时长（毫秒）')
    .volatile()
    .default(15 * 60_000),
  shortRetryAfterMs: z.number().min(0)
    .description('限流且提供方要求的等待时间不超过该值（毫秒）时，先原地等待再重试同一模型，而不是立刻换模型')
    .volatile()
    .default(5_000),
  maxWaitRetries: z.number().min(0)
    .description('每条切换链最多原地等待重试的次数（0 表示关闭原地等待）')
    .volatile()
    .default(1),
  resetOnSuccess: z.boolean()
    .description('备选模型成功回复后，是否在 agent 空闲时切回原来的模型')
    .volatile()
    .default(true),
  includeSubagents: z.boolean()
    .description('是否对子代理（subagent）也启用自动切换')
    .volatile()
    .default(false),
})

/** 列表匹配：`*` 全部、精确匹配，或以 `*` 结尾的前缀匹配（如 `HTTP_*`、`HTTP_5*`）。 */
function codeMatches(list, code) {
  if (typeof code !== 'string' || code.length === 0 || !Array.isArray(list)) return false
  return list.some((entry) => typeof entry === 'string' && (
    entry === '*'
    || entry === code
    || (entry.endsWith('*') && entry.length > 1 && code.startsWith(entry.slice(0, -1)))
  ))
}

function shouldSwitch(codes, code) {
  if (typeof code !== 'string' || code.length === 0) return false
  if (codeMatches(codes.ignoreCodes, code)) return false
  return codeMatches(codes.triggerCodes, code)
}

/**
 * 实际生效的触发失败码：`triggerCodes` 填了具体错误码时以填写值为准；
 * 留空或保持 `*` 时按触发范围取值（all=任何失败码，否则用限流/可用性预设）。
 */
export function effectiveTriggerCodes(triggerCodes, mode) {
  const list = Array.isArray(triggerCodes)
    ? triggerCodes.filter((code) => typeof code === 'string' && code.length > 0)
    : []
  const explicit = list.length > 0 && !(list.length === 1 && list[0] === '*')
  if (explicit) return list
  return mode === 'all' ? ['*'] : [...RATE_LIMIT_CODES]
}

/** 是否属于「被限流」：归一化的 RATE_LIMIT，或没有归一化的 HTTP_429。 */
export function isRateLimitCode(code) {
  return code === 'RATE_LIMIT' || code === 'HTTP_429'
}

/**
 * 是否属于提供方的「每分钟 token」限流。适配器会把它归一成 RATE_LIMIT，原生错误码
 * 只留在失败文案里，所以这里同时看原生错误码和文案里是否点名 TPM。
 */
export function isTpmRateLimit(failure) {
  const code = failure?.code
  if (typeof code === 'string' && code.toLowerCase() === 'tpm_rate_limit_exceeded') return true
  const message = failure?.message
  if (typeof message !== 'string' || message.length === 0) return false
  return /tpm_rate_limit_exceeded/i.test(message)
    || /rate[\s_-]*limit[^\n]{0,60}(?:\btpm\b|tokens?\s+per\s+minute)/i.test(message)
    || /\btpm\b[^\n]{0,40}(?:rate[\s_-]*limit|exceed)/i.test(message)
}

/** 提供方要求的重试等待时间（毫秒）；没有或非法时返回 0。 */
export function retryAfterOf(failure) {
  const value = failure?.providerRetryAfterMs
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** 这次失败要让提供方冷却多久（毫秒）；不需要冷却返回 0。 */
export function cooldownFor(failure, policy) {
  const code = failure?.code
  const retryAfter = retryAfterOf(failure)
  if (isRateLimitCode(code)) return Math.max(retryAfter, policy?.cooldownMs ?? 0)
  if (code === 'QUOTA' || code === 'ACCOUNT_QUOTA') return Math.max(retryAfter, policy?.quotaCooldownMs ?? 0)
  return 0
}

function nonNegative(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * 给候选备选打分并排序。优先级：
 * 1. 冷却期内的提供方排到最后（全部都在冷却期时，取最早到期的那个）；
 * 2. 本条切换链里没失败过的提供方 > 失败过但不是当前提供方 > 当前提供方；
 * 3. 实测生成速度（tokens/秒，新鲜读数）越高越好；
 * 4. 最近 60 秒 TPM 越低越好；
 * 5. 配置顺序兜底。
 *
 * 策略为 `order` 时不打分（2~4 全部跳过），严格按配置顺序取第一个；冷却规则照常生效。
 *
 * @param candidates - `{ fallback, index }` 列表（index 为配置顺序）
 * @param context - 选路上下文（缺省值用于纯函数测试）
 */
export function rankCandidates(candidates, context = {}) {
  const {
    strategy = 'smart',
    failedProviders = new Set(),
    currentProvider,
    cooldowns = new Map(),
    speed = new Map(),
    recentTokens = new Map(),
    now = Date.now(),
    speedFreshMs = SPEED_FRESH_MS,
  } = context
  const byOrder = strategy === 'order'
  const scored = (Array.isArray(candidates) ? candidates : []).map((candidate) => {
    const { fallback, index } = candidate
    const key = routeOf(fallback)
    const reasons = []
    let score = 0
    if (byOrder) {
      reasons.push('order')
    } else if (!failedProviders.has(fallback.provider)) {
      score += 1000
      reasons.push('fresh-provider')
    } else if (fallback.provider !== currentProvider) {
      score += 500
      reasons.push('other-provider')
    } else {
      reasons.push('same-provider')
    }
    const cooldown = cooldowns.get(fallback.provider)
    const cooling = cooldown !== undefined && cooldown.until > now
    if (cooling) reasons.push(`cooldown:${Math.ceil((cooldown.until - now) / 1000)}s`)
    if (!byOrder) {
      const reading = speed.get(key)
      if (reading !== undefined && typeof reading.ts === 'number' && now - reading.ts <= speedFreshMs
        && reading.genMs > 0 && reading.generated > 0) {
        const throughput = reading.generated / (reading.genMs / 1000)
        score += Math.min(300, throughput)
        reasons.push(`speed:${throughput.toFixed(1)}t/s`)
      }
      const tokens = recentTokens.get(key) ?? 0
      if (tokens > 0) {
        score -= Math.min(200, tokens / 1000)
        reasons.push(`tpm:${Math.round(tokens / 1000)}k`)
      }
    }
    return { fallback, index, key, score, cooling, cooldownUntil: cooling ? cooldown.until : 0, reasons }
  })
  const ready = scored.filter((entry) => !entry.cooling)
  const pool = ready.length > 0 ? ready : scored
  const allCooling = ready.length === 0
  pool.sort((left, right) => {
    if (allCooling && left.cooldownUntil !== right.cooldownUntil) return left.cooldownUntil - right.cooldownUntil
    if (left.score !== right.score) return right.score - left.score
    return left.index - right.index
  })
  return pool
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
 * 只放行同源请求：浏览器发起的跨站请求会带 `Sec-Fetch-Site: cross-site|same-site`，
 * 或带一个与 Host 不一致的 `Origin`；两者都拒绝。两个头都没有的请求（本机工具、
 * 浏览器直接打开的 GET）保持放行。请求头键名按小写读取（Node 已归一化）。
 */
export function isSameOriginRequest(headers) {
  const header = (name) => {
    const value = headers?.[name]
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }
  const site = header('sec-fetch-site')
  if (site !== undefined) return site === 'same-origin' || site === 'none'
  const origin = header('origin')
  if (origin === undefined) return true
  try {
    return new URL(origin).host === header('host')
  } catch {
    return false
  }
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
    triggerCodes: effectiveTriggerCodes(live(config.triggerCodes), live(config.mode)),
    ignoreCodes: live(config.ignoreCodes) ?? [...DEFAULT_IGNORE_CODES],
  })
  /** 限流/配额相关的等待与冷却策略（每次现场读取，非法值回落到默认）。 */
  const policy = () => ({
    cooldownMs: nonNegative(live(config.cooldownMs), 60_000),
    quotaCooldownMs: nonNegative(live(config.quotaCooldownMs), 15 * 60_000),
    shortRetryAfterMs: nonNegative(live(config.shortRetryAfterMs), 5_000),
    maxWaitRetries: Math.floor(nonNegative(live(config.maxWaitRetries), 1)),
  })
  /** 备选选择策略（每次现场读取，非法值回落到智能选择）。 */
  const strategy = () => (live(config.strategy) === 'order' ? 'order' : 'smart')
  /** TPM 限流是否跳过内置重试直接切换（每次现场读取）。 */
  const skipRetryOnTpm = () => live(config.skipRetryOnTpm) !== false
  const log = ctx.logger
  let disposed = false
  /** 原地等待用的定时器；插件释放时一并清掉。 */
  const timers = new Set()
  const wait = (ms) => new Promise((resolve) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      resolve()
    }, ms)
    timers.add(timer)
  })
  ctx.effect(() => () => {
    disposed = true
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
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
  /** 匿名路由的同源守卫：拒绝浏览器发起的跨站请求（CSRF）。 */
  const refuseCrossSite = (request, response) => {
    if (isSameOriginRequest(request.headers)) return false
    const target = String(request.url ?? '').slice(0, 120).replace(/[\r\n]/g, ' ')
    log.warn(`[模型智能切换] 拒绝跨站请求：${request.method ?? ''} ${target}`)
    response.statusCode = 403
    response.setHeader('content-type', 'application/json; charset=utf-8')
    response.setHeader('cache-control', 'no-store')
    response.end(JSON.stringify({ error: 'cross-site request refused' }))
    return true
  }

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
      if (refuseCrossSite(request, response)) return
      if (request.method === 'GET' || request.method === 'HEAD') {
        reply(200, { off: [...sessionFlags.off] })
        return
      }
      if (request.method === 'POST') {
        const contentType = typeof request.headers?.['content-type'] === 'string'
          ? request.headers['content-type']
          : ''
        if (!/^application\/json\b/i.test(contentType)) {
          reply(415, { error: 'content-type must be application/json' })
          return
        }
        let raw = ''
        let size = 0
        let aborted = false
        request.on('error', () => { aborted = true })
        request.on('data', (chunk) => {
          if (aborted) return
          size += typeof chunk === 'string' ? Buffer.byteLength(chunk) : (chunk?.length ?? 0)
          if (size > MAX_FLAGS_BODY) {
            // 超出上限直接拒绝并断开，避免无上限地累积请求体
            aborted = true
            raw = ''
            response.statusCode = 413
            response.setHeader('content-type', 'application/json; charset=utf-8')
            response.setHeader('cache-control', 'no-store')
            response.setHeader('connection', 'close')
            response.end(JSON.stringify({ error: 'body too large' }), () => {
              if (typeof request.destroy === 'function') request.destroy()
            })
            return
          }
          raw += chunk
        })
        request.on('end', () => {
          if (aborted) return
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
      if (refuseCrossSite(request, response)) return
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
      if (refuseCrossSite(request, response)) return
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
  /** 提供方 → 冷却信息（限流/配额），冷却期内跳过该提供方的备选，也不切回主模型 */
  const cooldowns = new Map()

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

  /** 按路由汇总最近 60 秒的 token 量（TPM 口径），选路时避开当前最繁忙的路由。 */
  const recentTokens = (now) => {
    const totals = new Map()
    const since = now - USAGE_WINDOW_MS
    for (const sample of samples) {
      if (sample.ts < since) continue
      const key = `${sample.provider}/${sample.model}`
      totals.set(key, (totals.get(key) ?? 0) + sample.tokens)
    }
    return totals
  }

  /** 过滤掉已尝试 / 不可用 / 不允许的路由，再按策略排序；空数组表示没有候选。 */
  const rankOptions = (agent, chain) => {
    const allowed = allowedRoutesFor(agent)
    const candidates = []
    fallbacks().forEach((fallback, index) => {
      const key = routeOf(fallback)
      if (chain.tried.has(key) || unavailable.has(key)) return
      if (allowed !== undefined
        && !allowed.some((route) => route.provider === fallback.provider && route.model === fallback.model)) return
      candidates.push({ fallback, index })
    })
    if (candidates.length === 0) return []
    const now = Date.now()
    return rankCandidates(candidates, {
      strategy: strategy(),
      failedProviders: chain.failedProviders,
      currentProvider: chain.failedRoute.provider,
      cooldowns,
      speed,
      recentTokens: recentTokens(now),
      now,
    })
  }
  /** 选出下一个备选：排序后的首项，没有候选时为 undefined。 */
  const pickNext = (agent, chain) => rankOptions(agent, chain)[0]

  /** 选路依据的可读文本：顺序策略直接写“配置顺序”，冷却信息照常附上。 */
  const whyPicked = (next) => {
    const rest = next.reasons.filter((reason) => reason !== 'order')
    return next.reasons.includes('order') ? ['配置顺序', ...rest].join('、') : rest.join('、') || '配置顺序'
  }

  /** agent 空闲后执行切换：记录新路由并唤醒 agent 用备选模型继续。 */
  const resume = (agent) => {
    const chain = chains.get(agent)
    if (disposed || chain === undefined || chain.next === undefined) return
    if (agent.status !== 'idle') {
      log.info(`[模型智能切换] ${agent.id} 已被新的输入唤醒，本次不切换到 ${chain.next.key}。`)
      chain.next = undefined
      return
    }
    // 先确认能读到排队输入，再动模型：反过来的话，一旦这里抛错就会留下“已切模型但没人唤醒”的会话
    let pending = false
    try {
      pending = hasPendingInput(agent)
    } catch (cause) {
      log.warn(`[模型智能切换] 读取 ${agent.id} 的排队输入失败，按无排队处理：${String(cause)}`)
    }
    while (chain.next !== undefined) {
      const next = chain.next
      chain.next = undefined
      let current
      try { current = agent.model.current() } catch { current = undefined }
      if (!sameRoute(current, next.fallback)) {
        try {
          agent.model.select(toSelection(next.fallback))
          chain.selected.add(next.key)
        } catch (cause) {
          // 这个备选现在选不上（本链内跳过），立刻顺延到下一个
          chain.tried.add(next.key)
          log.warn(`[模型智能切换] 切换到 ${next.key} 失败：${String(cause)}，顺延到下一个备选。`)
          chain.next = pickNext(agent, chain)
          continue
        }
      }
      const message = createUserMessage({
        content: [],
        source: {
          kind: 'retry',
          plugin: PLUGIN_ID,
          reason: 'model-fallback',
          from: routeOf(chain.failedRoute),
          to: next.key,
          failureCode: chain.failureCode,
          pick: next.reasons.join(','),
        },
      })
      try {
        // 已有排队的输入时，把空唤醒消息并入同一步，避免多跑一个空 turn
        if (pending) agent.send(message, 'next-step', true)
        else agent.followup(message)
      } catch (cause) {
        log.warn(`[模型智能切换] 已切到 ${next.key}，但唤醒 ${agent.id} 失败：${String(cause)}`)
      }
      return
    }
    log.warn(`[模型智能切换] ${agent.id} 的备选模型都已选不上，保留原始错误。`)
  }

  /** 一条新的切换链：当前失败路由记为已尝试，原模型留作成功后的切回目标。 */
  const newChain = (agent, failed, failureCode) => ({
    primary: agent.model.current() ?? failed,
    tried: new Set([routeOf(failed)]),
    failedProviders: new Set([failed.provider]),
    selected: new Set(),
    failedRoute: failed,
    failureCode,
    next: undefined,
    succeeded: false,
    exhausted: false,
    waits: 0,
    heldForCooldown: false,
  })

  /**
   * 这次失败能否由本插件切换：能切换返回 undefined，否则返回不切换的原因。
   * `agent/error` 与 TPM 限流的重试否决共用同一套判断，保证否决之后一定切得出去。
   */
  const blockReason = (agent, failure) => {
    if (failure === undefined || !shouldSwitch(codes(), failure.code)) return '不在触发失败码内'
    if (!flags().includeSubagents && isSubagent(agent)) return '子代理默认不切换'
    if (fallbacks().length === 0) return '没有备选模型'
    if (!isSessionEnabled(agent)) return '会话已关闭智能切换'
    return undefined
  }

  /**
   * TPM 限流时跳过内置的同模型重试，让失败立刻到达 `agent/error`，由本插件马上换提供方。
   *
   * `agent/request-error` 是洋葱式瀑布流：最外层的监听器不调用 `next()` 就能否决其后的整条链路，
   * 包括内置 llm-retry 的同模型退避重试。这里用 prepend=true 排到最外层，并且只在
   * “确实是 TPM 限流，而且马上就能切到另一个提供方”时否决；其余情况一律 `next()` 原样交还。
   */
  ctx.on('agent/request-error', function (payload, next) {
    const veto = () => {
      const failure = payload?.failure
      if (!skipRetryOnTpm() || !isTpmRateLimit(failure)) return false
      const agent = payload?.agent ?? (this !== null && typeof this === 'object' ? this : undefined)
      if (agent === undefined || agent === null) return false
      if (blockReason(agent, failure) !== undefined) return false
      const failed = failedRoute(agent)
      const previous = chains.get(agent)
      // 按 agent/error 将要用的状态预判一次：当前路由记为已尝试
      const chain = previous === undefined
        ? newChain(agent, failed, failure.code)
        : {
          ...previous,
          tried: new Set([...previous.tried, routeOf(failed)]),
          failedRoute: failed,
          failureCode: failure.code,
        }
      // 只有确实能离开这个提供方才否决：备选都在同一提供方时，留在原模型等内置重试更划算
      const leaves = rankOptions(agent, chain)
        .some((entry) => !entry.cooling && entry.fallback.provider !== failed.provider)
      if (!leaves) return false
      log.info(
        `[模型智能切换] ${routeOf(failed)} 触发 TPM 限流（${failure.code}），`
        + '跳过内置的同模型重试，直接切换备选模型。',
      )
      return true
    }
    let vetoed = false
    try {
      vetoed = veto()
    } catch (cause) {
      log.warn(`[模型智能切换] 判断是否跳过内置重试失败：${String(cause)}`)
    }
    // 不返回 retry 动作（即 undefined）就是让这一步直接以失败收场；否则交还给内置重试
    return vetoed ? undefined : next()
  }, true)

  ctx.on('agent/error', ({ agent, error }) => {
    agents.set(agent.session, agent)
    const failure = failureOf(error)
    const reason = blockReason(agent, failure)
    if (reason === '会话已关闭智能切换') {
      // 会话级开关：该对话（含其子代理树）被显式关闭时不切换
      log.info(`[模型智能切换] 会话 ${agent.session.id} 已关闭智能切换，保留原始错误。`)
    }
    if (reason !== undefined) return

    const failed = failedRoute(agent)
    const now = Date.now()
    const limits = policy()
    let chain = chains.get(agent)
    if (chain === undefined) {
      chain = newChain(agent, failed, failure.code)
      chains.set(agent, chain)
    } else {
      chain.tried.add(routeOf(failed))
      chain.failedProviders.add(failed.provider)
      chain.failedRoute = failed
      chain.failureCode = failure.code
      // 续链意味着这一轮又失败了：之前备选产出的 assistant 消息不算“备选已成功”
      chain.succeeded = false
    }

    // 限流/配额：记下提供方冷却（取更晚的到期时间），冷却期内不再选它的其它模型
    const cooldownMs = cooldownFor(failure, limits)
    if (cooldownMs > 0) {
      const previous = cooldowns.get(failed.provider)
      const until = now + cooldownMs
      if (previous === undefined || previous.until < until) cooldowns.set(failed.provider, { until, code: failure.code })
      log.info(`[模型智能切换] 提供方 ${failed.provider} 进入冷却 ${Math.ceil(cooldownMs / 1000)}s（${failure.code}）。`)
    }

    // 短暂限流：先原地等待再重试同一模型（仅当当前选中的就是刚失败的那个路由）。
    // TPM 限流例外：每分钟的 token 配额已经用完，等一小会儿基本没用，直接切到其它提供方。
    const retryAfter = retryAfterOf(failure)
    const tpmDirect = skipRetryOnTpm() && isTpmRateLimit(failure)
    if (isRateLimitCode(failure.code) && !tpmDirect && retryAfter > 0 && retryAfter <= limits.shortRetryAfterMs
      && chain.waits < limits.maxWaitRetries && sameRoute(agent.model.current(), failed)) {
      chain.waits += 1
      const current = agent.model.current()
      const same = {
        provider: failed.provider,
        model: failed.model,
        ...(typeof current?.reasoningEffort === 'string' && current.reasoningEffort.length > 0
          ? { reasoningEffort: current.reasoningEffort }
          : {}),
      }
      chain.next = {
        fallback: same,
        index: -1,
        key: routeOf(failed),
        score: 0,
        cooling: false,
        cooldownUntil: 0,
        reasons: [`wait:${retryAfter}ms`],
      }
      chain.exhausted = false
      log.info(
        `[模型智能切换] ${routeOf(failed)} 被限流，提供方要求等待 ${retryAfter}ms；`
        + `先原地等待后重试同一模型（第 ${chain.waits} 次）。`,
      )
      void agent.whenIdle().then(() => wait(retryAfter)).then(() => resume(agent)).catch((cause) => {
        log.warn(`[模型智能切换] 等待 agent 空闲失败：${String(cause)}`)
      })
      return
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
      + `空闲后切换到 ${next.key} 继续${next.cooling ? '（所有备选都在冷却期，取最早到期的）' : ''}。`
      + `依据：${whyPicked(next)}。`,
    )
    void agent.whenIdle().then(() => resume(agent)).catch((cause) => {
      log.warn(`[模型智能切换] 等待 agent 空闲失败：${String(cause)}`)
    })
  })

  /** 已告警过 always 重试模式的会话，避免每条重试事件都刷日志。 */
  const alwaysRetryWarned = new WeakSet()

  ctx.on('session/event', (session, event) => {
    if (event.type === 'llm/retry' && event.data?.mode === 'always'
      && session !== null && typeof session === 'object' && !alwaysRetryWarned.has(session)) {
      alwaysRetryWarned.add(session)
      log.warn(
        `[模型智能切换] 会话 ${session.id ?? ''} 的提供方处于“始终重试”模式：`
        + '本插件只在重试放弃后才接管，这种模式下可能一直等不到切换。',
      )
    }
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
      chain.failedProviders = new Set()
      chain.waits = 0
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
        if (!chain.selected.has(routeOf(current))) {
          // 冷却期间用户已手动换成别的模型：尊重用户选择，结束本条切换链
          chains.delete(agent)
          return
        }
        const cooldown = cooldowns.get(chain.primary.provider)
        if (cooldown !== undefined && cooldown.until > Date.now()) {
          // 主模型提供方还在限流/配额冷却期：保持备选，链保留，等冷却到期后的下一次空闲再切回
          if (!chain.heldForCooldown) {
            chain.heldForCooldown = true
            log.info(
              `[模型智能切换] 备选模型已成功回复，但 ${chain.primary.provider} 仍在冷却期`
              + `（${Math.ceil((cooldown.until - Date.now()) / 1000)}s），暂不切回 ${routeOf(chain.primary)}。`,
            )
          }
          return
        }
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
    + `触发失败码 ${codes().triggerCodes.join('、')}，`
    + `选路策略${strategy() === 'order' ? '按顺序' : '智能选择'}，`
    + `失败后${flags().resetOnSuccess ? '成功即切回' : '保持备选'}。`,
  )
}

// 注意：不要 `export default`。DSH 加载器优先取 default 导出（exports.default ?? exports），
// 那样会丢掉具名导出的 Config，插件页就不会出现「配置」入口。
