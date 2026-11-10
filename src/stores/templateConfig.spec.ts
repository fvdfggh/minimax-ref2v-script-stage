/**
 * 全局模板改造的回归测试。
 *
 * 现在一份模板 = 节点参数 + 统一运行参数，全局共享、跨集复用。
 * 最容易出错的是「切模板把别的集的配置一起改了」—— 这类问题跑起来不报错，
 * 只是另一集的 seed / 步数悄悄变了，所以在这里锁死。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { setDbImpl, setKvImpl } from '@/db'
import { createMemoryDb, createMemoryKv } from '@/db/memory'
import { useWorkflowStore } from './workflow'
import { useRunStore } from './run'

describe('全局模板：节点参数 + 统一运行参数', () => {
  beforeEach(() => {
    setDbImpl(createMemoryDb())
    setKvImpl(createMemoryKv())
    setActivePinia(createPinia())
  })

  it('另存为模板：config 一起存进去，并且是全局列表里的新一项', () => {
    const wf = useWorkflowStore()
    const t = wf.saveAs('第一集配置', {
      api: null,
      values: { 'VAELoader#0.vae_name': 'a.safetensors' },
      config: { seed: 42, steps: 20 }
    })
    expect(t.name).toBe('第一集配置')
    expect(t.config).toEqual({ seed: 42, steps: 20 })
    expect(t.values['VAELoader#0.vae_name']).toBe('a.safetensors')
    expect(wf.templates.map((x) => x.id)).toContain(t.id)
  })

  it('同名另存自动去重，不会在下拉里出现两个分不清的名字', () => {
    const wf = useWorkflowStore()
    const a = wf.saveAs('同名', { api: null, values: {}, config: null })
    const b = wf.saveAs('同名', { api: null, values: {}, config: null })
    expect(b.name).not.toBe(a.name)
  })

  it('一份模板一条运行配置，按集绑定且不串集', () => {
    const run = useRunStore()
    run.applyTemplateConfig('ep1', 'tpl1', '模板一', { seed: 7, steps: 12 })
    const c1 = run.configForEpisode('ep1')
    expect(c1?.seed).toBe(7)
    expect(c1?.steps).toBe(12)
    expect(c1?.templateId).toBe('tpl1')

    // 另一集选同一份模板：复用同一条配置，不新建
    run.applyTemplateConfig('ep2', 'tpl1', '模板一', { seed: 7, steps: 12 })
    expect(run.configForEpisode('ep2')?.id).toBe(c1?.id)

    // 第一集改选模板二：只影响第一集
    run.applyTemplateConfig('ep1', 'tpl2', '模板二', { seed: 99 })
    const c2 = run.configForEpisode('ep1')
    expect(c2?.seed).toBe(99)
    expect(c2?.id).not.toBe(c1?.id)
    expect(run.configForEpisode('ep2')?.seed).toBe(7)
  })

  it('老模板没有 config 时不动这一集的运行参数', () => {
    const run = useRunStore()
    run.applyTemplateConfig('ep1', 'tpl-old', '老模板', null)
    expect(run.configForEpisode('ep1')).toBeNull()
  })
})
