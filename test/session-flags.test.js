import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 会话级开关的持久化往返。模块在加载时按 DSH_HOME 计算路径，
 * 因此先设好临时目录再动态 import（ESM 静态 import 会被提升）。
 */
test('session flags round-trip through DSH_HOME', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-smart-switch-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const candidate = new URL(`../index.js?flags=${Date.now()}`, import.meta.url)
    const mod = await import(candidate.href)
    assert.equal(mod.SESSION_FLAGS_PATH, join(dir, 'model-smart-switch', 'session-flags.json'))
    assert.equal(mod.SESSION_FLAGS_PATH_ROUTE, '/plugins/dsh-model-smart-switch/session-flags')

    // 首次读取（无文件）应为空集合。
    assert.deepEqual([...mod.readSessionFlags()], [])

    const off = new Set(['session-a', 'session-b'])
    mod.writeSessionFlags(off)
    const written = JSON.parse(readFileSync(mod.SESSION_FLAGS_PATH, 'utf8'))
    assert.deepEqual(written, { off: { 'session-a': true, 'session-b': true } })

    const read = mod.readSessionFlags()
    assert.equal(read.has('session-a'), true)
    assert.equal(read.has('session-b'), true)
    assert.equal(read.has('session-c'), false)

    // 关闭一个再写一个，验证覆盖。
    mod.writeSessionFlags(new Set(['session-c']))
    const second = mod.readSessionFlags()
    assert.equal(second.has('session-a'), false)
    assert.equal(second.has('session-c'), true)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  }
})
