import { describe, expect, it } from 'vitest'
import { detectClipping } from './clip'
import type {
  DirectorActionClip,
  DirectorElement,
  DirectorPlan,
  DirectorSequenceShot,
  MannequinElement,
  PrimitiveElement,
  Vec3
} from './types'

function vec(x = 0, y = 0, z = 0): Vec3 {
  return { x, y, z }
}

function primitive(
  id: string,
  name: string,
  kind: PrimitiveElement['kind'],
  position: Vec3,
  scale: Vec3
): PrimitiveElement {
  return {
    id,
    kind,
    name,
    position,
    rotationDeg: vec(),
    scale,
    color: '#cccccc',
    visible: true,
    groupId: null
  }
}

function mannequin(
  id: string,
  name: string,
  position: Vec3,
  extra: Partial<MannequinElement> = {}
): MannequinElement {
  return {
    id,
    kind: 'mannequin',
    name,
    position,
    rotationDeg: vec(),
    scale: vec(1, 1, 1),
    color: '#ffffff',
    visible: true,
    groupId: null,
    poseId: 'stand',
    joints: {},
    heightM: 1.65,
    ...extra
  }
}

/** 10×10 的地面 + 6m 宽、位于 z=-2 的后墙 */
const floor = primitive('floor', '环境 · 仓库 · 地面', 'wall', vec(0, -0.04, 0), vec(10 / 3, 0.08 / 2.4, 10 / 0.12))
const wall = primitive('wall', '环境 · 仓库 · 后墙', 'wall', vec(0, 1.2, -2), vec(2, 1, 1))

function shotOf(
  id: string,
  elements: DirectorElement[],
  actions: DirectorActionClip[] = [],
  hidden: string[] = []
): DirectorSequenceShot {
  return {
    id,
    name: id,
    position: vec(0, 1.6, 5),
    target: vec(0, 1.2, 0),
    fov: 40,
    aspect: '16:9',
    createdAt: 1,
    startSec: 0,
    durationSec: 2,
    cameraEnd: { position: vec(0, 1.6, 5), target: vec(0, 1.2, 0), fov: 40 },
    cameraMove: 'static',
    elementStates: Object.fromEntries(
      elements.map((element) => [
        element.id,
        {
          position: { ...element.position },
          rotationDeg: { ...element.rotationDeg },
          scale: { ...element.scale },
          visible: !hidden.includes(element.id)
        }
      ])
    ),
    actions
  }
}

function planOf(shots: DirectorSequenceShot[]): DirectorPlan {
  return { id: 'plan', name: 'plan', summary: '', createdAt: 1, shots }
}

describe('detectClipping', () => {
  it('人物沿动作路径穿过墙时，按采样点报出穿模时间', () => {
    const hero = mannequin('hero', '阿岚', vec(0, 0, 0))
    const walk: DirectorActionClip = {
      id: 'walk',
      elementId: 'hero',
      action: 'walk',
      startSec: 0.2,
      durationSec: 1.2,
      from: vec(0, 0, 0),
      to: vec(0, 0, -2.5)
    }
    const issues = detectClipping(planOf([shotOf('s1', [floor, wall, hero], [walk])]), [floor, wall, hero])
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ severity: 'error', shotId: 's1', elementIds: ['hero', 'wall'] })
    expect(issues[0].message).toContain('阿岚')
    expect(issues[0].message).toContain('走进')
    expect(issues[0].message).toContain('后墙')
    // 从 0 走向 -2.5，墙面外沿约 -1.74m，动作 0.2s 起 1.2s 长
    expect(issues[0].timeSec).toBeGreaterThan(0.8)
    expect(issues[0].timeSec).toBeLessThan(1.2)
  })

  it('人物站位陷进墙里直接报错，站在地面上不算', () => {
    const hero = mannequin('hero', '阿岚', vec(0, 0, -2))
    const issues = detectClipping(planOf([shotOf('s1', [floor, wall, hero])]), [floor, wall, hero])
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ severity: 'error', timeSec: 0 })
    expect(issues[0].message).toContain('穿进了')
  })

  it('两个人物身体重叠只给 warning', () => {
    const a = mannequin('a', '阿岚', vec(1, 0, 0))
    const b = mannequin('b', '老周', vec(1.2, 0, 0))
    const issues = detectClipping(planOf([shotOf('s1', [floor, a, b])]), [floor, a, b])
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ severity: 'warning' })
    expect(issues[0].message).toContain('身体重叠')
  })

  it('道具埋进墙体给 warning，环境块之间互相咬合不报', () => {
    const crate = primitive('crate', '木箱', 'box', vec(0, 0.4, -2), vec(0.8, 0.8, 0.8))
    const issues = detectClipping(planOf([shotOf('s1', [floor, wall, crate])]), [floor, wall, crate])
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ severity: 'warning', elementIds: ['crate', 'wall'] })
  })

  it('门是通路，人物穿过门不报', () => {
    const door = primitive('door', '环境 · 仓库 · 门', 'wall', vec(0, 1.2, -2), vec(0.4, 1, 1))
    const hero = mannequin('hero', '阿岚', vec(0, 0, 0))
    const walk: DirectorActionClip = {
      id: 'walk',
      elementId: 'hero',
      action: 'walk',
      startSec: 0,
      durationSec: 1.5,
      from: vec(0, 0, 0),
      to: vec(0, 0, -3)
    }
    expect(detectClipping(planOf([shotOf('s1', [floor, door, hero], [walk])]), [floor, door, hero])).toEqual([])
  })

  it('贴墙站立的包围盒误差不算穿模，压进去才报', () => {
    const touching = mannequin('touching', '阿岚', vec(0, 0, -1.74))
    expect(detectClipping(planOf([shotOf('s1', [floor, wall, touching])]), [floor, wall, touching])).toEqual([])

    const pressed = mannequin('pressed', '阿岚', vec(0, 0, -1.75))
    const issues = detectClipping(planOf([shotOf('s1', [floor, wall, pressed])]), [floor, wall, pressed])
    expect(issues).toHaveLength(1)
  })

  it('不可见的元素不参与检测，空方案返回空列表', () => {
    const hero = mannequin('hero', '阿岚', vec(0, 0, -2))
    expect(detectClipping(planOf([shotOf('s1', [floor, wall, hero], [], ['hero'])]), [floor, wall, hero])).toEqual([])
    expect(detectClipping(planOf([]), [])).toEqual([])
  })
})
