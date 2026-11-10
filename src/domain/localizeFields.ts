/* ------------------------------------------------------------------ *
 * 段字段的「英文还差什么」
 *
 * ④ 本地化要处理两类东西：词条表（片段 / 主体）和**段字段**。
 * 段字段是 ③ 缝合之后按整段补出来的（summary / 声景 / 配乐…），
 * 它们的中文底稿在 ③ 就写好了，英文要等到这一页才补。
 *
 * 为什么单独判一次，而不是"没有英文就翻"：
 *   · 英文里残留中文（模型吐了半截中文）也算没翻；
 *   · 中文在 ④ 之后又改过（同步页判成 zh-newer）时，旧英文看起来是完整的，
 *     但它已经不对应现在的中文了，同样要重译。
 *
 * 引用变了（src-newer）不在这里处理：那时中文本身也旧了，得先回同步页
 * 按新素材重做，只重译英文等于把旧中文翻得更旧。
 * ------------------------------------------------------------------ */

import { hasCjkOutsideD } from './lang'
import type { FieldSync } from './types'

/** 英文这一格为什么还要翻；null 表示已经对齐 */
export type LocalizeNeed = 'missing' | 'cjk' | 'outdated' | null

export function localizeNeed(
  zh: string | undefined,
  en: string | undefined,
  sync?: FieldSync
): LocalizeNeed {
  if (!(zh ?? '').trim()) return null
  const e = (en ?? '').trim()
  if (!e) return 'missing'
  if (hasCjkOutsideD(e)) return 'cjk'
  if (sync === 'zh-newer') return 'outdated'
  return null
}

export function needLabel(need: LocalizeNeed): string {
  switch (need) {
    case 'missing':
      return '还没有英文'
    case 'cjk':
      return '英文里还残留中文'
    case 'outdated':
      return '中文改过，英文是旧版'
    default:
      return ''
  }
}
