/**
 * 单级模板回归测试。
 *
 * 全局只有一份模板（节点参数 + 统一运行参数）；每集在它上面改的东西先进
 * 这一集的草稿 —— 不点「保存模板」，全局模板和别的集都不动；点了才写回。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { setDbImpl, setKvImpl } from '@/db'
import { createMemoryDb, createMemoryKv } from '@/db/memory'
import { useWorkflowStore } from './workflow'

describe('单级模板：全局模板 + 每集草稿', () => {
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

  it('每集改参数只落在本集草稿，全局模板不动', async () => {
    const wf = useWorkflowStore()
    await wf.load()
    const t = wf.active!
    t.config = { seed: 7, steps: 12 }

    wf.patchConfig('ep1', { seed: 99 })
    wf.setValue('ep1', 'VAELoader#0', 'vae_name', 'b.safetensors')

    // 本集生效值 = 全局 + 草稿
    expect(wf.effectiveFor('ep1')?.config?.seed).toBe(99)
    expect(wf.effectiveFor('ep1')?.config?.steps).toBe(12)
    expect(wf.effectiveFor('ep1')?.values['VAELoader#0.vae_name']).toBe('b.safetensors')
    // 全局模板与另一集都还是原值
    expect(wf.masterOf()?.config?.seed).toBe(7)
    expect(wf.masterOf()?.values['VAELoader#0.vae_name']).toBeUndefined()
    expect(wf.effectiveFor('ep2')?.config?.seed).toBe(7)
    expect(wf.hasDraft('ep1')).toBe(true)
  })

  it('点保存模板才把本集整份写回全局，并清掉草稿', async () => {
    const wf = useWorkflowStore()
    await wf.load()
    const t = wf.active!
    t.config = { seed: 7, steps: 12 }

    wf.patchConfig('ep1', { seed: 99 })
    wf.setValue('ep1', 'VAELoader#0', 'vae_name', 'b.safetensors')
    expect(wf.saveDraftToTemplate('ep1')).toBe(true)

    expect(wf.masterOf()?.config?.seed).toBe(99)
    expect(wf.masterOf()?.config?.steps).toBe(12)
    expect(wf.masterOf()?.values['VAELoader#0.vae_name']).toBe('b.safetensors')
    expect(wf.hasDraft('ep1')).toBe(false)
    // 保存后别的集跟随新全局值
    expect(wf.effectiveFor('ep2')?.config?.seed).toBe(99)
  })

  it('丢弃草稿就重新跟随全局模板', async () => {
    const wf = useWorkflowStore()
    await wf.load()
    wf.active!.config = { seed: 7 }

    wf.patchConfig('ep1', { seed: 99 })
    expect(wf.effectiveFor('ep1')?.config?.seed).toBe(99)

    wf.resetDraft('ep1')
    expect(wf.hasDraft('ep1')).toBe(false)
    expect(wf.effectiveFor('ep1')?.config?.seed).toBe(7)
    expect(wf.masterOf()?.config?.seed).toBe(7)
  })

  it('新建模板沿用当前工作流的 api，参数回到该工作流的默认值', () => {
    const wf = useWorkflowStore()
    const api = { '1': { class_type: 'KSampler', inputs: { steps: 20 } } }
    const t = wf.create('新模板', api)

    expect(t.api).toEqual(api)
    expect(t.values['KSampler#0.steps']).toBe(20)
    expect(wf.activeId).toBe(t.id)
    expect(wf.templates.map((x) => x.id)).toContain(t.id)
  })

  it('复制保留整份参数；删除后回落到剩下的第一份', () => {
    const wf = useWorkflowStore()
    const a = wf.create('A')
    a.config = { seed: 7 }

    const b = wf.duplicate(a.id)!
    expect(b.config).toEqual({ seed: 7 })
    expect(b.name).toContain('副本')

    wf.remove(b.id)
    expect(wf.templates.some((t) => t.id === b.id)).toBe(false)
    expect(wf.activeId).toBe(a.id)

    wf.remove(a.id)
    expect(wf.templates.length).toBe(0)
    expect(wf.activeId).toBe(null)
  })
})
