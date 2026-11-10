import { describe, expect, it } from 'vitest'
import type { Beat, Entity, ProjectSettings } from '@/domain/types'
import { DEFAULT_SETTINGS } from '@/domain/types'
import {
  aspectOf,
  buildPrevisProject,
  cameraForScale,
  cameraMoveOf,
  distanceForScale,
  envKindOf,
  sourceStamp
} from './buildProject'
import { evaluateDirectorFrame } from './core/playback'
import type { MannequinElement } from './core/types'
import type { PrevisLayout } from './sceneModel'

const settings: ProjectSettings = { ...DEFAULT_SETTINGS, outputWidth: 1344, outputHeight: 768 }

function entity(id: string, name: string, type: Entity['type'] = 'character', extra: Partial<Entity> = {}): Entity {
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
    createdAt: 1,
    updatedAt: 1,
    ...extra
  }
}

function beat(id: string, patch: Partial<Beat> & { entities: string[] }): Beat {
  return {
    id,
    projectId: 'p1',
    order: 1,
    kind: 'dialogue',
    title: id,
    manualFrames: false,
    locked: false,
    enriched: true,
    createdAt: 1,
    updatedAt: 1,
    ...patch
  }
}

describe('aspectOf', () => {
  it('按输出尺寸就近取画幅', () => {
    expect(aspectOf({ outputWidth: 1344, outputHeight: 768 })).toBe('16:9')
    expect(aspectOf({ outputWidth: 768, outputHeight: 1344 })).toBe('9:16')
    expect(aspectOf({ outputWidth: 1024, outputHeight: 768 })).toBe('4:3')
    expect(aspectOf({ outputWidth: 768, outputHeight: 768 })).toBe('1:1')
  })
})

describe('distanceForScale', () => {
  it('景别越大机位越远，且不钻进人物', () => {
    const order = ['ews', 'ws', 'fs', 'ms', 'mcu', 'cu', 'ecu', 'xcu'] as const
    const distances = order.map((scale) => distanceForScale(scale))
    for (let i = 1; i < distances.length; i += 1) {
      expect(distances[i]).toBeLessThanOrEqual(distances[i - 1])
    }
    expect(Math.min(...distances)).toBeGreaterThanOrEqual(0.9)
  })

  it('俯仰只改高度不改距离', () => {
    expect(cameraForScale('ms', 'eye').y).toBeGreaterThan(cameraForScale('ms', 'low').y)
    expect(cameraForScale('ms', 'high').y).toBeGreaterThan(cameraForScale('ms', 'eye').y)
  })
})

describe('cameraMoveOf', () => {
  it('中文优先，长写法优先', () => {
    expect(cameraMoveOf({ direction: '中景，缓慢推近' })).toBe('push')
    expect(cameraMoveOf({ direction: '镜头左横移，跟随人物' })).toBe('truck-left')
    expect(cameraMoveOf({ direction: '快速右甩，落在脸上' })).toBe('whip-pan-right')
    expect(cameraMoveOf({ direction: '固定机位' })).toBe('static')
  })

  it('中文认不出才看英文', () => {
    expect(cameraMoveOf({ direction: '中景', directionEn: 'slow push in on her face' })).toBe('push')
    expect(cameraMoveOf({ direction: '手持跟拍' })).toBe('handheld')
  })
})

describe('buildPrevisProject', () => {
  const A = entity('e1', '阿岚', 'character', { kind: 'speaking' })
  const B = entity('e2', '老周', 'character')
  const S = entity('s1', '旧仓库', 'scene')
  const P = entity('p1', '木箱', 'prop')

  const beats: Beat[] = [
    beat('b1', {
      kind: 'dialogue',
      title: '她开口',
      entities: ['e1', 's1'],
      speakerId: 'e1',
      focusEntityId: 'e1',
      sceneId: 's1',
      dialogue: '你好，老周。',
      direction: '中近景，固定机位'
    }),
    beat('b2', {
      order: 2,
      kind: 'action',
      title: '他跑开',
      entities: ['e2', 'p1', 's1'],
      focusEntityId: 'e2',
      sceneId: 's1',
      direction: '中景，右横移跟拍，老周向门外跑去'
    }),
    beat('b3', {
      order: 3,
      kind: 'insert',
      title: '木箱特写',
      entities: ['p1', 's1'],
      focusEntityId: 'p1',
      sceneId: 's1',
      direction: '特写'
    })
  ]

  const project = buildPrevisProject({
    projectId: 'proj',
    projectName: '试片',
    beats,
    entities: [A, B, S, P],
    settings
  })
  const plan = project.plans[0]

  it('每个分镜一个镜头，时间轴首尾相接', () => {
    expect(plan.shots.map((shot) => shot.name)).toEqual(['她开口', '他跑开', '木箱特写'])
    expect(plan.shots[0].startSec).toBe(0)
    expect(plan.shots[1].startSec).toBeCloseTo(plan.shots[0].durationSec, 5)
    expect(plan.shots[2].startSec).toBeCloseTo(plan.shots[0].durationSec + plan.shots[1].durationSec, 5)
    expect(project.activeShotId).toBe('shot-b1')
  })

  it('角色按首次出场站位，未出镜的角色在镜头里隐藏', () => {
    const mannequins = project.elements.filter((element) => element.kind === 'mannequin')
    expect(mannequins.map((element) => element.name)).toEqual(['阿岚', '老周'])
    expect(mannequins[0].position.x).toBeLessThan(mannequins[1].position.x)
    expect(plan.shots[0].elementStates['el-e1'].visible).toBe(true)
    expect(plan.shots[0].elementStates['el-e2'].visible).toBe(false)
    expect(plan.shots[1].elementStates['el-e1'].visible).toBe(false)
    expect(plan.shots[1].elementStates['el-e2'].visible).toBe(true)
  })

  it('台词段给说话人一个「说话」动作，动作段认得走位', () => {
    const speak = plan.shots[0].actions
    expect(speak).toHaveLength(1)
    expect(speak[0].elementId).toBe('el-e1')
    expect(speak[0].action).toBe('speak')
    expect(speak[0].keyframes?.length).toBeGreaterThan(1)
    const walk = plan.shots[1].actions
    expect(walk[0].action).toBe('run')
    expect(walk[0].to.z).toBeGreaterThan(walk[0].from.z)
  })

  it('机位按景别收放，运镜写进关键帧', () => {
    const [dialogue, action, insert] = plan.shots
    expect(insert.position.z).toBeLessThan(dialogue.position.z)
    expect(action.cameraMove).toBe('truck-right')
    expect(action.cameraKeyframes?.length).toBeGreaterThan(1)
    expect(insert.cameraMove).toBe('static')
    for (const shot of plan.shots) {
      for (const frame of shot.cameraKeyframes ?? []) {
        const distance = Math.hypot(
          frame.position.x - frame.target.x,
          frame.position.y - frame.target.y,
          frame.position.z - frame.target.z
        )
        expect(distance).toBeGreaterThanOrEqual(0.9 - 1e-6)
        expect(frame.position.y).toBeGreaterThan(0)
      }
    }
  })

  it('特写聚焦道具时，机位对准道具、跟着压低', () => {
    const insert = plan.shots[2]
    const crate = project.elements.find((element) => element.id === 'el-p1')!
    expect(insert.target.x).toBeCloseTo(crate.position.x, 5)
    expect(insert.target.y).toBeCloseTo(crate.position.y, 5)
    expect(insert.position.y).toBeLessThan(plan.shots[0].position.y)
  })

  it('场景按室内外搭粗环境，道具按绑定出现', () => {
    expect(project.elements.some((element) => element.id === 'el-previs-backdrop')).toBe(false)
    expect(project.elements.some((element) => element.id === 'el-env-s1-floor')).toBe(true)
    expect(project.elements.some((element) => element.id === 'el-env-s1-left')).toBe(true)
    expect(plan.shots[0].sceneName).toBe('旧仓库')
    expect(plan.shots[0].sceneKind).toBe('indoor')
    expect(plan.shots[0].elementStates['el-env-s1-floor'].visible).toBe(true)
    expect(plan.shots[0].elementStates['el-p1'].visible).toBe(false)
    expect(plan.shots[1].elementStates['el-p1'].visible).toBe(true)
  })

  it('同一场景内，上一镜的落点就是下一镜的起点', () => {
    const run = plan.shots[1].actions[0]
    const endZ = run.to.z
    expect(endZ).toBeGreaterThan(run.from.z)
    expect(plan.shots[2].elementStates['el-e2'].position.z).toBeCloseTo(endZ, 5)
  })

  it('没有分镜时给一个空计划而不是假的镜头', () => {
    const empty = buildPrevisProject({
      projectId: 'proj',
      projectName: '试片',
      beats: [],
      entities: [A, B],
      settings
    })
    expect(empty.plans[0].shots).toEqual([])
    expect(empty.activeShotId).toBe('')
    expect(empty.elements.filter((element) => element.kind === 'mannequin')).toHaveLength(2)
  })

  it('来源指纹只在分镜 / 主体 / 画幅变化时变', () => {
    const base = sourceStamp({ beats, entities: [A, B, S, P], settings })
    expect(sourceStamp({ beats, entities: [A, B, S, P], settings })).toBe(base)
    expect(sourceStamp({ beats, entities: [A, B, S, P], settings: { ...settings, fps: 25 } })).not.toBe(base)
    const edited = beats.map((item, index) => (index === 0 ? { ...item, title: '改过的标题' } : item))
    expect(sourceStamp({ beats: edited, entities: [A, B, S, P], settings })).not.toBe(base)
    const renamed = [{ ...A, name: '阿岚2', updatedAt: 2 }, B, S, P]
    expect(sourceStamp({ beats, entities: renamed, settings })).not.toBe(base)
    const regrouped = beats.map((item, index) => (index === 0 ? { ...item, blockingGroup: 1 } : item))
    expect(sourceStamp({ beats: regrouped, entities: [A, B, S, P], settings })).not.toBe(base)
    // 主体上绑的白模参数也要进指纹：改了身高/尺寸就该重新生成
    const relooked = [{ ...A, previs: { heightM: 1.6 } }, B, S, P]
    expect(sourceStamp({ beats, entities: relooked, settings })).not.toBe(base)
  })
})

describe('主体绑定的白模建模', () => {
  const C = entity('c1', '阿岚', 'character', { previs: { body: 'child', heightM: 1.3, girth: 1.35 } })
  const W = entity('w1', '狼', 'character', { previs: { body: 'quadruped' } })
  const P = entity('p1', '木箱', 'prop', { previs: { size: { w: 2, h: 1.2, d: 0.6 } } })
  const S = entity('s1', '旧仓库', 'scene', {
    previs: { envKind: 'outdoor', room: { width: 20, depth: 24, wallH: 1.4 } }
  })
  const project = buildPrevisProject({
    projectId: 'proj-look',
    projectName: '绑定',
    beats: [
      beat('b1', {
        kind: 'insert',
        title: '都在这',
        entities: ['c1', 'w1', 'p1', 's1'],
        focusEntityId: 'c1',
        sceneId: 's1',
        direction: '中景'
      })
    ],
    entities: [C, W, P, S],
    settings
  })
  const plan = project.plans[0]

  it('角色体型 / 身高 / 体宽读主体绑定，没填身高走体型默认', () => {
    const child = project.elements.find((element) => element.id === 'el-c1') as MannequinElement
    expect(child.bodyType).toBe('person')
    expect(child.heightM).toBeCloseTo(1.3, 5)
    expect(child.girth).toBeCloseTo(1.35, 5)
    const wolf = project.elements.find((element) => element.id === 'el-w1') as MannequinElement
    expect(wolf.bodyType).toBe('animal')
    expect(wolf.animalSpecies).toBe('quadruped')
    expect(wolf.heightM).toBeCloseTo(1.05, 5)
    // 没绑体宽 = 标准 1
    expect(wolf.girth).toBeCloseTo(1, 5)
  })

  it('道具尺寸读主体绑定，底面贴地', () => {
    const crate = project.elements.find((element) => element.id === 'el-p1')!
    expect(crate.scale.x).toBeCloseTo(2, 5)
    expect(crate.scale.y).toBeCloseTo(1.2, 5)
    expect(crate.scale.z).toBeCloseTo(0.6, 5)
    expect(crate.position.y).toBeCloseTo(0.6, 5)
  })

  it('场景环境类型与空间尺寸读主体绑定（盖过按名字推断）', () => {
    // 名字叫「旧仓库」本该是室内，绑定明确成室外就该按室外搭
    expect(plan.shots[0].sceneKind).toBe('outdoor')
    const back = project.elements.find((element) => element.id === 'el-env-s1-back')!
    expect(back.scale.x).toBeCloseTo(20 / 3, 5)
    expect(back.scale.y).toBeCloseTo(1.4 / 2.4, 5)
    expect(back.position.y).toBeCloseTo(0.7, 5)
    expect(back.position.z).toBeCloseTo(-11.6, 5)
    const floor = project.elements.find((element) => element.id === 'el-env-s1-floor')!
    expect(floor.scale.z).toBeCloseTo(24 / 0.12, 5)
  })
})

describe('跨镜连续性与环境', () => {
  const A = entity('e1', '阿岚', 'character', { kind: 'speaking' })
  const S1 = entity('s1', '旧仓库', 'scene')
  const S2 = entity('s2', '雨后街道', 'scene')
  const beats: Beat[] = [
    beat('c1', {
      kind: 'action',
      title: '跑过去',
      entities: ['e1', 's1'],
      focusEntityId: 'e1',
      sceneId: 's1',
      direction: '中景，跟拍，阿岚向门口跑去',
      blockingGroup: 1
    }),
    beat('c2', {
      order: 2,
      kind: 'dialogue',
      title: '回头说',
      entities: ['e1', 's1'],
      speakerId: 'e1',
      focusEntityId: 'e1',
      sceneId: 's1',
      direction: '近景',
      blockingGroup: 1
    }),
    beat('c3', {
      order: 3,
      kind: 'dialogue',
      title: '街上',
      entities: ['e1', 's2'],
      speakerId: 'e1',
      focusEntityId: 'e1',
      sceneId: 's2',
      direction: '全景',
      blockingGroup: 2,
      transitionIn: true
    })
  ]
  const project = buildPrevisProject({
    projectId: 'proj2',
    projectName: '连续性',
    beats,
    entities: [A, S1, S2],
    settings
  })
  const plan = project.plans[0]

  it('室内外按场景名 / 描述判', () => {
    expect(envKindOf('旧仓库')).toBe('indoor')
    expect(envKindOf('雨后街道')).toBe('outdoor')
    expect(envKindOf('老陈的裁缝铺', '屋里堆满布料')).toBe('indoor')
    expect(envKindOf('第三场')).toBe('neutral')
  })

  it('机位跟着上一镜的落点走', () => {
    const base = project.elements.find((element) => element.id === 'el-e1')!
    const carried = plan.shots[1].elementStates['el-e1'].position
    expect(carried.z).toBeGreaterThan(base.position.z)
    expect(plan.shots[1].target.z).toBeCloseTo(carried.z, 5)
    expect(plan.shots[1].position.z).toBeGreaterThan(carried.z)
  })

  it('换场只换环境，站位仍接着上一镜（人可以切镜头，不能瞬移）', () => {
    const previous = plan.shots[1].elementStates['el-e1'].position
    const carried = plan.shots[2].elementStates['el-e1'].position
    expect(carried.z).toBeCloseTo(previous.z, 5)
    expect(plan.shots[2].target.z).toBeCloseTo(carried.z, 5)
    // 沿着时间轴播放：切点两侧人物坐标不许跳（机位怎么切都行）
    const last = evaluateDirectorFrame(
      plan,
      project.elements,
      plan.shots[1].startSec + plan.shots[1].durationSec - 0.001
    )!
    const first = evaluateDirectorFrame(plan, project.elements, plan.shots[2].startSec + 0.001)!
    const before = last.elements.find((element) => element.id === 'el-e1')!.position
    const after = first.elements.find((element) => element.id === 'el-e1')!.position
    expect(after.x).toBeCloseTo(before.x, 3)
    expect(after.z).toBeCloseTo(before.z, 3)
    expect(plan.shots[2].sceneKind).toBe('outdoor')
    expect(plan.shots[2].transitionIn).toBe(true)
    expect(plan.shots[1].elementStates['el-env-s1-floor'].visible).toBe(true)
    expect(plan.shots[1].elementStates['el-env-s2-floor'].visible).toBe(false)
    expect(plan.shots[2].elementStates['el-env-s1-floor'].visible).toBe(false)
    expect(plan.shots[2].elementStates['el-env-s2-floor'].visible).toBe(true)
    expect(project.elements.some((element) => element.id === 'el-env-s2-block1')).toBe(true)
    expect(project.elements.some((element) => element.id === 'el-env-s2-left')).toBe(false)
  })

  it('镜头记下场景 / 站位组，列表按段分组才有依据', () => {
    expect(plan.shots.map((shot) => shot.blockingGroup)).toEqual([1, 1, 2])
    expect(plan.shots.map((shot) => shot.sceneName)).toEqual(['旧仓库', '旧仓库', '雨后街道'])
  })

  it('转身之后的朝向延续到下一镜', () => {
    const turnBeats: Beat[] = [
      beat('t1', {
        kind: 'action',
        title: '转身',
        entities: ['e1', 's1'],
        focusEntityId: 'e1',
        sceneId: 's1',
        direction: '中景，转身',
        blockingGroup: 1
      }),
      beat('t2', {
        order: 2,
        kind: 'dialogue',
        title: '开口',
        entities: ['e1', 's1'],
        speakerId: 'e1',
        sceneId: 's1',
        direction: '近景',
        blockingGroup: 1
      })
    ]
    const turned = buildPrevisProject({
      projectId: 'proj3',
      projectName: '转身',
      beats: turnBeats,
      entities: [A, S1],
      settings
    })
    const turnedPlan = turned.plans[0]
    expect(turnedPlan.shots[1].elementStates['el-e1'].rotationDeg.y).toBe(180)
    const frame = evaluateDirectorFrame(
      turnedPlan,
      turned.elements,
      turnedPlan.shots[0].durationSec - 0.001
    )!
    expect(frame.elements.find((element) => element.id === 'el-e1')!.rotationDeg.y).toBeCloseTo(180, 0)
  })
})

describe('AI 搭景结果进入白模', () => {
  const S1 = entity('s1', '旧仓库', 'scene', { previs: { envKind: 'indoor' } })
  const S2 = entity('s2', '码头', 'scene')
  const P = entity('p1', '木箱', 'prop')

  const layout: PrevisLayout = {
    source: 'llm',
    model: 'deepseek-chat',
    generatedAt: 1,
    scenes: {
      s1: {
        envKind: 'outdoor',
        room: { width: 20, depth: 24, wallH: 1.4 },
        palette: { floor: '#111111', wall: '#222222', accent: '#333333', block: '#444444' },
        summary: '高架货仓',
        parts: [
          {
            id: 'floor',
            kind: 'wall',
            name: '地面',
            position: { x: 0, y: -0.04, z: 0 },
            size: { w: 20, h: 0.08, d: 24 },
            rotationY: 0,
            color: '#111111'
          },
          {
            id: 'shelf',
            kind: 'box',
            name: '货架',
            position: { x: -4, y: 1.1, z: -3 },
            size: { w: 1.2, h: 2.2, d: 0.5 },
            rotationY: 12,
            color: '#4a4f57'
          }
        ]
      },
      s2: {
        envKind: 'outdoor',
        room: { width: 30, depth: 20, wallH: 0.5 },
        palette: { floor: '#4b5648', wall: '#6f7f89', accent: '#5f6d76', block: '#586570' },
        summary: '开阔码头',
        parts: [
          {
            id: 'floor',
            kind: 'wall',
            name: '地面',
            position: { x: 0, y: -0.04, z: 0 },
            size: { w: 30, h: 0.08, d: 20 },
            rotationY: 0,
            color: '#4b5648'
          }
        ]
      }
    },
    props: [
      {
        entityId: 'p1',
        kind: 'cylinder',
        size: { w: 0.9, h: 1.1, d: 0.9 },
        color: '#8b6f47',
        placements: [
          { sceneId: 's1', x: 2, z: 1, rotationY: 10 },
          { sceneId: 's2', x: -1, z: 2, rotationY: -20 }
        ]
      }
    ]
  }

  const project = buildPrevisProject({
    projectId: 'proj-layout',
    projectName: '搭景',
    beats: [
      beat('l1', {
        kind: 'action',
        title: '推箱子',
        entities: ['p1', 's1'],
        focusEntityId: 'p1',
        sceneId: 's1',
        direction: '中景'
      }),
      beat('l2', {
        order: 2,
        kind: 'dialogue',
        title: '码头上',
        entities: ['p1', 's2'],
        focusEntityId: 'p1',
        sceneId: 's2',
        direction: '近景'
      })
    ],
    entities: [S1, S2, P],
    settings,
    layout
  })
  const plan = project.plans[0]

  it('环境用模型给的体块，不再套默认三面墙', () => {
    const floor = project.elements.find((element) => element.id === 'el-env-s1-floor')!
    expect(floor.kind).toBe('wall')
    expect(floor.scale).toEqual({ x: 20 / 3, y: 0.08 / 2.4, z: 24 / 0.12 })
    const shelf = project.elements.find((element) => element.id === 'el-env-s1-shelf')!
    expect(shelf.kind).toBe('box')
    expect(shelf.position).toEqual({ x: -4, y: 1.1, z: -3 })
    expect(shelf.rotationDeg).toEqual({ x: 0, y: 12, z: 0 })
    expect(shelf.scale).toEqual({ x: 1.2, y: 2.2, z: 0.5 })
    expect(shelf.color).toBe('#4a4f57')
    expect(project.elements.some((element) => element.id === 'el-env-s1-back')).toBe(false)
    expect(project.elements.some((element) => element.id === 'el-env-s1-left')).toBe(false)
  })

  it('场景类型读模型判断，手动绑定的 indoor 不再盖过它', () => {
    expect(plan.shots[0].sceneKind).toBe('outdoor')
    expect(plan.shots[0].sceneName).toBe('旧仓库')
    expect(plan.shots[1].sceneKind).toBe('outdoor')
  })

  it('道具按模型给的形状与尺寸换算 scale', () => {
    const crate = project.elements.find((element) => element.id === 'el-p1')!
    expect(crate.kind).toBe('cylinder')
    expect(crate.scale.x).toBeCloseTo(0.9 / 0.8, 5)
    expect(crate.scale.y).toBeCloseTo(1.1, 5)
    expect(crate.scale.z).toBeCloseTo(0.9 / 0.8, 5)
    expect(crate.color).toBe('#8b6f47')
    expect(crate.position.y).toBeCloseTo(1.1 / 2, 5)
  })

  it('道具每场用自己的摆位，换场不留在上一场', () => {
    expect(plan.shots[0].elementStates['el-p1'].position).toMatchObject({ x: 2, z: 1 })
    expect(plan.shots[0].elementStates['el-p1'].rotationDeg.y).toBe(10)
    expect(plan.shots[1].elementStates['el-p1'].position).toMatchObject({ x: -1, z: 2 })
    expect(plan.shots[1].elementStates['el-p1'].rotationDeg.y).toBe(-20)
    // 环境整组跟着场次切换
    expect(plan.shots[0].elementStates['el-env-s1-shelf'].visible).toBe(true)
    expect(plan.shots[1].elementStates['el-env-s1-shelf'].visible).toBe(false)
    expect(plan.shots[1].elementStates['el-env-s2-floor'].visible).toBe(true)
  })

  it('主体上手动绑定的道具尺寸优先于模型', () => {
    const bound = entity('p1', '木箱', 'prop', { previs: { size: { w: 2 } } })
    const cut = buildPrevisProject({
      projectId: 'proj-layout-size',
      projectName: '搭景',
      beats: [beat('l1', { kind: 'action', title: '推箱子', entities: ['p1', 's1'], focusEntityId: 'p1', sceneId: 's1' })],
      entities: [S1, bound],
      settings,
      layout
    })
    const crate = cut.elements.find((element) => element.id === 'el-p1')!
    expect(crate.scale.x).toBeCloseTo(2 / 0.8, 5)
    expect(crate.scale.y).toBeCloseTo(1.1, 5)
  })

  it('没有 AI 搭景时退回默认环境与默认盒子', () => {
    const plain = buildPrevisProject({
      projectId: 'proj-plain',
      projectName: '兜底',
      beats: [beat('l1', { kind: 'action', title: '推箱子', entities: ['p1', 's1'], focusEntityId: 'p1', sceneId: 's1' })],
      entities: [S1, P],
      settings
    })
    const crate = plain.elements.find((element) => element.id === 'el-p1')!
    expect(crate.kind).toBe('box')
    expect(crate.scale).toEqual({ x: 0.8, y: 0.8, z: 0.8 })
    expect(plain.elements.some((element) => element.id === 'el-env-s1-back')).toBe(true)
  })
})

describe('主体里已建好的场景模型进入白模', () => {
  const S = entity('s1', '旧仓库', 'scene', {
    previs: {
      envKind: 'indoor',
      room: { width: 8, depth: 6, wallH: 2.6 },
      model: {
        summary: '门面 + 收银台',
        parts: [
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
    }
  })
  const layout: PrevisLayout = {
    source: 'llm',
    model: 'deepseek-chat',
    generatedAt: 1,
    scenes: {
      s1: {
        envKind: 'outdoor',
        room: { width: 20, depth: 24, wallH: 1.4 },
        palette: { floor: '#111111', wall: '#222222', accent: '#333333', block: '#444444' },
        summary: '按分镜临时搭的码头',
        parts: [
          {
            id: 'shelf',
            kind: 'box',
            name: '货架',
            position: { x: -4, y: 1.1, z: -3 },
            size: { w: 1.2, h: 2.2, d: 0.5 },
            rotationY: 0,
            color: '#4a4f57'
          }
        ]
      }
    },
    props: []
  }
  const project = buildPrevisProject({
    projectId: 'proj-subject-model',
    projectName: '主体建模',
    beats: [
      beat('m1', { kind: 'action', title: '进门', entities: ['s1'], focusEntityId: 's1', sceneId: 's1' })
    ],
    entities: [S],
    settings,
    layout
  })
  const plan = project.plans[0]

  it('主体模型压过本集 AI 搭景，环境类型与空间按主体绑定', () => {
    expect(plan.shots[0].sceneKind).toBe('indoor')
    const env = project.elements.filter((element) => element.id.startsWith('el-env-s1-'))
    expect(env.some((element) => element.name.endsWith('货架'))).toBe(false)
    const counter = env.find((element) => element.name.endsWith('收银台'))!
    expect(counter.position).toEqual({ x: 1, y: 0.5, z: -1 })
    const floor = env.find((element) => element.id === 'el-env-s1-floor')!
    expect(floor.scale.z).toBeCloseTo(6 / 0.12, 5)
  })
})

describe('AI 动作编排进入白模', () => {
  const A = entity('e1', '阿岚', 'character', { kind: 'speaking' })
  const B = entity('e2', '老周', 'character')
  const S = entity('s1', '旧仓库', 'scene')

  const layout: PrevisLayout = {
    source: 'llm',
    model: 'stub',
    generatedAt: 1,
    scenes: {},
    props: [],
    actions: [
      { beatId: 'm1', action: 'walk', actorEntityId: 'e2', moveX: 0.8, moveZ: -1.1, turnDeg: 0, durationSec: 1.1 },
      { beatId: 'm2', action: 'turn', actorEntityId: 'e1', moveX: 0, moveZ: 0, turnDeg: -90, durationSec: 0.9 },
      { beatId: 'm3', action: 'listen', actorEntityId: null, moveX: 0.3, moveZ: 0, turnDeg: 0, durationSec: 0.8 }
    ]
  }

  const project = buildPrevisProject({
    projectId: 'proj-actions',
    projectName: 'AI 动作',
    beats: [
      beat('m1', {
        kind: 'action',
        title: '没写动词的动作段',
        entities: ['e1', 'e2', 's1'],
        focusEntityId: 'e1',
        sceneId: 's1',
        direction: '中景，固定机位'
      }),
      beat('m2', {
        order: 2,
        kind: 'action',
        title: '转身',
        entities: ['e1', 's1'],
        focusEntityId: 'e1',
        sceneId: 's1',
        direction: '近景，固定机位'
      }),
      beat('m3', {
        order: 3,
        kind: 'dialogue',
        title: '听着',
        entities: ['e2', 's1'],
        speakerId: 'e2',
        focusEntityId: 'e2',
        sceneId: 's1',
        direction: '中景，固定机位'
      })
    ],
    entities: [A, B, S],
    settings,
    layout
  })
  const plan = project.plans[0]

  it('动作段用模型编排的动作和执行人，而不是描述里的正则', () => {
    const action = plan.shots[0].actions[0]
    expect(action.action).toBe('walk')
    expect(action.elementId).toBe('el-e2')
    expect(action.source).toBe('agent')
    expect(action.to.x - action.from.x).toBeCloseTo(0.8, 5)
    expect(action.to.z - action.from.z).toBeCloseTo(-1.1, 5)
    expect(action.durationSec).toBeLessThanOrEqual(plan.shots[0].durationSec)
  })

  it('转身角按模型给的度数，落点继续传给下一镜', () => {
    const turn = plan.shots[1].actions[0]
    expect(turn.action).toBe('turn')
    expect(turn.toRotationDeg?.y).toBe(-90)
    expect(plan.shots[2].elementStates['el-e1'].rotationDeg.y).toBeCloseTo(-90, 5)
    // 上一镜走到的位置，就是下一镜的起点
    expect(plan.shots[1].elementStates['el-e2'].position.x).toBeCloseTo(plan.shots[0].actions[0].to.x, 5)
    expect(plan.shots[1].elementStates['el-e2'].position.z).toBeCloseTo(plan.shots[0].actions[0].to.z, 5)
  })

  it('模型没点名执行人时按说话人 / 聚焦主体兜底', () => {
    const listen = plan.shots[2].actions[0]
    expect(listen.action).toBe('listen')
    expect(listen.elementId).toBe('el-e2')
  })
})

describe('AI 站位与机位进入白模', () => {
  const A = entity('e1', '阿岚', 'character', { kind: 'speaking' })
  const B = entity('e2', '老周', 'character')
  const S1 = entity('s1', '旧仓库', 'scene')
  const S2 = entity('s2', '码头', 'scene')

  const beats: Beat[] = [
    beat('k1', {
      kind: 'dialogue',
      title: '开场',
      entities: ['e1', 's1'],
      speakerId: 'e1',
      focusEntityId: 'e1',
      sceneId: 's1',
      direction: '中近景，固定机位'
    }),
    beat('k2', {
      order: 2,
      kind: 'action',
      title: '码头等人',
      entities: ['e2', 's2'],
      focusEntityId: 'e2',
      sceneId: 's2',
      direction: '中景，右横移'
    }),
    beat('k3', {
      order: 3,
      kind: 'dialogue',
      title: '接着说',
      entities: ['e2', 's2'],
      speakerId: 'e2',
      focusEntityId: 'e2',
      sceneId: 's2',
      direction: '近景，缓慢推近'
    })
  ]

  const layout: PrevisLayout = {
    source: 'llm',
    model: 'stub',
    generatedAt: 1,
    scenes: {},
    props: [],
    staging: [
      { sceneKey: 's1', actors: [{ actorEntityId: 'e1', x: -2.1, z: 0.4, facingDeg: 10 }] },
      { sceneKey: 's2', actors: [{ actorEntityId: 'e2', x: 1.6, z: -0.8, facingDeg: 45 }] }
    ],
    shots: [
      {
        beatId: 'k1',
        camera: { move: 'push', distanceFactor: 1.5, heightM: 2.2, targetHeightM: 1, angleDeg: 30 }
      },
      {
        beatId: 'k2',
        camera: { move: 'static', distanceFactor: 1, heightM: null, targetHeightM: null, angleDeg: 0 }
      }
    ]
  }

  const input = {
    projectId: 'proj-stage',
    projectName: 'AI 站位',
    beats,
    entities: [A, B, S1, S2],
    settings
  }
  const project = buildPrevisProject({ ...input, layout })
  const plain = buildPrevisProject(input)
  const plan = project.plans[0]
  const plainPlan = plain.plans[0]

  it('角色第一次出镜用模型给的站位与朝向，不摊在默认锚点', () => {
    const first = plan.shots[0].elementStates['el-e1']
    expect(first.position).toMatchObject({ x: -2.1, z: 0.4 })
    expect(first.rotationDeg.y).toBe(10)
    expect(plainPlan.shots[0].elementStates['el-e1'].position.x).not.toBeCloseTo(-2.1, 3)

    const second = plan.shots[1].elementStates['el-e2']
    expect(second.position).toMatchObject({ x: 1.6, z: -0.8 })
    expect(second.rotationDeg.y).toBe(45)
  })

  it('模型机位压过镜头描述正则，距离 / 高度 / 注视点 / 方位角照用', () => {
    const shot = plan.shots[0]
    const plainShot = plainPlan.shots[0]
    expect(shot.cameraMove).toBe('push')
    expect(shot.position.y).toBeCloseTo(2.2, 5)
    expect(shot.target.y).toBeCloseTo(1, 5)
    const distance = Math.hypot(shot.position.x - shot.target.x, shot.position.z - shot.target.z)
    const plainDistance = Math.hypot(
      plainShot.position.x - plainShot.target.x,
      plainShot.position.z - plainShot.target.z
    )
    expect(distance / plainDistance).toBeCloseTo(1.5, 5)
    // 正角让机位往画面右侧绕
    expect(shot.position.x).toBeGreaterThan(shot.target.x)
    expect(shot.cameraKeyframes?.length).toBeGreaterThan(0)
  })

  it('没有机位记录的分镜仍按镜头描述兜底', () => {
    expect(plan.shots[1].cameraMove).toBe('static')
    expect(plan.shots[2].cameraMove).toBe('push')
  })

  it('换场后人物不被摆回起点，站位接着上一镜走', () => {
    expect(plan.shots[2].elementStates['el-e2'].position).toMatchObject({ x: 1.6, z: -0.8 })
    expect(plan.shots[2].elementStates['el-e2'].rotationDeg.y).toBe(45)
    // 已经出过场的人不会被开场站位重置
    expect(plan.shots[2].elementStates['el-e1'].visible).toBe(false)
  })
})
