/**
 * 班子英文的作废规则。
 *
 * 主体英文是跨模板复用的测试条件：翻译一次，之后每条模板直接拼英文。中文改了
 * 而英文没跟上，就等于"界面看着改了、出片还是老样子"。界面上的编辑又是先把
 * 对象就地改完再落库 —— 这时比较不出差异，只能由调用方点名作废（clearEn）。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { kvGet, setKvImpl } from '@/db'
import { createMemoryKv } from '@/db/memory'
import { useTemplateCastStore } from './templateCast'
import type { TemplateCastMember } from '@/domain/templateCast'

describe('班子：中文改了，旧英文作废', () => {
  beforeEach(() => {
    setKvImpl(createMemoryKv())
    setActivePinia(createPinia())
  })

  it('改中文而没给英文：自动清掉对应英文', async () => {
    const s = useTemplateCastStore()
    await s.load()
    expect(s.items.find((x) => x.id === 'p1')?.lookEn).toBeTruthy()

    await s.patch('p1', { look: '换成短发，更利落' })

    expect(s.items.find((x) => x.id === 'p1')?.lookEn).toBeUndefined()
  })

  it('同时给了新英文：保留，别把刚译好的删掉', async () => {
    const s = useTemplateCastStore()
    await s.load()

    await s.patch('p1', { look: '换成短发，更利落', lookEn: 'short cropped hair, sharper look' })

    expect(s.items.find((x) => x.id === 'p1')?.lookEn).toBe('short cropped hair, sharper look')
  })

  it('clearEn：对象里已经是新中文时，点名作废指定英文', async () => {
    const s = useTemplateCastStore()
    await s.load()
    const member = s.items.find((x) => x.id === 'p1')
    if (!member) throw new Error('内置班子里没有 p1')
    // 模拟界面：v-model 先把对象改了，再回头落库
    member.look = '界面上已经改成的新外观'

    await s.patch('p1', {}, { clearEn: ['lookEn'] })

    const after = s.items.find((x) => x.id === 'p1')
    expect(after?.lookEn).toBeUndefined()
    // 只作废点名的：服装英文原样留着
    expect(after?.wearEn).toBeTruthy()

    const saved = await kvGet<{ items: TemplateCastMember[] } | null>('templateCast.v1', null)
    expect(saved?.items.find((x) => x.id === 'p1')?.lookEn).toBeUndefined()
  })
})
