import { describe, expect, it } from 'vitest'
import type { Beat, Entity } from '@/domain/types'
import {
  buildSceneLayoutMessages,
  defaultSceneLayoutOf,
  envKindOf,
  generatePrevisLayout,
  parsePrevisLayout,
  sceneLayoutFromLook,
  sceneModelInputOf,
  type SceneModelInput
} from './sceneModel'

function entity(id: string, name: string, type: Entity['type'], extra: Partial<Entity> = {}): Entity {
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
    kind: 'action',
    title: id,
    manualFrames: false,
    locked: false,
    enriched: true,
    createdAt: 1,
    updatedAt: 1,
    ...patch
  }
}

function inputOf(): SceneModelInput {
  return {
    projectName: '试片',
    characters: ['阿岚'],
    scenes: [
      {
        key: 's1',
        name: '旧仓库',
        textDesc: '堆满木箱的高仓',
        envKind: null,
        room: null,
        beats: [
          {
            id: 'b1',
            title: '走向木箱',
            kind: 'action',
            direction: '全景',
            visualDesc: '阿岚走向墙边的木箱',
            cast: ['阿岚'],
            actors: [{ id: 'e1', name: '阿岚' }]
          }
        ]
      }
    ],
    props: [
      {
        id: 'p1',
        name: '木箱',
        textDesc: '半人高的旧木箱',
        size: null,
        sceneKeys: ['s1']
      }
    ]
  }
}

describe('envKindOf', () => {
  it('按场景名与描述判断室内外，认不出给 neutral', () => {
    expect(envKindOf('旧仓库')).toBe('indoor')
    expect(envKindOf('雨后街道')).toBe('outdoor')
    expect(envKindOf('第三场')).toBe('neutral')
  })
})

describe('sceneModelInputOf', () => {
  const A = entity('e1', '阿岚', 'character', { kind: 'speaking' })
  const S = entity('s1', '旧仓库', 'scene', {
    textDesc: '高而空',
    previs: { envKind: 'outdoor', room: { width: 20 } }
  })
  const P = entity('p1', '木箱', 'prop', { previs: { size: { w: 2 } }, textDesc: '旧木箱' })
  const Q = entity('p2', '没出镜的道具', 'prop')

  const input = sceneModelInputOf({
    projectName: '试片',
    beats: [
      beat('b1', { sceneId: 's1', title: '走向木箱', entities: ['e1', 'p1'], visualDesc: '走向木箱' }),
      beat('b2', { sceneId: 's1', order: 2, kind: 'insert', title: '木箱特写', entities: ['p1', 's1'] })
    ],
    entities: [A, S, P, Q]
  })

  it('按场景分组，带上绑定的环境 / 尺寸', () => {
    expect(input.scenes).toHaveLength(1)
    expect(input.scenes[0]).toMatchObject({
      key: 's1',
      name: '旧仓库',
      envKind: 'outdoor',
      room: { width: 20 }
    })
    expect(input.scenes[0].beats.map((item) => item.title)).toEqual(['走向木箱', '木箱特写'])
    expect(input.scenes[0].beats[0].cast).toEqual(['阿岚', '木箱'])
  })

  it('每拍带上分镜 id 和能执行动作的角色 id', () => {
    expect(input.scenes[0].beats.map((item) => item.id)).toEqual(['b1', 'b2'])
    expect(input.scenes[0].beats[0].actors).toEqual([{ id: 'e1', name: '阿岚' }])
    // 只有道具和场景出镜的拍没有可编排的角色
    expect(input.scenes[0].beats[1].actors).toEqual([])
  })

  it('只带出镜的道具，并记下出现在哪些场景', () => {
    expect(input.props.map((prop) => prop.id)).toEqual(['p1'])
    expect(input.props[0].size).toEqual({ w: 2 })
    expect(input.props[0].sceneKeys).toEqual(['s1'])
    expect(input.characters).toEqual(['阿岚'])
  })

  it('没有分镜时不编场景', () => {
    const empty = sceneModelInputOf({ projectName: '空', beats: [], entities: [A, S] })
    expect(empty.scenes).toEqual([])
    expect(empty.props).toEqual([])
  })
})

describe('buildSceneLayoutMessages', () => {
  it('把场景、分镜、道具和坐标约定都写进提示词', () => {
    const [system, user] = buildSceneLayoutMessages(inputOf())
    expect(system.role).toBe('system')
    expect(system.content).toContain('只输出一个 JSON 对象')
    expect(system.content).toContain('"parts"')
    expect(system.content).toContain('"actions"')
    expect(system.content).toContain('"staging"')
    expect(system.content).toContain('"shots"')
    expect(system.content).toContain('actorEntityId')
    expect(system.content).toContain('walk | fast-walk | run')
    expect(system.content).toContain('static | push | pull')
    expect(system.content).toContain('绝大多数分镜应当是 static')
    expect(system.content).toContain('人物只走不瞬移')
    expect(user.content).toContain('id=s1 · 旧仓库')
    expect(user.content).toContain('[b1] 走向木箱')
    expect(user.content).toContain('阿岚(id=e1)')
    expect(user.content).toContain('画面：阿岚走向墙边的木箱')
    expect(user.content).toContain('id=p1 · 木箱')
    expect(user.content).toContain('出现场景：s1')
    expect(user.content).toContain('人物默认活动带')
  })
})

describe('parsePrevisLayout', () => {
  const raw = {
    scenes: [
      {
        id: 's1',
        envKind: 'indoor',
        room: { width: 14, depth: 16, wallH: 3.5 },
        palette: { floor: '#34383e', wall: '#4b525a', accent: '#424950', block: '#586570' },
        summary: '高而空的货仓，两侧货架',
        parts: [
          {
            kind: 'box',
            name: '货架',
            position: { x: -4, y: 1.1, z: -3 },
            size: { w: 1.2, h: 2.2, d: 0.5 },
            rotationY: 0,
            color: '#4a4f57'
          }
        ]
      }
    ],
    props: [
      {
        entityId: 'p1',
        kind: 'cylinder',
        size: { w: 0.9, h: 1.1, d: 0.9 },
        color: '#8b6f47',
        placements: [{ sceneId: 's1', x: 2.5, z: 0.8, rotationY: 15 }]
      }
    ]
  }

  it('体块按模型给的形状 / 尺寸 / 摆位落下来，缺地面时补地面', () => {
    const layout = parsePrevisLayout(raw, inputOf())
    const scene = layout.scenes.s1
    expect(scene.envKind).toBe('indoor')
    expect(scene.room).toEqual({ width: 14, depth: 16, wallH: 3.5 })
    expect(scene.summary).toBe('高而空的货仓，两侧货架')
    expect(scene.parts[0].id).toBe('floor')
    expect(scene.parts[0].size).toEqual({ w: 14, h: 0.08, d: 16 })
    const shelf = scene.parts.find((part) => part.name === '货架')!
    expect(shelf.kind).toBe('box')
    expect(shelf.position).toEqual({ x: -4, y: 1.1, z: -3 })
    expect(shelf.size).toEqual({ w: 1.2, h: 2.2, d: 0.5 })
  })

  it('道具粗模保留形状、尺寸、颜色与每场摆位', () => {
    const layout = parsePrevisLayout(raw, inputOf())
    expect(layout.props).toHaveLength(1)
    expect(layout.props[0]).toMatchObject({
      entityId: 'p1',
      kind: 'cylinder',
      size: { w: 0.9, h: 1.1, d: 0.9 },
      color: '#8b6f47'
    })
    expect(layout.props[0].placements).toEqual([{ sceneId: 's1', x: 2.5, z: 0.8, rotationY: 15 }])
  })

  it('越界尺寸 / 坐标 / 颜色被夹回可用范围', () => {
    const wild = {
      scenes: [
        {
          id: 's1',
          room: { width: 999, depth: 1, wallH: 99 },
          parts: [
            {
              kind: 'nonsense',
              name: '怪体块',
              position: { x: 999, y: 99, z: -999 },
              size: { w: 1000, h: -3, d: 0 },
              rotationY: 9999,
              color: 'red'
            }
          ]
        }
      ],
      props: [
        {
          entityId: 'p1',
          kind: 'torus',
          size: { w: 99, h: 0, d: 0.5 },
          color: '#123',
          placements: [{ sceneId: 's1', x: 99, z: -99 }]
        }
      ]
    }
    const layout = parsePrevisLayout(wild, inputOf())
    const scene = layout.scenes.s1
    expect(scene.room).toEqual({ width: 30, depth: 3, wallH: 8 })
    const part = scene.parts.find((item) => item.name === '怪体块')!
    expect(part.kind).toBe('box')
    expect(part.position.x).toBe(24)
    expect(part.position.y).toBe(12)
    expect(part.position.z).toBe(-30)
    expect(part.size).toEqual({ w: 40, h: 0.02, d: 0.02 })
    expect(part.rotationY).toBe(360)
    expect(part.color).toBe(scene.palette.accent)
    expect(layout.props[0].kind).toBe('box')
    expect(layout.props[0].size).toEqual({ w: 6, h: 0.05, d: 0.5 })
    expect(layout.props[0].color).toBe('#8a9099')
    expect(layout.props[0].placements[0]).toEqual({ sceneId: 's1', x: 8, z: -10, rotationY: 0 })
  })

  it('模型漏场景 / 漏道具时补默认环境与默认摆位，不留空洞', () => {
    const layout = parsePrevisLayout({}, inputOf())
    const scene = layout.scenes.s1
    expect(scene.envKind).toBe('indoor')
    expect(scene.parts.map((part) => part.id)).toEqual(['floor', 'back', 'left', 'right'])
    expect(layout.props[0].placements).toHaveLength(1)
    expect(layout.props[0].placements[0].sceneId).toBe('s1')
    for (const part of scene.parts) {
      for (const value of [part.position.x, part.position.y, part.position.z, part.size.w, part.size.h, part.size.d]) {
        expect(Number.isFinite(value)).toBe(true)
      }
    }
  })

  it('手动绑定的环境类型 / 空间 / 道具尺寸优先', () => {
    const input = inputOf()
    input.scenes[0].envKind = 'outdoor'
    input.scenes[0].room = { width: 20 }
    input.props[0].size = { w: 2 }
    const layout = parsePrevisLayout(raw, input)
    expect(layout.scenes.s1.envKind).toBe('outdoor')
    expect(layout.scenes.s1.room.width).toBe(20)
    expect(layout.scenes.s1.room.depth).toBe(16)
    expect(layout.props[0].size).toEqual({ w: 2, h: 1.1, d: 0.9 })
  })

  it('动作按 beatId 落到分镜，执行人必须在场、同一拍只留一条', () => {
    const layout = parsePrevisLayout(
      {
        ...raw,
        actions: [
          {
            beatId: 'b1',
            action: 'walk',
            actorEntityId: 'e1',
            move: { x: 0.6, z: -1.2 },
            turnDeg: 15,
            durationSec: 1.4
          },
          { beatId: '没人认识的分镜', action: 'run', actorEntityId: 'e1' },
          { beatId: 'b1', action: 'run', actorEntityId: 'e1' }
        ]
      },
      inputOf()
    )
    expect(layout.actions).toEqual([
      {
        beatId: 'b1',
        action: 'walk',
        actorEntityId: 'e1',
        moveX: 0.6,
        moveZ: -1.2,
        turnDeg: 15,
        durationSec: 1.4
      }
    ])
  })

  it('非标准动作整条丢掉，越界位移 / 转角 / 时长夹回范围', () => {
    const layout = parsePrevisLayout(
      {
        actions: [
          { beatId: 'b1', action: 'fly', actorEntityId: 'e1' },
          {
            beatId: 'b1',
            action: 'run',
            actorEntityId: 'p1',
            move: { x: 99, z: -99 },
            turnDeg: 9999,
            durationSec: 0
          }
        ]
      },
      inputOf()
    )
    expect(layout.actions).toHaveLength(1)
    expect(layout.actions![0]).toMatchObject({
      beatId: 'b1',
      action: 'run',
      actorEntityId: null,
      moveX: 3,
      moveZ: -3,
      turnDeg: 360,
      durationSec: 0.2
    })
  })

  it('没有动作时给空数组，旧记录继续走镜头描述兜底', () => {
    expect(parsePrevisLayout({}, inputOf()).actions).toEqual([])
  })

  it('站位只落在角色出镜的场景里，越界坐标夹回活动带', () => {
    const layout = parsePrevisLayout(
      {
        staging: [
          {
            sceneId: 's1',
            actors: [
              { actorEntityId: 'e1', x: -1.2, z: 0.2, facingDeg: 30 },
              { actorEntityId: 'e1', x: 9, z: 9, facingDeg: 9 },
              { actorEntityId: 'p1', x: 0, z: 0 }
            ]
          },
          { sceneId: '不存在的场景', actors: [{ actorEntityId: 'e1', x: 0, z: 0 }] },
          { sceneId: 's1', actors: [{ actorEntityId: 'e1', x: 2, z: 1 }] }
        ]
      },
      inputOf()
    )
    expect(layout.staging).toEqual([
      { sceneKey: 's1', actors: [{ actorEntityId: 'e1', x: -1.2, z: 0.2, facingDeg: 30 }] }
    ])

    const wild = parsePrevisLayout(
      {
        staging: [
          {
            sceneId: 's1',
            actors: [{ actorEntityId: 'e1', x: 99, z: -99, facingDeg: 999 }]
          }
        ]
      },
      inputOf()
    )
    expect(wild.staging![0].actors[0]).toEqual({ actorEntityId: 'e1', x: 3, z: -1.8, facingDeg: 180 })
  })

  it('机位按 beatId 落到分镜，标准之外的动作退回 static，取景参数夹回范围', () => {
    const layout = parsePrevisLayout(
      {
        shots: [
          {
            beatId: 'b1',
            camera: {
              move: 'push',
              distanceFactor: 0.5,
              heightM: 9,
              targetHeightM: 0.1,
              angleDeg: -120
            }
          },
          { beatId: 'b1', camera: { move: 'pull' } },
          { beatId: '没人认识的分镜', camera: { move: 'push' } }
        ]
      },
      inputOf()
    )
    expect(layout.shots).toEqual([
      {
        beatId: 'b1',
        camera: {
          move: 'push',
          distanceFactor: 0.6,
          heightM: 4,
          targetHeightM: 0.4,
          angleDeg: -75
        }
      }
    ])

    const unknown = parsePrevisLayout(
      { shots: [{ beatId: 'b1', camera: { move: '飞行' } }] },
      inputOf()
    )
    expect(unknown.shots![0].camera).toEqual({
      move: 'static',
      distanceFactor: 1,
      heightM: null,
      targetHeightM: null,
      angleDeg: 0
    })
  })

  it('没有机位时给空数组，旧记录继续走镜头描述兜底', () => {
    const layout = parsePrevisLayout({}, inputOf())
    expect(layout.shots).toEqual([])
    expect(layout.staging).toEqual([])
  })
})

describe('generatePrevisLayout', () => {
  it('带着搭景任务名调用，并把模型名留在结果上', async () => {
    const calls: Array<{ messages: unknown[]; options: { label?: string; temperature?: number } }> = []
    const call = async (
      messages: unknown[],
      options: { label?: string; temperature?: number }
    ) => {
      calls.push({ messages, options })
      return { scenes: [], props: [] }
    }
    const layout = await generatePrevisLayout(inputOf(), call, 'deepseek-chat')
    expect(calls).toHaveLength(1)
    const options = calls[0].options
    expect(options).toMatchObject({ label: '预演搭景', temperature: 0.3 })
    expect(layout.source).toBe('llm')
    expect(layout.model).toBe('deepseek-chat')
    expect(layout.scenes.s1.parts.length).toBeGreaterThan(0)
  })
})

describe('defaultSceneLayoutOf', () => {
  it('兜底环境的体块 id 与旧模板一致', () => {
    expect(defaultSceneLayoutOf('旧仓库').parts.map((part) => part.id)).toEqual([
      'floor',
      'back',
      'left',
      'right'
    ])
    expect(defaultSceneLayoutOf('雨后街道', null, { envKind: 'outdoor' }).parts.map((part) => part.id)).toEqual([
      'floor',
      'back',
      'block1',
      'block2',
      'block3'
    ])
  })

  it('绑定尺寸盖过默认值', () => {
    const layout = defaultSceneLayoutOf('旧仓库', null, { room: { width: 20, wallH: 5 } })
    expect(layout.room).toEqual({ width: 20, depth: 8.4, wallH: 5 })
  })
})

describe('sceneLayoutFromLook', () => {
  it('主体模型优先：用模型体块，地面按绑定空间重建', () => {
    const layout = sceneLayoutFromLook('便利店', '窄门面', {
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
    expect(layout.envKind).toBe('indoor')
    expect(layout.room).toEqual({ width: 8, depth: 6, wallH: 2.6 })
    expect(layout.summary).toBe('门面 + 收银台')
    expect(layout.parts.map((part) => part.name)).toEqual(['地面', '收银台'])
    expect(layout.parts[0].size).toEqual({ w: 8, h: 0.08, d: 6 })
    expect(layout.parts[1]).toMatchObject({ kind: 'box', color: '#4a4f57' })
  })

  it('没模型时退回默认环境，手动绑定照旧生效', () => {
    const layout = sceneLayoutFromLook('旧仓库', null, {
      envKind: 'outdoor',
      room: { width: 20, wallH: 5 }
    })
    expect(layout.envKind).toBe('outdoor')
    expect(layout.room).toEqual({ width: 20, depth: 16, wallH: 5 })
    expect(layout.summary).toBe('')
    expect(layout.parts.map((part) => part.id)).toEqual([
      'floor',
      'back',
      'block1',
      'block2',
      'block3'
    ])
  })
})
