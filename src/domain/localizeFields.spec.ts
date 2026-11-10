import { describe, expect, it } from 'vitest'
import { localizeNeed, needLabel } from './localizeFields'

describe('段字段的本地化判定', () => {
  it('中文为空 → 不列（③ 还没补全）', () => {
    expect(localizeNeed('', 'anything')).toBeNull()
    expect(localizeNeed(undefined, undefined)).toBeNull()
  })

  it('有中文、没英文 → missing', () => {
    expect(localizeNeed('雨夜的便利店', '')).toBe('missing')
    expect(localizeNeed('雨夜的便利店', '   ')).toBe('missing')
  })

  it('英文里残留中文 → cjk（<d> 里的台词不算）', () => {
    expect(localizeNeed('雨夜的便利店', 'A rainy night 便利店')).toBe('cjk')
    expect(localizeNeed('台词', '<d>[Chinese] 我不信。</d> rain')).toBeNull()
  })

  it('中文改过（zh-newer）→ outdated：旧英文看起来完整也要重译', () => {
    expect(localizeNeed('陈默推门进来', 'Chen Mo pushes the door', 'zh-newer')).toBe('outdated')
  })

  it('引用变了（src-newer）→ 不在本页处理，留给同步页整段重做', () => {
    expect(localizeNeed('陈默推门进来', 'Chen Mo pushes the door', 'src-newer')).toBeNull()
  })

  it('两侧都在、状态正常 → 不列', () => {
    expect(localizeNeed('陈默推门进来', 'Chen Mo pushes the door', 'both')).toBeNull()
    expect(localizeNeed('陈默推门进来', 'Chen Mo pushes the door')).toBeNull()
  })

  it('原因文案', () => {
    expect(needLabel('missing')).toBe('还没有英文')
    expect(needLabel('cjk')).toBe('英文里还残留中文')
    expect(needLabel('outdated')).toBe('中文改过，英文是旧版')
    expect(needLabel(null)).toBe('')
  })
})
