import { uid } from '@/core/id'
import type { ClipRange } from '@/domain/referenceTiming'

/**
 * 浏览器端「参考视频按时间片切分」。
 *
 * 为什么不走后端 ffmpeg：本机没有可用的 ffmpeg，后端也没有切片接口；故事原文
 * 的视频本来就在前端以 Blob / 后端 assets 的形式存在，直接用
 * `<video> → canvas.captureStream → MediaRecorder` 重编码成一段段短视频，
 * 不用改后端、不用重启服务。
 *
 * 代价（界面上已写明）：录制是**实时**的，耗时约等于视频总时长；重编码有损；
 * mov / m4v 里浏览器解不开的编码会失败，建议用 mp4(H.264)。
 * 优先尝试 mp4 容器（新版 Chromium 支持 AVC 录制），不行再退 webm。
 */

export const REFCLIP_MAX_SIDE = 512
export const REFCLIP_FPS = 24
export const REFCLIP_BITRATE = 2_400_000

export interface RecorderFormat {
  mime: string
  ext: 'mp4' | 'webm'
}

const CANDIDATES: Array<[string, 'mp4' | 'webm']> = [
  ['video/mp4;codecs=avc1.42E01E', 'mp4'],
  ['video/mp4', 'mp4'],
  ['video/webm;codecs=vp9', 'webm'],
  ['video/webm;codecs=vp8', 'webm'],
  ['video/webm', 'webm']
]

/** 纯函数，便于单测：按优先级挑一个浏览器真能录的格式 */
export function pickRecorderMime(
  isSupported: (mime: string) => boolean = (m) =>
    typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)
): RecorderFormat | null {
  for (const [mime, ext] of CANDIDATES) {
    if (isSupported(mime)) return { mime, ext }
  }
  return null
}

export function refClipFileName(ext: string, index: number): string {
  return `refclip_${index + 1}_${uid('')}.${ext}`
}

export interface RecordedClip {
  blob: Blob
  ext: 'mp4' | 'webm'
  /** 实际录制的时间片（可能被视频时长夹过） */
  startSec: number
  endSec: number
}

export interface RefClipOptions {
  fps?: number
  maxSide?: number
  /** 0~1，当前是第几片由 index / total 一起给 */
  onProgress?: (done: number, total: number) => void
}

function waitEvent(el: HTMLVideoElement, name: string, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      el.removeEventListener(name, done)
      reject(new Error(`等待视频 ${name} 超时（${ms}ms）`))
    }, ms)
    const done = () => {
      clearTimeout(timer)
      el.removeEventListener(name, done)
      resolve()
    }
    el.addEventListener(name, done, { once: true })
  })
}

async function seekTo(video: HTMLVideoElement, sec: number): Promise<void> {
  if (Math.abs(video.currentTime - sec) < 0.02 && video.readyState >= 2) return
  const p = waitEvent(video, 'seeked', 10_000)
  video.currentTime = sec
  await p
}

/** 等比缩到最长边不超过 maxSide，并把宽高取偶数（部分编码器要求） */
export function clipCanvasSize(
  w: number,
  h: number,
  maxSide = REFCLIP_MAX_SIDE
): [number, number] {
  const scale = Math.min(1, maxSide / Math.max(1, w, h))
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2)
  return [even(Math.max(2, w * scale)), even(Math.max(2, h * scale))]
}

/**
 * 一次打开视频，按连续时间片逐段录制。
 * 复用同一个 <video> / canvas / stream，避免每片都重新解码一遍整段素材。
 */
export async function recordVideoClips(
  source: Blob,
  ranges: readonly ClipRange[],
  options: RefClipOptions = {}
): Promise<RecordedClip[]> {
  if (!ranges.length) return []
  if (typeof MediaRecorder === 'undefined' || typeof document === 'undefined') {
    throw new Error('当前浏览器不支持 MediaRecorder，没法切分参考视频')
  }
  const format = pickRecorderMime()
  if (!format) throw new Error('当前浏览器没有可用的视频录制格式（建议换 Chrome / Edge）')

  const fps = options.fps ?? REFCLIP_FPS
  const maxSide = options.maxSide ?? REFCLIP_MAX_SIDE
  const url = URL.createObjectURL(source)
  const video = document.createElement('video')
  video.src = url
  video.muted = true
  video.playsInline = true
  video.preload = 'auto'
  video.setAttribute('playsinline', '')
  video.style.cssText =
    'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none'
  document.body.appendChild(video)

  let stream: MediaStream | null = null
  const out: RecordedClip[] = []
  try {
    if (video.readyState < 1) await waitEvent(video, 'loadedmetadata', 20_000)
    const sourceDuration =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity
    const [cw, ch] = clipCanvasSize(video.videoWidth || 512, video.videoHeight || 288, maxSide)
    const canvas = document.createElement('canvas')
    canvas.width = cw
    canvas.height = ch
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('拿不到 canvas 2d 上下文')
    stream = canvas.captureStream(fps)

    for (let i = 0; i < ranges.length; i++) {
      const raw = ranges[i]
      const startSec = Math.max(0, Math.min(raw.startSec, Number.isFinite(sourceDuration) ? sourceDuration : raw.startSec))
      const endSec = Math.max(
        startSec + 0.04,
        Math.min(raw.endSec, Number.isFinite(sourceDuration) ? sourceDuration : raw.endSec)
      )
      await seekTo(video, startSec)
      ctx.drawImage(video, 0, 0, cw, ch)

      const chunks: BlobPart[] = []
      const recorder = new MediaRecorder(stream, {
        mimeType: format.mime,
        videoBitsPerSecond: REFCLIP_BITRATE
      })
      const stopped = new Promise<Blob>((resolve, reject) => {
        recorder.ondataavailable = (e) => {
          if (e.data && e.data.size) chunks.push(e.data)
        }
        recorder.onstop = () => resolve(new Blob(chunks, { type: format.mime }))
        recorder.onerror = () => reject(new Error('录制参考视频切片时出错'))
      })
      recorder.start(100)

      let raf = 0
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        cancelAnimationFrame(raf)
        video.pause()
        if (recorder.state !== 'inactive') recorder.stop()
      }
      const watchdog = setTimeout(finish, (endSec - startSec) * 4000 + 15_000)
      const tick = () => {
        if (finished) return
        if (!video.ended && video.currentTime < endSec - 0.005) {
          ctx.drawImage(video, 0, 0, cw, ch)
          raf = requestAnimationFrame(tick)
        } else {
          finish()
        }
      }
      try {
        await video.play()
        raf = requestAnimationFrame(tick)
        const blob = await stopped
        if (!blob.size) throw new Error(`第 ${i + 1} 片没录到画面（视频编码可能不被浏览器支持）`)
        out.push({ blob, ext: format.ext, startSec, endSec })
      } finally {
        clearTimeout(watchdog)
        finish()
      }
      options.onProgress?.(i + 1, ranges.length)
    }
    return out
  } finally {
    stream?.getTracks().forEach((t) => t.stop())
    video.pause()
    video.removeAttribute('src')
    video.load()
    video.remove()
    URL.revokeObjectURL(url)
  }
}

/** 单片便捷封装 */
export async function recordVideoClip(
  source: Blob,
  startSec: number,
  endSec: number,
  options: RefClipOptions = {}
): Promise<RecordedClip> {
  const list = await recordVideoClips(source, [{ startSec, endSec }], options)
  const first = list[0]
  if (!first) throw new Error('没录到视频切片')
  return first
}

/* ------------------------------------------------------------------ *
 * 合并：把切碎的参考视频按段内镜头顺序重新拼成一条连续的视频
 * ------------------------------------------------------------------ */

export interface ConcatenatedClip {
  blob: Blob
  ext: 'mp4' | 'webm'
  /** 实际录制经过的秒数（≈ 各切片时长之和） */
  durationSec: number
}

export function refMergeFileName(ext: string, scope: 'segment' | 'full', index = 0): string {
  const tag = scope === 'full' ? 'full' : `seg${String(index + 1).padStart(2, '0')}`
  return `refmerge_${tag}_${uid('')}.${ext}`
}

/**
 * 播放一个视频源，把每一帧画进共用的 canvas，直到这一片放完。
 *
 * 不在这里停 recorder：切换视频源时 canvas 保留上一片的最后一帧，
 * stream 全程连续，录出来的就是一条首尾相接的视频，而不是几段拼接的容器。
 */
function drawWhilePlaying(
  video: HTMLVideoElement,
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  durationSec: number,
  timeoutMs: number
): Promise<number> {
  const t0 = performance.now()
  return new Promise<number>((resolve, reject) => {
    let raf = 0
    let done = false
    const finish = () => {
      if (done) return
      done = true
      cancelAnimationFrame(raf)
      video.removeEventListener('ended', finish)
      video.pause()
      resolve((performance.now() - t0) / 1000)
    }
    const timer = setTimeout(finish, timeoutMs)
    const tick = () => {
      if (done) return
      try {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      } catch {
        clearTimeout(timer)
        finish()
        return
      }
      if (video.ended || (durationSec > 0 && video.currentTime >= durationSec - 0.02)) {
        clearTimeout(timer)
        finish()
      } else {
        raf = requestAnimationFrame(tick)
      }
    }
    video.addEventListener('ended', finish, { once: true })
    video
      .play()
      .then(() => {
        raf = requestAnimationFrame(tick)
      })
      .catch((e) => {
        clearTimeout(timer)
        done = true
        cancelAnimationFrame(raf)
        video.removeEventListener('ended', finish)
        reject(new Error(`播放参考视频切片失败：${(e as Error).message}`))
      })
  })
}

/**
 * 多个切片 → 一条连续视频。
 *
 * 与 `recordVideoClips` 相反：那边是「一条源视频切成多片」，这边是「多片拼回一条」。
 * 全程只用一个 canvas / captureStream / MediaRecorder，所以不会出现
 * 「每条切片各自一个 moov / 时间戳从 0 重新开始」那种拼不进容器的结果。
 *
 * 代价同样是实时录制（耗时 ≈ 所有切片时长之和）且重编码有损；这是浏览器端
 * 没有 ffmpeg 时唯一稳的路子。尺寸按第一片锁定，后面的片等比缩放贴进来，
 * 避免中途改 canvas 尺寸让录制轨道失配。
 */
export async function concatVideoClips(
  sources: readonly Blob[],
  options: RefClipOptions = {}
): Promise<ConcatenatedClip> {
  if (!sources.length) throw new Error('没有可合并的参考视频切片')
  if (typeof MediaRecorder === 'undefined' || typeof document === 'undefined') {
    throw new Error('当前浏览器不支持 MediaRecorder，没法合并参考视频')
  }
  const format = pickRecorderMime()
  if (!format) throw new Error('当前浏览器没有可用的视频录制格式（建议换 Chrome / Edge）')

  const fps = options.fps ?? REFCLIP_FPS
  const maxSide = options.maxSide ?? REFCLIP_MAX_SIDE
  const urls = sources.map((s) => URL.createObjectURL(s))
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.preload = 'auto'
  video.setAttribute('playsinline', '')
  video.style.cssText =
    'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none'
  document.body.appendChild(video)

  let stream: MediaStream | null = null
  let recorder: MediaRecorder | null = null
  let stopped: Promise<Blob> | null = null
  try {
    // 先用第一片定尺寸：录到一半改 canvas 宽高会让 MediaRecorder 轨道失配
    video.src = urls[0]
    if (video.readyState < 1) await waitEvent(video, 'loadedmetadata', 20_000)
    const [cw, ch] = clipCanvasSize(video.videoWidth || 512, video.videoHeight || 288, maxSide)
    const canvas = document.createElement('canvas')
    canvas.width = cw
    canvas.height = ch
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('拿不到 canvas 2d 上下文')

    stream = canvas.captureStream(fps)
    const chunks: BlobPart[] = []
    recorder = new MediaRecorder(stream, {
      mimeType: format.mime,
      videoBitsPerSecond: REFCLIP_BITRATE
    })
    stopped = new Promise<Blob>((resolve, reject) => {
      recorder!.ondataavailable = (e) => {
        if (e.data && e.data.size) chunks.push(e.data)
      }
      recorder!.onstop = () => resolve(new Blob(chunks, { type: format.mime }))
      recorder!.onerror = () => reject(new Error('合并参考视频时录制出错'))
    })
    recorder.start(100)

    let total = 0
    for (let i = 0; i < sources.length; i++) {
      if (i > 0) {
        video.src = urls[i]
        if (video.readyState < 1) await waitEvent(video, 'loadedmetadata', 20_000)
      }
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
      ctx.drawImage(video, 0, 0, cw, ch)
      // MediaRecorder 产出的 webm 常常没有 duration：靠 ended 事件收尾，
      // 超时只是兜底，别让一片解不开码就把整条录制卡死。
      const timeoutMs = (dur > 0 ? dur * 4000 : 20_000) + 15_000
      total += await drawWhilePlaying(video, ctx, canvas, dur, timeoutMs)
      options.onProgress?.(i + 1, sources.length)
    }

    if (recorder.state !== 'inactive') recorder.stop()
    const blob = await stopped
    if (!blob.size) throw new Error('合并参考视频没录到画面（切片编码可能不被浏览器支持）')
    return { blob, ext: format.ext, durationSec: total }
  } finally {
    if (recorder && recorder.state !== 'inactive') recorder.stop()
    stream?.getTracks().forEach((t) => t.stop())
    video.pause()
    video.removeAttribute('src')
    video.load()
    video.remove()
    urls.forEach((u) => URL.revokeObjectURL(u))
  }
}
