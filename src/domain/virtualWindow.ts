/**
 * 定高虚拟列表要渲染哪一段（纯函数，好测）。
 *
 * 段轨道 284 行 × 每行 3 个 naive-ui 复选框，全量挂 DOM 时任何一次状态变化都要
 * 把整列 vnode 重造一遍。这里只算「当前视口 ± overscan」对应哪几行，组件按结果
 * 渲染，其余用上下两个占位 div 顶住高度。
 *
 * 行高是**估算 + 校准**的：先给个常数，第一行挂上去后按 offsetHeight 修正。
 */
export interface VirtualWindow {
  /** 第一行要渲染的下标 */
  start: number
  /** 最后一行（不含） */
  end: number
  /** 上方占位高度 */
  topPad: number
  /** 下方占位高度 */
  bottomPad: number
}

export function virtualWindow(input: {
  scrollTop: number
  viewportH: number
  rowH: number
  total: number
  overscan?: number
}): VirtualWindow {
  const total = Math.max(0, Math.floor(input.total))
  const overscan = Math.max(0, Math.floor(input.overscan ?? 0))
  // 行高没量到（0 / 负数）时别算出 NaN 或空列表：退化成「全部渲染」
  if (!(input.rowH > 0) || !total) {
    return { start: 0, end: total, topPad: 0, bottomPad: 0 }
  }
  const rowH = input.rowH
  const scrollTop = Math.max(0, input.scrollTop)
  const viewportH = Math.max(0, input.viewportH)

  const start = Math.max(0, Math.min(total, Math.floor(scrollTop / rowH) - overscan))
  const end = Math.max(
    start,
    Math.min(total, Math.ceil((scrollTop + viewportH) / rowH) + overscan)
  )
  return {
    start,
    end,
    topPad: start * rowH,
    bottomPad: Math.max(0, (total - end) * rowH)
  }
}
