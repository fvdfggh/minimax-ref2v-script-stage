import { describe, expect, it } from 'vitest'
import {
  alignFramesToTarget,
  referenceTargetFrames,
  timeRangesFromFrames
} from './referenceTiming'

describe('参考视频 → 目标帧数', () => {
  it('round(秒 × fps)，太短 / 脏值兜底成 1 帧', () => {
    expect(referenceTargetFrames(12.5, 24)).toBe(300)
    expect(referenceTargetFrames(1 / 24, 24)).toBe(1)
    expect(referenceTargetFrames(0, 24)).toBe(1)
    expect(referenceTargetFrames(Number.NaN, 24)).toBe(1)
  })
})

describe('帧数守恒：一段拆出来的所有拍加起来 = 视频时长', () => {
  it('按权重缩放，一帧不多一帧不少', () => {
    const out = alignFramesToTarget([60, 24, 48, 24], 300)
    expect(out.reduce((a, b) => a + b, 0)).toBe(300)
    // 原本 60 帧的那拍仍明显长于 24 帧那两拍
    expect(out[0]).toBeGreaterThan(out[1])
    expect(out[2]).toBeGreaterThan(out[3])
  })

  it('台词长短悬殊也不会抹平，且每拍至少 1 帧', () => {
    const out = alignFramesToTarget([240, 24, 24, 24, 24], 60)
    expect(out.reduce((a, b) => a + b, 0)).toBe(60)
    expect(out.every((x) => x >= 1)).toBe(true)
    expect(out[0]).toBeGreaterThan(out[1])
  })

  it('目标帧数小于拍数时以「每拍 1 帧」兜底，不产生 0 帧', () => {
    const out = alignFramesToTarget([100, 100, 100], 2)
    expect(out).toEqual([1, 1, 1])
  })

  it('单拍独占全部帧；空段返回空数组', () => {
    expect(alignFramesToTarget([48], 173)).toEqual([173])
    expect(alignFramesToTarget([], 300)).toEqual([])
  })

  it('超长参考视频只放大不拆拍，总和仍严格守恒', () => {
    const out = alignFramesToTarget([48, 48], 900)
    expect(out.reduce((a, b) => a + b, 0)).toBe(900)
    expect(out[0]).toBeGreaterThan(141)
  })
})

describe('时间片：按帧数占比把视频切成连续片', () => {
  it('首尾相接、不重不漏，最后一片钉在视频总时长', () => {
    const frames = [100, 50, 150]
    const ranges = timeRangesFromFrames(frames, 12)
    expect(ranges).toHaveLength(3)
    expect(ranges[0].startSec).toBe(0)
    expect(ranges[0].endSec).toBeCloseTo(4, 6)
    expect(ranges[1].startSec).toBeCloseTo(4, 6)
    expect(ranges[1].endSec).toBeCloseTo(6, 6)
    expect(ranges[2].startSec).toBeCloseTo(6, 6)
    expect(ranges[2].endSec).toBe(12)
    for (let i = 1; i < ranges.length; i++) {
      expect(ranges[i].startSec).toBeCloseTo(ranges[i - 1].endSec, 6)
    }
  })

  it('空数据 / 脏时长返回空，不产生 NaN 片', () => {
    expect(timeRangesFromFrames([], 10)).toEqual([])
    expect(timeRangesFromFrames([0, 0], 10)).toEqual([])
    expect(timeRangesFromFrames([10], 0)).toEqual([])
  })

  it('与守恒后的帧数配套：片长比例等于帧数比例', () => {
    const frames = alignFramesToTarget([60, 24, 48, 24], 300)
    const ranges = timeRangesFromFrames(frames, 12.5)
    expect(ranges).toHaveLength(frames.length)
    expect(ranges.at(-1)?.endSec).toBe(12.5)
    const lens = ranges.map((r) => r.endSec - r.startSec)
    expect(lens.reduce((a, b) => a + b, 0)).toBeCloseTo(12.5, 6)
    expect(lens[0] / lens[1]).toBeCloseTo(frames[0] / frames[1], 6)
  })
})
