/**
 * 聚合模型队列的读数口径（纯函数，便于单测）。
 *
 * 为什么和 `domain/runStatus.ts` 分开：那是视频运行任务（后端直连 ComfyUI、
 * 有百分比、有 client_id），这是一次性的模型调用（装模型 → 采样 → 落盘，
 * **没有可信的百分比** —— 服务只会告诉你"正在采样"，不会告诉你采到第几步）。
 * 把两套混在一个文件里，迟早有人给队列也加一根进度条。
 *
 * 这一页只读后端给的那些字段，不在前端重算状态：`queuePosition`、`phaseLabel`
 * 都是队列线程自己写的，前端算出来的"第几位"会和后端对不上。
 */
import { needsApply } from './hubJob'
import type { HubJob, HubJobKind, HubJobStatus } from './hubJob'

export type HubTone = 'muted' | 'info' | 'ok' | 'warn' | 'err'

export const HUB_KIND_LABEL: Record<HubJobKind, string> = {
  image: '一张图',
  'image-batch': '一批图',
  audio: '语音',
  text: '文本',
  voice: '配音',
  'voice-design': '音色候选',
  'voice-fix': '固化音色'
}

const STATUS_TEXT: Record<HubJobStatus, string> = {
  queued: '排队中',
  running: '正在跑',
  done: '完成',
  error: '失败',
  cancelled: '已取消'
}

const STATUS_TONE: Record<HubJobStatus, HubTone> = {
  queued: 'muted',
  running: 'info',
  done: 'ok',
  error: 'err',
  cancelled: 'warn'
}

export function hubStatusOf(job: HubJob): { text: string; tone: HubTone } {
  return { text: STATUS_TEXT[job.status] ?? job.status, tone: STATUS_TONE[job.status] ?? 'muted' }
}

export function hubIsActive(job: HubJob): boolean {
  return job.status === 'queued' || job.status === 'running'
}

function sec(n: number): string {
  return n < 60 ? `${n}s` : `${Math.floor(n / 60)} 分 ${n % 60} 秒`
}

/**
 * 这一条跑了 / 等了多久。
 *
 * 时间戳后端统一给**毫秒**（`hubwatch.now_ms()`），这里别再除一次 1000。
 *
 * 排队时间要算进去：单卡队列里"排 8 分钟 + 跑 30 秒"是常态，
 * 只显示 `ms`（真正请求的那一段）会让人以为后端偷懒。
 */
export function hubDurationLabel(job: HubJob, now: number): string {
  if (job.status === 'queued') return `排队 ${sec(Math.max(0, Math.round((now - job.submittedAt) / 1000)))}`
  const from = job.startedAt ?? job.submittedAt
  const end = job.endedAt ?? now
  return sec(Math.max(0, Math.round((end - from) / 1000)))
}

/** 产物那一栏的一句话：图看张数，文本看有没有拿到正文，音色看那份元数据 */
export function hubProductLabel(job: HubJob): string {
  if (job.kind === 'text') return job.text ? '已拿到正文' : '没有正文'
  if (job.kind === 'voice') return job.outputs?.length ? '一段配音' : '没有音频'
  if (job.kind === 'voice-design') return job.result ? '一条候选' : '没有候选'
  if (job.kind === 'voice-fix') {
    const id = (job.result as { id?: string } | null | undefined)?.id
    return id ? `音色包 ${id}` : '没有固定成'
  }
  const n = job.outputs?.length ?? 0
  if (!n) return '没有产物'
  return job.kind === 'image' || job.kind === 'image-batch' ? `${n} 张图` : `${n} 个文件`
}

/**
 * 在跑的这条现在在做什么。
 *
 * 后端只在**阶段真的变了**才写 `updatedAt`，下单那一刻的占位话术是
 * 「排队中」+ `updatedAt: 0`。所以状态已经翻成 running、话术还停在「排队中」
 * 时不能照抄 —— 那会让人以为还在排，而卡其实已经被这一条占了。
 */
export function runningPhaseLabel(job: HubJob): string {
  const p = job.progress
  if (p?.phaseLabel && p.updatedAt) return p.phaseLabel
  return '正在生成'
}

/**
 * 第二行那句最要紧的话。
 *
 * 「跑完了但没进素材库」是这一页唯一必须自己扛住的坑：字节已经在地盘上了，
 * 但素材列表里没有 —— 不写出来，用户只会说"图生成了却没看见"，
 * 而这一条其实点「重新入库」就能救回来。
 */
export function hubDetailOf(job: HubJob, applyError = ''): string {
  if (job.status === 'queued') return `排队中 · 第 ${job.queuePosition || 1} 位`
  if (job.status === 'running') return runningPhaseLabel(job)
  if (job.error) return job.error
  if (applyError) return applyError
  // 候选不写回主体（得人听完才决定固化哪一个），所以这句不能是"还没登记进素材库"
  if (job.kind === 'voice-design' && job.status === 'done') return '候选好了，去主体抽屉里试听'
  // 空 bind（后端默认 {}）不是「还没登记」：这类任务本来就不由队列写回。
  // 用统一判定，别让详情页标黄、任务行却不给「重新入库」按钮。
  if (needsApply(job)) return '跑完了，还没登记进素材库'
  if (job.status === 'cancelled') return '已取消，这一跑的产物没有入库'
  return hubProductLabel(job)
}

export function hubDetailTone(job: HubJob, applyError = ''): HubTone {
  if (job.status === 'error') return 'err'
  if (applyError) return 'warn'
  if (job.status === 'cancelled') return 'warn'
  if (needsApply(job)) return 'warn'
  return hubStatusOf(job).tone
}

/** 这条要不要出现在「还在排/还在跑」那一栏里 */
export function hubIsFinished(job: HubJob): boolean {
  return !hubIsActive(job)
}
