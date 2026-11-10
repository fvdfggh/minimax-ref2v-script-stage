import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { setDbImpl, setKvImpl } from '@/db'
import { createMemoryDb, createMemoryKv } from '@/db/memory'
import { useProjectStore } from '@/stores/project'
import { STORY_REQUIREMENT_PRESETS, useStoryRequirement } from './useStoryRequirement'

/**
 * 这个 composable 是模块级单例，绑定的 watch 只注册一次，
 * 所以整个文件只用一个 pinia 实例，不按用例重建（重建会让 watch 盯着旧 store）。
 */
describe('故事原文「要求」模块', () => {
  it('两处组件共享同一份状态，追加预设不覆盖、不重复，落库到 project', async () => {
    setDbImpl(createMemoryDb())
    setKvImpl(createMemoryKv())
    setActivePinia(createPinia())

    const a = useStoryRequirement()
    const b = useStoryRequirement()
    expect(a.requirement).toBe(b.requirement)

    const project = useProjectStore()
    const p = await project.create('要求测试', '一段原文')
    await project.patch(p.id, { storyRequirement: '保留全部对白' })
    await nextTick()

    // 别处写回同一字段时，这份共享状态跟着同步
    expect(a.requirement.value).toBe('保留全部对白')
    expect(b.requirement.value).toBe('保留全部对白')

    a.addPreset(STORY_REQUIREMENT_PRESETS[0])
    expect(a.requirement.value).toContain('保留全部对白')
    expect(a.requirement.value).toContain(STORY_REQUIREMENT_PRESETS[0])
    expect(b.requirement.value).toBe(a.requirement.value)
    // 追加而不是覆盖：原来那句还在
    expect(a.text.value.startsWith('保留全部对白')).toBe(true)

    a.addPreset(STORY_REQUIREMENT_PRESETS[0])
    expect(a.requirement.value.split(STORY_REQUIREMENT_PRESETS[0]).length - 1).toBe(1)
    expect(a.dirty.value).toBe(true)

    await a.saveRequirement()
    expect(project.current?.storyRequirement).toBe(a.requirement.value)
    expect(a.dirty.value).toBe(false)

    await a.clear()
    expect(a.requirement.value).toBe('')
    expect(project.current?.storyRequirement).toBe('')
    expect(a.dirty.value).toBe(false)
  })
})
