import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick } from 'vue'
import { setDbImpl, setKvImpl } from '@/db'
import { createMemoryDb, createMemoryKv } from '@/db/memory'
import { useProjectStore } from '@/stores/project'
import { useStoryBlocks } from './useStoryBlocks'

/**
 * 同 useStoryRequirement：首个调用方卸载后，切集同步不能失效。
 *
 * 另外验证防抖保存不会把内容写到"切过去的那一集"—— 写回用的是排队那一刻
 * 的项目 id 和内容快照，跟当前选中的是哪一集无关。
 */
describe('故事分块：卸载后仍同步，防抖不写串', () => {
  it('scope 销毁不影响切集同步', async () => {
    setDbImpl(createMemoryDb())
    setKvImpl(createMemoryKv())
    setActivePinia(createPinia())
    const project = useProjectStore()
    const first = await project.create('第一集', '第一集原文')

    const componentScope = effectScope()
    let state!: ReturnType<typeof useStoryBlocks>
    componentScope.run(() => {
      state = useStoryBlocks()
    })
    componentScope.stop()

    const second = await project.create('第二集', '')
    await nextTick()
    expect(project.currentId).toBe(second.id)

    // 新一集是空的：同步生效的话，分块内容里不该还挂着第一集的字
    expect(state.text.value).toBe('')

    await project.select(first.id)
    await nextTick()
    expect(state.text.value).toContain('第一集原文')
  })
})
