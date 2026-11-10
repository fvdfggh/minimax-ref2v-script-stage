import { describe, expect, it } from 'vitest'
import type { Beat, Entity, ProjectSettings } from '@/domain/types'
import { DEFAULT_SETTINGS } from '@/domain/types'
import { buildPrevisProject } from './buildProject'
import { evaluateDirectorFrame } from './core/playback'
import type { PrevisLayout } from './sceneModel'
import { shiftSubjectPlacement } from './actionEdit'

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

/** 同一场景三个段落：第 2 镜走开、第 3 镜转身，后面几镜承接 */
function buildScene() {
  const project = buildPrevisProject({
    projectId: 'p',
    projectName: '段落',
    beats: [
      beat('k1', 1, 1),
      beat('k2', 2, 1),
      beat('k3', 3, 2),
      beat('k4', 4, 2),
      beat('k5', 5, 3),
      beat('k6', 6, 3)
    ],
    entities: [entity('a', '阿岚', 'character'), entity('s', '旧仓库', 'scene')],
    settings,
    layout
  })
  return { project, plan: project.plans[0] }
}

describe('同场景切换段落的站位', () => {
  it('段落变了但没走位动作时，切到另一段的镜头坐标不动', () => {
    const { project, plan } = buildScene()
    const states = plan.shots.map((shot) => shot.elementStates['el-a'].position)
    // 第 3 镜起才是走位后的落点；段落 2 → 3（第 4 → 5 镜）没有任何动作，坐标必须一样
    expect(states[3].x).toBeCloseTo(states[4].x, 6)
    expect(states[3].z).toBeCloseTo(states[4].z, 6)
    // 逐镜切换 = 取该镜起点；同场景内人物只在有动作时移动
    for (const shot of plan.shots) {
      const frame = evaluateDirectorFrame(plan, project.elements, shot.startSec + 0.001)!
      const position = frame.elements.find((element) => element.id === 'el-a')!.position
      const state = shot.elementStates['el-a'].position
      // 界面切镜是落在 startSec + 1ms，刚起步的走位允许 1ms 的推进量
      expect(position.x).toBeCloseTo(state.x, 2)
      expect(position.z).toBeCloseTo(state.z, 2)
    }
  })

  it('走位之后的段落接住上一镜的落点，不会回到初始站位', () => {
    const { project, plan } = buildScene()
    const element = project.elements.find((item) => item.id === 'el-a')!
    const last = plan.shots[plan.shots.length - 1].elementStates['el-a'].position
    expect(last.z).toBeCloseTo(element.position.z + 0.8, 6)
    expect(last.z).toBeGreaterThan(element.position.z)
  })
})

describe('平移主体（编辑站位）', () => {
  it('按当前帧的位置算增量，只走用户拖的那一段距离', () => {
    const { project, plan } = buildScene()
    const shots = plan.shots
    const element = project.elements.find((item) => item.id === 'el-a')!
    const timeSec = shots[4].startSec + 0.001
    const frame = evaluateDirectorFrame(plan, project.elements, timeSec)!
    const current = frame.elements.find((item) => item.id === 'el-a')!.position
    // 当前帧已经承接了走位，和元素初始坐标差 0.8 —— 旧口径会把这个差一起算进增量
    expect(current.z - element.position.z).toBeCloseTo(0.8, 6)

    const before = shots.map((shot) => ({ ...shot.elementStates['el-a'].position }))
    const rotationsBefore = shots.map((shot) => shot.elementStates['el-a'].rotationDeg.y)
    const action = shots[1].actions[0]
    const fromBefore = { ...action.from }
    const toBefore = { ...action.to }

    shiftSubjectPlacement(shots, element, current, { x: current.x, y: current.y, z: current.z + 0.1 })

    // 每一镜都只挪 0.1，不是把承接距离再走一遍
    shots.forEach((shot, index) => {
      expect(shot.elementStates['el-a'].position.z - before[index].z).toBeCloseTo(0.1, 6)
    })
    expect(shots[4].elementStates['el-a'].position.z).toBeCloseTo(current.z + 0.1, 6)
    // 动作路径整体平移，长度不变
    expect(action.from.z - fromBefore.z).toBeCloseTo(0.1, 6)
    expect(action.to.z - toBefore.z).toBeCloseTo(0.1, 6)
    expect(action.to.z - action.from.z).toBeCloseTo(toBefore.z - fromBefore.z, 6)
    // 平移不改朝向 / 比例
    shots.forEach((shot, index) => {
      expect(shot.elementStates['el-a'].rotationDeg.y).toBeCloseTo(rotationsBefore[index], 6)
      expect(shot.elementStates['el-a'].scale.x).toBe(1)
    })
    // 初始站位也跟着世界一起挪，下一镜的承接起点不会缩回去
    expect(element.position.z).toBeCloseTo(before[0].z + 0.1, 6)
  })
})
