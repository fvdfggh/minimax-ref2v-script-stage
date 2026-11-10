import type { Asset, Group, ID } from './types'

/**
 * 「参考视频合并」的纯函数层。
 *
 * 上游（① 拆解）把故事原文里每段指定的参考视频按拍切成碎片，挂成
 * `source === 'refclip'` 的片段级视频素材。③ 组合与缝合把若干拍并成一个
 * 视频段之后，这些碎片仍然是各挂各的 —— 导演包里就是一堆从各自
 * `startFrameIdx` 起生效的短视频，段与段之间也不成一整条。
 *
 * 这里只负责**算**：哪一段该合并哪些碎片、按什么顺序、合并结果还算不算数。
 * 真正的录制在 `core/refClip.ts`，状态与落库在 `composables/useRefVideoMerge.ts`。
 *
 * 判定一律按「段 id + 切片 id 的顺序」做指纹：重新组合、切段、并段、插空、
 * 重拆换了一批切片，旧的合并视频立刻变成过期，绝不拿旧画面去对新段。
 */

/** 整片合并记录用的伪段 id（不对应任何真实 group） */
export const FULL_REF_MERGE_SEGMENT = '__full__'

export type RefMergeStatus = 'none' | 'fresh' | 'missing' | 'stale'
export type RefMergeScope = 'segment' | 'full'

export interface RefMergePlan {
  groupId: ID
  /** 该段镜头顺序（用于界面说明，不参与录制） */
  beatIds: ID[]
  /** 按段内镜头顺序排好的参考视频切片 */
  clips: Asset[]
  signature: string
}

/** 只认自动切出来的视频碎片；用户自己传的参考视频永远不参与合并 */
export function isRefClip(a: Asset): boolean {
  return (
    a.source === 'refclip' &&
    a.kind === 'material' &&
    a.media === 'video' &&
    !a.draft
  )
}

export function isSegmentRefMerge(a: Asset): boolean {
  return a.source === 'refmerged' && a.refMergeScope !== 'full'
}

export function isFullRefMerge(a: Asset): boolean {
  return a.source === 'refmerged' && a.refMergeScope === 'full'
}

/**
 * 按镜头顺序取该段的切片。
 * 同一拍挂了多片时按 createdAt 排（拆解页一拍只写一片，这里是防脏数据）。
 */
export function refClipsOfBeatIds(assets: Asset[], beatIds: readonly ID[]): Asset[] {
  const byBeat = new Map<ID, Asset[]>()
  for (const a of assets) {
    if (!isRefClip(a) || !a.refId) continue
    const list = byBeat.get(a.refId) ?? []
    list.push(a)
    byBeat.set(a.refId, list)
  }
  for (const list of byBeat.values()) list.sort((x, y) => x.createdAt - y.createdAt)
  const out: Asset[] = []
  for (const id of beatIds) out.push(...(byBeat.get(id) ?? []))
  return out
}

/** 指纹里带段 id：同一个 group 被拆成两个之后，谁都不能沿用旧的合并视频 */
export function refMergeSignature(groupId: ID, clips: readonly Asset[]): string {
  return `${groupId}|${clips.map((c) => c.id).join(',')}`
}

/**
 * 指向「已经不存在的拍」的参考切片。
 *
 * 整篇拆解 / 重拆都会换掉拍 id，旧切片从此与任何段都对不上：它不会进合并计划，
 * 但会一直躺在素材列表里，界面上是一堆永远用不上的「参考切片 0.00–1.20s」。
 * 只认自动切出来的碎片，用户自己上传的素材不受影响。
 */
export function orphanRefClips(assets: Asset[], aliveBeatIds: readonly ID[]): Asset[] {
  const alive = new Set(aliveBeatIds)
  return assets.filter((a) => isRefClip(a) && (!a.refId || !alive.has(a.refId)))
}

/** 当前组合方案下所有「有参考视频需要合并」的视频段，顺序即缝合顺序 */
export function planRefMerges(groups: readonly Group[], assets: Asset[]): RefMergePlan[] {
  const plans: RefMergePlan[] = []
  for (const g of groups) {
    const clips = refClipsOfBeatIds(assets, g.beatIds)
    if (!clips.length) continue
    plans.push({
      groupId: g.id,
      beatIds: [...g.beatIds],
      clips,
      signature: refMergeSignature(g.id, clips)
    })
  }
  return plans
}

/** 同段可能残留几条历史合并记录，一律认最新那条 */
export function segmentMergeOf(assets: Asset[], groupId: ID): Asset | undefined {
  return assets
    .filter((a) => isSegmentRefMerge(a) && a.segmentId === groupId)
    .sort((x, y) => y.createdAt - x.createdAt)[0]
}

export function fullMergeOf(assets: Asset[]): Asset | undefined {
  return assets.filter(isFullRefMerge).sort((x, y) => y.createdAt - x.createdAt)[0]
}

/**
 * 段级合并视频的可用状态。
 * `fresh` 要求本体还在：只剩元数据的话进了导演包也是一条没有画面的空槽，
 * 宁可标成过期让人重做，也不要静默降级。
 */
export function segmentMergeStatus(plan: RefMergePlan | undefined, assets: Asset[]): RefMergeStatus {
  if (!plan || !plan.clips.length) return 'none'
  const merged = segmentMergeOf(assets, plan.groupId)
  if (!merged) return 'missing'
  if (merged.refMergeSig !== plan.signature || !merged.blob) return 'stale'
  return 'fresh'
}

/** 整片合并的输入顺序：有 fresh 段级合并视频就用它，否则退回该段的原始切片 */
export function fullMergeSources(plans: readonly RefMergePlan[], assets: Asset[]): Asset[] {
  const out: Asset[] = []
  for (const p of plans) {
    const merged = segmentMergeOf(assets, p.groupId)
    if (merged && merged.refMergeSig === p.signature && merged.blob) out.push(merged)
    else out.push(...p.clips)
  }
  return out
}

export function fullMergeSignature(plans: readonly RefMergePlan[]): string {
  return plans.map((p) => p.signature).join('||')
}

export function fullMergeStatus(
  plans: readonly RefMergePlan[],
  assets: Asset[]
): RefMergeStatus {
  if (!plans.length) return 'none'
  const merged = fullMergeOf(assets)
  if (!merged) return 'missing'
  if (merged.refMergeSig !== fullMergeSignature(plans) || !merged.blob) return 'stale'
  return 'fresh'
}

/**
 * 打包时该段该用哪条合并视频。
 * 只有「签名对得上 + 本体在」才替换碎片；否则返回 null，打包退回原来的
 * 按拍碎片行为 —— 没合并过 / 合并过期都不会让这一段突然失去参考视频。
 */
export function segmentRefForPack(
  assets: Asset[],
  groupId: ID,
  beatIds: readonly ID[]
): Asset | null {
  const clips = refClipsOfBeatIds(assets, beatIds)
  if (!clips.length) return null
  const plan: RefMergePlan = {
    groupId,
    beatIds: [...beatIds],
    clips,
    signature: refMergeSignature(groupId, clips)
  }
  return segmentMergeStatus(plan, assets) === 'fresh'
    ? segmentMergeOf(assets, groupId) ?? null
    : null
}
