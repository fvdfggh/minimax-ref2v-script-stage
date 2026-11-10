import { describe, expect, it } from 'vitest'
import type { Beat, Entity } from '@/domain/types'
import { previsSubjectReadiness } from './readiness'

const entity = (id: string): Pick<Entity, 'id'> => ({ id })

function beat(id: string, title: string, entities: string[], sceneId?: string): Pick<Beat, 'id' | 'title' | 'entities' | 'sceneId'> {
  return sceneId ? { id, title, entities, sceneId } : { id, title, entities }
}

describe('previsSubjectReadiness', () => {
  it('没登记主体时白模不可用', () => {
    expect(previsSubjectReadiness([beat('b0', '雨夜', [])], [])).toEqual({
      ready: false,
      empty: true,
      missing: []
    })
  })

  it('分镜绑的主体和场景都在登记表里才放行', () => {
    const result = previsSubjectReadiness(
      [beat('b0', '雨夜', ['e1', 'e2'], 's1')],
      [entity('e1'), entity('e2'), entity('s1')]
    )
    expect(result.ready).toBe(true)
    expect(result.missing).toEqual([])
  })

  it('主体被删掉留下悬空绑定时挡住，并报出是第几拍、绑在哪个字段', () => {
    const result = previsSubjectReadiness(
      [
        beat('b0', '雨点砸在玻璃门上', ['e1', 'e2'], 's1'),
        beat('b1', '陈默进门', ['e1'], 's1'),
        beat('b2', '玻璃上的水痕', ['e2'], 's1')
      ],
      [entity('e1')]
    )
    expect(result.ready).toBe(false)
    expect(result.empty).toBe(false)
    expect(result.missing.map((item) => item.id).sort()).toEqual(['e2', 's1'])
    const scene = result.missing.find((item) => item.id === 's1')
    expect(scene?.refs.map((ref) => [ref.no, ref.title, ref.field])).toEqual([
      [1, '雨点砸在玻璃门上', 'sceneId'],
      [2, '陈默进门', 'sceneId'],
      [3, '玻璃上的水痕', 'sceneId']
    ])
    const prop = result.missing.find((item) => item.id === 'e2')
    expect(prop?.refs.map((ref) => [ref.no, ref.field])).toEqual([
      [1, 'entities'],
      [3, 'entities']
    ])
  })

  it('还没有分镜时不算主体缺口', () => {
    const result = previsSubjectReadiness([], [entity('e1')])
    expect(result.ready).toBe(true)
    expect(result.missing).toEqual([])
  })
})
