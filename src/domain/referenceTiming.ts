import { framesFromSeconds } from './timing'

/**
 * 「本段参考视频」的时长守恒与时间片分配 —— 纯函数，便于单测。
 *
 * 规则（用户明确选的）：
 *   1. 这一段拆出来的**所有拍**帧数之和 = round(参考视频时长 × fps)，
 *      一帧不多一帧不少；
 *   2. 各拍之间的比例沿用拆解结果原本的时长权重（台词按字数、动作按 kind），
 *      不把长拍短拍抹平；
 *   3. 每拍至少 1 帧；个别拍超过单段上限（141 帧）**不额外拆拍**，
 *      交给后面的组合阶段自己切成多个视频段；
 *   4. 视频按各拍帧数占比切成连续时间片，片与片首尾相接、整段不重不漏。
 */

/** 参考视频对应多少帧；视频太短时至少 1 帧 */
export function referenceTargetFrames(durationSec: number, fps: number): number {
  if (!(durationSec > 0) || !Number.isFinite(durationSec)) return 1
  return framesFromSeconds(durationSec, fps)
}

/**
 * 把 weights（各拍原本的帧数）按权重缩放，使返回值之和严格等于 targetFrames。
 * 采用「先每人保底 1 帧，再按最大余数法分剩余」——既守恒又不抹平比例。
 */
export function alignFramesToTarget(
  weights: readonly number[],
  targetFrames: number
): number[] {
  const n = weights.length
  if (!n) return []
  const goal = Math.max(n, Math.max(1, Math.round(targetFrames)))
  const safe = weights.map((x) => Math.max(1, Math.round(Number(x) || 1)))
  const total = safe.reduce((a, b) => a + b, 0)

  const out = new Array<number>(n).fill(1)
  let left = goal - n
  if (left <= 0) return out
  const exact = safe.map((w) => (w / total) * left)
  exact.forEach((x, i) => {
    const base = Math.floor(x)
    out[i] += base
    left -= base
  })
  // 余数大的先拿；left 一定小于 n，一轮就够
  const order = exact
    .map((x, i) => ({ i, rem: x - Math.floor(x) }))
    .filter((x) => x.rem > 0)
    .sort((a, b) => b.rem - a.rem)
  for (let k = 0; k < left && order.length; k++) {
    out[order[k % order.length].i] += 1
  }
  return out
}

export interface ClipRange {
  startSec: number
  endSec: number
}

/** 按帧数占比把整段视频切成连续时间片；最后一片的 endSec 钉死在 durationSec */
export function timeRangesFromFrames(
  frames: readonly number[],
  durationSec: number
): ClipRange[] {
  const total = frames.reduce((a, b) => a + Math.max(0, b), 0)
  if (!frames.length || total <= 0 || !(durationSec > 0)) return []
  let cursor = 0
  return frames.map((f, i) => {
    const startSec = (durationSec * cursor) / total
    cursor += Math.max(0, f)
    const endSec = i === frames.length - 1 ? durationSec : (durationSec * cursor) / total
    return { startSec, endSec }
  })
}
