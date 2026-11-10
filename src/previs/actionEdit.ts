/**
 * 预演动作的几何换算：朝向、位移、转身终点。
 *
 * 这些口径要同时被「加动作」和「改动作」用到，也必须和 playback 的朝向约定
 * 一致（0° = 朝 +Z，+90° = 朝 +X），所以单独放一份，不埋在组件里。
 */
import type { DirectorActionClip, DirectorElement, DirectorSequenceShot, Vec3 } from './core/types'

const D2R = Math.PI / 180

/** 朝向角（度）→ 水平前向单位向量 */
export function forwardOf(rotationDeg: Vec3): { x: number; z: number } {
  const r = (rotationDeg.y || 0) * D2R
  return { x: Math.sin(r), z: Math.cos(r) }
}

/**
 * 欧拉角对应的水平朝向（度）。
 *
 * 不能直接读 rotationDeg.y：同一个朝向有多组等价欧拉角（例如绕 Y 转 180°，
 * three 可能给出 (180,0,180)），逐分量做差会把 ±180 的"等价写法"当成真实转动。
 * 这里只取模型前方（+Z）投影到水平面的方向。
 */
export function yawOf(rotationDeg: Vec3): number {
  const x = (rotationDeg.x || 0) * D2R
  const y = (rotationDeg.y || 0) * D2R
  return Math.atan2(Math.sin(y), Math.cos(x) * Math.cos(y)) / D2R
}

/** 从起点沿当前朝向走 distance 米（负数 = 后退） */
export function moveFrom(from: Vec3, rotationDeg: Vec3, distance: number): Vec3 {
  const forward = forwardOf(rotationDeg)
  return {
    x: from.x + forward.x * distance,
    y: from.y,
    z: from.z + forward.z * distance
  }
}

/** 转身终点朝向：左转减、右转加（与 +Y 旋转的方向一致） */
export function turnTo(fromRotationDeg: Vec3, side: 'left' | 'right', angleDeg: number): Vec3 {
  const sign = side === 'right' ? 1 : -1
  return { ...fromRotationDeg, y: (fromRotationDeg.y || 0) + sign * Math.abs(angleDeg) }
}

/** 绕 pivot 在水平面内转 yawDeltaDeg：朝向改了，走位路径也要跟着转 */
export function rotateAround(point: Vec3, pivot: Vec3, yawDeltaDeg: number): Vec3 {
  const rad = yawDeltaDeg * D2R
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  const dx = point.x - pivot.x
  const dz = point.z - pivot.z
  return {
    x: pivot.x + dx * cos + dz * sin,
    y: point.y,
    z: pivot.z + dz * cos - dx * sin
  }
}

/**
 * 整体平移一个主体在整条时间轴上的站位（各镜状态 + 走位路径一起挪）。
 *
 * `from` 必须是**当前帧**的位置，不是元素的初始坐标：各镜站位是从上一镜
 * 承接出来的，拿初始坐标当基准会把"拖 0.1 米"在后面的段落放大成"走 0.8 米"，
 * 还会顺手把前面几段一起推走。
 *
 * 只动位置。平移手柄不该顺手改朝向 / 比例 —— 否则别的段落里排好的转身、
 * 缩放会被当前这一镜的值统一抹平。
 */
export function shiftSubjectPlacement(
  shots: DirectorSequenceShot[],
  element: DirectorElement,
  from: Vec3,
  to: Vec3
): void {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const dz = to.z - from.z
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6 && Math.abs(dz) < 1e-6) return
  const shift = (point: Vec3): Vec3 => ({
    x: point.x + dx,
    y: point.y + dy,
    z: point.z + dz
  })
  element.position = shift(element.position)
  for (const shot of shots) {
    const state = shot.elementStates[element.id]
    if (state) state.position = shift(state.position)
    for (const action of shot.actions) {
      if (action.elementId !== element.id) continue
      action.from = shift(action.from)
      action.to = shift(action.to)
      for (const keyframe of action.keyframes ?? []) {
        if (keyframe.position) keyframe.position = shift(keyframe.position)
      }
    }
  }
}

/**
 * 动作的实际位移（沿动作起点朝向的正负投影）。
 * 直接用两点距离会丢掉「后退」，界面上就会出现"后退一步 = 向前 0.7 米"。
 */
export function travelDistanceOf(
  clip: Pick<DirectorActionClip, 'from' | 'to' | 'fromRotationDeg'>,
  fallbackRotationDeg?: Vec3
): number {
  const forward = forwardOf(clip.fromRotationDeg ?? fallbackRotationDeg ?? { x: 0, y: 0, z: 0 })
  return (clip.to.x - clip.from.x) * forward.x + (clip.to.z - clip.from.z) * forward.z
}

/**
 * 转身动作的左右与角度。
 *
 * 按原始有符号差读，不做 0–360 归一：归一后 ±180° 会互相顶掉，
 * 用户刚选的「左转」会立刻显示成「右转」，转满 360° 也会显示成 0°。
 */
export function turnSpecOf(
  clip: Pick<DirectorActionClip, 'fromRotationDeg' | 'toRotationDeg'>,
  fallbackRotationDeg?: Vec3
): { side: 'left' | 'right'; angle: number } {
  const from = clip.fromRotationDeg ?? fallbackRotationDeg ?? { x: 0, y: 0, z: 0 }
  const to = clip.toRotationDeg ?? from
  const delta = (to.y || 0) - (from.y || 0)
  return {
    side: delta < 0 ? 'left' : 'right',
    angle: Math.min(360, Math.abs(delta))
  }
}
