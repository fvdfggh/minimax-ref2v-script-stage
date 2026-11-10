import { computed, ref } from 'vue'
import { useProjectStore } from '@/stores/project'
import { useRegistryStore } from '@/stores/registry'
import { useAssemblyStore } from '@/stores/assembly'
import { backendAssetBlob } from '@/core/backend'
import { concatVideoClips, refMergeFileName } from '@/core/refClip'
import {
  FULL_REF_MERGE_SEGMENT,
  fullMergeOf,
  fullMergeSignature,
  fullMergeSources,
  fullMergeStatus,
  planRefMerges,
  segmentMergeOf,
  segmentMergeStatus,
  type RefMergePlan,
  type RefMergeStatus
} from '@/domain/refMerge'
import type { Asset, ID } from '@/domain/types'

/**
 * ③ 组合与缝合：把 ① 拆解切碎的参考视频按视频段合并回去。
 *
 * 两条粒度：
 *   · 段级 —— 每个视频段内按镜头顺序拼成一条连续参考视频，导演包用这一条
 *             替代该段零散的 refVideos（见 domain/packInput.ts）。
 *   · 整片 —— 按缝合顺序把各段的参考视频再串成一条，只供预览 / 下载对照，
 *             不进导演包（导演台是按段出片的，整片塞进去没有意义）。
 *
 * 合并产物存在 registry.assets 里（source='refmerged'），本体是 IndexedDB 中的
 * Blob；签名对不上就标「需重做」，绝不拿旧画面去配新的段结构。
 * 用户自己上传的参考视频不带 refclip 标记，永远不会被卷进来。
 *
 * 单例：组合页和段详情弹窗看到的是同一份状态，避免两处各录一遍。
 */

const busy = ref(false)
const phase = ref('')
const error = ref('')
/** assetId → objectURL，避免每次渲染都重新 createObjectURL */
const previewUrls = new Map<ID, string>()

export function useRefVideoMerge() {
  const project = useProjectStore()
  const registry = useRegistryStore()
  const assembly = useAssemblyStore()

  /** 当前组合方案下，哪些段有参考视频需要合并（顺序 = 缝合顺序） */
  const plans = computed<RefMergePlan[]>(() =>
    planRefMerges(assembly.current?.groups ?? [], registry.assets)
  )

  const hasRefClips = computed(() => plans.value.length > 0)

  const counts = computed(() => {
    let clips = 0
    let fresh = 0
    let missing = 0
    let stale = 0
    for (const p of plans.value) {
      clips += p.clips.length
      const s = segmentMergeStatus(p, registry.assets)
      if (s === 'fresh') fresh += 1
      else if (s === 'missing') missing += 1
      else if (s === 'stale') stale += 1
    }
    return {
      clips,
      segments: plans.value.length,
      fresh,
      pending: missing + stale,
      missing,
      stale
    }
  })

  const fullStatus = computed<RefMergeStatus>(() =>
    fullMergeStatus(plans.value, registry.assets)
  )
  const fullAsset = computed<Asset | undefined>(() => fullMergeOf(registry.assets))
  const fullSourceCount = computed(() => fullMergeSources(plans.value, registry.assets).length)

  function statusOf(groupId: ID): RefMergeStatus {
    return segmentMergeStatus(
      plans.value.find((p) => p.groupId === groupId),
      registry.assets
    )
  }

  function mergedOf(groupId: ID): Asset | undefined {
    return segmentMergeOf(registry.assets, groupId)
  }

  /** 切片 / 合并视频的本体：优先内存，缺了按 fileName 从后端 assets 取 */
  async function blobOf(a: Asset): Promise<Blob> {
    if (a.blob) return a.blob
    return backendAssetBlob(String(a.projectId ?? project.currentId ?? ''), a.fileName)
  }

  async function blobsOf(list: Asset[]): Promise<Blob[]> {
    const out: Blob[] = []
    for (const [i, a] of list.entries()) {
      try {
        out.push(await blobOf(a))
      } catch (e) {
        // 自动切片 / 合并产物只存在本机 IndexedDB，后端没有同名文件 —— 重拆能重建，
        // 别让人以为是磁盘上少了什么然后去翻 assets 目录。
        throw new Error(
          `第 ${i + 1} 片「${a.label || a.fileName}」读不出来：${(e as Error).message}` +
            (a.source === 'refclip' ? '（自动切片只存在本机浏览器，重新拆解一次即可重建）' : '')
        )
      }
    }
    return out
  }

  function previewOf(a: Asset | undefined): string {
    if (!a) return ''
    const cached = previewUrls.get(a.id)
    if (cached) return cached
    if (a.blob) {
      const url = URL.createObjectURL(a.blob)
      previewUrls.set(a.id, url)
      return url
    }
    // 极端情况：内存里没本体（旧会话 / 被清过），后端 assets 还有同名文件
    const pid = String(a.projectId ?? project.currentId ?? '')
    return `/api/projects/${encodeURIComponent(pid)}/assets/${encodeURIComponent(a.fileName)}`
  }

  /** 清掉该段（或整片）上一批合并产物；只删自动产物，不碰任何用户素材 */
  async function dropOld(scope: 'segment' | 'full', groupId?: ID) {
    const stale = registry.assets.filter((a) => {
      if (a.source !== 'refmerged') return false
      if (scope === 'full') return a.refMergeScope === 'full'
      return a.refMergeScope !== 'full' && a.segmentId === groupId
    })
    for (const a of stale) {
      const url = previewUrls.get(a.id)
      if (url) {
        URL.revokeObjectURL(url)
        previewUrls.delete(a.id)
      }
      await registry.removeAsset(a.id)
    }
  }

  async function writeMerged(
    file: File,
    scope: 'segment' | 'full',
    groupId: ID,
    sig: string,
    label: string,
    anchorBeatId: ID
  ): Promise<Asset> {
    const pid = project.currentId
    if (!pid) throw new Error('没有选中项目')
    await dropOld(scope, groupId)
    return registry.addBeatAsset(pid, anchorBeatId, file, {
      kind: 'material',
      media: 'video',
      actAs: 'reference',
      strength: 60,
      label,
      source: 'refmerged',
      segmentId: scope === 'full' ? FULL_REF_MERGE_SEGMENT : groupId,
      refMergeSig: sig,
      refMergeScope: scope
    })
  }

  /** 合并某一个视频段 */
  async function mergeSegment(groupId: ID, silent = false): Promise<boolean> {
    const plan = plans.value.find((p) => p.groupId === groupId)
    if (!plan) {
      if (!silent) error.value = '这一段没有来自故事原文的参考视频切片'
      return false
    }
    if (busy.value) return false
    busy.value = true
    error.value = ''
    try {
      const idx = plans.value.findIndex((p) => p.groupId === groupId)
      phase.value = `正在读取第 ${idx + 1} 段的 ${plan.clips.length} 片参考视频…`
      const blobs = await blobsOf(plan.clips)
      phase.value = `正在合并第 ${idx + 1} 段参考视频（${plan.clips.length} 片）…`
      const merged = await concatVideoClips(blobs, {
        fps: project.settings.fps,
        onProgress: (done, total) => {
          phase.value = `正在合并第 ${idx + 1} 段参考视频：${done}/${total} 片`
        }
      })
      const file = new File(
        [merged.blob],
        refMergeFileName(merged.ext, 'segment', idx),
        { type: merged.blob.type }
      )
      await writeMerged(
        file,
        'segment',
        groupId,
        plan.signature,
        `合并参考视频 · ${plan.clips.length} 片 / ${merged.durationSec.toFixed(2)}s`,
        plan.clips[0].refId ?? plan.beatIds[0]
      )
      return true
    } catch (e) {
      error.value = (e as Error).message
      return false
    } finally {
      phase.value = ''
      busy.value = false
    }
  }

  /** 把所有待处理 / 过期的段依次合并（已经 fresh 的跳过） */
  async function mergeAllSegments(): Promise<number> {
    if (busy.value) return 0
    const todo = plans.value.filter((p) => segmentMergeStatus(p, registry.assets) !== 'fresh')
    if (!todo.length) return 0
    busy.value = true
    error.value = ''
    let done = 0
    try {
      for (const [i, p] of todo.entries()) {
        phase.value = `合并各段参考视频 ${i + 1}/${todo.length}`
        // 用内部版本：mergeSegment 自己会占 busy，这里整批只占一次
        if (await mergeSegmentInner(p, i, todo.length)) done += 1
      }
      return done
    } finally {
      phase.value = ''
      busy.value = false
    }
  }

  /** mergeSegment 的内部实现：mergeAllSegments 复用，不重复占位 busy */
  async function mergeSegmentInner(
    plan: RefMergePlan,
    index: number,
    total: number
  ): Promise<boolean> {
    try {
      phase.value = `正在读取第 ${index + 1}/${total} 段的 ${plan.clips.length} 片参考视频…`
      const blobs = await blobsOf(plan.clips)
      const merged = await concatVideoClips(blobs, {
        fps: project.settings.fps,
        onProgress: (done, n) => {
          phase.value = `合并各段 ${index + 1}/${total} · 第 ${done}/${n} 片`
        }
      })
      const segIndex = Math.max(0, plans.value.findIndex((p) => p.groupId === plan.groupId))
      const file = new File(
        [merged.blob],
        refMergeFileName(merged.ext, 'segment', segIndex),
        { type: merged.blob.type }
      )
      await writeMerged(
        file,
        'segment',
        plan.groupId,
        plan.signature,
        `合并参考视频 · ${plan.clips.length} 片 / ${merged.durationSec.toFixed(2)}s`,
        plan.clips[0].refId ?? plan.beatIds[0]
      )
      return true
    } catch (e) {
      error.value = `第 ${index + 1} 段合并失败：${(e as Error).message}`
      return false
    }
  }

  /** 按缝合顺序把各段参考视频串成整片一条（只供预览 / 下载） */
  async function mergeFull(): Promise<boolean> {
    const ps = plans.value
    if (!ps.length) {
      error.value = '没有来自故事原文的参考视频切片'
      return false
    }
    if (busy.value) return false
    busy.value = true
    error.value = ''
    try {
      const sources = fullMergeSources(ps, registry.assets)
      phase.value = `正在读取整片参考视频的 ${sources.length} 段素材…`
      const blobs = await blobsOf(sources)
      phase.value = `正在按缝合顺序拼接整片参考视频（${sources.length} 段）…`
      const merged = await concatVideoClips(blobs, {
        fps: project.settings.fps,
        onProgress: (done, n) => {
          phase.value = `正在拼接整片参考视频：${done}/${n} 段`
        }
      })
      const file = new File([merged.blob], refMergeFileName(merged.ext, 'full'), {
        type: merged.blob.type
      })
      await writeMerged(
        file,
        'full',
        FULL_REF_MERGE_SEGMENT,
        fullMergeSignature(ps),
        `整片参考视频 · ${ps.length} 段 / ${merged.durationSec.toFixed(2)}s`,
        ps[0].clips[0].refId ?? ps[0].beatIds[0]
      )
      return true
    } catch (e) {
      error.value = (e as Error).message
      return false
    } finally {
      phase.value = ''
      busy.value = false
    }
  }

  function downloadOf(a: Asset | undefined) {
    if (!a) return
    const link = document.createElement('a')
    link.href = previewOf(a)
    link.download = a.originalName || a.fileName
    document.body.appendChild(link)
    link.click()
    link.remove()
  }

  /** 一键清掉全部自动合并产物（切片本身不动） */
  async function clearAllMerges() {
    const stale = registry.assets.filter((a) => a.source === 'refmerged')
    for (const a of stale) {
      const url = previewUrls.get(a.id)
      if (url) {
        URL.revokeObjectURL(url)
        previewUrls.delete(a.id)
      }
      await registry.removeAsset(a.id)
    }
    error.value = ''
  }

  return {
    plans,
    hasRefClips,
    counts,
    fullStatus,
    fullAsset,
    fullSourceCount,
    busy,
    phase,
    error,
    statusOf,
    mergedOf,
    previewOf,
    downloadOf,
    mergeSegment,
    mergeAllSegments,
    mergeFull,
    clearAllMerges
  }
}
