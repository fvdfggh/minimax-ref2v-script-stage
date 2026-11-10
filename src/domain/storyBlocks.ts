import { uid } from '@/core/id'
import type { ID, StoryBlock, StoryBlockMedia } from '@/domain/types'

/**
 * 「故事原文」的多条图文单元 —— 纯函数部分。
 *
 * 为什么同时维护 blocks 和 story：编辑器按段存图文，但拆主体 / 分批拆解 /
 * 组合 / 导出这一整条流水线只认 `project.story` 这一份纯文本。让 blocks 是
 * 唯一编辑源、story 是它的合稿投影，老链路一行都不用动，老项目也不用迁移。
 *
 * 合稿只按段序拼文字：**素材名、段号、标记一律不进正文**。否则模型会把
 * 「附图 1：xxx.png」当成剧情句子，凭空多出一段动作。
 *
 * 每段 = 一段文字 + 一张可选图 + 若干段视频。视频里可以指定一段为
 * 「参考视频」（`referenceVideoFile`）：拆解时这一段的片段会按它的时长守恒
 * 帧数，并把视频按时间片切进各片段的参考素材。早期数据只有 `image` /
 * 单个 `video`，读库时统一折进 `videos`，不需要迁移。
 */

/** 一段最多挂几张图用不上，条数先给个上限，免得一个集塞几百段把界面拖死 */
export const MAX_STORY_BLOCKS = 24

/** 单段最多挂几段视频；切片是要逐段录的，别让一次拆解录到天亮 */
export const MAX_VIDEOS_PER_BLOCK = 6

/** 老项目（没有 storyBlocks）兜底成一条时的稳定 id，避免每次读都换 id */
export const LEGACY_BLOCK_ID = 'story-legacy'

export function newStoryBlock(text = ''): StoryBlock {
  return { id: uid('sb'), text, image: undefined, videos: [] }
}

/** 库里 / 导入包里的素材索引一律过一遍，脏数据直接丢掉而不是让界面崩 */
function cleanMedia(raw: unknown): StoryBlockMedia | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const fileName = typeof o.fileName === 'string' ? o.fileName.trim() : ''
  if (!fileName) return undefined
  const media: StoryBlockMedia = {
    fileName,
    name: typeof o.name === 'string' && o.name.trim() ? o.name : fileName
  }
  if (typeof o.mime === 'string') media.mime = o.mime
  if (typeof o.size === 'number' && Number.isFinite(o.size)) media.size = o.size
  if (typeof o.duration === 'number' && Number.isFinite(o.duration) && o.duration > 0) {
    media.duration = o.duration
  }
  if (o.shared === true) media.shared = true
  return media
}

/**
 * 本段挂的所有视频。
 *
 * `video` 是早期单视频字段，只在读老数据时出现；`videos` 是现在的权威字段。
 * 两者同时存在时合并去重，避免手工改过的 JSON 把同一段视频算两遍。
 */
export function videosOf(block: Pick<StoryBlock, 'video' | 'videos'> | undefined): StoryBlockMedia[] {
  if (!block) return []
  const out: StoryBlockMedia[] = []
  const seen = new Set<string>()
  const push = (raw: unknown) => {
    const m = cleanMedia(raw)
    if (!m || seen.has(m.fileName)) return
    seen.add(m.fileName)
    out.push(m)
  }
  if (Array.isArray(block.videos)) {
    for (const v of block.videos.slice(0, MAX_VIDEOS_PER_BLOCK)) push(v)
  }
  push(block.video)
  return out
}

/** 被用户设为「参考」的那段视频；没设 / 标记失效都返回 undefined */
export function referenceVideoOf(
  block: Pick<StoryBlock, 'video' | 'videos' | 'referenceVideoFile'> | undefined
): StoryBlockMedia | undefined {
  if (!block?.referenceVideoFile) return undefined
  return videosOf(block).find((v) => v.fileName === block.referenceVideoFile)
}

/** 把一段整理成新结构（去掉老的 video 单槽字段，避免新旧两份并存） */
function tidyBlock(raw: Record<string, unknown>, id: ID, text: string): StoryBlock {
  const image = cleanMedia(raw.image)
  const videos = videosOf(raw as unknown as StoryBlock)
  const file = typeof raw.referenceVideoFile === 'string' ? raw.referenceVideoFile : ''
  const referenceVideoFile = file && videos.some((v) => v.fileName === file) ? file : undefined
  return {
    id,
    text,
    ...(image ? { image } : {}),
    videos,
    ...(referenceVideoFile ? { referenceVideoFile } : {})
  }
}

/**
 * 从库里读出来的值一律过一遍：兼容老项目（只有 story / 只有 image / 只有单个
 * video）、手工改过的 JSON、导入包里缺字段的块。永远至少返回一条，编辑器不用
 * 处理「一条都没有」。
 */
export function normalizeStoryBlocks(raw: unknown, story = ''): StoryBlock[] {
  if (Array.isArray(raw) && raw.length) {
    const list = raw.slice(0, MAX_STORY_BLOCKS).map((b, i) => {
      const o = (b && typeof b === 'object' ? b : {}) as Record<string, unknown>
      const id = typeof o.id === 'string' && o.id.trim() ? o.id : `story-block-${i}`
      return tidyBlock(o, id, typeof o.text === 'string' ? o.text : '')
    })
    return list.length ? list : [newStoryBlock(String(story ?? ''))]
  }
  // 老项目：把整篇原文当成第 1 段，用户可以继续「+ 新增一段」往下分
  return [tidyBlock({}, LEGACY_BLOCK_ID, String(story ?? ''))]
}

/** 按段序拼成给模型 / 旧链路看的纯文本 */
export function composeStoryText(blocks: readonly StoryBlock[]): string {
  return blocks
    .map((b) => (b?.text ?? '').trim())
    .filter(Boolean)
    .join('\n\n')
}

export function storyBlockChars(blocks: readonly StoryBlock[]): number {
  return blocks.reduce((n, b) => n + (b?.text ?? '').trim().length, 0)
}

export function storyBlockImageCount(blocks: readonly StoryBlock[]): number {
  return blocks.reduce((n, b) => n + (b?.image ? 1 : 0), 0)
}

export function storyBlockVideoCount(blocks: readonly StoryBlock[]): number {
  return blocks.reduce((n, b) => n + videosOf(b).length, 0)
}

export function storyBlockMediaCount(blocks: readonly StoryBlock[]): number {
  return storyBlockImageCount(blocks) + storyBlockVideoCount(blocks)
}

/** 有多少段设了参考视频（拆解页据此切换「按段拆解」） */
export function storyBlockReferenceCount(blocks: readonly StoryBlock[]): number {
  return blocks.reduce((n, b) => n + (referenceVideoOf(b) ? 1 : 0), 0)
}

/** 所有参考视频的时长之和，用于界面上的目标总时长提示 */
export function storyBlockReferenceSeconds(blocks: readonly StoryBlock[]): number {
  return blocks.reduce((n, b) => n + (referenceVideoOf(b)?.duration ?? 0), 0)
}

/** 在 afterId 之后插入一条；没给就插到最后。满了就返回 null，由界面提示 */
export function insertStoryBlock(
  blocks: readonly StoryBlock[],
  afterId?: ID
): { blocks: StoryBlock[]; id: ID | null } {
  if (blocks.length >= MAX_STORY_BLOCKS) return { blocks: [...blocks], id: null }
  const block = newStoryBlock()
  const i = afterId ? blocks.findIndex((b) => b.id === afterId) : -1
  const at = i < 0 ? blocks.length : i + 1
  const next = [...blocks]
  next.splice(at, 0, block)
  return { blocks: next, id: block.id }
}

/**
 * 删段时保留最少一条：只剩一条就清空它的内容（图、视频、参考标记也一起清），
 * 免得编辑器出现「一条都没有」的空状态。
 */
export function removeStoryBlock(blocks: readonly StoryBlock[], id: ID): StoryBlock[] {
  if (blocks.length <= 1) {
    return [tidyBlock({}, blocks[0]?.id ?? LEGACY_BLOCK_ID, '')]
  }
  return blocks.filter((b) => b.id !== id)
}

/** delta = -1 上移 / +1 下移；越界原样返回 */
export function moveStoryBlock(
  blocks: readonly StoryBlock[],
  id: ID,
  delta: number
): StoryBlock[] {
  const from = blocks.findIndex((b) => b.id === id)
  const to = from + delta
  if (from < 0 || to < 0 || to >= blocks.length) return [...blocks]
  const next = [...blocks]
  const [item] = next.splice(from, 1)
  next.splice(to, 0, item)
  return next
}

export function patchStoryBlock(
  blocks: readonly StoryBlock[],
  id: ID,
  patch: Partial<Pick<StoryBlock, 'text' | 'image' | 'video' | 'videos' | 'referenceVideoFile'>>
): StoryBlock[] {
  return blocks.map((b) => (b.id === id ? { ...b, ...patch } : b))
}

/**
 * 设 / 取消本段的参考视频。再点同一个 = 取消；设新的会自动顶掉旧的。
 * 只认本段确实挂着的视频 fileName，外部传进来的野值直接忽略。
 */
export function setBlockReferenceVideo(
  blocks: readonly StoryBlock[],
  id: ID,
  fileName?: string
): StoryBlock[] {
  return blocks.map((b) => {
    if (b.id !== id) return b
    const clean = tidyBlock(b as unknown as Record<string, unknown>, b.id, b.text)
    const target = fileName && clean.videos?.some((v) => v.fileName === fileName) ? fileName : ''
    const next: StoryBlock = { ...clean }
    if (!target || clean.referenceVideoFile === target) delete next.referenceVideoFile
    else next.referenceVideoFile = target
    return next
  })
}

/** 往本段追加一段视频（同名覆盖，不重复挂）；满了返回原数组 */
export function addBlockVideo(
  blocks: readonly StoryBlock[],
  id: ID,
  media: StoryBlockMedia
): StoryBlock[] {
  return blocks.map((b) => {
    if (b.id !== id) return b
    const clean = tidyBlock(b as unknown as Record<string, unknown>, b.id, b.text)
    const list = [...(clean.videos ?? [])]
    const at = list.findIndex((v) => v.fileName === media.fileName)
    if (at >= 0) {
      // 同名 = 重新上传：原位替换，视频顺序和参考标记都不跟着跳
      list[at] = media
    } else {
      if (list.length >= MAX_VIDEOS_PER_BLOCK) return b
      list.push(media)
    }
    return { ...clean, videos: list }
  })
}

/** 移除本段某段视频；被设成参考的那个被移除时，参考标记一起清掉 */
export function removeBlockVideo(
  blocks: readonly StoryBlock[],
  id: ID,
  fileName: string
): StoryBlock[] {
  return blocks.map((b) => {
    if (b.id !== id) return b
    const clean = tidyBlock(b as unknown as Record<string, unknown>, b.id, b.text)
    const videos = (clean.videos ?? []).filter((v) => v.fileName !== fileName)
    const next: StoryBlock = { ...clean, videos }
    if (clean.referenceVideoFile === fileName) delete next.referenceVideoFile
    return next
  })
}

/** 生成稿回填：只有一条且为空就直接填进去，否则作为新的一段追加 */
export function appendStoryText(
  blocks: readonly StoryBlock[],
  text: string
): { blocks: StoryBlock[]; id: ID | null } {
  const body = String(text ?? '').trim()
  if (!body) return { blocks: [...blocks], id: null }
  if (blocks.length === 1 && !blocks[0].text.trim()) {
    return { blocks: [{ ...blocks[0], text: body }], id: blocks[0].id }
  }
  const r = insertStoryBlock(blocks)
  if (!r.id) return r
  return {
    blocks: r.blocks.map((b) => (b.id === r.id ? { ...b, text: body } : b)),
    id: r.id
  }
}
