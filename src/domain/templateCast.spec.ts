import { describe, expect, it } from 'vitest'
import { CAST_SEED, defaultCast, missingRefs, newCastMember, peopleOf } from './templateCast'
import { composePrompt, emptyTemplate, picturePlan } from './shotTemplate'
import { templateRefs } from './templateRun'
import type { TemplateCastMember } from './templateCast'

function withRef(member: TemplateCastMember, id = 'r1'): TemplateCastMember {
  return {
    ...member,
    refs: [{ id, fileName: `cast_${member.id}_${id}.png`, label: '正脸', at: 0, from: 'upload' }]
  }
}

describe('测试班子', () => {
  it('内置四条人 + 一群背景人，人群不算上台的人', () => {
    expect(CAST_SEED.length).toBe(5)
    expect(peopleOf(CAST_SEED).length).toBe(4)
    expect(CAST_SEED.some((m) => m.id === 'p5' && m.name === '人群')).toBe(true)
  })

  it('默认班子每个人的参考图都是空的 —— 图要用户自己挂，不预置别人的脸', () => {
    expect(defaultCast().every((m) => m.refs.length === 0)).toBe(true)
  })

  it('缺图名单排除人群：人群本来就不出片', () => {
    const cast = defaultCast()
    expect(missingRefs(cast).length).toBe(4)
    const next = cast.map((m) => (m.id === 'p4' ? withRef(m) : m))
    expect(missingRefs(next).some((m) => m.id === 'p4')).toBe(false)
  })

  it('新建成员不占用内置 id，老模板的槽位不受影响', () => {
    const m = newCastMember(1)
    expect(CAST_SEED.some((x) => x.id === m.id)).toBe(false)
    expect(m.name).toContain('新成员')
  })
})

describe('参考图 → <Picture N>', () => {
  it('只有挂了图的具名主体才占号，按入画顺序从 1 开始', () => {
    const cast = defaultCast().map((m) => (m.id === 'p2' ? withRef(m) : m))
    const named = [{ profileId: 'p1' }, { profileId: 'p2' }, { profileId: 'p3' }]
    const plan = picturePlan(named, cast)
    expect([...plan.entries()]).toEqual([['p2', 1]])
  })

  it('同一个人站两个位置只占一个号', () => {
    const cast = defaultCast().map((m) => (m.id === 'p1' ? withRef(m) : m))
    const plan = picturePlan([{ profileId: 'p1' }, { profileId: 'p1' }], cast)
    expect(plan.size).toBe(1)
  })

  it('没挂图的那条模板，提示词里不会凭空出现 <Picture N>', () => {
    const tpl = emptyTemplate('prompt', 2)
    tpl.line = '固定机位。'
    const text = composePrompt(tpl, defaultCast())
    expect(text).not.toContain('<Picture')
    expect(text).toContain('不使用参考图')
  })

  it('挂了图：subject_definitions 里点名，末尾加引用段', () => {
    const cast = defaultCast().map((m) => (m.id === 'p1' ? withRef(m) : m))
    const tpl = emptyTemplate('prompt', 1)
    tpl.line = '固定机位。'
    const text = composePrompt(tpl, cast)
    expect(text).toContain('外观与服装以 <Picture 1> 为准')
    expect(text).toContain('Reference subjects (identity locked):')
    expect(text).toContain('<Picture 1> 苏禾')
    expect(text).toContain('共同定义')
  })

  it('templateRefs 与提示词里的编号是同一份', () => {
    const cast = defaultCast().map((m) => (m.id === 'p2' ? withRef(m, 'ra') : m))
    const tpl = emptyTemplate('prompt', 3)
    tpl.line = '固定机位。'
    const plan = templateRefs(tpl, cast)
    expect(plan.length).toBe(1)
    expect(plan[0].memberId).toBe('p2')
    expect(plan[0].pictureN).toBe(1)
    expect(plan[0].fileName).toBe('cast_p2_ra.png')
    expect(composePrompt(tpl, cast)).toContain('<Picture 1>')
  })
})
