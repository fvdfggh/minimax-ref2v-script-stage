import { computed, nextTick, ref, type ComputedRef, type Ref } from 'vue'

/**
 * 长列表按需铺开。
 *
 * 工作台前几页都是「284 个片段 / 284 段」全量 v-for：一张 BeatCard 几百个节点，
 * 整页一次建出来要按住主线程好几秒；被 KeepAlive 搬进 / 搬出 document 时浏览器
 * 还要对整棵子树重算样式与布局 —— 切到哪一页都钝。
 *
 * 这里只控制「渲染多少条」，不动数据：统计、勾选、批量操作、侧边目录仍读全量。
 * 返回的是原列表的 slice，索引保持原来的 0-based 位次，模板里的序号 / 承接关系
 * 不用换口径。滚到底自动续一页；「全部展开」留给 Ctrl+F 通读和跨页拖拽；
 * 目录跳到远处的条目时先 ensure(index) 扩容再定位（见 SectionNav 的 beforeJump）。
 */
export interface IncrementalList<T> {
  /** 当前铺开多少条（可写，用于记住用户展开过） */
  shown: Ref<number>
  items: ComputedRef<readonly T[]>
  total: ComputedRef<number>
  more: ComputedRef<number>
  append: () => void
  showAll: () => void
  /** 保证第 index 条（0-based）已经挂到 DOM 上；目录跳转前 await 它 */
  ensure: (index: number) => Promise<void>
  /** 直接绑到滚动容器的 @scroll.passive */
  onScroll: (ev: Event) => void
}

export function useIncrementalList<T>(
  source: { value: readonly T[] },
  pageSize = 24
): IncrementalList<T> {
  const shown = ref(pageSize)
  const items = computed<readonly T[]>(() => source.value.slice(0, shown.value))
  const total = computed(() => source.value.length)
  const more = computed(() => Math.max(0, total.value - items.value.length))

  function append(): void {
    if (more.value) shown.value = Math.min(total.value, shown.value + pageSize)
  }

  function showAll(): void {
    shown.value = Math.max(shown.value, total.value)
  }

  async function ensure(index: number): Promise<void> {
    if (index < 0 || index >= total.value) return
    if (index + 1 > shown.value) {
      shown.value = Math.min(total.value, index + 1)
      // 等 Vue 把新的一批挂上，SectionNav 才找得到目标 id
      await nextTick()
    }
  }

  function onScroll(ev: Event): void {
    if (!more.value) return
    const el = ev.target as HTMLElement | null
    if (!el) return
    // 快到底就续一页，别让人真的滚到最底才点
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 500) append()
  }

  return { shown, items, total, more, append, showAll, ensure, onScroll }
}
