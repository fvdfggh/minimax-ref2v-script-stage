import { describe, expect, it } from 'vitest'
import { virtualWindow } from './virtualWindow'

/*
 * 段轨道 284 行只渲染视口里十几行，靠的就是这几个数。算错的后果不是"慢"，
 * 而是滚到中间看见空白、或者最后几段永远出不来。
 */
describe('virtualWindow：定高列表该渲染哪几行', () => {
  it('停在顶部：从 0 开始，渲染到视口 + overscan', () => {
    const w = virtualWindow({ scrollTop: 0, viewportH: 600, rowH: 50, total: 284, overscan: 2 })
    expect(w.start).toBe(0)
    expect(w.end).toBe(14) // ceil(600/50)=12 + 2
    expect(w.topPad).toBe(0)
    expect(w.bottomPad).toBe((284 - 14) * 50)
  })

  it('滚到中间：起点往前留 overscan，终点往后留', () => {
    const w = virtualWindow({ scrollTop: 1000, viewportH: 600, rowH: 50, total: 284, overscan: 2 })
    expect(w.start).toBe(18) // 1000/50=20 - 2
    expect(w.end).toBe(34) // (1000+600)/50=32 + 2
    expect(w.topPad).toBe(18 * 50)
  })

  it('滚到底：end 夹在总段数上，下方占位归零（不会多出空白）', () => {
    const w = virtualWindow({ scrollTop: 14000, viewportH: 600, rowH: 50, total: 284, overscan: 4 })
    expect(w.end).toBe(284)
    expect(w.bottomPad).toBe(0)
  })

  it('总高还不到一屏：全部渲染，两端都不留占位', () => {
    const w = virtualWindow({ scrollTop: 0, viewportH: 600, rowH: 50, total: 3, overscan: 4 })
    expect(w.start).toBe(0)
    expect(w.end).toBe(3)
    expect(w.topPad).toBe(0)
    expect(w.bottomPad).toBe(0)
  })

  it('没有段：返回空窗口，别把 topPad 算成负数', () => {
    expect(virtualWindow({ scrollTop: 0, viewportH: 600, rowH: 50, total: 0 })).toEqual({
      start: 0,
      end: 0,
      topPad: 0,
      bottomPad: 0
    })
  })

  it('行高还没量到（0）时退化成全部渲染，不是空列表', () => {
    const w = virtualWindow({ scrollTop: 0, viewportH: 600, rowH: 0, total: 284 })
    expect(w.start).toBe(0)
    expect(w.end).toBe(284)
  })

  it('滚动到超出总高的位置（段被删掉后）也夹在范围内', () => {
    const w = virtualWindow({ scrollTop: 999999, viewportH: 600, rowH: 50, total: 10, overscan: 2 })
    expect(w.start).toBe(10)
    expect(w.end).toBe(10)
    expect(w.bottomPad).toBe(0)
  })
})
