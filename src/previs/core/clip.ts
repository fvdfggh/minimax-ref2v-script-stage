/**
 * 穿模检测 —— 按真实包围盒判断镜头里的元素有没有互相插进去。
 *
 * 白模元素的尺寸是确定的：体块 = 基础几何 × scale，人物 = 身高 × 体宽。
 * 这里在 XZ 平面上做圆 / 有向矩形相交，再要求高度区间也重叠，抓住
 * 「人走进墙里」「道具埋进货架」这类问题；贴墙站立留 TOUCH 容差，不算穿模。
 *
 * 除了每一镜的静态站位，还会沿动作路径采样：人物中途穿过一堵墙，起点和终点
 * 都在空地上，只看关键帧是抓不到的。
 */
import type {
  DirectorActionClip,
  DirectorElement,
  DirectorPlan,
  DirectorSequenceShot,
  MannequinElement,
  Vec3
} from './types'

const D2R = Math.PI / 180
/** 表面贴住不算穿模；小于这个深度的重叠当作包围盒误差 */
const TOUCH_TOLERANCE = 0.04
/** 高度区间至少要重叠这么多才算共处一层（地面与脚底不算） */
const VERTICAL_TOLERANCE = 0.05
/** 路径采样步长（米）：比常见墙厚小，穿墙一定会被采到 */
const PATH_STEP_M = 0.12
/** 门是通路，白模不做开门动画，穿过门不算穿模 */
const DOOR_NAME = /门|door/i

export interface ClipIssue {
  id: string
  severity: 'error' | 'warning'
  shotId: string
  shotName: string
  /** 镜头内时间（秒）；静态问题为 0 */
  timeSec: number
  message: string
  elementIds: [string, string]
}

type Shape =
  | { type: 'circle'; x: number; z: number; radius: number }
  | { type: 'rect'; x: number; z: number; halfW: number; halfD: number; yaw: number }

interface Body {
  element: DirectorElement
  shape: Shape
  yMin: number
  yMax: number
  /** 地面 / 地毯：人站上去不算穿模 */
  walkable: boolean
  character: boolean
  environment: boolean
  /** 门：人物可以穿过 */
  passable: boolean
}

/** 与 buildProject 的 PRIMITIVE_BASE 一致：scale 是相对这个基数的倍数 */
const PRIMITIVE_BASE: Record<'box' | 'sphere' | 'cylinder' | 'wall', { w: number; h: number; d: number }> = {
  box: { w: 1, h: 1, d: 1 },
  sphere: { w: 1, h: 1, d: 1 },
  cylinder: { w: 0.8, h: 1, d: 0.8 },
  wall: { w: 3, h: 2.4, d: 0.12 }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function absScale(value: number): number {
  return Number.isFinite(value) ? Math.abs(value) : 1
}

function isEnvironment(element: DirectorElement): boolean {
  return element.name.startsWith('环境 · ')
}

function mannequinBody(element: MannequinElement, position: Vec3): Body {
  const heightM = clamp(Number.isFinite(element.heightM) ? element.heightM : 1.65, 0.2, 3)
  const girth = clamp(element.girth ?? 1, 0.4, 2)
  // 肩宽 + 手臂半径 ≈ 0.145H·G；四足动物按体长放宽
  const radius =
    element.bodyType === 'animal'
      ? Math.max(0.15, heightM * 0.32)
      : Math.max(0.1, heightM * 0.145 * girth)
  return {
    element,
    shape: { type: 'circle', x: position.x, z: position.z, radius },
    yMin: position.y,
    yMax: position.y + heightM,
    walkable: false,
    character: true,
    environment: false,
    passable: false
  }
}

function bodyOf(element: DirectorElement, position: Vec3, rotationY: number): Body | null {
  if (element.kind === 'mannequin') return mannequinBody(element, position)
  if (element.kind === 'crowd') return null
  if (element.kind === 'billboard') {
    const heightM = clamp(Number.isFinite(element.heightM) ? element.heightM : 1.65, 0.2, 3)
    return {
      element,
      shape: { type: 'circle', x: position.x, z: position.z, radius: heightM * 0.28 },
      yMin: position.y,
      yMax: position.y + heightM,
      walkable: false,
      character: true,
      environment: false,
      passable: false
    }
  }

  const base = PRIMITIVE_BASE[element.kind]
  const w = base.w * absScale(element.scale.x)
  const h = base.h * absScale(element.scale.y)
  const d = base.d * absScale(element.scale.z)
  if (w <= 0.001 || h <= 0.001 || d <= 0.001) return null

  const environment = isEnvironment(element)
  // 又薄又大的块是地面：人物站在上面，不该判成穿模
  const walkable = h <= 0.2 && Math.max(w, d) >= 2
  const shape: Shape =
    element.kind === 'cylinder' || element.kind === 'sphere'
      ? { type: 'circle', x: position.x, z: position.z, radius: Math.max(w, d) / 2 }
      : {
          type: 'rect',
          x: position.x,
          z: position.z,
          halfW: w / 2,
          halfD: d / 2,
          yaw: rotationY * D2R
        }

  return {
    element,
    shape,
    yMin: position.y - h / 2,
    yMax: position.y + h / 2,
    walkable,
    character: false,
    environment,
    passable: environment && DOOR_NAME.test(element.name)
  }
}

/** 二维穿透深度；<= 0 表示分离 */
function penetration2D(a: Shape, b: Shape): number {
  if (a.type === 'circle' && b.type === 'circle') {
    return a.radius + b.radius - Math.hypot(a.x - b.x, a.z - b.z)
  }
  if (a.type === 'circle' && b.type === 'rect') return circleRectDepth(a, b)
  if (a.type === 'rect' && b.type === 'circle') return circleRectDepth(b, a)
  return rectRectDepth(a as Extract<Shape, { type: 'rect' }>, b as Extract<Shape, { type: 'rect' }>)
}

function circleRectDepth(circle: Extract<Shape, { type: 'circle' }>, rect: Extract<Shape, { type: 'rect' }>): number {
  const cos = Math.cos(rect.yaw)
  const sin = Math.sin(rect.yaw)
  const dx = circle.x - rect.x
  const dz = circle.z - rect.z
  // 转到矩形本地坐标
  const localX = dx * cos + dz * sin
  const localZ = -dx * sin + dz * cos
  const clampedX = clamp(localX, -rect.halfW, rect.halfW)
  const clampedZ = clamp(localZ, -rect.halfD, rect.halfD)
  return circle.radius - Math.hypot(localX - clampedX, localZ - clampedZ)
}

/** 有向矩形 SAT：所有轴上的最小重叠量 */
function rectRectDepth(a: Extract<Shape, { type: 'rect' }>, b: Extract<Shape, { type: 'rect' }>): number {
  const axes = [
    { x: Math.cos(a.yaw), z: Math.sin(a.yaw) },
    { x: -Math.sin(a.yaw), z: Math.cos(a.yaw) },
    { x: Math.cos(b.yaw), z: Math.sin(b.yaw) },
    { x: -Math.sin(b.yaw), z: Math.cos(b.yaw) }
  ]
  let minOverlap = Infinity
  for (const axis of axes) {
    const aRadius =
      Math.abs(axis.x * Math.cos(a.yaw) + axis.z * Math.sin(a.yaw)) * a.halfW +
      Math.abs(axis.x * -Math.sin(a.yaw) + axis.z * Math.cos(a.yaw)) * a.halfD
    const bRadius =
      Math.abs(axis.x * Math.cos(b.yaw) + axis.z * Math.sin(b.yaw)) * b.halfW +
      Math.abs(axis.x * -Math.sin(b.yaw) + axis.z * Math.cos(b.yaw)) * b.halfD
    const centerGap = Math.abs((b.x - a.x) * axis.x + (b.z - a.z) * axis.z)
    const overlap = aRadius + bRadius - centerGap
    if (overlap <= 0) return overlap
    minOverlap = Math.min(minOverlap, overlap)
  }
  return minOverlap
}

function intersects(a: Body, b: Body): boolean {
  if (Math.min(a.yMax, b.yMax) - Math.max(a.yMin, b.yMin) <= VERTICAL_TOLERANCE) return false
  return penetration2D(a.shape, b.shape) > TOUCH_TOLERANCE
}

/**
 * 哪些配对值得报：
 * - 人和人：身体重叠，warning
 * - 人和场景 / 道具：穿模，error（门除外）
 * - 道具和道具 / 道具和环境：道具被埋，warning
 * - 环境和环境：允许互相咬合（墙与地面、货架叠层），不报
 */
function severityOf(a: Body, b: Body): ClipIssue['severity'] | null {
  if (a.walkable || b.walkable) return null
  if (a.passable || b.passable) return null
  if (a.character && b.character) return 'warning'
  if (a.character !== b.character) return 'error'
  if (a.environment && b.environment) return null
  return 'warning'
}

function pairKey(shot: DirectorSequenceShot, a: DirectorElement, b: DirectorElement): string {
  const ids = [a.id, b.id].sort()
  return `${shot.id}|${ids[0]}|${ids[1]}`
}

function pushIssue(
  issues: ClipIssue[],
  seen: Set<string>,
  shot: DirectorSequenceShot,
  a: DirectorElement,
  b: DirectorElement,
  severity: ClipIssue['severity'],
  timeSec: number,
  message: string
): void {
  const key = pairKey(shot, a, b)
  if (seen.has(key)) return
  seen.add(key)
  const ids: [string, string] = [a.id, b.id].sort() as [string, string]
  issues.push({
    id: `${shot.id}-clip-${ids[0]}-${ids[1]}`,
    severity,
    shotId: shot.id,
    shotName: shot.name,
    timeSec,
    message,
    elementIds: ids
  })
}

function bodiesInShot(shot: DirectorSequenceShot, elements: DirectorElement[]): Body[] {
  const bodies: Body[] = []
  for (const element of elements) {
    const state = shot.elementStates[element.id]
    const visible = state ? state.visible : element.visible
    if (!visible) continue
    const position = state?.position ?? element.position
    const rotationY = state?.rotationDeg?.y ?? element.rotationDeg.y
    const body = bodyOf(element, position, rotationY)
    if (body) bodies.push(body)
  }
  return bodies
}

/** 沿动作路径采样，返回第一次撞上的障碍与时间（镜头内秒） */
function firstPathHit(
  action: DirectorActionClip,
  actor: MannequinElement,
  actorBody: Body,
  obstacles: Body[]
): { timeSec: number; obstacle: Body } | null {
  const dx = action.to.x - action.from.x
  const dz = action.to.z - action.from.z
  const distance = Math.hypot(dx, dz)
  if (distance < 0.01) return null
  const steps = Math.max(2, Math.ceil(distance / PATH_STEP_M))
  for (let step = 1; step <= steps; step += 1) {
    const progress = step / steps
    const body = mannequinBody(actor, {
      x: action.from.x + dx * progress,
      y: actorBody.yMin,
      z: action.from.z + dz * progress
    })
    for (const obstacle of obstacles) {
      if (!intersects(body, obstacle)) continue
      if (!severityOf(body, obstacle)) continue
      return { timeSec: action.startSec + action.durationSec * progress, obstacle }
    }
  }
  return null
}

export function detectClipping(plan: DirectorPlan, elements: DirectorElement[]): ClipIssue[] {
  const issues: ClipIssue[] = []
  const seen = new Set<string>()
  const elementById = new Map(elements.map((element) => [element.id, element]))

  for (const shot of plan.shots) {
    const bodies = bodiesInShot(shot, elements)

    for (let left = 0; left < bodies.length; left += 1) {
      for (let right = left + 1; right < bodies.length; right += 1) {
        const a = bodies[left]
        const b = bodies[right]
        const severity = severityOf(a, b)
        if (!severity || !intersects(a, b)) continue
        const message =
          severity === 'error'
            ? `${shot.name}：「${a.element.name}」穿进了「${b.element.name}」`
            : `${shot.name}：「${a.element.name}」与「${b.element.name}」${a.character && b.character ? '身体重叠' : '互相嵌套'}`
        pushIssue(issues, seen, shot, a.element, b.element, severity, 0, message)
      }
    }

    const obstacles = bodies.filter((body) => !body.character)
    if (!obstacles.length) continue
    for (const action of shot.actions) {
      const actor = elementById.get(action.elementId)
      if (!actor || actor.kind !== 'mannequin') continue
      const actorBody = mannequinBody(actor, action.from)
      const hit = firstPathHit(action, actor, actorBody, obstacles)
      if (!hit) continue
      pushIssue(
        issues,
        seen,
        shot,
        actor,
        hit.obstacle.element,
        'error',
        hit.timeSec,
        `${shot.name}：「${actor.name}」在 ${hit.timeSec.toFixed(1)}s 走进「${hit.obstacle.element.name}」`
      )
    }
  }
  return issues
}
