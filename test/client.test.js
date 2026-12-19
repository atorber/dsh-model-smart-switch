import assert from 'node:assert/strict'
import test from 'node:test'

/**
 * 浏览器端制品的离线冒烟测试：不跑真实 React（安装目录里没有 React），
 * 只验证加载器外壳、locale 字典、纯逻辑与槽位注册形状。
 */
let loadCount = 0

function loadClient() {
  const registrations = []
  globalThis.window = {
    __ModuleLoader__: {
      load(spec) {
        registrations.push(spec)
      },
    },
  }
  loadCount += 1
  return import(`../client.js?smoke=${loadCount}`).then(() => {
    assert.equal(registrations.length, 1)
    const [spec] = registrations
    assert.equal(spec.id, 'dsh-model-smart-switch')
    const fakeReact = { createElement: (type, props, ...children) => ({ type, props, children }) }
    const module = spec.factory((id) => {
      assert.equal(id, 'react')
      return fakeReact
    })
    return { module, spec }
  })
}

test('client bundle registers its package id and exposes inject/apply', async () => {
  const { module, spec } = await loadClient()
  assert.equal(spec.id, 'dsh-model-smart-switch')
  assert.deepEqual(module.inject, ['slots', 'locale', 'configForms'])
  assert.equal(typeof module.apply, 'function')
})

test('locale dictionaries are complete and parallel', async () => {
  const { module } = await loadClient()
  const locales = []
  const ctx = createCtx({ locales })
  module.apply(ctx)
  assert.equal(locales.length, 1)
  const [entry] = locales
  assert.equal(entry.ns, 'model-smart-switch')
  assert.deepEqual(Object.keys(entry.zh).sort(), Object.keys(entry.en).sort())
  assert.equal(entry.zh.nav, '模型智能切换')
  assert.equal(entry.zh.menuTitle, '模型智能切换')
  for (const value of Object.values(entry.zh)) assert.equal(typeof value, 'string')
  for (const value of Object.values(entry.en)) assert.equal(typeof value, 'string')
})

test('apply registers sidebar entry, main panel and model-menu switch', async () => {
  const { module } = await loadClient()
  const slots = []
  const locales = []
  const ctx = createCtx({ slots, locales })
  module.apply(ctx)
  const names = slots.map((slot) => slot.name).sort()
  assert.deepEqual(names, [
    'conversation.input.model.options', 'conversation.input.model.pane',
    'main', 'sidebar.panellist',
  ])

  const main = slots.find((slot) => slot.name === 'main')
  const entry = slots.find((slot) => slot.name === 'sidebar.panellist')
  assert.equal(main.options.key, 'model-smart-switch')
  assert.equal(entry.options.id, main.options.key)
  assert.equal(entry.options.label(), '模型智能切换')
  assert.equal(typeof main.component, 'function')
  assert.equal(typeof entry.component, 'function')
  assert.equal(typeof main.options.inject().form.mutate, 'function')

  const menuOption = slots.find((slot) => slot.name === 'conversation.input.model.options')
  const menuPane = slots.find((slot) => slot.name === 'conversation.input.model.pane')
  assert.equal(menuOption.options.id, 'model-smart-switch')
  assert.equal(menuOption.options.locale, 'model-smart-switch')
  assert.equal(menuPane.options.key, 'model-smart-switch')
  assert.equal(menuPane.options.locale, 'model-smart-switch')
  assert.equal(typeof menuOption.component, 'function')
  assert.equal(typeof menuPane.component, 'function')
})

test('row normalization, writing and op planning', async () => {
  const { module } = await loadClient()
  const { internals } = module

  const rows = internals.readList({ fallbacks: [{ provider: 'qianfan', model: 'm' }, { provider: 3 }, null] })
  assert.deepEqual(rows, [
    { provider: 'qianfan', model: 'm', reasoningEffort: '' },
    { provider: '', model: '', reasoningEffort: '' },
    { provider: '', model: '', reasoningEffort: '' },
  ])

  assert.deepEqual(internals.toWritable([
    { provider: ' qianfan ', model: ' deepseek ', reasoningEffort: '  ' },
    { provider: '', model: 'x' },
  ]), [{ provider: 'qianfan', model: 'deepseek' }])

  assert.deepEqual(internals.toWritable([{ provider: 'p', model: 'm', reasoningEffort: 'high' }]),
    [{ provider: 'p', model: 'm', reasoningEffort: 'high' }])

  const base = { rows: [{ provider: 'qianfan', model: 'm', reasoningEffort: '' }], mode: 'rate-limit', strategy: 'smart', skipRetryOnTpm: true, resetOnSuccess: true, includeSubagents: false }
  assert.deepEqual(internals.planOps(base, base), [])
  assert.deepEqual(
    internals.planOps({ ...base, rows: [{ provider: 'qianfan02', model: 'm', reasoningEffort: '' }] }, base),
    [{ op: 'set', path: ['fallbacks'], value: [{ provider: 'qianfan02', model: 'm' }] }],
  )
  assert.deepEqual(
    internals.planOps({ ...base, mode: 'all' }, base),
    [{ op: 'set', path: ['mode'], value: 'all' }],
  )
  assert.deepEqual(
    internals.planOps({ ...base, strategy: 'order' }, base),
    [{ op: 'set', path: ['strategy'], value: 'order' }],
  )
  assert.deepEqual(
    internals.planOps({ ...base, skipRetryOnTpm: false }, base),
    [{ op: 'set', path: ['skipRetryOnTpm'], value: false }],
  )
  assert.deepEqual(
    internals.planOps({ ...base, resetOnSuccess: false, includeSubagents: true }, base),
    [
      { op: 'set', path: ['resetOnSuccess'], value: false },
      { op: 'set', path: ['includeSubagents'], value: true },
    ],
  )

  assert.deepEqual(internals.restoreOps(undefined), [])
  assert.deepEqual(internals.restoreOps({ fallbacks: [], strategy: 'order', skipRetryOnTpm: true, includeSubagents: true }), [
    { op: 'unset', path: ['fallbacks'] },
    { op: 'unset', path: ['strategy'] },
    { op: 'unset', path: ['skipRetryOnTpm'] },
    { op: 'unset', path: ['includeSubagents'] },
  ])
})

test('reorderRows moves one row and leaves the rest in relative order', async () => {
  const { module } = await loadClient()
  const { reorderRows } = module.internals
  const rows = [{ provider: 'a' }, { provider: 'b' }, { provider: 'c' }]
  const names = (list) => list.map((row) => row.provider)

  assert.deepEqual(names(reorderRows(rows, 2, 0)), ['c', 'a', 'b'], 'dragged to the top')
  assert.deepEqual(names(reorderRows(rows, 0, 2)), ['b', 'c', 'a'], 'dragged to the bottom')
  assert.deepEqual(names(reorderRows(rows, 0, 1)), ['b', 'a', 'c'])
  assert.deepEqual(names(rows), ['a', 'b', 'c'], 'the input array is never mutated')

  // 原地不动、越界、非整数：返回同一个数组，调用方据此判定“没有变化”
  assert.equal(reorderRows(rows, 1, 1), rows)
  assert.equal(reorderRows(rows, -1, 0), rows)
  assert.equal(reorderRows(rows, 0, 3), rows)
  assert.equal(reorderRows(rows, 0.5, 1), rows)
  assert.equal(reorderRows(rows, '0', 1), rows)
  assert.equal(reorderRows(undefined, 0, 1), undefined)
})

test('fallback rows carry a drag handle, drop handlers and drag feedback', async () => {
  const { module } = await loadClient()
  const { FallbackRowView } = module.internals
  const props = {
    row: { provider: 'qianfan', model: 'm', reasoningEffort: '' },
    index: 1,
    count: 3,
    editable: true,
    stats: undefined,
    speed: undefined,
    now: 0,
    catalog: { ready: false, modelGroups: [], effortsOf: () => [] },
    t: (key) => key,
    drag: { from: 0, over: 1 },
    onField: () => {},
    onMove: () => {},
    onRemove: () => {},
    onDragStart: () => {},
    onDragOver: () => {},
    onDrop: () => {},
    onDragEnd: () => {},
  }
  const tree = FallbackRowView(props)
  assert.equal(tree.type, 'div')
  assert.equal(typeof tree.props.onDragOver, 'function')
  assert.equal(typeof tree.props.onDrop, 'function')
  assert.equal(typeof tree.props.onDragEnd, 'function')
  assert.equal(tree.props.style.opacity, undefined, 'the hovered row is not the dragged one')
  assert.equal(typeof tree.props.style.boxShadow, 'string', 'the drop target is highlighted')

  // 第一格是序号手柄：可编辑时可拖动，并带提示
  const handle = tree.children[0]
  assert.equal(handle.type, 'span')
  assert.equal(handle.props.draggable, true)
  assert.equal(handle.props.title, 'dragHint')
  assert.equal(typeof handle.props.onDragStart, 'function')
  assert.deepEqual(handle.children, ['2'])

  // 被拖动的那一行淡出，且不显示落点线
  const dragged = FallbackRowView({ ...props, index: 0 })
  assert.equal(dragged.props.style.opacity, 0.45)
  assert.equal(dragged.props.style.boxShadow, undefined)

  // 没有拖动进行中：不显示任何反馈
  const idle = FallbackRowView({ ...props, drag: null })
  assert.equal(idle.props.style.opacity, undefined)
  assert.equal(idle.props.style.boxShadow, undefined)

  // 只读时手柄不可拖动
  const readOnly = FallbackRowView({ ...props, editable: false })
  assert.equal(readOnly.children[0].props.draggable, undefined)
  assert.equal(readOnly.children[0].props.title, undefined)
})

test('snapshot baseline tolerates missing values', async () => {
  const { module } = await loadClient()
  const { internals } = module
  assert.deepEqual(internals.baseOf({ value: undefined }), {
    rows: [],
    mode: 'rate-limit',
    strategy: 'smart',
    skipRetryOnTpm: true,
    resetOnSuccess: true,
    includeSubagents: false,
  })
  assert.deepEqual(internals.baseOf({ value: { fallbacks: [{ provider: 'p', model: 'm' }], resetOnSuccess: false } }), {
    rows: [{ provider: 'p', model: 'm', reasoningEffort: '' }],
    mode: 'rate-limit',
    strategy: 'smart',
    skipRetryOnTpm: true,
    resetOnSuccess: false,
    includeSubagents: false,
  })
  assert.equal(internals.baseOf({ value: { mode: 'all' } }).mode, 'all')
  assert.equal(internals.baseOf({ value: { skipRetryOnTpm: false } }).skipRetryOnTpm, false)
  assert.equal(internals.baseOf({ value: { strategy: 'order' } }).strategy, 'order')
  assert.equal(internals.baseOf({ value: { strategy: 'whatever' } }).strategy, 'smart', 'unknown values fall back to smart')
})

test('batch add: candidates, search, grouping and appending', async () => {
  const { module } = await loadClient()
  const { batchCandidates, filterBatchCandidates, batchGroups, appendBatchRows, modelGroups, encodeRoute, BatchAddPicker } = module.internals
  assert.equal(typeof BatchAddPicker, 'function')

  const catalog = [
    { id: 'qianfan', name: '千帆', models: [{ id: 'm1', name: '模型一' }, { id: 'm2' }] },
    { id: 'tc', name: 'tc', models: [{ id: 'deepseek' }] },
  ]
  const groups = modelGroups(catalog)
  const rows = [{ provider: 'qianfan', model: 'm1', reasoningEffort: '' }, { provider: '', model: '' }]
  const all = batchCandidates(groups, rows)
  assert.deepEqual(all.map((item) => [item.provider, item.model, item.added, item.group]), [
    ['qianfan', 'm1', true, '千帆'],
    ['qianfan', 'm2', false, '千帆'],
    ['tc', 'deepseek', false, 'tc'],
  ])

  // 搜索：匹配显示名、提供方 ID，大小写不敏感；空搜索词不过滤
  assert.deepEqual(filterBatchCandidates(all, ' 模型 ').map((item) => item.model), ['m1'])
  assert.deepEqual(filterBatchCandidates(all, 'TC').map((item) => item.model), ['deepseek'])
  assert.equal(filterBatchCandidates(all, '   '), all)
  assert.deepEqual(filterBatchCandidates(all, 'zzz'), [])

  // 分组保持目录顺序
  assert.deepEqual(batchGroups(all).map((group) => [group.label, group.items.length]), [['千帆', 2], ['tc', 1]])
  assert.deepEqual(batchGroups([]), [])

  // 追加：按勾选顺序排到末尾，跳过已有路由与重复项，推理强度留空
  const base = [{ provider: 'qianfan', model: 'm1', reasoningEffort: 'high' }]
  const next = appendBatchRows(base, [
    encodeRoute('tc', 'deepseek'),
    encodeRoute('qianfan', 'm2'),
    encodeRoute('qianfan', 'm1'),
    encodeRoute('qianfan', 'm2'),
  ])
  assert.deepEqual(next, [
    { provider: 'qianfan', model: 'm1', reasoningEffort: 'high' },
    { provider: 'tc', model: 'deepseek', reasoningEffort: '' },
    { provider: 'qianfan', model: 'm2', reasoningEffort: '' },
  ])
  assert.deepEqual(base, [{ provider: 'qianfan', model: 'm1', reasoningEffort: 'high' }], 'the input array is never mutated')

  // 全部已存在或为空：返回同一个数组，调用方据此判定“没有变化”
  assert.equal(appendBatchRows(base, [encodeRoute('qianfan', 'm1'), '', encodeRoute('', 'x')]), base)
  assert.equal(appendBatchRows(base, undefined), base)
  assert.deepEqual(appendBatchRows([], []), [])
})

test('batch picker renders one checkbox per provider group and per model, marking routes already in the list', async () => {
  const { spec } = await loadClient()
  // 极简 hook 运行时：只支持同步渲染一次，用来走通组件的渲染路径
  const states = []
  let cursor = 0
  const hookReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => {
      const at = cursor++
      if (!(at in states)) states[at] = typeof initial === 'function' ? initial() : initial
      return [states[at], () => {}]
    },
    useMemo: (factory) => factory(),
  }
  const module = spec.factory((id) => {
    assert.equal(id, 'react')
    return hookReact
  })
  const catalog = [
    { id: 'qianfan', name: '千帆', models: [{ id: 'm1', name: '模型一' }, { id: 'm2' }] },
    { id: 'tc', name: 'tc', models: [{ id: 'deepseek' }] },
  ]
  const tree = module.internals.BatchAddPicker({
    modelGroupList: module.internals.modelGroups(catalog),
    rows: [{ provider: 'qianfan', model: 'm1', reasoningEffort: '' }],
    t: (key) => (key === 'batchSelected' ? '已选 {count} 个' : key),
    onAdd: () => {},
    onClose: () => {},
  })
  const flatten = (node, out = []) => {
    if (Array.isArray(node)) {
      for (const item of node) flatten(item, out)
    } else if (node !== null && typeof node === 'object') {
      out.push(node)
      for (const child of node.children ?? []) flatten(child, out)
    }
    return out
  }
  const nodes = flatten(tree)
  const checkboxes = nodes.filter((node) => node.type === 'input' && node.props.type === 'checkbox')
  assert.equal(checkboxes.length, 5, 'two provider groups plus three models')
  // 已在列表里的 m1：显示为已勾选且不可改
  const taken = checkboxes.find((node) => node.props.disabled === true)
  assert.equal(taken.props.checked, true)
  assert.ok(nodes.some((node) => node.type === 'span' && node.children[0] === '（batchAlreadyAdded）'))
  // 还没勾选任何项：计数为 0，添加按钮不可用
  assert.ok(nodes.some((node) => node.type === 'span' && node.children[0] === '已选 0 个'))
  const addButton = nodes.find((node) => node.type === 'button' && node.children[0] === 'batchAddSelected')
  assert.equal(addButton.props.disabled, true)
  assert.equal(typeof nodes.find((node) => node.type === 'button' && node.children[0] === 'batchCancel').props.onClick, 'function')
})

test('form accessors stay bound to their instance', async () => {
  const { module } = await loadClient()
  // 还原真实实现：getSnapshot/subscribe 是类方法，脱离实例调用会读 this.store 抛错
  class Form {
    #store = { status: 'ready', writable: true, revision: 3 }

    getSnapshot() {
      return this.#store
    }

    subscribe(listener) {
      this.listener = listener
      return () => {}
    }
  }
  const form = new Form()
  const bound = module.internals.bindForm(form)
  assert.deepEqual(bound.getSnapshot(), { status: 'ready', writable: true, revision: 3 })
  const dispose = bound.subscribe(() => {})
  assert.equal(typeof dispose, 'function')
  assert.equal(typeof form.listener, 'function')
})

test('number formatting tolerates missing values', async () => {
  const { module } = await loadClient()
  assert.equal(module.internals.formatNumber(12345), '12,345')
  assert.equal(module.internals.formatNumber(undefined), '0')
  assert.equal(module.internals.formatNumber(Number.NaN), '0')
})

test('per-model series stack into colored bars', async () => {
  const { module } = await loadClient()
  const models = [
    { provider: 'a', model: 'x', calls: 2, tokens: 30, series: [10, 20, 0] },
    { provider: 'b', model: 'y', calls: 1, tokens: 5, series: [0, 5, 0] },
  ]
  const stacked = module.internals.stackedBars(models, 3)
  assert.equal(stacked.peak, 25)
  assert.deepEqual(stacked.bars.map((bar) => bar.total), [10, 25, 0])
  assert.deepEqual(stacked.bars[1].segments.map((segment) => [segment.index, segment.tokens]), [[0, 20], [1, 5]])
  assert.notEqual(stacked.bars[1].segments[0].color, stacked.bars[1].segments[1].color)
  assert.deepEqual(module.internals.modelBuckets({ series: [1, 'x'] }, 3), [1, 0, 0])
  assert.deepEqual(module.internals.modelBuckets({}, 2), [0, 0])
})

test('fallback rows index per-model stats and speed by route', async () => {
  const { module } = await loadClient()
  const index = module.internals.indexByRoute([
    { provider: 'a', model: 'x', tokens: 600 },
    { provider: 'b', model: 'y', throughput: 42.5 },
    null,
  ])
  assert.equal(index.get('a/x').tokens, 600)
  assert.equal(index.get('b/y').throughput, 42.5)
  assert.equal(index.has('a/z'), false)
  assert.equal(module.internals.formatRate(4399.8), '4,400')
  assert.equal(module.internals.formatRate(42.5), '42.5')
})

test('speed readings are marked stale after the freshness window', async () => {
  const { module } = await loadClient()
  const { formatAge, SPEED_STALE_MS } = module.internals
  assert.equal(formatAge(4_000), '4s')
  assert.equal(formatAge(90_000), '2min')
  assert.equal(formatAge(3 * 3_600_000), '3h')
  // 3 分钟内算“最近一次调用”，超过就淡色并标注观测时刻
  assert.equal(SPEED_STALE_MS, 180_000)
})

test('catalog flattens models into one select grouped by provider', async () => {
  const { module } = await loadClient()
  const { modelGroups, encodeRoute, decodeRoute, routeLabel, effortOptions } = module.internals
  const groups = [
    { id: 'qianfan', name: '千帆', models: [
      { id: 'glm-5.4', name: 'GLM-5.4', reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }] } },
      { id: 'glm-5.3', name: 'glm-5.3' },
    ] },
    { id: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'deepseek-v4', name: 'DeepSeek V4' }] },
    { id: 'empty', name: '空组', models: [] },
    null,
    { name: 'no id' },
  ]

  // 平铺：每个提供方是一个 optgroup，模型直接可选，不必先选提供方；
  // 选项文案带分组前缀，因为收起时 optgroup 标题不显示
  assert.deepEqual(modelGroups(groups), [
    { label: '千帆', options: [
      { value: encodeRoute('qianfan', 'glm-5.4'), label: '千帆 / GLM-5.4' },
      { value: encodeRoute('qianfan', 'glm-5.3'), label: '千帆 / glm-5.3' },
    ] },
    { label: 'DeepSeek', options: [
      { value: encodeRoute('deepseek-account', 'deepseek-v4'), label: 'DeepSeek / DeepSeek V4' },
    ] },
  ])
  assert.deepEqual(modelGroups(undefined), [])

  // 路由编解码：模型 ID 里的斜杠不能把 provider 拆错
  assert.deepEqual(decodeRoute(encodeRoute('godagent:cn', 'deepseek-ai/DeepSeek-V3.1')), {
    provider: 'godagent:cn',
    model: 'deepseek-ai/DeepSeek-V3.1',
  })
  assert.equal(encodeRoute('', ''), '')
  assert.deepEqual(decodeRoute(''), { provider: '', model: '' })
  assert.deepEqual(decodeRoute('not-json'), { provider: '', model: '' })
  assert.equal(routeLabel('qianfan', 'glm-5.4'), 'qianfan / glm-5.4')
  assert.equal(routeLabel('', 'glm-5.4'), 'glm-5.4')

  // 没有声明推理强度的模型返回空数组，调用方据此退回文本输入
  assert.deepEqual(effortOptions(groups, 'qianfan', 'glm-5.3', '默认'), [])
  assert.deepEqual(effortOptions(groups, 'qianfan', 'glm-5.4', '默认'), [
    { value: '', label: '默认' },
    { value: 'low', label: '低（low）' },
    { value: 'high', label: '高（high）' },
  ])
  assert.deepEqual(effortOptions(groups, 'qianfan', 'unknown', '默认'), [])
})

/** 极简 cordis 客户端 ctx：只实现 apply 用到的 surface。 */
function createCtx({ slots = [], locales = [] } = {}) {
  const form = { subscribe: () => () => {}, getSnapshot: () => ({ status: 'ready' }), mutate: async () => true }
  return {
    effect(execute) {
      return execute()
    },
    locale: {
      register(ns, dicts) {
        locales.push({ ns, ...dicts })
        return () => {}
      },
      bind(ns) {
        return (key) => {
          const entry = locales.find((item) => item.ns === ns)
          return entry?.zh?.[key] ?? key
        }
      },
    },
    configForms: {
      get(entryId) {
        assert.equal(entryId, 'dsh-model-smart-switch')
        return form
      },
    },
    slots: {
      inject(name, register) {
        assert.equal(typeof name, 'string')
        return register()
      },
      register(options, component) {
        slots.push({ name: options.name, options, component })
        return () => {}
      },
    },
  }
}
