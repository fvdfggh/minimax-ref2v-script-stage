import { describe, expect, it } from 'vitest'
import type { Entity } from '@/domain/types'
import {
  STAGE_MAX_ACTORS,
  characterStageProject,
  defaultCamera,
  defaultPlacements,
  freeSlotOf,
  recordOf,
  restorePlacements,
  stageCameraDistance,
  stageCameraPose,
  type StageActorPlacement,
  type StageCameraInput
} from './characterStage'

function entity(id: string, name: string, over: Partial<Entity> = {}): Entity {
  return {
    id,
    projectId: 'prj1',
    name,
    type: 'character',
    kind: 'non_speaking',
    subjectN: null,
    sx: null,
    pictureN: null,
    voiceDesc: null,
    textDesc: null,
    costumeDesc: null,
    previs: null,
    ...over
  } as Entity
}

function placement(e: Entity, over: Partial<StageActorPlacement> = {}): StageActorPlacement {
  return { entity: e, x: 0, z: 0, faceDeg: 0, motion: 'stand', ...over }
}

function build(
  placements: StageActorPlacement[],
  camera: Partial<StageCameraInput> = {},
  aspect: '16:9' | '9:16' | '4:3' | '1:1' = '16:9'
) {
  return characterStageProject({
    projectId: 'prj1',
    name: '角色预演',
    placements,
    camera: { ...defaultCamera(), ...camera },
    aspect,
    durationSec: 3
  })
}

describe('角色预演台：只有角色，没有场景', () => {
  it('一个场景 / 道具元素都不生成', () => {
    const project = build([placement(entity('a', '阿岚')), placement(entity('b', '老周'), { x: 1 })])
    expect(project.elements.length).toBe(2)
    expect(project.elements.every((element) => element.kind === 'mannequin')).toBe(true)
    // 场景在工程里是 box / wall / sphere / cylinder 这些原语，一个都不该出现
    expect(project.elements.some((element) => element.kind === 'box' || element.kind === 'wall')).toBe(
      false
    )
  })

  it('空台不报错：仍然有一个可渲染的镜头', () => {
    const project = build([])
    expect(project.elements).toEqual([])
    const shot = project.plans[0].shots[0]
    expect(shot).toBeTruthy()
    expect(shot.durationSec).toBe(3)
  })

  it('最多 6 个人，多出来的不进工程', () => {
    const many = Array.from({ length: 9 }, (_, i) => placement(entity(`e${i}`, `人${i}`), { x: i }))
    expect(build(many).elements.length).toBe(STAGE_MAX_ACTORS)
  })

  it('身高 / 体宽 / 体型从实体带到白模上', () => {
    const tall = entity('a', '高个', { previs: { heightM: 1.95, girth: 1.4, body: 'tall' } })
    const project = build([placement(tall)])
    const man = project.elements[0] as { heightM: number; girth: number }
    expect(man.heightM).toBeCloseTo(1.95, 3)
    expect(man.girth).toBeCloseTo(1.4, 3)
  })

  it('越界的身高与体宽会被夹到可用范围', () => {
    const odd = entity('a', '异常', { previs: { heightM: 9, girth: 8 } })
    const man = build([placement(odd)]).elements[0] as { heightM: number; girth: number }
    expect(man.heightM).toBeLessThanOrEqual(2.6)
    expect(man.girth).toBeLessThanOrEqual(1.8)
  })
})

describe('站位：默认分布与手动摆放', () => {
  it('两个人左右分开、互为镜像', () => {
    const list = defaultPlacements([entity('a', '甲'), entity('b', '乙')])
    expect(list.length).toBe(2)
    expect(list[0].x).toBeLessThan(0)
    expect(list[1].x).toBeGreaterThan(0)
    expect(list[0].x + list[1].x).toBeCloseTo(0, 3)
  })

  it('一个人站在中央', () => {
    const list = defaultPlacements([entity('a', '甲')])
    expect(list[0].x).toBeCloseTo(0, 3)
  })

  it('旁白不上台：没有身体可摆', () => {
    const list = defaultPlacements([
      entity('a', '甲'),
      entity('v', '旁白', { voiceOnly: true }),
      entity('s', '某场景', { type: 'scene' })
    ])
    expect(list.map((p) => p.entity.id)).toEqual(['a'])
  })

  it('站位写成米：最边上的一组不会顶出 6 米舞台', () => {
    const list = defaultPlacements([entity('a', '甲'), entity('b', '乙'), entity('c', '丙')])
    for (const p of list) expect(Math.abs(p.x)).toBeLessThanOrEqual(3)
  })

  it('新加的人落在空位上，不会和中间的人叠在一起', () => {
    expect(freeSlotOf([]).x).toBeCloseTo(0, 2)
    // 台上已经有人在正中：新来的去边上（两人档槽位 ±0.92m）
    expect(Math.abs(freeSlotOf([{ x: 0 }]).x)).toBeCloseTo(0.92, 1)
    // 两个人分列两侧：新来的补中间
    expect(freeSlotOf([{ x: -1.08 }, { x: 1.08 }]).x).toBeCloseTo(0, 2)
  })

  it('已有站位一个都不动：只返回新位置', () => {
    const slot = freeSlotOf([{ x: -1.4 }, { x: 0.7 }])
    for (const taken of [-1.4, 0.7]) expect(Math.abs(slot.x - taken)).toBeGreaterThan(0.3)
  })

  it('走路会真的挪位置，站定不会', () => {
    const project = build([
      placement(entity('a', '甲'), { motion: 'walk', faceDeg: 0 }),
      placement(entity('b', '乙'), { motion: 'stand', x: 1 })
    ])
    const walk = project.plans[0].shots[0].actions.find((a) => a.elementId === 'el-char-a')!
    const stand = project.plans[0].shots[0].actions.find((a) => a.elementId === 'el-char-b')!
    expect(walk.to.z).toBeGreaterThan(walk.from.z)
    expect(stand.to.z).toBeCloseTo(stand.from.z, 3)
  })
})

describe('机位：景别、画幅、方位角', () => {
  it('特写比全景近', () => {
    const wide = stageCameraDistance('ws', 40, '16:9')
    const close = stageCameraDistance('cu', 40, '16:9')
    expect(close).toBeLessThan(wide)
  })

  it('竖屏在同一景别下要退得更远，否则人出画', () => {
    const landscape = stageCameraDistance('ms', 40, '16:9')
    const portrait = stageCameraDistance('ms', 40, '9:16')
    expect(portrait).toBeGreaterThan(landscape)
    // 竖屏横向画幅只有 0.5625 倍，距离应当是横屏的 1/0.5625 = (16/9)²
    expect(portrait / landscape).toBeCloseTo((16 / 9) / (9 / 16), 2)
  })

  it('方位角 0 在正前方，90 转到右侧，180 到背面', () => {
    const list = [placement(entity('a', '甲'))]
    const front = stageCameraPose(list, { ...defaultCamera(), azimuthDeg: 0 }, '16:9')
    const right = stageCameraPose(list, { ...defaultCamera(), azimuthDeg: 90 }, '16:9')
    const back = stageCameraPose(list, { ...defaultCamera(), azimuthDeg: 180 }, '16:9')
    expect(front.position.z).toBeGreaterThan(0)
    expect(front.position.x).toBeCloseTo(0, 3)
    expect(right.position.x).toBeGreaterThan(0.5)
    expect(back.position.z).toBeLessThan(0)
  })

  it('手动高度覆盖自动高度', () => {
    const pose = stageCameraPose([placement(entity('a', '甲'))], { ...defaultCamera(), heightM: 3.2 }, '16:9')
    expect(pose.position.y).toBeCloseTo(3.2, 3)
  })

  it('双人时注视点是两人中心', () => {
    const pose = stageCameraPose(
      [placement(entity('a', '甲'), { x: -1 }), placement(entity('b', '乙'), { x: 1 })],
      defaultCamera(),
      '16:9'
    )
    expect(pose.target.x).toBeCloseTo(0, 3)
  })
})

describe('落盘与恢复', () => {
  it('只存 id 与站位，不存角色副本', () => {
    const record = recordOf([placement(entity('a', '甲'), { x: 1.2, motion: 'walk' })], defaultCamera())
    expect(record.actors[0]).toEqual({
      entityId: 'a',
      x: 1.2,
      z: 0,
      faceDeg: 0,
      motion: 'walk'
    })
    expect('entity' in record.actors[0]).toBe(false)
  })

  it('恢复时角色已被删除就跳过，不补空人', () => {
    const list = restorePlacements([entity('b', '乙')], [
      { entityId: 'a', x: 0, z: 0, faceDeg: 0, motion: 'stand' },
      { entityId: 'b', x: 1, z: 0, faceDeg: 0, motion: 'stand' }
    ])
    expect(list?.map((p) => p.entity.id)).toEqual(['b'])
  })

  it('角色改成旁白以后也不该留在台上', () => {
    const list = restorePlacements([entity('a', '甲', { voiceOnly: true })], [
      { entityId: 'a', x: 0, z: 0, faceDeg: 0, motion: 'stand' }
    ])
    expect(list).toBeNull()
  })

  it('记录为空时返回 null，交给调用方给默认站位', () => {
    expect(restorePlacements([entity('a', '甲')], [])).toBeNull()
    expect(restorePlacements([entity('a', '甲')], undefined)).toBeNull()
  })
})
