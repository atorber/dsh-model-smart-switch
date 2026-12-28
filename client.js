/**
 * 模型智能切换（dsh-model-smart-switch）· 浏览器端
 *
 * 在左侧主菜单注册「模型智能切换」整页面板，用来编辑插件的备选模型列表：
 * provider / model / 推理强度三列，可增删、上下调序，保存后立即生效（无需重启）。
 * 同时在左侧主菜单注册「智能切换」图标，点击后打开一整页主面板：上半部分是同一份
 * 备选模型编辑表单（每行附带该模型最近 60 秒的 TPM，以及启动以来各次调用加权平均的生成速度
 * tokens/秒），下半部分展示最近一分钟的
 * 模型调用量（总 TPM 与分模型 TPM），数据由 Host 侧
 * 注册的只读路由 /plugins/dsh-model-smart-switch/stats 提供。
 * 会话级开关位于对话输入框的模型菜单里（「模型智能切换」一行，带向右箭头进入详情面板）。
 *
 * 写入走 ConfigForm（Host 侧按 revision 校验并原子写入），因此
 * 插件 Config 里被页面改写的字段必须带 `.volatile()`（见 index.js）。
 *
 * 这个文件是手写的浏览器制品，不用打包：DSH 的模块加载器只要求
 * `window.__ModuleLoader__.load({ id, factory })` 这一段外壳。React 由浏览器的
 * 模块表提供（`require('react')`），UI 只用主题变量和原生元素，避免额外依赖。
 */
window.__ModuleLoader__.load({
  id: 'dsh-model-smart-switch',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 本页文案的 locale 命名空间。 */
    const NS = 'model-smart-switch'
    /** 设置域里插件条目的 ID（= 加载器条目 ID = 设置命名空间）。 */
    const ENTRY_ID = 'dsh-model-smart-switch'
    /** 左侧主菜单条目 ID 与其主面板 key 必须一致（layout.selectPanel 校验）。 */
    const PANEL_ID = 'model-smart-switch'
    /** Host 侧调用量统计路由。 */
    const STATS_URL = '/plugins/dsh-model-smart-switch/stats'
    /** Host 侧可选模型目录路由（提供方 → 模型 → 推理强度）。 */
    const MODELS_URL = '/plugins/dsh-model-smart-switch/models'
    /** Host 侧会话级开关路由。 */
    const SESSION_FLAGS_URL = '/plugins/dsh-model-smart-switch/session-flags'
    /** 目录刷新间隔：目录变化不频繁，30 秒足够，且 Host 侧还有一层缓存。 */
    const MODELS_POLL_MS = 30_000
    /** 生成速度读数的保鲜期：超过这个时长就淡色显示并标注观测时刻。 */
    const SPEED_STALE_MS = 180_000

    const ZH = {
      nav: '模型智能切换',
      title: '模型智能切换',
      intro: '当前模型请求失败时，自动切换到下面的备选模型并继续生成。',
      orderHint: '当前为「按顺序」：列表按从上到下的顺序尝试；某个备选模型请求也失败时会继续尝试下一个。',
      smartHint: '当前为「智能选择」：每次从列表里挑一个最优备选（优先没失败过的提供方，其次生成速度更快、最近 TPM 更低），列表顺序只作为兜底。',
      provider: '提供方',
      model: '模型',
      effort: '推理强度',
      providerHint: '例如 qianfan',
      modelHint: '例如 deepseek-v4.1-flash-1017',
      effortHint: '留空用默认',
      effortUnsupported: '不支持',
      effortUnsupportedHint: '该模型没有可配置的推理强度',
      selectProvider: '选择提供方…',
      selectModel: '选择模型…',
      effortDefault: '适配器默认',
      catalogUnavailable: '模型目录暂不可用，可手动填写提供方与模型。',
      catalogLoading: '正在读取模型目录…',
      missingOption: '（当前目录中不存在）',
      add: '新增备选模型',
      batchAdd: '批量添加',
      batchAddHint: '从模型目录一次勾选多个模型，追加到备选列表末尾。',
      batchSearch: '搜索提供方或模型…',
      batchSelectVisible: '全选当前结果',
      batchClear: '清空',
      batchSelected: '已选 {count} 个',
      batchAddSelected: '添加所选',
      batchCancel: '取消',
      batchAlreadyAdded: '已在列表中',
      batchEmpty: '没有匹配的模型。',
      remove: '删除',
      moveUp: '上移',
      moveDown: '下移',
      dragHint: '拖动调整顺序',
      reset: '恢复默认',
      save: '保存',
      saving: '保存中…',
      saved: '已保存，立即生效。',
      saveFailed: '保存失败，请稍后重试。',
      empty: '还没有备选模型。主模型失败时会直接报错。',
      loading: '正在读取设置…',
      unavailable: '设置项暂不可读写（插件可能未激活或配置不是可实时修改的表单）。',
      readOnly: '当前设置只读。',
      invalidRow: '提供方和模型都不能为空。',
      resetOnSuccess: '备选模型成功回复后切回原模型',
      resetOnSuccessHint: '关闭时保持当前备选模型，直到你手动切回。',
      includeSubagents: '对子代理也启用切换',
      includeSubagentsHint: '开启后，子代理（subagent）的模型失败也会走备选列表。',
      rateLimitOnly: '只在限流 / 服务不可用时切换',
      rateLimitOnlyHint: '开启时，凭据失效、模型不存在、上下文超限等失败直接报错，不换模型；关闭后任何失败码都会尝试备选。',
      skipRetryOnTpm: 'TPM 限流时不重试，直接切换',
      skipRetryOnTpmHint: '开启时，识别到提供方的每分钟 token 限流（tpm_rate_limit_exceeded）就跳过内置的同模型重试，只要备选里有其它提供方的模型就直接切过去；关闭后仍按内置重试等待。',
      strategy: '备选选择策略',
      strategyOrder: '按顺序',
      strategySmart: '智能选择',
      strategyOrderHint: '严格按备选列表从上到下尝试；冷却期内的提供方始终排到最后。',
      strategySmartHint: '按提供方健康度、实测生成速度、最近 TPM 打分挑选备选，列表顺序只作为兜底；冷却期内的提供方始终排到最后。',
      usageTitle: '最近一分钟调用量',
      usageHint: '数据来自本机 DSH 进程内所有模型请求的 usage 计数，每 2 秒刷新一次。',
      usageTpm: 'TPM（令牌/分钟）',
      usageTpmHint: '最近 60 秒、所有会话合计的输入 + 输出 token（不含缓存命中，即供应商限流口径）',
      usageCalls: '调用次数',
      usageCallsHint: '最近 60 秒的模型请求数',
      usageAvg: '平均 tokens/次',
      usageAvgHint: '最近 60 秒的单次平均',
      usageSpark: '每根柱子是 5 秒窗口内的 token 数，按模型分段着色，从旧到新排列。',
      usageEmpty: '最近一分钟没有模型调用。',
      usageUnavailable: '调用量接口暂不可用（Host 未注册统计路由）。',
      usageByModel: '按模型统计',
      usageByModelHint: '每个模型各自最近 60 秒的 token 数（即该模型的 TPM）、调用次数与 5 秒粒度分布；颜色与上方柱状图中的分段一致。',
      usageLastMinute: 'TPM / 生成速度',
      usageTpmShort: 'TPM',
      tokPerSec: 'tokens/秒',
      speed: '生成速度',
      speedHint: 'TPM：该模型最近 60 秒、所有会话合计的实际 token 数，按限流口径计算（输入 + 输出，不含缓存命中），用来判断离供应商的每分钟 token 上限还有多远。tokens/秒：该模型最近一次请求的生成速度（输出 token ÷ 生成耗时，从首个输出块计到 usage 结算，不含排队与首字等待），不做跨调用平均，用来判断此刻要不要切到更快的模型。',
      speedStale: '读数来自 {age}',
      speedLive: '最近一次调用',
      speedNone: '本次启动尚未观测到该模型的生成',
      tpmHint: '最近 60 秒、所有会话合计，输入 + 输出，不含缓存命中',
      tokens: 'Tokens',
      menuTitle: '模型智能切换',
      menuOn: '开启',
      menuOff: '关闭',
      paneLabel: '本对话自动切换',
      paneDescription: '关闭后，本对话（含其子代理）模型请求失败时保留原始错误，不自动切换备选模型；新对话默认跟随全局设置。',
      paneFailed: '设置失败，请重试。',
    }

    const EN = {
      nav: 'Model smart switching',
      title: 'Model smart switching',
      intro: 'When the current model request fails, switch to one of the fallback models below and continue generating.',
      orderHint: 'Currently "In order": models are tried from top to bottom; if a fallback also fails, the next one is tried.',
      smartHint: 'Currently "Smart": each switch picks the best fallback (providers that have not failed first, then faster generation speed and lower recent TPM); list order is only the tie-breaker.',
      provider: 'Provider',
      model: 'Model',
      effort: 'Reasoning effort',
      providerHint: 'e.g. qianfan',
      modelHint: 'e.g. deepseek-v4.1-flash-1017',
      effortHint: 'blank = default',
      effortUnsupported: 'Not supported',
      effortUnsupportedHint: 'This model has no configurable reasoning effort',
      selectProvider: 'Select provider…',
      selectModel: 'Select model…',
      effortDefault: 'Adapter default',
      catalogUnavailable: 'Model catalog unavailable; type the provider and model manually.',
      catalogLoading: 'Loading model catalog…',
      missingOption: ' (not in the current catalog)',
      add: 'Add fallback model',
      batchAdd: 'Add in bulk',
      batchAddHint: 'Pick several models from the catalog at once and append them to the end of the list.',
      batchSearch: 'Search providers or models…',
      batchSelectVisible: 'Select all shown',
      batchClear: 'Clear',
      batchSelected: '{count} selected',
      batchAddSelected: 'Add selected',
      batchCancel: 'Cancel',
      batchAlreadyAdded: 'already in the list',
      batchEmpty: 'No models match.',
      remove: 'Remove',
      moveUp: 'Move up',
      moveDown: 'Move down',
      dragHint: 'Drag to reorder',
      reset: 'Restore defaults',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved. Takes effect immediately.',
      saveFailed: 'Save failed, please retry.',
      empty: 'No fallback models yet. A failed primary request will surface the error.',
      loading: 'Reading settings…',
      unavailable: 'These settings are not available (the plugin may be inactive, or its config has no live-editable fields).',
      readOnly: 'These settings are read-only.',
      invalidRow: 'Provider and model are both required.',
      resetOnSuccess: 'Switch back after a fallback succeeds',
      resetOnSuccessHint: 'When off, the fallback model stays until you switch back manually.',
      includeSubagents: 'Also switch for subagents',
      includeSubagentsHint: 'When on, failed subagent requests walk the same fallback list.',
      rateLimitOnly: 'Only switch on rate limits and outages',
      rateLimitOnlyHint: 'When on, credential, missing-model and context-limit failures surface as errors instead of switching; when off, any failure code tries a fallback.',
      skipRetryOnTpm: 'On TPM rate limits, switch instead of retrying',
      skipRetryOnTpmHint: 'When on, a provider TPM rate limit (tpm_rate_limit_exceeded) skips the built-in same-model retry and switches as soon as a fallback on another provider is available; when off, the built-in retry still waits it out.',
      strategy: 'Fallback selection strategy',
      strategyOrder: 'In order',
      strategySmart: 'Smart',
      strategyOrderHint: 'Strictly try the fallback list from top to bottom; providers in cooldown always go last.',
      strategySmartHint: 'Score fallbacks by provider health, measured generation speed and recent TPM; list order is only the tie-breaker, and providers in cooldown always go last.',
      usageTitle: 'Last-minute usage',
      usageHint: 'Counted from this DSH host’s model requests (usage chunks), refreshed every 2 seconds.',
      usageTpm: 'TPM (tokens/min)',
      usageTpmHint: 'Input + output tokens over the last 60 seconds across all sessions (cache hits excluded — the rate-limit basis)',
      usageCalls: 'Calls',
      usageCallsHint: 'Model requests in the last 60 seconds',
      usageAvg: 'Tokens per call',
      usageAvgHint: 'Average of the last 60 seconds',
      usageSpark: 'Each bar is the tokens in a 5-second window, stacked and colored by model, oldest to newest.',
      usageEmpty: 'No model calls in the last minute.',
      usageUnavailable: 'Usage endpoint unavailable (the host did not register the stats route).',
      usageByModel: 'By model',
      usageByModelHint: 'Each model’s own tokens in the last 60 seconds (its TPM), call count and 5-second distribution; colors match the stacked bars above.',
      usageLastMinute: 'TPM / speed',
      usageTpmShort: 'TPM',
      tokPerSec: 'tokens/s',
      speed: 'speed',
      speedHint: 'TPM: the model’s actual tokens over the last 60 seconds across all sessions, counted on the rate-limit basis (input + output, excluding cache hits), so you can judge how close you are to the provider’s per-minute token cap. tokens/s: generation speed of the model’s most recent request (output tokens ÷ generation time, from the first output block to usage settlement, excluding queueing and time-to-first-token) — no cross-call averaging, so it tells you whether to switch to a faster model right now.',
      speedStale: 'reading from {age} ago',
      speedLive: 'most recent call',
      speedNone: 'no generation observed for this model yet in this process',
      tpmHint: 'last 60 seconds, all sessions, input + output, cache hits excluded',
      tokens: 'Tokens',
      menuTitle: 'Model smart switching',
      menuOn: 'On',
      menuOff: 'Off',
      paneLabel: 'Auto-switch in this conversation',
      paneDescription: 'When off, this conversation (including its subagents) keeps the original error and does not switch to a fallback; new conversations follow the global setting.',
      paneFailed: 'Failed to save, please retry.',
    }

    // ---------------------------------------------------------------- 纯逻辑

    /** 把一处配置项归一成可编辑的行（容忍缺字段/非字符串）。 */
    function normalizeRow(row) {
      return {
        provider: typeof row?.provider === 'string' ? row.provider : '',
        model: typeof row?.model === 'string' ? row.model : '',
        reasoningEffort: typeof row?.reasoningEffort === 'string' ? row.reasoningEffort : '',
      }
    }

    /** 配置快照 → 行数组。 */
    function readList(value) {
      const raw = value?.fallbacks
      return Array.isArray(raw) ? raw.map(normalizeRow) : []
    }

    /** 行数组 → 要写入的数组（去掉空行/空白，丢弃空的 reasoningEffort）。 */
    function toWritable(rows) {
      const out = []
      for (const row of rows) {
        const provider = String(row?.provider ?? '').trim()
        const model = String(row?.model ?? '').trim()
        if (provider.length === 0 || model.length === 0) continue
        const item = { provider, model }
        const effort = String(row?.reasoningEffort ?? '').trim()
        if (effort.length > 0) item.reasoningEffort = effort
        out.push(item)
      }
      return out
    }

    /** 行数组是否等值（用于判断是否需要写 fallbacks）。 */
    function sameRows(left, right) {
      if (left.length !== right.length) return false
      return left.every((row, index) => {
        const other = right[index]
        return row.provider === other.provider
          && row.model === other.model
          && (row.reasoningEffort ?? '') === (other.reasoningEffort ?? '')
      })
    }

    /**
     * 把第 from 行移到第 to 行的位置，其余行相对顺序不变。
     * 越界、原地不动或参数不是整数时返回原数组（同一引用），方便调用方直接判等。
     */
    function reorderRows(rows, from, to) {
      if (!Array.isArray(rows)) return rows
      if (!Number.isInteger(from) || !Number.isInteger(to)) return rows
      if (from === to || from < 0 || from >= rows.length || to < 0 || to >= rows.length) return rows
      const next = rows.slice()
      const [row] = next.splice(from, 1)
      next.splice(to, 0, row)
      return next
    }

    /** 当前编辑态 → 设置写入操作（只写真正变化的字段）。 */
    function planOps(current, base) {
      const ops = []
      const nextRows = toWritable(current.rows)
      if (!sameRows(nextRows, toWritable(base.rows))) {
        ops.push({ op: 'set', path: ['fallbacks'], value: nextRows })
      }
      if (current.mode !== base.mode) {
        ops.push({ op: 'set', path: ['mode'], value: current.mode })
      }
      if (current.strategy !== base.strategy) {
        ops.push({ op: 'set', path: ['strategy'], value: current.strategy })
      }
      if (current.skipRetryOnTpm !== base.skipRetryOnTpm) {
        ops.push({ op: 'set', path: ['skipRetryOnTpm'], value: current.skipRetryOnTpm })
      }
      if (current.resetOnSuccess !== base.resetOnSuccess) {
        ops.push({ op: 'set', path: ['resetOnSuccess'], value: current.resetOnSuccess })
      }
      if (current.includeSubagents !== base.includeSubagents) {
        ops.push({ op: 'set', path: ['includeSubagents'], value: current.includeSubagents })
      }
      return ops
    }

    /** 恢复默认：只 unset 用户确实覆盖过的字段。 */
    function restoreOps(user) {
      const source = user !== null && typeof user === 'object' ? user : {}
      const ops = []
      for (const field of ['fallbacks', 'mode', 'strategy', 'skipRetryOnTpm', 'resetOnSuccess', 'includeSubagents']) {
        if (Object.prototype.hasOwnProperty.call(source, field)) ops.push({ op: 'unset', path: [field] })
      }
      return ops
    }

    /** 快照 → 编辑态基线。 */
    function baseOf(snapshot) {
      const value = snapshot.value ?? {}
      return {
        rows: readList(value),
        mode: value.mode === 'all' ? 'all' : 'rate-limit',
        strategy: value.strategy === 'order' ? 'order' : 'smart',
        skipRetryOnTpm: value.skipRetryOnTpm !== false,
        resetOnSuccess: value.resetOnSuccess === false ? false : true,
        includeSubagents: value.includeSubagents === true,
      }
    }

    // ---------------------------------------------------------------- 样式

    const S = {
      page: { display: 'flex', flexDirection: 'column', gap: '18px', minWidth: 0 },
      heading: { display: 'flex', flexDirection: 'column', gap: '6px' },
      title: { fontSize: '18px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      intro: { fontSize: '13px', lineHeight: '1.6', color: 'var(--dsw-alias-label-secondary)' },
      hint: { fontSize: '12px', lineHeight: '1.5', color: 'var(--dsw-alias-label-tertiary)' },
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        padding: '16px',
        borderRadius: 'var(--dsw-radius-lg)',
        border: '1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l3))',
        background: 'var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-module-platform))',
      },
      /** 备选列表四个列的宽度，表头与数据行共用一份，保证列对齐。 */
      rowGrid: {
        display: 'grid',
        gridTemplateColumns: '18px minmax(0, 2.4fr) minmax(0, 1fr) minmax(0, 1.1fr) auto',
        gap: '10px',
        alignItems: 'center',
      },
      /** 行与行之间用发丝线分隔，而不是靠大间距，读起来才像一张表。 */
      list: { display: 'flex', flexDirection: 'column' },
      rank: {
        fontSize: '12px',
        fontVariantNumeric: 'tabular-nums',
        color: 'var(--dsw-alias-label-tertiary)',
        textAlign: 'center',
      },
      /** 拖动手柄：序号本身可拖动，光标提示可抓取；只禁选文字，不影响整行其它控件。 */
      dragHandle: { cursor: 'grab', userSelect: 'none', padding: '4px 0' },
      /** 正在被拖动的行：淡出，让人看清落点。 */
      rowDragging: { opacity: 0.45 },
      /** 落点提示：在行的上边缘画一条主题色线，表示松手后拖动行会插到这里。 */
      rowDropTarget: { boxShadow: 'inset 0 2px 0 0 var(--dsw-alias-state-business-primary)' },
      row: {
        minHeight: '44px',
        padding: '6px 0',
      },
      rowDivided: { borderTop: '1px solid var(--dsw-alias-border-l3)' },
      rowHead: {
        padding: '0 0 6px',
        fontSize: '12px',
        fontWeight: 500,
        color: 'var(--dsw-alias-label-tertiary)',
      },
      metrics: {
        display: 'flex',
        flexDirection: 'column',
        gap: '2px',
        fontSize: '12px',
        fontVariantNumeric: 'tabular-nums',
        whiteSpace: 'nowrap',
      },
      metricTpm: { fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      metric: { color: 'var(--dsw-alias-label-secondary)' },
      metricIdle: { color: 'var(--dsw-alias-label-tertiary)' },
      field: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 },
      /** 表格模式下不渲染字段小标题，只靠表头说明这一列是什么。 */
      cell: { minWidth: 0 },
      metricCell: { display: 'flex', alignItems: 'center', minWidth: 0 },
      actionsCell: { display: 'flex', justifyContent: 'flex-end' },
      iconDanger: { color: 'var(--dsw-alias-state-error-primary)' },
      /** 目录不可用时的退回布局：提供方 + 模型两个文本框并排。 */
      pair: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.2fr)', gap: '10px', minWidth: 0 },
      select: { appearance: 'auto', cursor: 'pointer' },
      label: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        fontSize: '13px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-module-platform)',
        border: '1px solid var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-md)',
        outline: 'none',
      },
      inputInvalid: { borderColor: 'var(--dsw-alias-state-error-primary)' },
      actions: { display: 'flex', gap: '6px', alignItems: 'center' },
      button: {
        padding: '6px 12px',
        fontSize: '13px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'transparent',
        border: '1px solid var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-md)',
        cursor: 'pointer',
      },
      buttonPrimary: {
        padding: '6px 14px',
        fontSize: '13px',
        fontWeight: 500,
        color: '#fff',
        background: 'var(--dsw-alias-state-business-primary)',
        border: '1px solid var(--dsw-alias-state-business-primary)',
        borderRadius: 'var(--dsw-radius-md)',
        cursor: 'pointer',
      },
      buttonDisabled: { opacity: 0.45, cursor: 'not-allowed' },
      iconButton: {
        width: '28px',
        height: '28px',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: '13px',
        color: 'var(--dsw-alias-label-secondary)',
        background: 'transparent',
        border: '1px solid transparent',
        borderRadius: 'var(--dsw-radius-sm)',
        cursor: 'pointer',
      },
      footer: { display: 'flex', alignItems: 'center', gap: '10px' },
      status: { fontSize: '12px' },
      statusError: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)' },
      toggleRow: { display: 'flex', flexDirection: 'column', gap: '4px' },
      /** 策略下拉 + 说明：限宽，避免下拉框在宽卡片里拉得过宽。 */
      strategyRow: { display: 'flex', flexDirection: 'column', gap: '6px', maxWidth: '340px' },
      /** 批量添加面板：搜索 + 按提供方分组的勾选清单 + 底部操作。 */
      batchPanel: {
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        padding: '14px 16px',
        border: '1px solid var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-lg)',
        background: 'var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-module-platform))',
      },
      batchToolbar: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      batchSearch: { flex: '1 1 220px', minWidth: 0 },
      batchList: { maxHeight: '260px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '1px' },
      batchGroup: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '6px 0 3px',
        fontSize: '12px',
        fontWeight: 600,
        color: 'var(--dsw-alias-label-secondary)',
      },
      batchItem: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '3px 0 3px 20px',
        fontSize: '13px',
        color: 'var(--dsw-alias-label-primary)',
      },
      batchItemAdded: { color: 'var(--dsw-alias-label-tertiary)' },
      batchFooter: { display: 'flex', alignItems: 'center', gap: '10px' },
      toggle: { display: 'flex', gap: '8px', alignItems: 'center', fontSize: '13px', color: 'var(--dsw-alias-label-primary)' },
      empty: {
        padding: '18px',
        textAlign: 'center',
        fontSize: '13px',
        color: 'var(--dsw-alias-label-tertiary)',
        border: '1px dashed var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-md)',
      },
      panel: {
        height: '100%',
        overflowY: 'auto',
        padding: '24px clamp(16px, 3vw, 36px) 40px',
        boxSizing: 'border-box',
      },
      panelContent: {
        display: 'flex',
        flexDirection: 'column',
        gap: '20px',
        maxWidth: '1040px',
        margin: '0 auto',
      },
      stats: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '10px' },
      statLabel: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' },
      statValue: {
        fontSize: '22px',
        fontWeight: 600,
        fontVariantNumeric: 'tabular-nums',
        color: 'var(--dsw-alias-label-primary)',
      },
      sparkline: { display: 'flex', alignItems: 'flex-end', gap: '4px', height: '64px' },
      bar: {
        flex: 1,
        minWidth: 0,
        borderRadius: '2px 2px 0 0',
        background: 'var(--dsw-alias-state-business-primary)',
        opacity: 0.8,
      },
      barEmpty: { background: 'var(--dsw-alias-border-l3)', opacity: 0.5 },
      stack: {
        flex: 1,
        minWidth: 0,
        height: '100%',
        display: 'flex',
        flexDirection: 'column-reverse',
        justifyContent: 'flex-start',
        gap: '1px',
      },
      segment: { width: '100%', flexShrink: 0, borderRadius: '1px' },
      modelList: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: '10px' },
      modelHead: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 },
      dot: { width: '10px', height: '10px', borderRadius: '50%', flexShrink: 0 },
      modelName: {
        flex: 1,
        minWidth: 0,
        fontSize: '13px',
        color: 'var(--dsw-alias-label-primary)',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      modelTpmBox: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', flexShrink: 0 },
      modelTpm: { fontSize: '18px', fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-primary)' },
      miniSpark: { display: 'flex', alignItems: 'flex-end', gap: '2px', height: '36px' },
      miniBar: { flex: 1, minWidth: 0, borderRadius: '2px 2px 0 0', opacity: 0.85 },
      /* 会话开关：模型菜单项 + detail pane（对齐 DSH 内置团队模式的外观） */
      menuItem: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        width: '100%',
        height: '34px',
        padding: '0 8px',
        border: 0,
        borderRadius: 'var(--dsw-radius-md)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        lineHeight: '20px',
        cursor: 'pointer',
        textAlign: 'start',
      },
      menuLabel: { flex: 1, minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' },
      menuState: { flex: 'none', color: 'var(--dsw-alias-label-tertiary)' },
      menuChevron: { flex: 'none', width: '12px', height: '12px', color: 'var(--dsw-alias-label-tertiary)' },
      pane: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '16px' },
      paneRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px' },
      paneLabel: { fontSize: '13px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' },
      paneDescription: { margin: 0, fontSize: '12px', lineHeight: '1.6', color: 'var(--dsw-alias-label-secondary)' },
      switch: {
        position: 'relative',
        flexShrink: 0,
        width: '36px',
        height: '20px',
        padding: 0,
        border: 0,
        borderRadius: '10px',
        cursor: 'pointer',
        transition: 'background 0.2s',
      },
      switchOn: { background: 'var(--dsw-alias-brand-fill-primary, #4c6ef5)' },
      switchOff: { background: 'var(--dsw-alias-border-l3, #ccc)' },
      switchThumb: {
        position: 'absolute',
        top: '2px',
        width: '16px',
        height: '16px',
        borderRadius: '50%',
        background: '#fff',
        transition: 'left 0.2s',
      },
      switchThumbOn: { left: '18px' },
      switchThumbOff: { left: '2px' },
    }

    // ---------------------------------------------------------------- 视图

    function TextField(props) {
      return h('label', { style: S.field },
        props.hideLabel === true ? null : h('span', { style: S.label }, props.label),
        h('input', {
          'aria-label': props.hideLabel === true ? props.label : undefined,
          type: 'text',
          value: props.value,
          placeholder: props.placeholder,
          disabled: props.disabled,
          spellCheck: false,
          autoComplete: 'off',
          style: props.invalid ? { ...S.input, ...S.inputInvalid } : S.input,
          onChange: (event) => props.onChange(event.target.value),
        }))
    }

    function Toggle(props) {
      return h('div', { style: S.toggleRow },
        h('label', { style: S.toggle },
          h('input', {
            type: 'checkbox',
            checked: props.checked,
            disabled: props.disabled,
            onChange: (event) => props.onChange(event.target.checked),
          }),
          props.label),
        props.hint === undefined ? null : h('span', { style: S.hint }, props.hint))
    }

    /**
     * 下拉选择框。`options` 是 `[{ value, label }]`，`groups` 是
     * `[{ label, options }]`（渲染成 optgroup）。当前值不在选项里时补一条
     * 标注「当前目录中不存在」的选项，避免历史配置被静默清空。
     */
    function SelectField(props) {
      const { label, value, options, groups, placeholder, disabled, invalid, onChange } = props
      const current = typeof value === 'string' ? value : ''
      const items = []
      if (placeholder !== undefined && current === '') {
        items.push({ value: '', label: placeholder, muted: true })
      }
      const known = groups !== undefined
        ? groups.some((group) => group.options.some((option) => option.value === current))
        : options.some((option) => option.value === current)
      if (current !== '' && !known) {
        items.push({
          value: current,
          label: props.missingLabel === undefined ? `${current}${props.missingSuffix ?? ''}` : props.missingLabel,
          muted: true,
        })
      }
      if (groups === undefined) {
        for (const option of options) items.push(option)
      }
      const option = (item) => h('option', {
        key: item.value,
        value: item.value,
        style: item.muted === true ? { color: 'var(--dsw-alias-label-tertiary)' } : undefined,
      }, item.label)
      const empty = groups === undefined ? options.length === 0 : groups.length === 0
      return h('label', { style: S.field },
        props.hideLabel === true ? null : h('span', { style: S.label }, label),
        h('select', {
          'aria-label': props.hideLabel === true ? label : undefined,
          title: props.hint,
          value: current,
          disabled: disabled === true || empty,
          style: invalid ? { ...S.input, ...S.select, ...S.inputInvalid } : { ...S.input, ...S.select },
          onChange: (event) => onChange(event.target.value),
        },
        items.map(option),
        groups === undefined
          ? null
          : groups.map((group) => h('optgroup', { key: group.label, label: group.label },
            group.options.map(option)))))
    }

    /**
     * 备选行里的指标：该模型最近 60 秒的 TPM，以及它最近一次调用的生成速度。
     * 速度是「最近一次」而非平均，所以读数会随时间变旧——超过 3 分钟就淡色显示并标注观测时刻，
     * 免得把几分钟前的旧数字当成此刻的速度。
     */
    function RowMetrics(props) {
      const { stats, speed, now, t } = props
      const tokens = typeof stats?.tokens === 'number' ? stats.tokens : 0
      const throughput = typeof speed?.throughput === 'number' ? speed.throughput : undefined
      const age = typeof now === 'number' && typeof speed?.ts === 'number' ? Math.max(0, now - speed.ts) : undefined
      const stale = age !== undefined && age > SPEED_STALE_MS
      const speedTitle = throughput === undefined ? t('speedNone') : stale ? t('speedStale').replace('{age}', formatAge(age)) : t('speedLive')
      return h('div', { style: S.metricCell, title: t('speedHint') },
        h('div', { style: S.metrics },
          h('span', { style: tokens > 0 ? S.metricTpm : { ...S.metricTpm, ...S.metricIdle }, title: t('tpmHint') },
            `${t('usageTpmShort')} ${formatNumber(tokens)}`),
          h('span', {
            style: throughput === undefined || stale ? S.metricIdle : S.metric,
            title: speedTitle,
          }, throughput === undefined ? '—' : `${formatRate(throughput)} ${t('tokPerSec')}`)))
    }

    /**
     * 一行备选模型：模型（提供方作分组标题的平铺下拉）/ 推理强度 / 实时指标 + 调序删除按钮。
     * 目录不可用时退回提供方 + 模型两个文本框。
     * 序号是拖动手柄：只有它可拖动，行内的下拉与输入框仍能正常点选。
     */
    function FallbackRowView(props) {
      const { row, index, count, editable, stats, speed, now, catalog, t, drag } = props
      const first = index === 0
      const last = index === count - 1
      const provider = row.provider.trim()
      const model = row.model.trim()
      // 目录可用时用下拉选择（避免手打错 provider/model）；不可用时退回文本输入
      const pick = catalog.ready
      const efforts = pick ? catalog.effortsOf(provider, model) : []
      const dragging = drag !== null && drag !== undefined && drag.from === index
      const dropTarget = drag !== null && drag !== undefined && drag.over === index && drag.from !== index
      return h('div', {
        style: {
          ...S.rowGrid,
          ...S.row,
          ...(index === 0 ? null : S.rowDivided),
          ...(dragging ? S.rowDragging : null),
          ...(dropTarget ? S.rowDropTarget : null),
        },
        onDragOver: (event) => props.onDragOver(event, index),
        onDrop: (event) => props.onDrop(event, index),
        onDragEnd: () => props.onDragEnd(),
      },
        h('span', {
          style: editable ? { ...S.rank, ...S.dragHandle } : S.rank,
          title: editable ? t('dragHint') : undefined,
          draggable: editable ? true : undefined,
          onDragStart: (event) => props.onDragStart(event, index),
        }, String(index + 1)),
        pick
          ? h(SelectField, {
            hideLabel: true,
            label: t('model'),
            value: encodeRoute(row.provider, row.model),
            groups: catalog.modelGroups,
            placeholder: t('selectModel'),
            missingLabel: `${routeLabel(row.provider, row.model)}${t('missingOption')}`,
            disabled: !editable,
            invalid: provider.length === 0 || model.length === 0,
            // 换模型时清空推理强度，避免留下上一个模型下的档位 ID
            onChange: (value) => {
              const next = decodeRoute(value)
              props.onField(index, { provider: next.provider, model: next.model, reasoningEffort: '' })
            },
          })
          : h('div', { style: S.pair },
            h(TextField, {
              label: t('provider'),
              value: row.provider,
              placeholder: t('providerHint'),
              disabled: !editable,
              invalid: provider.length === 0,
              onChange: (value) => props.onField(index, { provider: value }),
            }),
            h(TextField, {
              label: t('model'),
              value: row.model,
              placeholder: t('modelHint'),
              disabled: !editable,
              invalid: model.length === 0,
              onChange: (value) => props.onField(index, { model: value }),
            })),
        pick
          ? h(SelectField, {
            hideLabel: true,
            label: efforts.length > 0 ? t('effort') : t('effortUnsupported'),
            hint: efforts.length > 0 ? undefined : t('effortUnsupportedHint'),
            value: row.reasoningEffort,
            options: efforts,
            placeholder: efforts.length > 0 ? undefined : t('effortUnsupported'),
            disabled: !editable || efforts.length === 0,
            onChange: (value) => props.onField(index, { reasoningEffort: value }),
          })
          : h(TextField, {
            hideLabel: true,
            label: t('effort'),
            value: row.reasoningEffort,
            placeholder: t('effortHint'),
            disabled: !editable,
            onChange: (value) => props.onField(index, { reasoningEffort: value }),
          }),
        h(RowMetrics, { stats, speed, now, t }),
        h('div', { style: S.actionsCell },
          h('div', { style: S.actions },
            h('button', {
              type: 'button',
              title: t('moveUp'),
              'aria-label': t('moveUp'),
              disabled: !editable || first,
              style: first ? { ...S.iconButton, ...S.buttonDisabled } : S.iconButton,
              onClick: () => props.onMove(index, -1),
            }, '↑'),
            h('button', {
              type: 'button',
              title: t('moveDown'),
              'aria-label': t('moveDown'),
              disabled: !editable || last,
              style: last ? { ...S.iconButton, ...S.buttonDisabled } : S.iconButton,
              onClick: () => props.onMove(index, 1),
            }, '↓'),
            h('button', {
              type: 'button',
              title: t('remove'),
              'aria-label': t('remove'),
              disabled: !editable,
              style: { ...S.iconButton, ...S.iconDanger },
              onClick: () => props.onRemove(index),
            }, '✕'))))
    }

    /**
     * 订阅一份 ConfigForm。`getSnapshot`/`subscribe` 是类方法，直接当回调传会丢掉
     * `this`（`this.store` 为 undefined 直接抛错，整块面板就白屏了），必须包一层。
     */
    function bindForm(form) {
      return {
        subscribe: (listener) => form.subscribe(listener),
        getSnapshot: () => form.getSnapshot(),
      }
    }

    function useFormSnapshot(form) {
      const bound = React.useMemo(() => bindForm(form), [form])
      return React.useSyncExternalStore(bound.subscribe, bound.getSnapshot, bound.getSnapshot)
    }

    /** 表单缺失时的兜底页面（插件未激活/配置未暴露给浏览器端）。 */
    function UnavailableSection(props) {
      const { t } = props
      return h('div', { style: S.page },
        h('div', { style: S.heading },
          h('div', { style: S.title }, t('title')),
          h('div', { style: S.intro }, t('intro'))),
        h('div', { style: S.empty }, t('unavailable')))
    }

    function FallbackSection(props) {
      if (props.form === undefined || props.form === null) return h(UnavailableSection, props)
      return h(FallbackEditor, props)
    }

    /**
     * 批量添加：从模型目录里一次勾选多个模型，追加到备选列表末尾。
     * 列表里已有的模型标为「已在列表中」且不可再选；支持搜索与按提供方整组勾选。
     * 搜索只过滤显示，已勾选的项不会因为搜不到而丢失。
     */
    function BatchAddPicker(props) {
      const { modelGroupList, rows, t, onAdd, onClose } = props
      const [query, setQuery] = React.useState('')
      const [picked, setPicked] = React.useState(() => new Set())
      const all = React.useMemo(() => batchCandidates(modelGroupList, rows), [modelGroupList, rows])
      const items = React.useMemo(() => filterBatchCandidates(all, query), [all, query])
      const groups = React.useMemo(() => batchGroups(items), [items])
      const shownSelectable = items.filter((item) => !item.added)
      // 实际会添加的项：已勾选且不在列表里（搜索过滤掉但已勾选的也算）
      const chosen = all.filter((item) => !item.added && picked.has(item.value))

      const selectShown = () => setPicked((previous) => new Set([...previous, ...shownSelectable.map((item) => item.value)]))
      const clearPicked = () => setPicked(new Set())
      const toggleGroup = (selectable, checked) => setPicked((previous) => {
        const next = new Set(previous)
        for (const item of selectable) {
          if (checked) next.add(item.value)
          else next.delete(item.value)
        }
        return next
      })
      const toggleOne = (item, checked) => setPicked((previous) => {
        const next = new Set(previous)
        if (checked) next.add(item.value)
        else next.delete(item.value)
        return next
      })

      return h('div', { style: S.batchPanel },
        h('div', { style: S.batchToolbar },
          h('div', { style: S.batchSearch },
            h(TextField, {
              hideLabel: true,
              label: t('batchSearch'),
              value: query,
              placeholder: t('batchSearch'),
              onChange: setQuery,
            })),
          h('button', {
            type: 'button',
            style: S.button,
            disabled: shownSelectable.length === 0,
            onClick: selectShown,
          }, t('batchSelectVisible')),
          h('button', {
            type: 'button',
            style: S.button,
            disabled: picked.size === 0,
            onClick: clearPicked,
          }, t('batchClear'))),
        items.length === 0
          ? h('div', { style: S.hint }, t('batchEmpty'))
          : h('div', { style: S.batchList },
            ...groups.map((group) => {
              const selectable = group.items.filter((item) => !item.added)
              const whole = selectable.length > 0 && selectable.every((item) => picked.has(item.value))
              return [
                h('label', { key: `group:${group.provider}`, style: S.batchGroup },
                  h('input', {
                    type: 'checkbox',
                    checked: whole,
                    disabled: selectable.length === 0,
                    onChange: () => toggleGroup(selectable, !whole),
                  }),
                  group.label),
                ...group.items.map((item) => h('label', {
                  key: item.value,
                  style: item.added ? { ...S.batchItem, ...S.batchItemAdded } : S.batchItem,
                },
                  h('input', {
                    type: 'checkbox',
                    checked: item.added || picked.has(item.value),
                    disabled: item.added,
                    onChange: (event) => toggleOne(item, event.target.checked),
                  }),
                  item.label,
                  item.added ? h('span', { style: S.hint }, `（${t('batchAlreadyAdded')}）`) : null)),
              ]
            })),
        h('div', { style: S.batchFooter },
          h('span', { style: S.status }, t('batchSelected').replace('{count}', String(chosen.length))),
          h('button', {
            type: 'button',
            disabled: chosen.length === 0,
            style: chosen.length > 0 ? S.buttonPrimary : { ...S.buttonPrimary, ...S.buttonDisabled },
            onClick: () => onAdd([...picked]),
          }, t('batchAddSelected')),
          h('button', { type: 'button', style: S.button, onClick: onClose }, t('batchCancel'))))
    }

    function FallbackEditor(props) {
      const { form, t } = props
      const snapshot = useFormSnapshot(form)
      const [draft, setDraft] = React.useState(null)
      const [phase, setPhase] = React.useState('idle')
      // 拖动排序：记录「正在拖第几行」与「指针当前悬停在第几行」
      const [drag, setDrag] = React.useState(null)
      // 批量添加面板是否展开
      const [batchOpen, setBatchOpen] = React.useState(false)
      const usage = useUsage()
      const usageData = usage.data
      const models = useModels()
      // 目录可用时行内用下拉选择；读取失败或为空时退回手动输入
      const catalog = React.useMemo(() => ({
        ready: models.phase === 'ready' && models.groups.length > 0,
        // 一个下拉平铺所有模型，提供方只作为 optgroup 标题（与设置里的模型选择器一致）
        modelGroups: modelGroups(models.groups),
        effortsOf: (provider, model) => effortOptions(models.groups, provider, model, t('effortDefault')),
      }), [models, t])
      // 备选列表每行按 provider/model 认领自己的实时统计（TPM）与累计生成速度
      const statsByRoute = React.useMemo(() => indexByRoute(usageData?.models), [usageData])
      const speedByRoute = React.useMemo(() => indexByRoute(usageData?.speed), [usageData])

      const base = React.useMemo(() => baseOf(snapshot), [snapshot])
      const current = draft ?? base
      const editable = snapshot.status === 'ready' && snapshot.writable

      const edit = React.useCallback((mutate) => {
        setPhase('idle')
        setDraft((previous) => mutate(previous ?? base))
      }, [base])

      const setRow = (index, patch) => {
        edit((state) => ({
          ...state,
          rows: state.rows.map((row, at) => (at === index ? { ...row, ...patch } : row)),
        }))
      }

      const move = (index, delta) => {
        edit((state) => {
          const target = index + delta
          if (target < 0 || target >= state.rows.length) return state
          const rows = state.rows.slice()
          const [row] = rows.splice(index, 1)
          rows.splice(target, 0, row)
          return { ...state, rows }
        })
      }

      /** 开始拖动：只认序号手柄发起的拖动，拖动影像显示整行。 */
      const startDrag = (event, index) => {
        if (!editable) return
        const transfer = event.dataTransfer
        if (transfer) {
          transfer.effectAllowed = 'move'
          // Firefox 不设置数据就不会真正开始拖动
          transfer.setData('text/plain', String(index))
          const row = event.currentTarget?.parentElement
          if (row && typeof transfer.setDragImage === 'function') {
            transfer.setDragImage(row, 12, row.clientHeight / 2)
          }
        }
        setDrag({ from: index, over: index })
      }

      /** 指针悬停在某行上：只有本面板发起的拖动才接受，并记录落点。 */
      const hoverDrag = (event, index) => {
        if (drag === null) return
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        setDrag((previous) => (previous === null || previous.over === index ? previous : { ...previous, over: index }))
      }

      /** 松手：把拖动行移到落点行的位置（原地不动则什么都不做）。 */
      const dropDrag = (event, index) => {
        if (drag === null) return
        event.preventDefault()
        const from = drag.from
        setDrag(null)
        if (from === index) return
        edit((state) => ({ ...state, rows: reorderRows(state.rows, from, index) }))
      }

      const invalid = current.rows.some(
        (row) => row.provider.trim().length === 0 || row.model.trim().length === 0,
      )
      const dirty = draft !== null && planOps(current, base).length > 0

      const save = async () => {
        if (!editable || invalid || snapshot.revision === undefined) return
        const ops = planOps(current, base)
        if (ops.length === 0) {
          setDraft(null)
          return
        }
        setPhase('saving')
        const ok = await form.mutate(ops, snapshot.revision)
        if (ok) {
          setDraft(null)
          setPhase('saved')
        } else {
          setPhase('failed')
        }
      }

      const restore = async () => {
        const ops = restoreOps(snapshot.user)
        if (!editable || ops.length === 0 || snapshot.revision === undefined) return
        setPhase('saving')
        const ok = await form.mutate(ops, snapshot.revision)
        if (ok) {
          setDraft(null)
          setPhase('saved')
        } else {
          setPhase('failed')
        }
      }

      const header = h('div', { style: S.heading },
        h('div', { style: S.title }, t('title')),
        h('div', { style: S.intro }, t('intro')),)

      if (snapshot.status === 'loading' || snapshot.status === 'unavailable' || !snapshot.writable) {
        const message = snapshot.status === 'loading'
          ? t('loading')
          : snapshot.status === 'unavailable'
            ? t('unavailable')
            : t('readOnly')
        return h('div', { style: S.page }, header, h('div', { style: S.empty }, message))
      }

      const list = current.rows.length === 0
        ? h('div', { style: S.empty }, t('empty'))
        : h('div', { style: S.card },
          h('div', { style: S.list, role: 'table' },
            h('div', { style: { ...S.rowGrid, ...S.rowHead }, role: 'row' },
              h('span', null),
              h('span', { role: 'columnheader' }, t('model')),
              h('span', { role: 'columnheader' }, t('effort')),
              h('span', { role: 'columnheader' }, t('usageLastMinute')),
              h('span', null)),
            ...current.rows.map((row, index) => h(FallbackRowView, {
              key: `row-${index}`,
              row,
              index,
              count: current.rows.length,
              editable,
              stats: statsByRoute.get(`${row.provider.trim()}/${row.model.trim()}`),
              speed: speedByRoute.get(`${row.provider.trim()}/${row.model.trim()}`),
              now: usageData?.now,
              catalog,
              t,
              drag,
              onDragStart: startDrag,
              onDragOver: hoverDrag,
              onDrop: dropDrag,
              onDragEnd: () => setDrag(null),
              onField: setRow,
              onMove: move,
              onRemove: (at) => edit((state) => ({
                ...state,
                rows: state.rows.filter((_, position) => position !== at),
              })),
            }))))
      return h('div', { style: S.page },
        header,
        h('div', { style: S.hint }, t(current.strategy === 'order' ? 'orderHint' : 'smartHint')),
        catalog.ready
          ? null
          : h('div', { style: S.hint }, models.phase === 'failed' ? t('catalogUnavailable') : t('catalogLoading')),
        list,
        invalid ? h('div', { style: S.statusError }, t('invalidRow')) : null,
        h('div', { style: S.actions },
          h('button', {
            type: 'button',
            disabled: !editable,
            style: editable ? S.button : { ...S.button, ...S.buttonDisabled },
            onClick: () => edit((state) => ({
              ...state,
              rows: [...state.rows, { provider: '', model: '', reasoningEffort: '' }],
            })),
          }, t('add')),
          h('button', {
            type: 'button',
            'aria-expanded': batchOpen,
            disabled: !editable || !catalog.ready,
            title: catalog.ready ? t('batchAddHint') : t('catalogUnavailable'),
            style: editable && catalog.ready ? S.button : { ...S.button, ...S.buttonDisabled },
            onClick: () => setBatchOpen((open) => !open),
          }, t('batchAdd'))),
        batchOpen && editable && catalog.ready
          ? h(BatchAddPicker, {
            modelGroupList: catalog.modelGroups,
            rows: current.rows,
            t,
            onAdd: (picks) => {
              edit((state) => ({ ...state, rows: appendBatchRows(state.rows, picks) }))
              setBatchOpen(false)
            },
            onClose: () => setBatchOpen(false),
          })
          : null,
        h('div', { style: S.card },
          h('div', { style: S.strategyRow },
            h(SelectField, {
              label: t('strategy'),
              value: current.strategy,
              options: [
                { value: 'order', label: t('strategyOrder') },
                { value: 'smart', label: t('strategySmart') },
              ],
              disabled: !editable,
              onChange: (value) => edit((state) => ({ ...state, strategy: value === 'order' ? 'order' : 'smart' })),
            }),
            h('span', { style: S.hint },
              t(current.strategy === 'order' ? 'strategyOrderHint' : 'strategySmartHint'))),
          h(Toggle, {
            label: t('rateLimitOnly'),
            hint: t('rateLimitOnlyHint'),
            checked: current.mode !== 'all',
            disabled: !editable,
            onChange: (checked) => edit((state) => ({ ...state, mode: checked ? 'rate-limit' : 'all' })),
          }),
          h(Toggle, {
            label: t('skipRetryOnTpm'),
            hint: t('skipRetryOnTpmHint'),
            checked: current.skipRetryOnTpm,
            disabled: !editable,
            onChange: (checked) => edit((state) => ({ ...state, skipRetryOnTpm: checked })),
          }),
          h(Toggle, {
            label: t('resetOnSuccess'),
            hint: t('resetOnSuccessHint'),
            checked: current.resetOnSuccess,
            disabled: !editable,
            onChange: (checked) => edit((state) => ({ ...state, resetOnSuccess: checked })),
          }),
          h(Toggle, {
            label: t('includeSubagents'),
            hint: t('includeSubagentsHint'),
            checked: current.includeSubagents,
            disabled: !editable,
            onChange: (checked) => edit((state) => ({ ...state, includeSubagents: checked })),
          })),
        h('div', { style: S.footer },
          h('button', {
            type: 'button',
            disabled: !dirty || invalid || phase === 'saving',
            style: dirty && !invalid && phase !== 'saving'
              ? S.buttonPrimary
              : { ...S.buttonPrimary, ...S.buttonDisabled },
            onClick: () => { void save() },
          }, phase === 'saving' ? t('saving') : t('save')),
          h('button', {
            type: 'button',
            disabled: !editable || phase === 'saving' || restoreOps(snapshot.user).length === 0,
            style: S.button,
            onClick: () => { void restore() },
          }, t('reset')),
          phase === 'saved' ? h('span', { style: S.status }, t('saved')) : null,
          phase === 'failed' ? h('span', { style: S.statusError }, t('saveFailed')) : null))
    }

    /** 千分位格式化，容忍缺失/非法数字。 */
    function formatNumber(value) {
      return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : '0'
    }

    /** 分模型配色：按排名循环取色，柱状图分段与模型卡片保持一致。 */
    const PALETTE = ['#3b82f6', '#f59e0b', '#10b981', '#ef4444', '#8b5cf6', '#06b6d4', '#ec4899', '#84cc16']

    function modelColor(index) {
      return PALETTE[index % PALETTE.length]
    }

    /** 模型自己的逐桶 token 序列；Host 未提供或长度不足时补零。 */
    function modelBuckets(model, buckets) {
      const raw = model?.series
      const out = new Array(buckets).fill(0)
      if (!Array.isArray(raw)) return out
      for (let at = 0; at < Math.min(buckets, raw.length); at += 1) {
        const value = raw[at]
        out[at] = typeof value === 'number' && Number.isFinite(value) ? value : 0
      }
      return out
    }

    /**
     * 堆叠柱状图数据：每个时间桶按模型切成若干段（0 token 的段省略），
     * 段高 = 该段 tokens / 全图峰值，峰值取各桶总量的最大值。
     */
    function stackedBars(models, buckets) {
      const rows = models.map((model, index) => ({ index, color: modelColor(index), tokens: modelBuckets(model, buckets) }))
      const bars = []
      let peak = 0
      for (let at = 0; at < buckets; at += 1) {
        const segments = []
        let total = 0
        for (const row of rows) {
          const value = row.tokens[at]
          if (!(value > 0)) continue
          total += value
          segments.push({ index: row.index, color: row.color, tokens: value })
        }
        peak = Math.max(peak, total)
        bars.push({ total, segments })
      }
      return { bars, peak }
    }

    /** 按 `provider/model` 给分模型统计（TPM 或生成速度）建索引，供备选列表行查自己的数据。 */
    function indexByRoute(list) {
      const map = new Map()
      for (const item of Array.isArray(list) ? list : []) {
        if (item === null || typeof item !== 'object') continue
        map.set(`${item.provider}/${item.model}`, item)
      }
      return map
    }

    /** 路由（provider + model）编码成下拉选项的 value：模型 ID 可能含 `/`，用 JSON 才安全。 */
    function encodeRoute(provider, model) {
      const at = String(provider ?? '').trim()
      const id = String(model ?? '').trim()
      return at === '' && id === '' ? '' : JSON.stringify([at, id])
    }

    /** 下拉选项的 value → { provider, model }；无法解析时按空路由处理。 */
    function decodeRoute(value) {
      if (typeof value !== 'string' || value === '') return { provider: '', model: '' }
      try {
        const parsed = JSON.parse(value)
        if (Array.isArray(parsed) && parsed.length === 2 && parsed.every((item) => typeof item === 'string')) {
          return { provider: parsed[0], model: parsed[1] }
        }
      } catch { /* 落回空路由 */ }
      return { provider: '', model: '' }
    }

    /** 路由的可读文案，用于「当前目录中不存在」的选项。 */
    function routeLabel(provider, model) {
      const at = String(provider ?? '').trim()
      const id = String(model ?? '').trim()
      if (at === '') return id
      if (id === '') return at
      return `${at} / ${id}`
    }

    /**
     * 目录 → 一个平铺的模型下拉：每个提供方是一个 optgroup，组内直接列出模型。
     * 与设置里的模型选择器一致，不必先选提供方再选模型。
     *
     * 选项文案是「分组 / 模型名称」：下拉收起时只显示选中项自己的文字，optgroup 标题
     * 不会跟着显示，不带分组前缀就分不清同名模型属于哪个通道。
     */
    function modelGroups(groups) {
      return (Array.isArray(groups) ? groups : [])
        .filter((group) => group !== null && typeof group === 'object' && typeof group.id === 'string')
        .map((group) => {
          const groupLabel = typeof group.name === 'string' && group.name !== group.id ? group.name : group.id
          return {
            label: groupLabel,
            options: (Array.isArray(group.models) ? group.models : [])
              .filter((model) => model !== null && typeof model === 'object' && typeof model.id === 'string')
              .map((model) => {
                const modelLabel = typeof model.name === 'string' && model.name !== model.id ? model.name : model.id
                return { value: encodeRoute(group.id, model.id), label: `${groupLabel} / ${modelLabel}` }
              }),
          }
        })
        .filter((group) => group.options.length > 0)
    }

    /**
     * 批量添加的候选清单：目录里的全部模型，保持目录顺序。
     * 备选列表里已有的路由标记为已添加（不可再选）。
     */
    function batchCandidates(modelGroupList, rows) {
      const present = new Set(
        (Array.isArray(rows) ? rows : [])
          .map((row) => encodeRoute(row?.provider, row?.model))
          .filter((value) => value !== '')
      )
      const out = []
      for (const group of Array.isArray(modelGroupList) ? modelGroupList : []) {
        for (const option of Array.isArray(group?.options) ? group.options : []) {
          const route = decodeRoute(option.value)
          if (route.provider === '' || route.model === '') continue
          out.push({
            value: option.value,
            label: option.label,
            group: group.label,
            provider: route.provider,
            model: route.model,
            added: present.has(option.value),
          })
        }
      }
      return out
    }

    /** 按搜索词过滤候选（不区分大小写，匹配显示名、提供方 ID 与模型 ID）；空搜索词原样返回。 */
    function filterBatchCandidates(candidates, query) {
      const needle = String(query ?? '').trim().toLowerCase()
      if (needle === '') return candidates
      return candidates.filter((item) => `${item.label} ${item.provider} ${item.model}`.toLowerCase().includes(needle))
    }

    /** 候选按提供方分组，保持原顺序。 */
    function batchGroups(candidates) {
      const groups = []
      const byProvider = new Map()
      for (const item of Array.isArray(candidates) ? candidates : []) {
        let group = byProvider.get(item.provider)
        if (group === undefined) {
          group = { provider: item.provider, label: item.group, items: [] }
          byProvider.set(item.provider, group)
          groups.push(group)
        }
        group.items.push(item)
      }
      return groups
    }

    /**
     * 把批量选中的路由追加到列表末尾：跳过列表里已有的路由与重复项，推理强度留空（适配器默认）。
     * 没有可追加的返回原数组（同一引用）。
     */
    function appendBatchRows(rows, picks) {
      const present = new Set(
        (Array.isArray(rows) ? rows : []).map((row) => encodeRoute(row?.provider, row?.model))
      )
      const additions = []
      for (const pick of Array.isArray(picks) ? picks : []) {
        const route = decodeRoute(pick)
        if (route.provider === '' || route.model === '') continue
        const key = encodeRoute(route.provider, route.model)
        if (present.has(key)) continue
        present.add(key)
        additions.push({ provider: route.provider, model: route.model, reasoningEffort: '' })
      }
      return additions.length === 0 ? rows : [...rows, ...additions]
    }

    /** 目录 → 某个模型声明的推理强度选项；空字符串代表「适配器默认」。 */
    function effortOptions(groups, provider, model, defaultLabel) {
      const group = (Array.isArray(groups) ? groups : []).find(
        (item) => item !== null && typeof item === 'object' && item.id === provider,
      )
      const models = group !== undefined && Array.isArray(group.models) ? group.models : []
      const entry = models.find((item) => item !== null && typeof item === 'object' && item.id === model)
      const efforts = entry?.reasoning !== undefined && Array.isArray(entry.reasoning.efforts)
        ? entry.reasoning.efforts
        : []
      if (efforts.length === 0) return []
      return [
        { value: '', label: defaultLabel },
        ...efforts
          .filter((effort) => effort !== null && typeof effort === 'object' && typeof effort.id === 'string')
          .map((effort) => ({
            value: effort.id,
            label: typeof effort.name === 'string' && effort.name !== effort.id ? `${effort.name}（${effort.id}）` : effort.id,
          })),
      ]
    }

    /** 生成速度显示：≥100 取整加千分位，否则保留 1 位小数。 */
    function formatRate(value) {
      return value >= 100 ? formatNumber(Math.round(value)) : value.toFixed(1)
    }

    /** 把毫秒时长说成人话（秒 / 分钟），用于标注速度读数的观测时刻。 */
    function formatAge(ms) {
      const seconds = Math.max(0, Math.round(ms / 1000))
      if (seconds < 60) return `${seconds}s`
      const minutes = Math.round(seconds / 60)
      return minutes < 60 ? `${minutes}min` : `${Math.round(minutes / 60)}h`
    }

    /**
     * 调用量共享 store：主面板、设置页与备选列表行都读同一份数据，整个页面只有一个
     * 2 秒轮询器（最后一个订阅者退出时停止）。请求失败时保留上一份数据并标记不可用。
     */
    const usageStore = (() => {
      let state = { phase: 'loading', data: null }
      const listeners = new Set()
      let timer = null
      let inFlight = false
      const notify = () => {
        for (const listener of listeners) listener()
      }
      const pull = async () => {
        if (inFlight) return
        inFlight = true
        try {
          const response = await fetch(STATS_URL, {
            headers: { accept: 'application/json' },
            cache: 'no-store',
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          state = { phase: 'ready', data: await response.json() }
        } catch {
          state = { phase: 'failed', data: state.data }
        } finally {
          inFlight = false
        }
        notify()
      }
      return {
        subscribe(listener) {
          listeners.add(listener)
          if (listeners.size === 1) {
            void pull()
            timer = setInterval(() => { void pull() }, 2000)
          }
          return () => {
            listeners.delete(listener)
            if (listeners.size === 0 && timer !== null) {
              clearInterval(timer)
              timer = null
            }
          }
        },
        getSnapshot: () => state,
      }
    })()

    /** 订阅共享调用量 store（2 秒轮询，多个组件共用一个轮询器）。 */
    function useUsage() {
      return React.useSyncExternalStore(usageStore.subscribe, usageStore.getSnapshot, usageStore.getSnapshot)
    }

    /**
     * 可选模型目录的共享 store：只在页面用到备选表单时轮询，30 秒一次。
     * 目录取不到时 phase 为 'failed'，调用方退回手动输入。
     */
    const modelsStore = (() => {
      let state = { phase: 'loading', groups: [], failures: [] }
      const listeners = new Set()
      let timer = null
      let inFlight = false
      const notify = () => {
        for (const listener of listeners) listener()
      }
      const pull = async () => {
        if (inFlight) return
        inFlight = true
        try {
          const response = await fetch(MODELS_URL, {
            headers: { accept: 'application/json' },
            cache: 'no-store',
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const body = await response.json()
          state = {
            phase: 'ready',
            groups: Array.isArray(body.groups) ? body.groups : [],
            failures: Array.isArray(body.failures) ? body.failures : [],
          }
        } catch {
          state = { ...state, phase: 'failed' }
        } finally {
          inFlight = false
        }
        notify()
      }
      return {
        subscribe(listener) {
          listeners.add(listener)
          if (listeners.size === 1) {
            void pull()
            timer = setInterval(() => { void pull() }, MODELS_POLL_MS)
          }
          return () => {
            listeners.delete(listener)
            if (listeners.size === 0 && timer !== null) {
              clearInterval(timer)
              timer = null
            }
          }
        },
        getSnapshot: () => state,
      }
    })()

    /** 订阅可选模型目录。 */
    function useModels() {
      return React.useSyncExternalStore(modelsStore.subscribe, modelsStore.getSnapshot, modelsStore.getSnapshot)
    }

    /**
     * 会话级开关的共享 store：第一次订阅时从 Host 读一次关闭集合，之后靠乐观更新。
     * 打开/关闭的目标都是"当前对话的根会话"，由 Host 侧注解子代理树，
     * 这里只需把 sessionId 交给路由。
     */
    const sessionFlagsStore = (() => {
      let state = { phase: 'loading', off: [] }
      const listeners = new Set()
      const notify = () => {
        for (const listener of listeners) listener()
      }
      const pull = async () => {
        try {
          const response = await fetch(SESSION_FLAGS_URL, {
            headers: { accept: 'application/json' },
            cache: 'no-store',
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const body = await response.json()
          state = { phase: 'ready', off: Array.isArray(body.off) ? body.off : [] }
        } catch {
          state = { ...state, phase: 'failed' }
        }
        notify()
      }
      return {
        subscribe(listener) {
          listeners.add(listener)
          if (listeners.size === 1) void pull()
          return () => {
            listeners.delete(listener)
          }
        },
        getSnapshot: () => state,
        /** 乐观写入：先改本地状态，请求失败时回读并抛错，交给调用方提示。 */
        setOff: async (sessionId, off) => {
          const previous = state
          const next = new Set(state.off)
          if (off) next.add(sessionId)
          else next.delete(sessionId)
          state = { phase: state.phase, off: [...next] }
          notify()
          try {
            const response = await fetch(SESSION_FLAGS_URL, {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify({ sessionId, off }),
            })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
          } catch (error) {
            state = previous
            notify()
            throw error
          }
        },
      }
    })()

    /** 订阅会话级开关集合。 */
    function useSessionFlags() {
      return React.useSyncExternalStore(
        sessionFlagsStore.subscribe,
        sessionFlagsStore.getSnapshot,
        sessionFlagsStore.getSnapshot,
      )
    }

    /** 单个模型的统计卡片：颜色点 + 名称 + 该模型 TPM + 迷你柱状 + 调用次数/均值。 */
    function ModelCard(props) {
      const { model, index, buckets, speed, t } = props
      const color = modelColor(index)
      const values = modelBuckets(model, buckets)
      const calls = typeof model.calls === 'number' ? model.calls : 0
      const tokens = typeof model.tokens === 'number' ? model.tokens : 0
      const throughput = typeof speed?.throughput === 'number' ? speed.throughput : undefined
      const top = values.reduce((max, value) => Math.max(max, value), 0)
      const bars = values.map((value, at) => {
        const height = top > 0 && value > 0 ? Math.max(6, Math.round((value / top) * 100)) : 6
        return h('div', {
          key: `m-${at}`,
          title: `${formatNumber(value)} tokens`,
          style: { ...S.miniBar, height: `${height}%`, background: value > 0 ? color : 'var(--dsw-alias-border-l3)' },
        })
      })
      return h('div', { style: S.card },
        h('div', { style: S.modelHead },
          h('span', { style: { ...S.dot, background: color } }),
          h('span', { style: S.modelName, title: `${model.provider}/${model.model}` }, `${model.provider} / ${model.model}`),
          h('div', { style: S.modelTpmBox },
            h('div', { style: S.modelTpm }, formatNumber(tokens)),
            h('div', { style: S.statLabel }, 'TPM'))),
        h('div', { style: S.miniSpark }, bars),
        h('div', { style: S.hint },
          `${t('usageCalls')} ${formatNumber(calls)} · ${t('usageAvg')} ${formatNumber(calls > 0 ? Math.round(tokens / calls) : 0)}`
          + (throughput === undefined ? '' : ` · ${t('speed')} ${formatRate(throughput)} ${t('tokPerSec')}`)))
    }

    /** 按模型分段堆叠的 5 秒柱状图；段高 = 该段 tokens / 全图峰值。 */
    function StackedBars(props) {
      const { bars, peak } = props
      const items = bars.map((bar, index) => {
        if (bar.segments.length === 0) {
          return h('div', { key: `bar-${index}`, title: '0 tokens', style: { ...S.stack, ...S.barEmpty, height: '3%' } })
        }
        const segments = bar.segments.map((segment) => h('div', {
          key: `seg-${segment.index}`,
          style: { ...S.segment, height: `${(segment.tokens / peak) * 100}%`, background: segment.color },
        }))
        return h('div', { key: `bar-${index}`, title: `${formatNumber(bar.total)} tokens`, style: S.stack }, segments)
      })
      return h('div', { style: S.sparkline }, items)
    }

    /** 最近一分钟调用量：总 TPM / 次数 / 均值 + 按模型分段的 5 秒柱状 + 分模型卡片。 */
    function UsageSection(props) {
      const { t } = props
      const state = useUsage()
      const data = state.data
      const ready = data !== null && typeof data === 'object'
      const calls = ready && typeof data.calls === 'number' ? data.calls : 0
      const tokens = ready && typeof data.tokens === 'number' ? data.tokens : 0
      const average = calls > 0 ? Math.round(tokens / calls) : 0
      const series = ready && Array.isArray(data.series) ? data.series : []
      const models = ready && Array.isArray(data.models) ? data.models : []
      const speedByRoute = indexByRoute(ready ? data.speed : [])
      // 柱状图按模型分段堆叠，颜色与下方「按模型统计」卡片一致
      const stacked = stackedBars(models, series.length)
      const peak = stacked.peak

      const stat = (label, value, hint) => h('div', { style: S.card },
        h('div', { style: S.statLabel }, label),
        h('div', { style: S.statValue }, value),
        hint === undefined ? null : h('div', { style: S.hint }, hint))

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        h('div', { style: S.heading },
          h('div', { style: S.title }, t('usageTitle')),
          h('div', { style: S.hint }, t('usageHint'))),
        state.phase === 'failed' && data === null
          ? h('div', { style: S.empty }, t('usageUnavailable'))
          : h('div', { style: S.stats },
            stat(t('usageTpm'), formatNumber(tokens), t('usageTpmHint')),
            stat(t('usageCalls'), formatNumber(calls), t('usageCallsHint')),
            stat(t('usageAvg'), formatNumber(average), t('usageAvgHint'))),
        state.phase === 'ready' && calls === 0 ? h('div', { style: S.hint }, t('usageEmpty')) : null,
        series.length === 0
          ? null
          : h('div', { style: S.card },
            h(StackedBars, { bars: stacked.bars, peak }),
            h('div', { style: S.hint }, t('usageSpark'))),
        models.length === 0
          ? null
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
            h('div', { style: S.heading },
              h('div', { style: S.title }, t('usageByModel')),
              h('div', { style: S.hint }, t('usageByModelHint'))),
            h('div', { style: S.modelList },
              ...models.map((model, index) => h(ModelCard, {
                key: `${model.provider}/${model.model}`,
                model,
                index,
                buckets: series.length,
                speed: speedByRoute.get(`${model.provider}/${model.model}`),
                t,
              }))))
      )
    }

    /** 左侧主面板：备选模型编辑表单 + 最近一分钟调用量。 */
    function SmartSwitchPanel(props) {
      return h('div', { style: S.panel },
        h('div', { style: S.panelContent },
          h(FallbackSection, props),
          h(UsageSection, { t: props.t })))
    }

    /** 导航里的小图标：上下交换的箭头。 */
    function SectionIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': true,
        style: { display: 'block' },
      },
      h('path', {
        d: 'M3.5 5.5h8M9 3l2.5 2.5L9 8',
        stroke: 'currentColor',
        strokeWidth: 1.2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }),
      h('path', {
        d: 'M12.5 10.5h-8M7 8l-2.5 2.5L7 13',
        stroke: 'currentColor',
        strokeWidth: 1.2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }))
    }

    /**
     * 模型菜单里的会话开关摘要项。与 DSH 内置「团队模式」同级：
     * 点它打开 detail pane，不在这里直接切换（避免误触）。
     * 子代理会话不显示——开关作用于根会话，由 Host 注解整棵子树。
     */
    function SmartSwitchMenuItem(props) {
      const isChild = props.useSession((snapshot) => snapshot.subagent !== null)
      const listedChild = props.useSessions((state) => state.byId[props.sessionId]?.origin === 'subagent')
      if (isChild || listedChild) return null
      const flags = useSessionFlags()
      const off = new Set(flags.off)
      const enabled = !off.has(props.sessionId)
      return h('button', {
        type: 'button',
        role: 'menuitem',
        'data-model-menu-pane': 'model-smart-switch',
        disabled: props.locked === true,
        style: { ...S.menuItem },
        onClick: () => props.openPane({ key: 'model-smart-switch', title: props.t('menuTitle') }),
      },
      h('span', { style: S.menuLabel }, props.t('menuTitle')),
      h('span', { style: S.menuState }, props.t(enabled ? 'menuOn' : 'menuOff')),
      h('svg', {
        width: 12,
        height: 12,
        'data-icon': 'dsw-icon-chevron-right-outline-regular',
        'aria-hidden': true,
        style: S.menuChevron,
      }, h('use', { href: '#dsw-icon-chevron-right-outline-regular' })))
    }

    /** 模型菜单 detail pane 里的会话开关：手写 role="switch"（本插件只依赖 react 自身）。 */
    function SmartSwitchPane(props) {
      const isChild = props.useSession((snapshot) => snapshot.subagent !== null)
      const listedChild = props.useSessions((state) => state.byId[props.sessionId]?.origin === 'subagent')
      if (isChild || listedChild) return null
      const flags = useSessionFlags()
      const off = new Set(flags.off)
      const enabled = !off.has(props.sessionId)
      const pending = React.useRef(false)
      const toggle = () => {
        if (pending.current === true) return
        pending.current = true
        // enabled=true 表示当前开启：点击后要关闭，所以写入 off=true；
        // enabled=false 表示当前关闭：点击后要开启，所以写入 off=false。
        void sessionFlagsStore.setOff(props.sessionId, enabled).catch(() => {
          props.reportFailure(props.t('paneFailed'))
        }).finally(() => { pending.current = false })
      }
      const descriptionId = React.useId()
      return h('div', { style: S.pane },
        h('div', { style: S.paneRow },
          h('span', { style: S.paneLabel }, props.t('paneLabel')),
          h('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': enabled,
            'aria-label': props.t('paneLabel'),
            'aria-describedby': descriptionId,
            disabled: props.locked === true || flags.phase === 'loading',
            autoFocus: true,
            style: { ...S.switch, ...(enabled ? S.switchOn : S.switchOff) },
            onClick: () => toggle(),
          }, h('span', { style: { ...S.switchThumb, ...(enabled ? S.switchThumbOn : S.switchThumbOff) } }))),
        h('p', { id: descriptionId, style: S.paneDescription }, props.t('paneDescription')))
    }

    // ---------------------------------------------------------------- 注册

    const inject = ['slots', 'locale', 'configForms']

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), `${NS}: dictionaries`)
      const t = ctx.locale.bind(NS)
      const form = ctx.configForms.get(ENTRY_ID)
      const injected = () => ({ form, t })

      // 左侧主菜单入口与它的整页主面板：两个 ID 必须一致，否则 layout.selectPanel 会抛错。
      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
        inject: injected,
      }, SmartSwitchPanel)), `${NS}: main panel`)

      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 20,
        locale: NS,
        label: () => t('nav'),
      }, SectionIcon)), `${NS}: sidebar entry`)

      // 对话页模型菜单里的「智能切换」开关：摘要项 + 详情面板。
      // 两者共用同一 key，且均为 session 作用域（框架自动注入 sessionId/t/openPane 等）。
      ctx.effect(() => ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
        name: 'conversation.input.model.options',
        id: 'model-smart-switch',
        locale: NS,
      }, SmartSwitchMenuItem)), `${NS}: model menu option`)

      ctx.effect(() => ctx.slots.inject('conversation.input.model.pane', () => ctx.slots.register({
        name: 'conversation.input.model.pane',
        key: 'model-smart-switch',
        locale: NS,
      }, SmartSwitchPane)), `${NS}: model menu pane`)
    }

    return {
      inject,
      apply,
      // 供本地单测（浏览器侧不使用）
      internals: {
        normalizeRow, readList, toWritable, reorderRows, planOps, restoreOps, baseOf, bindForm, formatNumber,
        modelColor, modelBuckets, stackedBars, indexByRoute, formatRate, formatAge, SPEED_STALE_MS,
        modelGroups, encodeRoute, decodeRoute, routeLabel, effortOptions,
        FallbackRowView,
        batchCandidates, filterBatchCandidates, batchGroups, appendBatchRows, BatchAddPicker,
      },
    }
  },
})
