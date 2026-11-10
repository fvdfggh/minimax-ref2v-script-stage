import { describe, expect, it } from 'vitest'
import {
  FULL_REF_MERGE_SEGMENT,
  fullMergeOf,
  fullMergeSignature,
  fullMergeSources,
  fullMergeStatus,
  isRefClip,
  orphanRefClips,
  planRefMerges,
  refClipsOfBeatIds,
  refMergeSignature,
  segmentMergeOf,
  segmentMergeStatus,
  segmentRefForPack
} from './refMerge'
import type { Asset, Group, ID } from './types'

const clip = (id: string, beatId: ID, createdAt = 1): Asset =>
  ({
    id,
    projectId: 'p1',
    pictureN: 0,
    fileName: `${id}.webm`,
    originalName: `${id}.webm`,
    label: `参考切片 ${id}`,
    kind: 'material',
    refId: beatId,
    media: 'video',
    actAs: 'reference',
    strength: 60,
    source: 'refclip',
    blob: new Blob(['x']),
    createdAt
  }) as Asset

const merged = (id: string, groupId: ID, sig: string, withBlob = true): Asset =>
  ({
    id,
    projectId: 'p1',
    pictureN: 0,
    fileName: `${id}.mp4`,
    originalName: `${id}.mp4`,
    label: '合并参考视频',
    kind: 'material',
    refId: 'b1',
    media: 'video',
    actAs: 'reference',
    strength: 60,
    source: 'refmerged',
    segmentId: groupId,
    refMergeSig: sig,
    refMergeScope: 'segment',
    blob: withBlob ? new Blob(['x']) : undefined,
    createdAt: 10
  }) as Asset

const fullMerged = (id: string, sig: string): Asset =>
  ({
    ...merged(id, FULL_REF_MERGE_SEGMENT, sig),
    refMergeScope: 'full',
    label: '整片参考视频'
  }) as Asset

const group = (id: ID, beatIds: ID[]): Group => ({ id, beatIds }) as Group

describe('参考视频切片的识别与排序', () => {
  it('只认自动切出来的视频，用户自己传的参考视频不参与合并', () => {
    const own = { ...clip('own', 'b1'), source: undefined } as Asset
    const audio = { ...clip('aud', 'b1'), media: 'audio' } as Asset
    const image = { ...clip('img', 'b1'), media: 'image', kind: 'keyframe' } as Asset
    expect(isRefClip(clip('a', 'b1'))).toBe(true)
    expect(isRefClip(own)).toBe(false)
    expect(isRefClip(audio)).toBe(false)
    expect(isRefClip(image)).toBe(false)
  })

  it('按段内镜头顺序排，不受素材数组顺序影响', () => {
    const list = [clip('c2', 'b2', 2), clip('c1', 'b1', 1), clip('c3', 'b1', 3)]
    expect(refClipsOfBeatIds(list, ['b1', 'b2']).map((a) => a.id)).toEqual(['c1', 'c3', 'c2'])
    // 段里没这一拍就完全不收
    expect(refClipsOfBeatIds(list, ['b2']).map((a) => a.id)).toEqual(['c2'])
  })

  it('只把指向已删除拍的切片算成孤儿，用户素材不碰', () => {
    const list = [clip('a', 'b1'), clip('b', 'b2')]
    expect(orphanRefClips(list, ['b1']).map((x) => x.id)).toEqual(['b'])
    expect(orphanRefClips(list, ['b1', 'b2'])).toEqual([])
    // 用户自己传的参考视频挂着的拍没了也不算孤儿（它不是自动产物）
    const own = { ...clip('own', 'gone'), source: undefined } as Asset
    expect(orphanRefClips([own], ['b1'])).toEqual([])
    // refId 丢了就永远对不上任何段，同样收掉
    const loose = { ...clip('loose', 'b1'), refId: undefined } as Asset
    expect(orphanRefClips([loose], ['b1']).map((x) => x.id)).toEqual(['loose'])
  })
})

describe('合并计划与指纹', () => {
  const c1 = clip('c1', 'b1', 1)
  const c2 = clip('c2', 'b2', 2)
  const groups = [group('g1', ['b1', 'b2']), group('g2', []), group('g3', ['b3'])]

  it('只列有切片的段，顺序就是缝合顺序', () => {
    const plans = planRefMerges(groups, [c2, c1])
    expect(plans.map((p) => p.groupId)).toEqual(['g1'])
    expect(plans[0].clips.map((a) => a.id)).toEqual(['c1', 'c2'])
  })

  it('段 id 与切片顺序都进指纹：换段、换切片、换顺序都不算数', () => {
    const sig = refMergeSignature('g1', [c1, c2])
    expect(refMergeSignature('g2', [c1, c2])).not.toBe(sig)
    expect(refMergeSignature('g1', [c2, c1])).not.toBe(sig)
    expect(refMergeSignature('g1', [c1])).not.toBe(sig)
    expect(refMergeSignature('g1', [c1, c2])).toBe(sig)
  })
})

describe('段级合并状态', () => {
  const c1 = clip('c1', 'b1', 1)
  const c2 = clip('c2', 'b2', 2)
  const plans = planRefMerges([group('g1', ['b1', 'b2'])], [c1, c2])
  const sig = plans[0].signature

  it('没有切片 → none；没合并过 → missing', () => {
    expect(segmentMergeStatus(undefined, [])).toBe('none')
    expect(segmentMergeStatus(plans[0], [c1, c2])).toBe('missing')
  })

  it('签名对得上且本体在 → fresh', () => {
    expect(segmentMergeStatus(plans[0], [c1, c2, merged('m1', 'g1', sig)])).toBe('fresh')
  })

  it('段结构变了 / 本体丢了 → stale，宁可重做也不进包', () => {
    expect(segmentMergeStatus(plans[0], [c1, c2, merged('m1', 'g1', 'old')])).toBe('stale')
    expect(segmentMergeStatus(plans[0], [c1, c2, merged('m1', 'g1', sig, false)])).toBe('stale')
  })

  it('同段残留多条时认最新那条', () => {
    const older = { ...merged('m0', 'g1', 'old'), createdAt: 5 } as Asset
    const newer = { ...merged('m1', 'g1', sig), createdAt: 20 } as Asset
    expect(segmentMergeOf([older, newer], 'g1')?.id).toBe('m1')
  })
})

describe('整片合并按缝合顺序', () => {
  const c1 = clip('c1', 'b1', 1)
  const c2 = clip('c2', 'b2', 2)
  const c3 = clip('c3', 'b3', 3)
  const plans = planRefMerges(
    [group('g1', ['b1', 'b2']), group('g2', ['b3'])],
    [c3, c1, c2]
  )

  it('有段级合并视频就用它，没合并的段退回原始切片', () => {
    const m1 = merged('m1', 'g1', plans[0].signature)
    expect(fullMergeSources(plans, [c1, c2, c3, m1]).map((a) => a.id)).toEqual(['m1', 'c3'])
    expect(fullMergeSources(plans, [c1, c2, c3]).map((a) => a.id)).toEqual(['c1', 'c2', 'c3'])
  })

  it('段顺序或任一段的切片一变，整片签名就变', () => {
    const sig = fullMergeSignature(plans)
    expect(fullMergeSignature([plans[1], plans[0]])).not.toBe(sig)
    expect(fullMergeStatus(plans, [c1, c2, c3])).toBe('missing')
    expect(fullMergeStatus(plans, [c1, c2, c3, fullMerged('mf', 'old')])).toBe('stale')
    expect(fullMergeStatus(plans, [c1, c2, c3, fullMerged('mf', sig)])).toBe('fresh')
    expect(fullMergeOf([c1, fullMerged('mf', sig)])?.refMergeScope).toBe('full')
  })
})

describe('打包时是否替换碎片', () => {
  const c1 = clip('c1', 'b1', 1)
  const c2 = clip('c2', 'b2', 2)
  const beatIds = ['b1', 'b2']
  const sig = refMergeSignature('g1', [c1, c2])

  it('fresh 才返回合并视频；没合并 / 过期都返回 null（打包仍走碎片）', () => {
    const m1 = merged('m1', 'g1', sig)
    expect(segmentRefForPack([c1, c2, m1], 'g1', beatIds)?.id).toBe('m1')
    expect(segmentRefForPack([c1, c2], 'g1', beatIds)).toBeNull()
    expect(segmentRefForPack([c1, c2, merged('m1', 'g1', 'old')], 'g1', beatIds)).toBeNull()
    // 另一个段的合并视频不能顶替这一段
    expect(segmentRefForPack([c1, c2, merged('m1', 'g2', sig)], 'g1', beatIds)).toBeNull()
  })

  it('整片那条永远不会被当成某一段的参考视频', () => {
    const f = fullMerged('mf', sig)
    expect(segmentRefForPack([c1, c2, f], 'g1', beatIds)).toBeNull()
  })
})
