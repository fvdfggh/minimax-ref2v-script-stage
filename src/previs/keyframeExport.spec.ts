import { describe, expect, it } from 'vitest'
import type { Asset, Beat } from '@/domain/types'
import { DEFAULT_SETTINGS } from '@/domain/types'
import { mergeAttachments } from '@/domain/packInput'
import {
  EXPORT_MAX_PER_SHOT,
  occupiedFrameIndexes,
  planShotFrames,
  sampleFrameIndexes
} from './keyframeExport'

describe('sampleFrameIndexes', () => {
  it('从第 0 帧起按间隔取，拍尾之前取整', () => {
    expect(sampleFrameIndexes(50, 12).frames).toEqual([0, 12, 24, 36, 48])
    expect(sampleFrameIndexes(48, 12).frames).toEqual([0, 12, 24, 36])
  })

  it('间隔为 1 时每帧都取', () => {
    expect(sampleFrameIndexes(4, 1).frames).toEqual([0, 1, 2, 3])
  })

  it('非法间隔按 1 处理，帧数为 0 也至少给第 0 帧', () => {
    expect(sampleFrameIndexes(3, 0).frames).toEqual([0, 1, 2])
    expect(sampleFrameIndexes(0, 12).frames).toEqual([0])
  })

  it('超过单拍上限时放大间隔，张数不超上限且仍然等距', () => {
    const out = sampleFrameIndexes(1000, 1)
    expect(out.capped).toBe(true)
    expect(out.frames.length).toBeLessThanOrEqual(EXPORT_MAX_PER_SHOT)
    expect(out.frames[0]).toBe(0)
    const gaps = new Set(out.frames.slice(1).map((f, i) => f - out.frames[i]))
    expect(gaps.size).toBe(1)
  })

  it('刚好等于上限时不标记截断', () => {
    const out = sampleFrameIndexes(EXPORT_MAX_PER_SHOT * 2, 2)
    expect(out.frames.length).toBe(EXPORT_MAX_PER_SHOT)
    expect(out.capped).toBe(false)
  })
})

describe('planShotFrames', () => {
  it('跳过已有非白模关键帧占住的帧位', () => {
    const plan = planShotFrames(50, 12, [0, 24])
    expect(plan.frames).toEqual([12, 36, 48])
    expect(plan.skipped).toBe(2)
  })

  it('没有占用时与抽样结果一致', () => {
    expect(planShotFrames(50, 12).frames).toEqual([0, 12, 24, 36, 48])
  })
})

describe('occupiedFrameIndexes', () => {
  it('段首 / 段尾跟着段长走，指定帧夹到段内', () => {
    expect(
      occupiedFrameIndexes(
        [
          { placement: 'head' },
          { placement: 'tail' },
          { placement: 'at', frameIdx: 7 },
          { placement: 'at', frameIdx: 999 }
        ],
        40
      )
    ).toEqual([0, 7, 39])
  })

  it('老数据只有 role 时也能折算', () => {
    expect(occupiedFrameIndexes([{ role: 'start' }, { role: 'anchor', frameIdx: 5 }], 20)).toEqual([
      0, 5
    ])
  })
})

/* ------------------------------------------------------------------ *
 * 抽帧存的是「拍内帧位」，缝合时由 mergeAttachments 换算成段内绝对
 * 帧位。这几条用例锁住的就是这条链：前序片段、副帧、预备镜头、压缩
 * 都会改变落点，算漏任何一项，画面就会提前或延后出现。
 * ------------------------------------------------------------------ */

function beat(id: string, estFrames: number, patch: Partial<Beat> = {}): Beat {
  return {
    id,
    projectId: 'p1',
    order: Number(id.replace(/\D/g, '')) || 1,
    kind: 'action',
    title: id,
    entities: [],
    manualFrames: true,
    estFrames,
    ...patch
  } as Beat
}

function previsKeyframe(id: string, beatId: string, frameIdx: number): Asset {
  return {
    id,
    projectId: 'p1',
    pictureN: 0,
    fileName: `${id}.png`,
    originalName: `${id}.png`,
    blob: new Blob([new Uint8Array([1])], { type: 'image/png' }),
    kind: 'keyframe',
    refId: beatId,
    media: 'image',
    actAs: 'keyframe',
    placement: 'at',
    role: 'anchor',
    frameIdx,
    strength: 60,
    source: 'previs',
    createdAt: Number(id.replace(/\D/g, '')) || 1
  } as Asset
}

function sampleKeyframes(beatId: string, frames: number, interval = 12): Asset[] {
  return sampleFrameIndexes(frames, interval).frames.map((f, i) =>
    previsKeyframe(`k${beatId}_${i}`, beatId, f)
  )
}

describe('白模抽帧落到缝合段后的时间', () => {
  it('拍内帧位在合并成段后按前序片段 + 副帧整体平移', () => {
    const b1 = beat('b1', 100)
    const b2 = beat('b2', 50)
    const assets = sampleKeyframes('b2', 50)

    const merged = mergeAttachments([b1, b2], assets, DEFAULT_SETTINGS, { b1: 4 })

    // b2 从第 104 帧开始，抽出的 0 / 12 / 24 / 36 / 48 原样落在 104..152
    expect(merged.keyframes.map((k) => k.frameIdx)).toEqual([104, 116, 128, 140, 152])
    expect(merged.keyframes.every((k) => k.role === 'anchor')).toBe(true)
  })

  it('预备镜头也占帧：叙事拍的白模第一帧不会顶到段首', () => {
    const pre = beat('pre', 7, { kind: 'preshoot', order: -1 })
    const b1 = beat('b1', 100)
    const assets = sampleKeyframes('b1', 100, 50)

    const merged = mergeAttachments([pre, b1], assets, DEFAULT_SETTINGS)

    expect(merged.keyframes.map((k) => k.frameIdx)).toEqual([7, 57])
  })

  it('段尾缩帧（负副帧）时锚点夹在段内，不会飞出段尾', () => {
    const b1 = beat('b1', 50)
    const assets = sampleKeyframes('b1', 50)

    // 50 - 30 = 20 帧：0/12 仍在段内，24/36/48 夹到末帧 19
    const merged = mergeAttachments([b1], assets, DEFAULT_SETTINGS, { b1: -30 })

    expect(merged.keyframes.map((k) => k.frameIdx)).toEqual([0, 12, 19, 19, 19])
    expect(merged.keyframes.every((k) => k.frameIdx >= 0 && k.frameIdx <= 19)).toBe(true)
  })

  it('同一段里的白模图不会被当成草稿或参考图丢掉', () => {
    const b1 = beat('b1', 40)
    const previs = sampleKeyframes('b1', 40, 20)
    const user = { ...previsKeyframe('u1', 'b1', 10), source: undefined }

    const merged = mergeAttachments([b1], [...previs, user], DEFAULT_SETTINGS)

    // 用户自己那张照样在：白模重导时只替换 source=previs 的那一批
    expect(merged.keyframes.map((k) => [k.asset.id, k.frameIdx])).toEqual([
      ['kb1_0', 0],
      ['u1', 10],
      ['kb1_1', 20]
    ])
  })
})
