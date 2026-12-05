import assert from 'node:assert/strict'
import test from 'node:test'

import { describeCatalog } from '../index.js'

/** 造一个最小的 llm 服务替身。 */
function fakeLlm({ providers, models, resolved }) {
  return {
    listProviders: () => providers,
    listModels: async (provider) => {
      const value = models[provider]
      if (value instanceof Error) throw value
      return value ?? []
    },
    resolveModelInfo: async (provider, model) => {
      const key = `${provider}/${model}`
      const value = resolved[key]
      if (value instanceof Error) throw value
      return value ?? { provider, id: model, name: model }
    },
  }
}

test('describeCatalog groups models by provider and keeps reasoning efforts', async () => {
  const catalog = await describeCatalog(fakeLlm({
    providers: [{ id: 'qianfan', name: '千帆' }, { id: 'deepseek-account', name: 'DeepSeek' }],
    models: {
      qianfan: [
        { provider: 'qianfan', id: 'glm-5.4', name: 'GLM-5.4', description: '通用' },
        { provider: 'qianfan', id: 'glm-5.3', name: 'GLM-5.3' },
      ],
      'deepseek-account': [{ provider: 'deepseek-account', id: 'deepseek-v4', name: 'DeepSeek V4' }],
    },
    resolved: {
      'qianfan/glm-5.4': {
        provider: 'qianfan',
        id: 'glm-5.4',
        name: 'GLM-5.4',
        reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }], defaultEffort: 'low' },
      },
    },
  }))

  assert.deepEqual(catalog.groups.map((group) => group.id), ['qianfan', 'deepseek-account'])
  assert.deepEqual(catalog.failures, [])
  const glm = catalog.groups[0].models[0]
  assert.equal(glm.name, 'GLM-5.4')
  assert.equal(glm.description, '通用')
  assert.deepEqual(glm.reasoning.efforts, [{ id: 'low', name: '低' }, { id: 'high', name: '高' }])
  assert.equal(glm.reasoning.defaultEffort, 'low')
  // 没有声明推理强度的模型不出 reasoning 字段（调用方据此隐藏该列）
  assert.equal(catalog.groups[0].models[1].reasoning, undefined)
})

test('describeCatalog isolates provider failures and per-model metadata failures', async () => {
  const catalog = await describeCatalog(fakeLlm({
    providers: [{ id: 'broken', name: 'Broken' }, { id: 'ok', name: 'OK' }],
    models: { broken: new Error('no credentials'), ok: [{ provider: 'ok', id: 'm', name: 'M' }] },
    resolved: { 'ok/m': new Error('metadata unavailable') },
  }))

  assert.deepEqual(catalog.groups.map((group) => group.id), ['ok'])
  // 单个模型元数据失败时它仍留在目录里，只是没有 reasoning
  assert.equal(catalog.groups[0].models[0].id, 'm')
  assert.equal(catalog.groups[0].models[0].reasoning, undefined)
  assert.equal(catalog.failures.length, 1)
  assert.equal(catalog.failures[0].id, 'broken')
  assert.equal(catalog.failures[0].message, 'no credentials')
})

test('describeCatalog tolerates a missing llm service', async () => {
  assert.deepEqual(await describeCatalog(undefined), { groups: [], failures: [] })
  assert.deepEqual(await describeCatalog({}), { groups: [], failures: [] })
})
