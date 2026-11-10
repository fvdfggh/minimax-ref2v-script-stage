import { describe, expect, it } from 'vitest'
import type { Beat, Entity, ProjectSettings } from '@/domain/types'
import { DEFAULT_SETTINGS } from '@/domain/types'
import { buildPrevisProject } from './buildProject'
import type { PrevisLayout } from './sceneModel'
import { applyPrevisPatches, previsAdviceBrief, previsPatchRows } from './advice'
import { yawOf } from './actionEdit'

const settings: ProjectSettings = { ...DEFAULT_SETTINGS }

function entity(id: string, name: string, type: Entity['type']): Entity {
  return {
    id,
    projectId: 'p',
    name,
    type,
    kind: 'speaking',
    subjectN: null,
    sx: null,
    pictureN: null,
    voiceDesc: null,
    textDesc: null,
    createdAt: 1,
    updatedAt: 1
  }
}

function beat(id: string, order: number, blockingGroup: number): Beat {
  return {
    id,
    projectId: 'p',
    order,
    kind: 'action',
    title: id,
    entities: ['a', 's'],
    focusEntityId: 'a',
    sceneId: 's',
    blockingGroup,
    manualFrames: false,
    locked: false,
    enriched: true,
    createdAt: 1,
    updatedAt: 1
  }
}

const layout: PrevisLayout = {
  source: 'llm',
  model: 'stub',
  generatedAt: 1,
  scenes: {},
  props: [],
  actions: [
    { beatId: 'k2', action: 'walk', actorEntityId: 'a', moveX: 0, moveZ: 0.8, turnDeg: 0, durationSec: 1 },
    { beatId: 'k3', action: 'turn', actorEntityId: 'a', moveX: 0, moveZ: 0, turnDeg: 90, durationSec: 1 }
  ]
}

function buildScene() {
  const project = buildPrevisProject({
    projectId: 'p',
    projectName: '段落',
    beats: [beat('k1', 1, 1), beat('k2', 2, 1), beat('k3', 3, 2)],
    entities: [entity('a', '阿岚', 'character'), entity('s', '旧仓库', 'scene')],
    settings,
    layout
  })
  return { project, plan: project.plans[0] }
}

describe('预演意见清单', () => {
  it('把人名、站位、朝向与编号动作给模型', () => {
    const { project, plan } = buildScene()
    const brief = previsAdviceBrief(plan, project.elements)
    expect(brief.shots).toHaveLength(3)
    expect(brief.shots[0].index).toBe(1)
    expect(brief.shots[0].title).toBe('k1')
    const actor = brief.shots[0].actors.find((item) => item.name === '阿岚')!
    expect(actor.position).toHaveLength(3)
    expect(actor.actions).toEqual([])
    // 第 2 镜有走位，动作按时间编号从 1 起
    const walker = brief.shots[1].actors.find((item) => item.name === '阿岚')!
    expect(walker.actions[0].index).toBe(1)
    expect(walker.actions[0].action).toBe('walk')
    expect(brief.moves).toContain('push')
    expect(brief.actions).toContain('walk')
  })

  it('不可见的人不进清单', () => {
    const { project, plan } = buildScene()
    plan.shots[0].elementStates['el-a'].visible = false
    const brief = previsAdviceBrief(plan, project.elements)
    expect(brief.shots[0].actors.some((item) => item.name === '阿岚')).toBe(false)
  })
})

describe('机位补丁', () => {
  it('改机位后关键帧从新起点重铺', () => {
    const { project, plan } = buildScene()
    const report = applyPrevisPatches(plan, project.elements, [
      {
        op: 'camera',
        shot: 1,
        cameraPosition: [-2, 1.6, 4],
        cameraTarget: [0, 1, 0],
        fov: 32,
        cameraMove: 'push'
      }
    ])
    expect(report.applied).toBe(1)
    const shot = plan.shots[0]
    expect(shot.position).toEqual({ x: -2, y: 1.6, z: 4 })
    expect(shot.target).toEqual({ x: 0, y: 1, z: 0 })
    expect(shot.fov).toBe(32)
    expect(shot.cameraMove).toBe('push')
    expect(shot.cameraKeyframes?.[0].position).toEqual({ x: -2, y: 1.6, z: 4 })
    // 推近：结束机位沿视线靠近主体
    expect(shot.cameraEnd.position.z).toBeLessThan(4)
  })

  it('未知运镜只改机位、不写坏运镜名', () => {
    const { project, plan } = buildScene()
    const before = plan.shots[0].cameraMove
    const report = applyPrevisPatches(plan, project.elements, [
      { op: 'camera', shot: 1, cameraPosition: [-1, 1.5, 3], cameraMove: 'dolly-zoom-x' }
    ])
    expect(report.skipped[0]).toContain('未知运镜')
    expect(plan.shots[0].cameraMove).toBe(before)
    expect(plan.shots[0].position.x).toBe(-1)
  })
})

describe('站位 / 朝向补丁', () => {
  it('按整条时间轴平移，各镜都挪同样的距离', () => {
    const { project, plan } = buildScene()
    const before = plan.shots.map((shot) => ({ ...shot.elementStates['el-a'].position }))
    const report = applyPrevisPatches(plan, project.elements, [
      { op: 'blocking', shot: 1, who: '阿岚', position: [1, 0, 2] }
    ])
    expect(report.applied).toBe(1)
    expect(plan.shots[0].elementStates['el-a'].position).toMatchObject({ x: 1, z: 2 })
    for (let index = 1; index < plan.shots.length; index += 1) {
      const dx = plan.shots[index].elementStates['el-a'].position.x - before[index].x
      const dz = plan.shots[index].elementStates['el-a'].position.z - before[index].z
      expect(dx).toBeCloseTo(1 - before[0].x, 6)
      expect(dz).toBeCloseTo(2 - before[0].z, 6)
    }
  })

  it('改朝向只加增量，动作的起止朝向一起转', () => {
    const { project, plan } = buildScene()
    const shot = plan.shots[1]
    const base = yawOf(shot.elementStates['el-a'].rotationDeg)
    const action = shot.actions.find((item) => item.elementId === 'el-a')!
    const fromBefore = action.fromRotationDeg?.y ?? 0
    const report = applyPrevisPatches(plan, project.elements, [
      { op: 'blocking', shot: 2, who: '阿岚', rotationY: base + 45 }
    ])
    expect(report.applied).toBe(1)
    expect(yawOf(shot.elementStates['el-a'].rotationDeg)).toBeCloseTo(base + 45, 4)
    expect(action.fromRotationDeg?.y).toBeCloseTo(fromBefore + 45, 4)
  })

  it('人不在这一镜、或名字对不上都跳过', () => {
    const { project, plan } = buildScene()
    delete plan.shots[0].elementStates['el-a']
    const report = applyPrevisPatches(plan, project.elements, [
      { op: 'blocking', shot: 1, who: '阿岚', position: [0, 0, 0] },
      { op: 'blocking', shot: 1, who: '不存在', position: [0, 0, 0] }
    ])
    expect(report.applied).toBe(0)
    expect(report.skipped).toHaveLength(2)
  })
})

describe('动作补丁', () => {
  it('新增走位：从这一镜站位起步，时长夹在镜头内', () => {
    const { project, plan } = buildScene()
    const shot = plan.shots[0]
    const start = shot.elementStates['el-a'].position
    const report = applyPrevisPatches(plan, project.elements, [
      { op: 'action-insert', shot: 1, who: '阿岚', actionId: 'walk', startSec: 0, distance: 1.2 }
    ])
    expect(report.applied).toBe(1)
    const action = shot.actions.find((item) => item.source === 'agent')!
    expect(action.action).toBe('walk')
    expect(action.from).toMatchObject({ x: start.x, z: start.z })
    // 朝向 0° = +Z，前进 1.2 米
    expect(action.to.z - action.from.z).toBeCloseTo(1.2, 4)
    expect(action.durationSec).toBeLessThanOrEqual(shot.durationSec + 1e-6)
    expect(action.keyframes?.length).toBeGreaterThan(0)
    expect(action.keyframes?.at(-1)?.timeSec).toBeCloseTo(action.durationSec, 3)
  })

  it('新增转身：写入起止朝向', () => {
    const { project, plan } = buildScene()
    const shot = plan.shots[0]
    applyPrevisPatches(plan, project.elements, [
      { op: 'action-insert', shot: 1, who: '阿岚', actionId: 'turn', turn: 90 }
    ])
    const action = shot.actions.find((item) => item.action === 'turn')!
    expect(action.fromRotationDeg).toBeTruthy()
    expect((action.toRotationDeg?.y ?? 0) - (action.fromRotationDeg?.y ?? 0)).toBeCloseTo(90, 4)
  })

  it('改动作：改时长 / 位移后关键帧重算', () => {
    const { project, plan } = buildScene()
    const shot = plan.shots[1]
    const report = applyPrevisPatches(plan, project.elements, [
      { op: 'action-update', shot: 2, who: '阿岚', action: 1, durationSec: 0.6, distance: -0.4 }
    ])
    expect(report.applied).toBe(1)
    const action = shot.actions.find((item) => item.elementId === 'el-a')!
    expect(action.durationSec).toBeCloseTo(0.6, 4)
    expect(action.to.z - action.from.z).toBeCloseTo(-0.4, 4)
    expect(action.keyframes?.at(-1)?.timeSec).toBeCloseTo(0.6, 3)
  })

  it('动作序号按该人物在本镜的动作排列，删除只删那一条', () => {
    const { project, plan } = buildScene()
    const shot = plan.shots[0]
    applyPrevisPatches(plan, project.elements, [
      { op: 'action-insert', shot: 1, who: '阿岚', actionId: 'wave', startSec: 0, durationSec: 0.3 },
      { op: 'action-insert', shot: 1, who: '阿岚', actionId: 'nod', startSec: 0.4, durationSec: 0.3 }
    ])
    expect(shot.actions).toHaveLength(2)
    const report = applyPrevisPatches(plan, project.elements, [
      { op: 'action-delete', shot: 1, who: '阿岚', action: 1 }
    ])
    expect(report.applied).toBe(1)
    expect(shot.actions).toHaveLength(1)
    expect(shot.actions[0].action).toBe('nod')
  })

  it('未知动作、越界镜号与越界动作序号都跳过并给原因', () => {
    const { project, plan } = buildScene()
    const report = applyPrevisPatches(plan, project.elements, [
      { op: 'action-insert', shot: 1, who: '阿岚', actionId: 'fly-away' },
      { op: 'action-delete', shot: 9, who: '阿岚', action: 1 },
      { op: 'action-update', shot: 1, who: '阿岚', action: 3, durationSec: 0.5 }
    ])
    expect(report.applied).toBe(0)
    expect(report.skipped.join('\n')).toContain('未知动作')
    expect(report.skipped.join('\n')).toContain('第 9 镜不存在')
    expect(report.skipped.join('\n')).toContain('没有第 3 个')
  })
})

describe('补丁预览', () => {
  it('机位给出原值与新值', () => {
    const { project, plan } = buildScene()
    const rows = previsPatchRows(plan, project.elements, {
      op: 'camera',
      shot: 1,
      cameraPosition: [0, 1.5, 3],
      cameraMove: 'static'
    })
    expect(rows[0].before).toContain('机位')
    expect(rows[0].after).toContain('机位 (0.00, 1.50, 3.00)')
    expect(rows[0].warn).toBeUndefined()
  })

  it('未知动作在预览里就标出来', () => {
    const { project, plan } = buildScene()
    const rows = previsPatchRows(plan, project.elements, {
      op: 'action-insert',
      shot: 1,
      who: '阿岚',
      actionId: 'fly-away'
    })
    expect(rows[0].warn).toContain('未知动作')
  })

  it('站位说明会平移整条时间轴', () => {
    const { project, plan } = buildScene()
    const rows = previsPatchRows(plan, project.elements, {
      op: 'blocking',
      shot: 1,
      who: '阿岚',
      position: [1, 0, 1]
    })
    expect(rows[0].note).toContain('时间轴')
  })
})
