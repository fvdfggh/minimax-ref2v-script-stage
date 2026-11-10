import { describe, expect, it } from 'vitest'
import type { Entity } from '@/domain/types'
import { whiteModelOf } from './whiteModel'

function entity(
  id: string,
  name: string,
  type: Entity['type'],
  previs: Entity['previs'] = null
): Entity {
  return {
    id,
    projectId: 'p1',
    name,
    type,
    kind: 'non_speaking',
    subjectN: null,
    sx: null,
    pictureN: null,
    voiceDesc: null,
    textDesc: null,
    previs,
    createdAt: 1,
    updatedAt: 1
  }
}

describe('主体 → 白模预览规格', () => {
  it('角色没绑参数时按成人默认值，身高 / 体宽写进说明', () => {
    const spec = whiteModelOf(entity('c1', '阿岚', 'character'))
    expect(spec).toMatchObject({
      kind: 'mannequin',
      bodyType: 'person',
      heightM: 1.72,
      girth: 1
    })
    expect(spec.caption).toBe('1.72m · 体宽 ×1')
  })

  it('角色读绑定的身高 / 体宽，并夹在预演允许的范围内', () => {
    const child = whiteModelOf(
      entity('c2', '小满', 'character', { body: 'child', heightM: 1.3, girth: 1.35 })
    )
    expect(child).toMatchObject({ heightM: 1.3, girth: 1.35 })

    const huge = whiteModelOf(
      entity('c3', '巨汉', 'character', { heightM: 3.4, girth: 4 })
    )
    expect(huge).toMatchObject({ heightM: 2.6, girth: 1.8 })

    const tiny = whiteModelOf(entity('c4', '鼠', 'character', { heightM: 0.1, girth: 0.1 }))
    expect(tiny).toMatchObject({ heightM: 0.3, girth: 0.6 })
  })

  it('四足动物走动物素模，身高按体型默认', () => {
    const spec = whiteModelOf(entity('w1', '狼', 'character', { body: 'quadruped' }))
    expect(spec).toMatchObject({
      kind: 'mannequin',
      bodyType: 'animal',
      animalSpecies: 'quadruped',
      heightM: 1.05
    })
  })

  it('道具缺省 0.8³，绑定尺寸夹在 0.05~6m', () => {
    const plain = whiteModelOf(entity('p1', '木箱', 'prop'))
    expect(plain).toMatchObject({ kind: 'prop', size: { w: 0.8, h: 0.8, d: 0.8 } })
    expect(plain.caption).toBe('0.8 × 0.8 × 0.8m')

    const crate = whiteModelOf(entity('p2', '货箱', 'prop', { size: { w: 2, h: 10, d: 0.01 } }))
    expect(crate).toMatchObject({ kind: 'prop', size: { w: 2, h: 6, d: 0.05 } })
  })

  it('场景按绑定的环境与空间出默认环境体块', () => {
    const spec = whiteModelOf(
      entity('s1', '旧仓库', 'scene', {
        envKind: 'outdoor',
        room: { width: 20, depth: 24, wallH: 1.4 }
      })
    )
    expect(spec.kind).toBe('scene')
    if (spec.kind !== 'scene') return
    expect(spec.layout.envKind).toBe('outdoor')
    expect(spec.layout.room).toEqual({ width: 20, depth: 24, wallH: 1.4 })
    expect(spec.layout.parts[0]).toMatchObject({ id: 'floor', kind: 'wall' })
    // 室外不四面围死：后墙 + 三块远景
    const ids = spec.layout.parts.map((part) => part.id)
    expect(ids).toContain('back')
    expect(ids.filter((id) => id.startsWith('block'))).toHaveLength(3)
    expect(spec.caption).toBe('20 × 24m · 墙高 1.4m')
  })

  it('场景没绑参数时按名字推断环境，并给出默认空间尺寸', () => {
    const spec = whiteModelOf(entity('s2', '便利店门面', 'scene'))
    expect(spec.kind).toBe('scene')
    if (spec.kind !== 'scene') return
    expect(spec.layout.room.width).toBeGreaterThanOrEqual(4)
    expect(spec.layout.parts.length).toBeGreaterThan(0)
  })

  it('场景有 AI 模型时按体块摆，地面仍按绑定空间重建', () => {
    const spec = whiteModelOf(
      entity('s3', '便利店', 'scene', {
        envKind: 'indoor',
        room: { width: 8, depth: 6, wallH: 2.6 },
        model: {
          summary: '门面 + 收银台',
          parts: [
            {
              kind: 'wall',
              name: '地面',
              position: { x: 0, y: -0.04, z: 0 },
              size: { w: 40, h: 0.08, d: 40 },
              rotationY: 0
            },
            {
              kind: 'box',
              name: '收银台',
              position: { x: 1, y: 0.5, z: -1 },
              size: { w: 2, h: 1, d: 0.8 },
              rotationY: 0,
              color: '#4a4f57'
            }
          ]
        }
      })
    )
    expect(spec.kind).toBe('scene')
    if (spec.kind !== 'scene') return
    expect(spec.layout.summary).toBe('门面 + 收银台')
    expect(spec.layout.parts.map((part) => part.name)).toEqual(['地面', '收银台'])
    expect(spec.layout.parts[0].size).toEqual({ w: 8, h: 0.08, d: 6 })
    expect(spec.caption).toBe('8 × 6m · 墙高 2.6m · 2 块')
  })
})
