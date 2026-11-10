import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick } from 'vue'
import { setDbImpl, setKvImpl } from '@/db'
import { createMemoryDb, createMemoryKv } from '@/db/memory'
import { useProjectStore } from '@/stores/project'
import { useStoryRequirement } from './useStoryRequirement'

/**
 * 模块级单例 + 首个调用方卸载。
 *
 * `watch` 如果在组件的 setup 里首次创建，就归属那个组件的 effectScope：
 * 组件一卸载，watcher 跟着停，而模块级的 `bound` 仍是 true —— 之后再也不会
 * 重建监听。表现是「切集后输入框还停在上集的内容」，只有整页刷新能救。
 *
 * 这里用一个手动 effectScope 模拟那个组件：先在里面首次调用（绑定 watcher），
 * 再 stop 掉它（组件卸载），然后切集 —— 状态必须仍然跟着换。
 */
describe('故事要求：首个调用方卸载后仍然同步', () => {
  it('scope 销毁不影响切集同步', async () => {
    setDbImpl(createMemoryDb())
    setKvImpl(createMemoryKv())
    setActivePinia(createPinia())
    const project = useProjectStore()
    const first = await project.create('第一集', '原文一')

    // 第一个组件挂载 → 首次调用，watcher 在它内部创建
    const componentScope = effectScope()
    let state!: ReturnType<typeof useStoryRequirement>
    componentScope.run(() => {
      state = useStoryRequirement()
    })
    expect(state.requirement.value).toBe('')

    // 那个组件卸载了
    componentScope.stop()

    const second = await project.create('第二集', '原文二')
    await project.patch(second.id, { storyRequirement: '第二集的要求' })
    await nextTick()

    expect(project.currentId).toBe(second.id)
    expect(state.requirement.value).toBe('第二集的要求')

    // 切回第一集也要跟着换
    await project.select(first.id)
    await nextTick()
    expect(state.requirement.value).toBe('')

    await project.patch(first.id, { storyRequirement: '第一集的要求' })
    await nextTick()
    expect(state.requirement.value).toBe('第一集的要求')
  })
})
