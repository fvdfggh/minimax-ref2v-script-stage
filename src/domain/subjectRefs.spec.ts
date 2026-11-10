import { describe, expect, it } from 'vitest'
import type { Beat } from './types'
import {
  allSubjectRefs,
  auditSubjectRefs,
  missingRefsOfBeat,
  subjectGapMessage,
  subjectRefSummary
} from './subjectRefs'

type B = Pick<Beat, 'id' | 'title' | 'entities' | 'sceneId' | 'speakerId' | 'focusEntityId'>

function beat(patch: Partial<B> & { id: string }): B {
  return {
    title: `片段 ${patch.id}`,
    entities: [],
    ...patch
  }
}

const ent = (id: string) => ({ id })

describe('auditSubjectRefs', () => {
  it('登记表里没有的绑定逐处报出来：拍号 + 字段', () => {
    const audit = auditSubjectRefs(
      [
        beat({ id: 'b0', title: '雨夜', sceneId: 's1', entities: ['e1', 'e2'] }),
        beat({ id: 'b1', title: '进门', sceneId: 's1', entities: ['e2'] })
      ],
      [ent('e1')]
    )

    expect(audit.missing.map((m) => m.id).sort()).toEqual(['e2', 's1'])
    expect(audit.beatCount).toBe(2)
    expect(audit.refCount).toBe(4)

    const scene = audit.missing.find((m) => m.id === 's1')
    expect(scene?.refs.map((r) => [r.no, r.title, r.field])).toEqual([
      [1, '雨夜', 'sceneId'],
      [2, '进门', 'sceneId']
    ])
  })

  it('同一拍的同一个 id 只报一次，且取最具体的字段（说话人优先于主体列表）', () => {
    const b = beat({
      id: 'b0',
      entities: ['e2'],
      speakerId: 'e2'
    })
    expect(missingRefsOfBeat(b, new Set())).toEqual([{ id: 'e2', field: 'speakerId' }])
    expect(auditSubjectRefs([b], []).refCount).toBe(1)
  })

  it('场景优先于说话人：sceneId 与 entities 里的同一 id 不重复报', () => {
    const b = beat({ id: 'b0', sceneId: 's1', entities: ['s1'] })
    expect(missingRefsOfBeat(b, new Set())).toEqual([{ id: 's1', field: 'sceneId' }])
  })

  it('没有悬空引用时是空的', () => {
    const audit = auditSubjectRefs(
      [beat({ id: 'b0', sceneId: 's1', entities: ['e1'] })],
      [ent('e1'), ent('s1')]
    )
    expect(audit).toEqual({ missing: [], beatCount: 0, refCount: 0 })
    expect(subjectGapMessage(audit)).toBe('')
  })
})

describe('提示文案', () => {
  it('点名拍号与字段，超过上限用「等 N 处」收口', () => {
    const audit = auditSubjectRefs(
      [
        beat({ id: 'b0', title: '雨点砸在玻璃门上', sceneId: 's1' }),
        beat({ id: 'b1', title: '陈默进门', entities: ['e2'] }),
        beat({ id: 'b2', title: '玻璃上的水痕', entities: ['e3'] }),
        beat({ id: 'b3', title: '收尾', sceneId: 's1' })
      ],
      []
    )
    const summary = subjectRefSummary(audit, 3)
    expect(summary).toContain('第 1 拍「雨点砸在玻璃门上」的场景')
    expect(summary).toContain('第 2 拍「陈默进门」的主体')
    expect(summary).toContain('等 4 处')
    expect(subjectGapMessage(audit, 3)).toContain('3 个主体已不在登记表里')
  })

  it('拍名过长会截断，不把提示条撑爆', () => {
    const audit = auditSubjectRefs(
      [beat({ id: 'b0', title: '这是一个特别特别特别长的片段标题', entities: ['e1'] })],
      []
    )
    expect(subjectRefSummary(audit)).toContain('这是一个特别特别特别长的…')
  })

  it('allSubjectRefs 把引用拍平并带上主体 id', () => {
    const audit = auditSubjectRefs(
      [beat({ id: 'b0', sceneId: 's1', entities: ['e1'] })],
      []
    )
    const refs = allSubjectRefs(audit)
    expect(refs.map((r) => [r.subjectId, r.no, r.field])).toEqual([
      ['s1', 1, 'sceneId'],
      ['e1', 1, 'entities']
    ])
  })
})
