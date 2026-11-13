import { describe, expect, it } from 'vitest'
import { ref } from 'vue'
import { useIncrementalList } from './useIncrementalList'

function nearBottom(): Event {
  return {
    target: { scrollTop: 900, clientHeight: 100, scrollHeight: 1400 }
  } as unknown as Event
}

describe('useIncrementalList', () => {
  const source = () => ref(Array.from({ length: 100 }, (_, i) => i))

  it('默认只铺一页，总数与剩余数仍按全量算', () => {
    const inc = useIncrementalList(source(), 24)
    expect(inc.items.value).toEqual(Array.from({ length: 24 }, (_, i) => i))
    expect(inc.total.value).toBe(100)
    expect(inc.more.value).toBe(76)
  })

  it('滚到底自动续页，不会越过总数', () => {
    const inc = useIncrementalList(source(), 24)
    inc.onScroll(nearBottom())
    expect(inc.shown.value).toBe(48)
    for (let i = 0; i < 10; i++) inc.onScroll(nearBottom())
    expect(inc.items.value.length).toBe(100)
    expect(inc.more.value).toBe(0)
    // 铺完之后再滚不该继续涨
    inc.onScroll(nearBottom())
    expect(inc.shown.value).toBe(100)
  })

  it('showAll 一次铺完，且保留原列表位次', () => {
    const inc = useIncrementalList(source(), 24)
    inc.showAll()
    expect(inc.items.value.length).toBe(100)
    expect(inc.items.value[70]).toBe(70)
  })

  it('ensure 把目录目标扩容进来并等一帧', async () => {
    const inc = useIncrementalList(source(), 24)
    await inc.ensure(70)
    expect(inc.items.value.length).toBe(71)
    expect(inc.items.value[70]).toBe(70)
    // 已经在场的条目不必再触发更新
    const before = inc.shown.value
    await inc.ensure(3)
    expect(inc.shown.value).toBe(before)
    // 越界索引忽略
    await inc.ensure(999)
    expect(inc.shown.value).toBe(before)
  })

  it('筛选后源列表变短，渲染自动收缩', () => {
    const src = source()
    const inc = useIncrementalList(src, 24)
    inc.showAll()
    src.value = [7, 8, 9]
    expect(inc.items.value).toEqual([7, 8, 9])
    expect(inc.more.value).toBe(0)
  })
})
