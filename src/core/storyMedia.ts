import { uid } from '@/core/id'
import type { StoryAssetKind } from '@/domain/types'

/**
 * 故事素材（图片 / 视频）的浏览器端处理。
 *
 * 设计要点：
 *   - 文件本体走 `backendUploadAsset` 存到后端 assets/，随项目打包；
 *     这里只负责把它变成模型能读的 **data URL 帧**。
 *   - 抽帧一律用本地 File / Blob 的 `blob:` URL，不用后端素材 URL —— 后者
 *     在 dev 环境可能跨源，canvas 一旦被污染就 `toDataURL` 失败。
 *   - 视频模型一般读不了视频流，所以按时间均匀抽关键帧，帧之间保持顺序，
 *     让模型理解「时间推进」而不是「同一画面的重复」。
 *
 * 纯函数（framePlan / fitSize / 校验 / 文件名）单独可测；DOM 那几个只在浏览器里跑。
 */

export const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] as const
export const VIDEO_EXTS = ['mp4', 'webm', 'mov', 'm4v'] as const

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024
export const MAX_VIDEO_BYTES = 300 * 1024 * 1024
export const MAX_ASSET_COUNT = 8
export const VIDEO_FRAME_COUNT = 6
/** 一次请求送进模型的画面总数上限：8 条素材 × 6 帧的 base64 会把请求撑到十几 MB */
export const MAX_TOTAL_FRAMES = 24
export const FRAME_MAX_SIDE = 768
export const FRAME_JPEG_QUALITY = 0.72

/** 从原始文件名里取小写扩展名（不含点） */
export function extOfName(name: string): string {
  const i = String(name ?? '').lastIndexOf('.')
  return i < 0 ? '' : name.slice(i + 1).toLowerCase()
}

/** 扩展名 + mime 都试一遍：拖拽进来的文件有时 mime 是空的 */
export function assetKindOf(file: Pick<File, 'name' | 'type'>): StoryAssetKind | null {
  const ext = extOfName(file.name)
  if ((IMAGE_EXTS as readonly string[]).includes(ext)) return 'image'
  if ((VIDEO_EXTS as readonly string[]).includes(ext)) return 'video'
  const mime = String(file.type ?? '').toLowerCase()
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  return null
}

/** 后端 SAFE_FILE_RE 只认 ASCII，中文原名只能留在界面上 */
export function safeStoryFileName(file: Pick<File, 'name'>): string {
  const ext = extOfName(file.name)
  const safeExt = (IMAGE_EXTS as readonly string[]).includes(ext) ||
    (VIDEO_EXTS as readonly string[]).includes(ext)
    ? ext
    : 'bin'
  return `story_${uid('')}.${safeExt}`
}

/** 返回错误文案；null = 可以传 */
export function validateStoryFile(
  file: Pick<File, 'name' | 'type' | 'size'>,
  existing: number
): string | null {
  if (existing >= MAX_ASSET_COUNT) return `最多挂 ${MAX_ASSET_COUNT} 条素材`
  const kind = assetKindOf(file)
  if (!kind) return `不支持的文件类型：${file.name}（只收图片和 mp4 / webm / mov / m4v 视频）`
  const limit = kind === 'image' ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES
  if (file.size > limit) {
    return `${file.name} 超过 ${Math.round(limit / 1048576)} MB，先压一下再传`
  }
  return null
}

/** 等比缩到最长边不超过 maxSide；宽高为 0 时原样返回，避免 canvas 尺寸非法 */
export function fitSize(w: number, h: number, maxSide: number): [number, number] {
  if (!(w > 0) || !(h > 0)) return [Math.max(1, w || 1), Math.max(1, h || 1)]
  const scale = Math.min(1, maxSide / Math.max(w, h))
  return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))]
}

/**
 * 视频抽帧时间点：首尾各留 5% 余量（片头黑场、片尾 logo 通常没什么信息），
 * 中间均匀取 count 帧。时长非有限值（有些 webm 的 duration 是 Infinity）时
 * 只取第 0 帧，别让 NaN 混进 currentTime。
 */
/**
 * 每条视频该抽几帧：图片各占 1 帧，剩下的额度平均分给视频。
 * 至少保 2 帧（否则模型看不出时间推进），最多仍是默认的 6 帧。
 */
export function videoFrameBudget(videoCount: number, imageCount: number): number {
  if (videoCount <= 0) return VIDEO_FRAME_COUNT
  const left = Math.max(2, MAX_TOTAL_FRAMES - Math.max(0, imageCount))
  return Math.max(2, Math.min(VIDEO_FRAME_COUNT, Math.floor(left / videoCount)))
}

export function framePlan(duration: number, count: number): number[] {
  const n = Math.max(1, Math.min(12, Math.floor(count) || 1))
  if (!Number.isFinite(duration) || duration <= 0.2) return [0]
  const from = duration * 0.05
  const to = duration * 0.95
  const span = to - from
  if (n === 1) return [from + span / 2]
  return Array.from({ length: n }, (_, i) => from + (span * i) / (n - 1))
}

/* --------------------------- 浏览器：抽帧 --------------------------- */

function drawFrame(
  source: CanvasImageSource,
  sw: number,
  sh: number,
  quality = FRAME_JPEG_QUALITY
): string {
  const [w, h] = fitSize(sw, sh, FRAME_MAX_SIDE)
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('浏览器拿不到 canvas 上下文，无法读取素材画面')
  // 透明 PNG 转 JPEG 时默认填黑，先铺白底，免得模型把人物看成剪影
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, w, h)
  ctx.drawImage(source, 0, 0, w, h)
  return canvas.toDataURL('image/jpeg', quality)
}

function loadImage(blob: Blob): Promise<{ img: CanvasImageSource; w: number; h: number; release: () => void }> {
  const url = URL.createObjectURL(blob)
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(blob)
      .then((bmp) => ({
        img: bmp,
        w: bmp.width,
        h: bmp.height,
        release: () => {
          bmp.close()
          URL.revokeObjectURL(url)
        }
      }))
      .catch(() => loadImageElement(url))
  }
  return loadImageElement(url)
}

function loadImageElement(
  url: string
): Promise<{ img: CanvasImageSource; w: number; h: number; release: () => void }> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () =>
      resolve({
        img,
        w: img.naturalWidth,
        h: img.naturalHeight,
        release: () => URL.revokeObjectURL(url)
      })
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('图片解不开，换个 png / jpg 试试'))
    }
    img.src = url
  })
}

/** 图片 → 一张缩好的 data URL */
export async function imageToFrame(blob: Blob): Promise<string> {
  const { img, w, h, release } = await loadImage(blob)
  try {
    return drawFrame(img, w, h)
  } finally {
    release()
  }
}

function waitMetadata(video: HTMLVideoElement): Promise<void> {
  return new Promise((resolve, reject) => {
    // 有些 webm 的 duration 是 Infinity，但 metadata 已经齐了 —— 别为了等一个
    // 永远等不到的「有限时长」干耗 15 秒；framePlan 会自己处理非有限值。
    if (video.readyState >= 1 && video.videoWidth > 0) return resolve()
    const timer = window.setTimeout(() => {
      cleanup()
      reject(new Error('读取视频超时，可能这个编码浏览器不支持，转成 mp4(H.264) 再试'))
    }, 15000)
    const ok = () => {
      cleanup()
      resolve()
    }
    const bad = () => {
      cleanup()
      reject(new Error('视频解不开码（常见于 mov / mkv 的特殊编码），转成 mp4(H.264) 再试'))
    }
    function cleanup() {
      window.clearTimeout(timer)
      video.removeEventListener('loadedmetadata', ok)
      video.removeEventListener('error', bad)
    }
    video.addEventListener('loadedmetadata', ok, { once: true })
    video.addEventListener('error', bad, { once: true })
  })
}

function seekTo(video: HTMLVideoElement, t: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (Math.abs(video.currentTime - t) < 0.002) return resolve()
    const timer = window.setTimeout(() => {
      cleanup()
      reject(new Error('视频抽帧卡住了，换短一点的视频或转成 mp4(H.264) 再试'))
    }, 10000)
    const ok = () => {
      cleanup()
      resolve()
    }
    function cleanup() {
      window.clearTimeout(timer)
      video.removeEventListener('seeked', ok)
    }
    video.addEventListener('seeked', ok, { once: true })
    try {
      video.currentTime = t
    } catch {
      cleanup()
      reject(new Error('视频不能跳帧，可能这个编码浏览器不支持'))
    }
  })
}

/** 视频 → 按时间顺序的 data URL 帧 + 抽帧时间点 */
export async function videoToFrames(
  blob: Blob,
  count = VIDEO_FRAME_COUNT
): Promise<{ frames: string[]; duration: number; times: number[] }> {
  const url = URL.createObjectURL(blob)
  const video = document.createElement('video')
  video.muted = true
  video.preload = 'auto'
  video.playsInline = true
  video.src = url
  try {
    await waitMetadata(video)
    const duration = Number.isFinite(video.duration) ? video.duration : 0
    const times = framePlan(duration, count)
    const frames: string[] = []
    for (const t of times) {
      await seekTo(video, t)
      frames.push(drawFrame(video, video.videoWidth, video.videoHeight))
    }
    return { frames, duration, times }
  } finally {
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(url)
  }
}
