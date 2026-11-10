import { computed, effectScope, ref, watch } from 'vue'
import {
  backendAssetBlob,
  backendAssetUrl,
  backendDeleteAsset,
  backendUploadAsset
} from '@/core/backend'
import {
  buildStoryFromAssetsMessages,
  cleanStoryDraft,
  type StoryAssetFrames
} from '@/core/llm/storyFromAssets'
import { useProviderStore } from '@/stores/provider'
import { useStoryRequirement } from '@/composables/useStoryRequirement'
import {
  assetKindOf,
  imageToFrame,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_FRAMES,
  MAX_VIDEO_BYTES,
  safeStoryFileName,
  validateStoryFile,
  videoFrameBudget,
  videoToFrames
} from '@/core/storyMedia'
import {
  addBlockVideo,
  appendStoryText,
  composeStoryText,
  insertStoryBlock,
  moveStoryBlock,
  normalizeStoryBlocks,
  patchStoryBlock,
  referenceVideoOf,
  removeBlockVideo,
  removeStoryBlock,
  setBlockReferenceVideo,
  storyBlockChars,
  storyBlockImageCount,
  storyBlockMediaCount,
  storyBlockReferenceCount,
  storyBlockVideoCount,
  videosOf,
  MAX_STORY_BLOCKS,
  MAX_VIDEOS_PER_BLOCK
} from '@/domain/storyBlocks'
import type { ID, StoryBlock, StoryBlockMedia, StoryAssetKind } from '@/domain/types'
import { useProjectStore } from '@/stores/project'

/**
 * 「故事原文」多条图文单元的单一状态源。
 *
 * 拆解页和主体登记页各挂一份编辑器，必须看到同一份内容：模块级单例 ref，
 * 而不是每个组件各 new 一份再互相 watch 同步（那样打字时会被对方顶掉）。
 *
 * 每次改动防抖 400ms 落库，同时把按段序拼好的纯文本写回 project.story ——
 * 分批拆解 / 模型认主体 / 组合 / 导出这些旧链路一行都不用改。
 *
 * 素材由本模块自己管：每段可挂**一张图 + 多段视频**，视频里可指定一段为
 * 「参考视频」。文件进后端 assets/，块里只存 fileName；也可以复用本模块其他段
 * 已经传过的素材（打 shared 标记，移除这一段时不删文件）。视频不直接塞给模型，
 * 按时间顺序抽关键帧；整次请求的画面总数受 MAX_TOTAL_FRAMES 约束。
 * 「AI 按素材写稿」也留在这个模块里 —— 只读本模块各段的素材，没有全局素材库。
 */

type MediaSlot = StoryAssetKind

export interface StoryMediaRef {
  blockId?: ID
  kind?: MediaSlot
  fileName: string
  name: string
  mime?: string
  size?: number
  duration?: number
}

const blocks = ref<StoryBlock[]>([])
/** 上次落库时的快照，用来显示「保存中 / 已保存」 */
const saved = ref('')
const busy = ref(false)
const generating = ref(false)
const progress = ref('')
const error = ref('')
/** 换项目 / 重新读库时 +1，让界面清掉上一个项目的视频封面缓存 */
const mediaEpoch = ref(0)
let saveTimer: ReturnType<typeof setTimeout> | undefined
let bound = false
/** 模块级、不随组件卸载的作用域（见 useStoryBlocks 里的说明） */
const storyScope = effectScope(true)

/** fileName → 本次会话上传的 File / 缩好的帧 / 预览 blob URL */
const fileCache = new Map<string, File>()
const frameCache = new Map<string, string>()
const previewCache = new Map<string, string>()
/** `${fileName}@${抽帧数}` → 视频按时间抽好的帧（浏览器里跑，刷新后重抽） */
const videoFrameCache = new Map<string, { frames: string[]; times: number[]; duration: number }>()
/** fileName → 缩略封面（抽 1 帧）。空串表示「解不开码」，别反复等 15 秒超时 */
const posterCache = new Map<string, string>()

function snapshot(list: readonly StoryBlock[]): StoryBlock[] {
  return list.map((b) => ({
    ...b,
    ...(b.image ? { image: { ...b.image } } : {}),
    ...(b.video ? { video: { ...b.video } } : {}),
    ...(b.videos ? { videos: b.videos.map((v) => ({ ...v })) } : {})
  }))
}

export function useStoryBlocks() {
  const project = useProjectStore()

  if (!bound) {
    bound = true
    // 见 useStoryRequirement：watch 不能绑在首个调用它的组件实例上，
    // 否则那个组件一卸载，切集同步就永久失效（bound 仍是 true）。
    storyScope.run(() => {
      const sync = () => {
        if (saveTimer) clearTimeout(saveTimer)
        saveTimer = undefined
        const p = project.current
        blocks.value = normalizeStoryBlocks(p?.storyBlocks, p?.story ?? '')
        saved.value = JSON.stringify(snapshot(blocks.value))
        error.value = ''
        for (const url of previewCache.values()) {
          if (url.startsWith('blob:')) URL.revokeObjectURL(url)
        }
        fileCache.clear()
        frameCache.clear()
        previewCache.clear()
        videoFrameCache.clear()
        posterCache.clear()
        mediaEpoch.value += 1
      }
      sync()
      watch(() => project.currentId, sync)
      // 导入项目 / 别处写回 story 时同步；自己写回的合稿内容相同，不会触发覆盖。
      // 用户正在编辑（未落库）时不顶掉输入框内容。
      watch(
        () => [project.current?.storyBlocks, project.current?.story] as const,
        ([raw, story]) => {
          if (blocks.value.length && JSON.stringify(snapshot(blocks.value)) !== saved.value) return
          const next = normalizeStoryBlocks(raw, story ?? '')
          if (JSON.stringify(snapshot(next)) === JSON.stringify(snapshot(blocks.value))) return
          blocks.value = next
          saved.value = JSON.stringify(snapshot(next))
        }
      )
    })
  }

  const text = computed(() => composeStoryText(blocks.value))
  const dirty = computed(() => JSON.stringify(snapshot(blocks.value)) !== saved.value)
  const chars = computed(() => storyBlockChars(blocks.value))
  const imageCount = computed(() => storyBlockImageCount(blocks.value))
  const videoCount = computed(() => storyBlockVideoCount(blocks.value))
  const mediaCount = computed(() => storyBlockMediaCount(blocks.value))
  const referenceCount = computed(() => storyBlockReferenceCount(blocks.value))

  function slotsOf(b: StoryBlock): Array<{ kind: MediaSlot; media: StoryBlockMedia }> {
    const out: Array<{ kind: MediaSlot; media: StoryBlockMedia }> = []
    if (b.image) out.push({ kind: 'image', media: b.image })
    for (const v of videosOf(b)) out.push({ kind: 'video', media: v })
    return out
  }

  /** 「用别段的素材」候选：本模块里已传过的图 / 视频，按 fileName 去重 */
  const otherMedia = computed<StoryMediaRef[]>(() => {
    const seen = new Set<string>()
    const out: StoryMediaRef[] = []
    for (const b of blocks.value) {
      for (const { kind, media } of slotsOf(b)) {
        if (seen.has(media.fileName)) continue
        seen.add(media.fileName)
        out.push({
          blockId: b.id,
          kind,
          fileName: media.fileName,
          name: media.name,
          mime: media.mime,
          size: media.size,
          duration: media.duration
        })
      }
    }
    return out
  })
  const otherImages = computed(() => otherMedia.value.filter((x) => x.kind === 'image'))
  const otherVideos = computed(() => otherMedia.value.filter((x) => x.kind === 'video'))

  function queueSave() {
    if (saveTimer) clearTimeout(saveTimer)
    /*
     * 项目 id 和内容都在**排队这一刻**取下来。
     *
     * 400ms 里用户完全可能已经切到下一集：等定时器触发时再读 project.current，
     * 拿到的是下一集，这段文字就被写进别人的剧本里 —— 而且旧的一集还停在
     * "未保存"状态，谁也不会发现写串了。
     */
    const pid = project.current?.id ?? ''
    const snap = snapshot(blocks.value)
    saveTimer = setTimeout(() => {
      saveTimer = undefined
      void saveBlocksNow(pid, snap)
    }, 400)
  }

  /** 点「保存 / 拆解 / 模型认」前调一次，把防抖里没落库的字固定下来 */
  async function saveBlocks() {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = undefined
    const p = project.current
    if (!p) return
    await saveBlocksNow(p.id, snapshot(blocks.value))
  }

  /** 把一份**已经取好的**快照写回它所属的项目（切集后也不会写错地方） */
  async function saveBlocksNow(pid: string, snap: StoryBlock[]) {
    if (!pid) return
    const live = project.projects.find((p) => p.id === pid)
    if (!live) return
    const story = composeStoryText(snap)
    const same =
      JSON.stringify(snapshot(live.storyBlocks ?? [])) === JSON.stringify(snap) &&
      (live.story ?? '') === story
    if (!same) await project.patch(pid, { storyBlocks: snap, story })
    // 只有用户还停在这个项目上才更新"已保存"标记：拿 A 集的快照去标 B 集，
    // 界面会显示 B 集"已保存"，实际上它一个字都没存。
    if (project.currentId === pid) saved.value = JSON.stringify(snap)
  }

  function setText(id: ID, v: string) {
    blocks.value = patchStoryBlock(blocks.value, id, { text: v })
    queueSave()
  }

  function add(afterId?: ID): ID | null {
    const r = insertStoryBlock(blocks.value, afterId)
    if (!r.id) {
      error.value = `最多 ${MAX_STORY_BLOCKS} 段`
      return null
    }
    blocks.value = r.blocks
    error.value = ''
    queueSave()
    return r.id
  }

  /**
   * 删一段（只剩一段时改成清空）。
   *
   * 段没了，它独占的图 / 视频在后端 assets/ 里就没主了 —— 顺手删掉，
   * 免得每删一段就在磁盘上留几个再也不会被引用的文件。被别段复用（shared）
   * 或仍被引用的文件由 dropOldMedia 自己跳过。
   */
  async function remove(id: ID) {
    const b = blocks.value.find((x) => x.id === id)
    const medias = b ? slotsOf(b).map((x) => x.media) : []
    blocks.value = removeStoryBlock(blocks.value, id)
    queueSave()
    for (const m of medias) await dropOldMedia(m)
  }

  function move(id: ID, delta: number) {
    blocks.value = moveStoryBlock(blocks.value, id, delta)
    queueSave()
  }

  /** AI 写出的整稿作为新的一段追加，不覆盖人已经写好的段落 */
  function appendText(v: string): ID | null {
    const r = appendStoryText(blocks.value, v)
    if (!r.id) {
      error.value = v.trim() ? `最多 ${MAX_STORY_BLOCKS} 段` : '稿子是空的'
      return null
    }
    blocks.value = r.blocks
    error.value = ''
    queueSave()
    return r.id
  }

  function errText(e: unknown): string {
    return e instanceof Error ? e.message : String(e)
  }

  /** 图片预览 / 视频 src 都走这里：本次会话用 blob URL，刷新后从后端取 */
  function urlOf(media?: StoryBlockMedia): string {
    if (!media) return ''
    const hit = previewCache.get(media.fileName)
    if (hit) return hit
    const file = fileCache.get(media.fileName)
    if (file) {
      const url = URL.createObjectURL(file)
      previewCache.set(media.fileName, url)
      return url
    }
    return backendAssetUrl(String(project.currentId ?? ''), media.fileName)
  }

  function previewOf(b: StoryBlock): string {
    return urlOf(b.image)
  }

  /** 兼容早期单视频调用：返回本段第一段视频的地址 */
  function videoUrlOf(b: StoryBlock): string {
    return urlOf(videosOf(b)[0])
  }
  function videoUrlOfMedia(media?: StoryBlockMedia): string {
    return urlOf(media)
  }

  async function blobOf(fileName: string): Promise<Blob> {
    return fileCache.get(fileName) ??
      (await backendAssetBlob(String(project.currentId ?? ''), fileName))
  }

  /**
   * 视频封面：浏览器给 `<video preload="metadata">` 的多半是黑底，本地抽一帧
   * 当封面更直观。解不开码就返回空串，让界面退回 <video> 元素本身。
   */
  async function videoPosterOfMedia(media?: StoryBlockMedia): Promise<string> {
    if (!media) return ''
    const hit = posterCache.get(media.fileName)
    if (hit !== undefined) return hit
    try {
      const r = await videoToFrames(await blobOf(media.fileName), 1)
      const url = r.frames[0] ?? ''
      posterCache.set(media.fileName, url)
      return url
    } catch {
      posterCache.set(media.fileName, '')
      return ''
    }
  }
  function videoPosterOf(b: StoryBlock): Promise<string> {
    return videoPosterOfMedia(videosOf(b)[0])
  }

  /** 换素材 / 清空时删掉本模块独占的旧文件；引用别段的素材不能删 */
  async function dropOldMedia(old?: StoryBlockMedia, nextName?: string) {
    if (!old || old.shared || old.fileName === nextName) return
    // 别的段（图片槽或任一段视频）可能还引用着同一个文件
    if (blocks.value.some((b) => slotsOf(b).some((x) => x.media.fileName === old.fileName))) return
    try {
      await backendDeleteAsset(String(project.currentId ?? ''), old.fileName)
    } catch {
      /* 文件可能早被手工清掉 */
    }
    fileCache.delete(old.fileName)
    frameCache.delete(old.fileName)
    posterCache.delete(old.fileName)
    for (const key of videoFrameCache.keys()) {
      if (key.startsWith(`${old.fileName}@`)) videoFrameCache.delete(key)
    }
    const url = previewCache.get(old.fileName)
    if (url?.startsWith('blob:')) URL.revokeObjectURL(url)
    previewCache.delete(old.fileName)
  }

  /** 上传一段视频并测出时长；测不出来（某些 mov 编码）就留空，拆解时再兜底 */
  async function probeDuration(file: File): Promise<number | undefined> {
    try {
      const r = await videoToFrames(file, 1)
      return r.duration > 0 && Number.isFinite(r.duration) ? r.duration : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 上传一张图（覆盖图片槽）或追加一段视频（多视频，不覆盖已有视频）。
   * 图片只有一个槽，视频可以有多个 —— 这就是为什么两个分支写法不同。
   */
  async function setMediaFromFile(
    id: ID,
    file: File,
    slot: MediaSlot = 'image'
  ): Promise<boolean> {
    error.value = ''
    const b = blocks.value.find((x) => x.id === id)
    if (!b || !project.current) return false
    const kind = assetKindOf(file)
    if (kind !== slot) {
      error.value = `${slot === 'image' ? '图片槽只收图片' : '视频槽只收视频'}：${file.name}`
      return false
    }
    const invalid = validateStoryFile(file, 0)
    if (invalid) {
      error.value = invalid
      return false
    }
    if (slot === 'video' && videosOf(b).length >= MAX_VIDEOS_PER_BLOCK) {
      error.value = `单段最多挂 ${MAX_VIDEOS_PER_BLOCK} 段视频，先删掉一段再传`
      return false
    }
    const fileName = safeStoryFileName(file)
    busy.value = true
    try {
      await backendUploadAsset(project.current.id, fileName, file)
      const duration = slot === 'video' ? await probeDuration(file) : undefined
      const media: StoryBlockMedia = {
        fileName,
        name: file.name,
        mime: file.type || (kind === 'image' ? 'image/*' : 'video/*'),
        size: file.size,
        ...(duration ? { duration } : {})
      }
      const old = slot === 'image' ? b.image : undefined
      blocks.value =
        slot === 'image'
          ? patchStoryBlock(blocks.value, id, { image: media })
          : addBlockVideo(blocks.value, id, media)
      fileCache.set(fileName, file)
      queueSave()
      await dropOldMedia(old, fileName)
      return true
    } catch (e) {
      error.value = `${file.name} 上传失败：${errText(e)}`
      return false
    } finally {
      busy.value = false
    }
  }

  function setImageFromFile(id: ID, file: File): Promise<boolean> {
    return setMediaFromFile(id, file, 'image')
  }
  function setVideoFromFile(id: ID, file: File): Promise<boolean> {
    return setMediaFromFile(id, file, 'video')
  }

  /** 复用本模块其他段已经传过的素材：不上传、不复制，也不许删源文件 */
  async function reuseMedia(
    id: ID,
    source: StoryMediaRef,
    slot?: MediaSlot
  ): Promise<boolean> {
    error.value = ''
    const b = blocks.value.find((x) => x.id === id)
    if (!b || !source?.fileName) return false
    const target: MediaSlot = slot ?? source.kind ?? 'image'
    if (target === 'video' && videosOf(b).length >= MAX_VIDEOS_PER_BLOCK) {
      error.value = `单段最多挂 ${MAX_VIDEOS_PER_BLOCK} 段视频`
      return false
    }
    const media: StoryBlockMedia = {
      fileName: source.fileName,
      name: source.name,
      mime: source.mime,
      size: source.size,
      duration: source.duration,
      shared: true
    }
    const old = target === 'image' ? b.image : undefined
    blocks.value =
      target === 'image'
        ? patchStoryBlock(blocks.value, id, { image: media })
        : addBlockVideo(blocks.value, id, media)
    queueSave()
    await dropOldMedia(old, media.fileName)
    return true
  }

  function reuseImage(id: ID, source: StoryMediaRef): Promise<boolean> {
    return reuseMedia(id, source, 'image')
  }
  function reuseVideo(id: ID, source: StoryMediaRef): Promise<boolean> {
    return reuseMedia(id, source, 'video')
  }

  /** 设 / 取消本段的参考视频；一段内只能有一个参考 */
  function setReferenceVideo(id: ID, fileName?: string) {
    blocks.value = setBlockReferenceVideo(blocks.value, id, fileName)
    queueSave()
  }

  /** 移除本段某段视频；不给 fileName 就清空本段所有视频 */
  async function clearVideo(id: ID, fileName?: string) {
    const b = blocks.value.find((x) => x.id === id)
    if (!b) return
    const list = fileName ? videosOf(b).filter((v) => v.fileName === fileName) : videosOf(b)
    blocks.value = fileName
      ? removeBlockVideo(blocks.value, id, fileName)
      : patchStoryBlock(blocks.value, id, { videos: [], referenceVideoFile: undefined })
    queueSave()
    for (const v of list) await dropOldMedia(v)
  }

  async function clearImage(id: ID): Promise<void> {
    const b = blocks.value.find((x) => x.id === id)
    if (!b) return
    blocks.value = patchStoryBlock(blocks.value, id, { image: undefined })
    queueSave()
    await dropOldMedia(b.image)
  }

  /** 老调用名：清空本段全部视频 */
  function clearMedia(id: ID, slot: MediaSlot): Promise<void> | void {
    return slot === 'image' ? clearImage(id) : clearVideo(id)
  }

  /** 参考视频的本体，供拆解页按时间片录制切片用 */
  async function referenceVideoBlobOf(
    blockId: ID
  ): Promise<{ media: StoryBlockMedia; blob: Blob } | null> {
    const b = blocks.value.find((x) => x.id === blockId)
    const media = referenceVideoOf(b)
    if (!media) return null
    try {
      return { media, blob: await blobOf(media.fileName) }
    } catch (e) {
      throw new Error(`参考视频「${media.name}」读不出来：${errText(e)}`)
    }
  }

  /**
   * 给「AI 按素材写稿」用：每段图片缩成 1 帧、视频按时间抽若干帧，
   * 并记住每一份素材属于第几段。刷新后没有 File，按 fileName 从后端重新取回来。
   * 整次请求的总帧数不超过 MAX_TOTAL_FRAMES，段数多时自动压视频帧数。
   */
  async function mediaFrames(): Promise<Array<{ blockIndex: number; frame: StoryAssetFrames }>> {
    const all: Array<{ blockIndex: number; kind: MediaSlot; media: StoryBlockMedia; isRef: boolean }> = []
    blocks.value.forEach((b, i) => {
      const refFile = referenceVideoOf(b)?.fileName
      for (const { kind, media } of slotsOf(b)) {
        all.push({ blockIndex: i, kind, media, isRef: kind === 'video' && media.fileName === refFile })
      }
    })
    const budget = videoFrameBudget(videoCount.value, imageCount.value)
    const out: Array<{ blockIndex: number; frame: StoryAssetFrames }> = []
    let remaining = MAX_TOTAL_FRAMES
    for (let k = 0; k < all.length; k++) {
      const { blockIndex, kind, media, isRef } = all[k]
      const rest = all.length - k - 1
      if (kind === 'image') {
        let data = frameCache.get(media.fileName)
        if (!data) {
          data = await imageToFrame(await blobOf(media.fileName))
          frameCache.set(media.fileName, data)
        }
        remaining -= 1
        out.push({
          blockIndex,
          frame: {
            name: `第 ${blockIndex + 1} 段附图「${media.name}」`,
            kind: 'image',
            frames: [data]
          }
        })
        continue
      }
      const key = `${media.fileName}@${budget}`
      let cached = videoFrameCache.get(key)
      if (!cached) {
        cached = await videoToFrames(await blobOf(media.fileName), budget)
        videoFrameCache.set(key, cached)
      }
      // 给后面每条素材至少留 1 帧，别让最后几段一张画面都没有
      const take = Math.max(1, Math.min(cached.frames.length, Math.max(1, remaining - rest)))
      remaining -= take
      out.push({
        blockIndex,
        frame: {
          name: `第 ${blockIndex + 1} 段${isRef ? '参考' : ''}视频「${media.name}」`,
          kind: 'video',
          frames: cached.frames.slice(0, take),
          times: cached.times.slice(0, take)
        }
      })
    }
    return out
  }

  /**
   * 只看本模块各段自己上传的图 / 视频，连同分段文字与「要求」写一段整稿。
   * 返回文本由编辑器追加成新段 —— 这里不碰 blocks，替不替用户落新段由人决定。
   */
  async function generateFromMedia(): Promise<string | null> {
    error.value = ''
    if (!mediaCount.value) {
      error.value = '先给某一段加张图或一段视频'
      return null
    }
    const provider = useProviderStore()
    if (!provider.ready) {
      error.value = '请先在模型设置里填好 Base URL / Key / 模型名'
      return null
    }
    // 要求是防抖落库的，点生成时先把这一刻的字固定下来
    const { requirement, saveRequirement } = useStoryRequirement()
    await saveRequirement()
    generating.value = true
    progress.value = '正在读这一模块里的图片和视频…'
    try {
      let parts: Array<{ blockIndex: number; frame: StoryAssetFrames }>
      try {
        parts = await mediaFrames()
      } catch (e) {
        throw new Error(`故事原文里的素材读不出来：${errText(e)}`)
      }
      const indexesByBlock = new Map<number, number[]>()
      parts.forEach((x, k) => {
        const list = indexesByBlock.get(x.blockIndex) ?? []
        list.push(k)
        indexesByBlock.set(x.blockIndex, list)
      })
      const briefs = blocks.value.map((b, i) => ({
        text: b.text,
        mediaIndexes: indexesByBlock.get(i) ?? []
      }))
      const messages = buildStoryFromAssetsMessages({
        requirement: requirement.value,
        assets: parts.map((x) => x.frame),
        blocks: briefs
      })
      const total = parts.reduce((n, x) => n + x.frame.frames.length, 0)
      progress.value = `正在让模型看 ${total} 张画面…`
      const raw = await provider.callText(messages, {
        temperature: 0.7,
        max_tokens: 2400,
        label: '按分段素材写故事原文'
      })
      const draft = cleanStoryDraft(raw)
      if (!draft) {
        error.value = '模型没返回内容，把要求写具体一点再试'
        return null
      }
      return draft
    } catch (e) {
      const msg = errText(e)
      // 纯文本模型收到 image_url 时各家报错措辞不同，统一翻成人话
      if (/image|vision|video|multimodal|视觉|图片|unsupported.*content|content.*type/i.test(msg)) {
        error.value =
          `当前模型「${provider.current?.model ?? ''}」可能不支持读图 / 视频帧：${msg}。` +
          '请在模型设置里换成支持视觉输入的模型再试。'
      } else {
        error.value = msg
      }
      return null
    } finally {
      generating.value = false
      progress.value = ''
    }
  }

  return {
    blocks,
    text,
    dirty,
    busy,
    generating,
    progress,
    error,
    chars,
    imageCount,
    videoCount,
    mediaCount,
    referenceCount,
    mediaEpoch,
    otherMedia,
    otherImages,
    otherVideos,
    saveBlocks,
    setText,
    add,
    remove,
    move,
    appendText,
    previewOf,
    videoUrlOf,
    videoUrlOfMedia,
    videoPosterOf,
    videoPosterOfMedia,
    setReferenceVideo,
    setMediaFromFile,
    setImageFromFile,
    setVideoFromFile,
    reuseMedia,
    reuseImage,
    reuseVideo,
    clearMedia,
    clearImage,
    clearVideo,
    blobOf,
    referenceVideoBlobOf,
    mediaFrames,
    /** 兼容早期「只按图」的调用名 */
    imageFrames: mediaFrames,
    generateFromMedia,
    generateFromImages: generateFromMedia,
    limits: {
      maxBlocks: MAX_STORY_BLOCKS,
      maxVideosPerBlock: MAX_VIDEOS_PER_BLOCK,
      maxImageBytes: MAX_IMAGE_BYTES,
      maxVideoBytes: MAX_VIDEO_BYTES
    }
  }
}
