/**
 * 白模抽帧：把预演动画按固定间隔取成若干帧，当作这一拍的关键帧素材。
 *
 * 这里只回答「该取哪几帧」，不碰 three.js 也不碰 store —— 页面负责把
 * 帧位换成时间、截图、落库；这样"间隔怎么算、什么时候跳过"能单独验。
 */
import { frameOf } from '@/domain/references'
import type { KeyframePlacement, KeyframeRole } from '@/domain/types'

/**
 * 单拍最多写多少张。
 *
 * 白模抽帧是一张图一帧，间隔调到 1 时一拍能出上百张 —— 既拖垮落库，
 * 也会把导演台的 kfImages 塞满。超出就整倍放大间隔，保持等距。
 */
export const EXPORT_MAX_PER_SHOT = 24
/** 默认每 12 帧取一张（24fps 下约半秒一张） */
export const EXPORT_DEFAULT_INTERVAL = 12
/**
 * 默认强度 60（「参考」档）。
 *
 * 白模是灰模构图，不是成片画面：满强度会把这个构图钉进画面、灰模质感
 * 跟着一起进去；60 左右只借构图与走位，模型还有余地把画面画出来。
 */
export const EXPORT_DEFAULT_STRENGTH = 60

export interface KeyframeExportConfig {
  /** 参与导出的镜头（shot.id）；没勾的镜头，上一次导出的图会被清掉 */
  shotIds: string[]
  /** 每隔多少帧取一帧 */
  intervalFrames: number
  /** 写入关键帧的引导强度 0~100 */
  strength: number
}

export interface SampledFrames {
  frames: number[]
  /** 超出单拍上限，间隔被自动放大 */
  capped: boolean
}

/** 0, interval, 2·interval … 直到拍尾；超过 max 时整倍放大间隔 */
export function sampleFrameIndexes(
  frames: number,
  interval: number,
  max = EXPORT_MAX_PER_SHOT
): SampledFrames {
  const total = Math.max(1, Math.round(Number(frames) || 0))
  const step = Math.max(1, Math.round(Number(interval) || 0))
  const limit = Math.max(1, Math.round(Number(max) || 0))

  const out: number[] = []
  for (let f = 0; f < total; f += step) out.push(f)
  if (out.length <= limit) return { frames: out, capped: false }

  // 放大间隔而不是砍掉后半段：整拍仍然等距，只是取稀一点
  const stride = Math.ceil(out.length / limit)
  const thinned: number[] = []
  for (let f = 0; f < total && thinned.length < limit; f += step * stride) thinned.push(f)
  return { frames: thinned, capped: true }
}

export interface ShotFramePlan {
  /** 真正要抽的帧位（已去掉被别的关键帧占住的） */
  frames: number[]
  /** 因为已有非白模关键帧占着这一帧而跳过的数量 */
  skipped: number
  /** 单拍上限压过，实际间隔比设定的大 */
  capped: boolean
}

/**
 * 一拍要抽哪些帧。
 *
 * occupied 是这一拍已有（且不是白模导出）的关键帧帧位：同帧两张关键帧
 * 在 kfImages 里会挤在同一 index，谁生效说不清，所以宁可跳过 —— 用户手出
 * 的图优先级高于自动抽帧。
 */
export function planShotFrames(
  frames: number,
  interval: number,
  occupied: Iterable<number> = [],
  max = EXPORT_MAX_PER_SHOT
): ShotFramePlan {
  const taken = new Set<number>()
  for (const raw of occupied) {
    const n = Math.round(Number(raw))
    if (Number.isFinite(n)) taken.add(Math.max(0, n))
  }
  const sampled = sampleFrameIndexes(frames, interval, max)
  const kept = sampled.frames.filter((f) => !taken.has(f))
  return {
    frames: kept,
    skipped: sampled.frames.length - kept.length,
    capped: sampled.capped
  }
}

/** 关键帧实际占住的帧位：段首 / 段尾跟着段长走，指定帧按 frameIdx 夹取 */
export function occupiedFrameIndexes(
  keyframes: Array<Pick<AssetFrame, 'placement' | 'role' | 'frameIdx'>>,
  frames: number
): number[] {
  const out = new Set<number>()
  for (const keyframe of keyframes) out.add(frameOf(keyframe, frames))
  return [...out].sort((a, b) => a - b)
}

interface AssetFrame {
  placement?: KeyframePlacement
  role?: KeyframeRole
  frameIdx?: number
}
