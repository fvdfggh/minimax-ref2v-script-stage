/**
 * ② 顶部「AI 填充细节」的待填口径。
 *
 * 这条口径只在页面里用，但踩过一次：旧实现用 `!enriched || !entities.length`
 * 判断，纯场景镜（establishing / 空镜）永远算待填，顶部按钮就永远只发那一条，
 * 其它 13 段一次也不重填；而空镜按提示词规则只回 `perf: {}`，落库无字段可写，
 * 看起来就是「点了填充什么都没返回」。所以把它钉成领域函数来测。
 */
import { describe, expect, it } from 'vitest'
import { hasBeatPerf, needsStage2Fill } from './beats'
import type { Beat, Entity, ID } from './types'

function beat(patch: Partial<Beat>): Beat {
  return {
    id: 'b1',
    projectId: 'p1',
    order: 0,
    kind: 'action',
    title: '林晚擦收银台',
    entities: [],
    createdAt: 0,
    updatedAt: 0,
    ...patch
  } as Beat
}

function character(id: ID, name: string): Entity {
  return { id, name, type: 'character', kind: 'speaking', voiceOnly: false } as unknown as Entity
}

const cast = new Map<ID, Entity>([
  ['ent_lin', character('ent_lin', '林晚')],
  ['ent_prop', { id: 'ent_prop', name: '旧车票', type: 'prop', kind: 'non_speaking' } as unknown as Entity],
  ['ent_voice', { ...character('ent_voice', '旁白'), voiceOnly: true } as unknown as Entity]
])

describe('阶段二待填判断', () => {
  it('有角色、但四块一块都没写：还要填', () => {
    expect(needsStage2Fill(beat({ entities: ['ent_lin'] }), cast)).toBe(true)
  })

  it('有角色、写了任意一块：不再算待填', () => {
    expect(needsStage2Fill(beat({ entities: ['ent_lin'], perf: { ent_lin: { gaze: '看向门口' } } }), cast)).toBe(false)
  })

  it('perf 里只剩空对象：仍算没填', () => {
    expect(needsStage2Fill(beat({ entities: ['ent_lin'], perf: { ent_lin: { action: '   ' } } }), cast)).toBe(true)
  })

  it('纯场景镜（没有角色）有画面描述：不再算待填 —— 否则顶部按钮永远只发它一条', () => {
    const b = beat({ kind: 'establishing', entities: [], visualDesc: '雨点砸在玻璃门上' })
    expect(needsStage2Fill(b, cast)).toBe(false)
  })

  it('纯场景镜连画面描述都没有：还要填', () => {
    expect(needsStage2Fill(beat({ kind: 'establishing', entities: [] }), cast)).toBe(true)
  })

  it('只有道具 / 只有旁白也算没有画面里的角色，按画面描述判断', () => {
    const b = beat({ entities: ['ent_prop', 'ent_voice'], visualDesc: '柜台上压着一张旧车票' })
    expect(needsStage2Fill(b, cast)).toBe(false)
    expect(needsStage2Fill(beat({ entities: ['ent_prop', 'ent_voice'] }), cast)).toBe(true)
  })

  it('自动镜头（预拍 / 尾切 / 黑屏）不进填充：它们不是模型该写的那一拍', () => {
    for (const kind of ['preshoot', 'tail_cut', 'black'] as const) {
      expect(needsStage2Fill(beat({ kind }), cast)).toBe(false)
      // 即使带了角色也照样跳过
      expect(needsStage2Fill(beat({ kind, entities: ['ent_lin'] }), cast)).toBe(false)
    }
  })

  it('hasBeatPerf 只认有字的那一块', () => {
    expect(hasBeatPerf(beat({ perf: { ent_lin: { displacement: '站在柜台后' } } }))).toBe(true)
    expect(hasBeatPerf(beat({ perf: { ent_lin: { displacement: ' ' } } }))).toBe(false)
    expect(hasBeatPerf(beat({}))).toBe(false)
  })
})
