/**
 * 运行状态的「一句话口径」。
 *
 * 为什么单独抽出来：同一份 `run.jobs` 现在有四个地方在显示 ——
 *   运行页的任务卡片（RunJobsPanel）
 *   全局浮窗（RunStatusDock，所有页面右下角）
 *   剧本台首页的状态卡（LibraryView）
 *   浏览器标题（浮窗顺手改的）
 *
 * 各写一套 `value / max` 的结果就是「浮窗说 42%、运行页说 40%」，
 * 用户只会觉得哪边坏了。所以数值换算、阶段文案、耗时格式只留这一份。
 *
 * 这里刻意不 import store：入参是结构化的最小字段集，
 * 单测直接拿字面量对象就能测，不需要起 pinia。
 */

/** 任务状态。和 stores/run.ts 的 JobStatus 一一对应，但不耦合 */
export type RunStatus =
  | 'submitting'
  | 'queued'
  | 'running'
  | 'done'
  | 'error'
  | 'interrupted'

/** 浮窗那一小块要显示的东西。阶段字段都可缺省：老任务只报 value/max 也照显示 */
export interface RunJobLike {
  status: string
  progress: {
    value: number
    max: number
    /** h3svc 的阶段键（loading / first_pass / second_pass / decode / join / done） */
    stage?: string
    /** 当前阶段内的百分比；总进度 `value` 是各阶段按权重分摊后的值 */
    stagePercent?: number
    segment: number
    segmentTotal: number
    /** 已完成几段 */
    segmentsDone?: number
    /**
     * 眼下真正占着卡在采样的段号（1 起）。多卡波前时是三段同时在跑，
     * 这时候 `segment` 会被后端置 0，并行宽度只在这个集合里。
     */
    activeSegments?: number[]
    /** 当前段采样到第几步 / 共几步 */
    step?: number
    stepTotal?: number
    phaseLabel: string
    framesLabel: string
    remainingSegments: number
    /** 阶段自带的一句话 */
    message?: string
    updatedAt: number
  }
  submittedAt: number
  startedAt: number | null
  endedAt: number | null
  error?: string
}

export const STATUS_TEXT: Record<
  string,
  { text: string; tone: 'info' | 'ok' | 'warn' | 'err' | 'idle' }
> = {
  submitting: { text: '提交中', tone: 'info' },
  queued: { text: '排队', tone: 'info' },
  running: { text: '运行中', tone: 'info' },
  done: { text: '完成', tone: 'ok' },
  error: { text: '出错', tone: 'err' },
  interrupted: { text: '已中断', tone: 'warn' }
}

/** 还在跑（含排队与提交中）：浮窗只在有这种任务时露头 */
export function isActiveStatus(status: string): boolean {
  return status === 'running' || status === 'queued' || status === 'submitting'
}

export function statusOf(job: { status: string }): { text: string; tone: string } {
  return STATUS_TEXT[job.status] ?? { text: job.status, tone: 'idle' }
}

/**
 * 进度百分比。
 *
 * 没有 max 时返回 0 而不是 NaN —— 排队阶段 ComfyUI 还没报过进度，
 * 这时候该显示"排队"，不该显示一个 0/0 算出来的 NaN%。
 */
export function percentOf(job: Pick<RunJobLike, 'progress'>): number {
  const { value, max } = job.progress
  if (!max || max <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((value / max) * 100)))
}

/** 眼下在采样的段号（1 起，已去重排序）。空 = 没有段占着卡 */
export function activeSegmentsOf(p: { activeSegments?: number[] }): number[] {
  const raw = p.activeSegments
  if (!Array.isArray(raw)) return []
  return Array.from(new Set(raw.filter((v) => Number.isFinite(v) && v > 0))).sort((a, b) => a - b)
}

/**
 * 阶段一句话：`第 3/12 段` 优先于 phaseLabel，再退到排队文案。
 *
 * 顺序不能反：phaseLabel 是节点自报的（"KSampler"），段号才是用户能对上
 * 时间线的东西；已经在跑第几段却显示一个节点名，等于没说。
 *
 * 多卡波前时三段同时采样，写「第 3/12 段」是假话 —— 这时候报 `3 段并行`，
 * 具体是哪三段交给 countsText，别在这里挑一个段号冒充「当前段」。
 */
export function phaseText(job: Pick<RunJobLike, 'status' | 'progress'>): string {
  const p = job.progress
  const active = activeSegmentsOf(p)
  if (active.length > 1) return `${active.length} 段并行`
  if (p.segment) {
    return `第 ${p.segment}/${p.segmentTotal || '?'} 段`
  }
  if (p.phaseLabel) return p.phaseLabel
  if (job.status === 'submitting') return '正在提交'
  if (job.status === 'queued') return '排队中'
  if (job.status === 'running') return '已开始，等第一条进度'
  return ''
}

/** `第 3/12 段 · 24 帧`（帧数有才拼） */
export function detailText(job: RunJobLike): string {
  const stage = stageText(job)
  const counts = countsText(job)
  const frames = job.progress.framesLabel
  const parts: string[] = []
  if (stage) {
    parts.push(stage)
  } else {
    // 没有阶段名的老任务才退回旧口径；有段号时 countsText 已经说了，别重复
    const head = phaseText(job)
    if (head && !counts.startsWith(head)) parts.push(head)
  }
  if (counts) parts.push(counts)
  if (frames) parts.push(frames)
  return parts.join(' · ')
}

/**
 * 当前阶段：`二采采样 · 本阶段 62%`。
 *
 * 总进度是按阶段权重分摊的（一采占大头、解码占小头），所以数字会长时间
 * 爬得很慢。只报总百分比的话，用户看到 40% 卡住不动会以为服务死了；
 * 把阶段内百分比一起给，才知道"这一段本来就在动"。
 */
export function stageText(job: Pick<RunJobLike, 'progress'>): string {
  const p = job.progress
  const label = p.phaseLabel || p.stage || ''
  if (!label) return ''
  const sp = p.stagePercent ?? 0
  if (sp > 0 && sp < 100) return `${label} · 本阶段 ${Math.round(sp)}%`
  return label
}

/**
 * 个数一句话：`第 2/4 段 · 已完成 1 段 · 采样 12/30 步 · 还剩 2 段`。
 *
 * 段/步是用户能对上时间线的唯一坐标，比任何节点名都有用；只拼有的项。
 * 多卡波前时改成 `3 段并行（第 1/3/5 段）`：三个段同时在采样，
 * 只报一个「第几段」等于把另外两段藏了。
 */
export function countsText(job: Pick<RunJobLike, 'progress'>): string {
  const p = job.progress
  const parts: string[] = []
  const active = activeSegmentsOf(p)
  if (active.length > 1) {
    parts.push(`${active.length} 段并行（第 ${active.join('/')} 段）`)
  } else if (p.segment) {
    parts.push(`第 ${p.segment}/${p.segmentTotal || '?'} 段`)
  }
  if (p.segmentsDone) parts.push(`已完成 ${p.segmentsDone} 段`)
  if (p.step) parts.push(`采样 ${p.step}/${p.stepTotal || '?'} 步`)
  if (p.remainingSegments) parts.push(`还剩 ${p.remainingSegments} 段`)
  return parts.join(' · ')
}

/** `2m31s` / `31s`。与运行页任务卡保持一致，别一页一个格式 */
export function durationLabel(
  job: Pick<RunJobLike, 'startedAt' | 'endedAt'>,
  nowMs: number = Date.now()
): string {
  if (!job.startedAt) return '—'
  const end = job.endedAt ?? nowMs
  const s = Math.max(0, Math.round((end - job.startedAt) / 1000))
  const m = Math.floor(s / 60)
  const h = Math.floor(m / 60)
  if (h) return `${h}h${String(m % 60).padStart(2, '0')}m`
  return m ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${s}s`
}

/** 进度事件最后一次到达到现在多久：判断"卡住"还是"只是没上报" */
export function sinceLabel(ts: number, nowMs: number = Date.now()): string {
  if (!ts) return '还没收到进度'
  const s = Math.max(0, Math.round((nowMs - ts) / 1000))
  if (s < 60) return `${s}s 前`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m${String(s % 60).padStart(2, '0')}s 前` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m 前`
}

export interface Aggregate {
  /** 在跑（含排队）的任务数 */
  count: number
  /** 加权百分比：Σvalue / Σmax。全都没上报时 known=false */
  percent: number
  known: boolean
  /** 有没有任务正在真的跑（而不只是排队） */
  running: boolean
}

/**
 * 多条任务的合进度。
 *
 * 用 Σvalue/Σmax 而不是"各任务百分比取平均"：两个任务一个 99%、一个 1% 时，
 * 平均值 50% 看起来像"跑了一半"，实际还剩整个第二条。加权才对得上总工作量。
 */
export function aggregate(jobs: RunJobLike[]): Aggregate {
  const act = jobs.filter((j) => isActiveStatus(j.status))
  let value = 0
  let max = 0
  for (const j of act) {
    value += Math.max(0, j.progress.value)
    max += Math.max(0, j.progress.max)
  }
  return {
    count: act.length,
    percent: max > 0 ? Math.max(0, Math.min(100, Math.round((value / max) * 100))) : 0,
    known: max > 0,
    running: act.some((j) => j.status === 'running')
  }
}

/**
 * 最近结束的任务（浮窗用来报一声"刚跑完"）。
 *
 * 只认 done / error / interrupted 且 endedAt 在窗口内。为什么要窗口：
 * 浮窗是常驻的，把三天前的完成挂在角上，等于永远消不掉的一条通知。
 */
export function recentFinish<T extends Pick<RunJobLike, 'status' | 'endedAt'>>(
  jobs: T[],
  nowMs: number = Date.now(),
  windowMs = 120_000
): T | null {
  let best: T | null = null
  for (const j of jobs) {
    if (isActiveStatus(j.status)) continue
    if (!j.endedAt) continue
    if (nowMs - j.endedAt > windowMs) continue
    if (!best || (best.endedAt ?? 0) < j.endedAt) best = j
  }
  return best
}
