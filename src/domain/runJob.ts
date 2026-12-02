/**
 * 运行任务的数据形状。
 *
 * 单拎出来是因为这套字段现在有**三个**地方要用：
 *   `stores/run.ts` 展示它、`core/backend.ts` 收发它、后端 `server/runwatch.py` 生成它。
 * 类型留在 store 里的话，backend.ts 想标注返回类型就得反向 import store
 * （store 又正在 import backend）—— 循环依赖。放这里两边都能引。
 *
 * 字段名保持 camelCase 与后端 JSON 一致：那是 `runwatch.py` 里 `_new_job` 写的键，
 * 改一边就等于把另一边的读取打成 undefined（静默显示 0%）。
 */

export type JobStatus =
  | 'submitting'
  | 'queued'
  | 'running'
  | 'done'
  | 'error'
  | 'interrupted'
  /** 模板测试的待提交草稿：只放提示词，不参与提交 / 轮询 */
  | 'draft'

export interface RunProgress {
  value: number
  max: number
  /** h3svc 报的阶段键（loading / first_pass / second_pass / decode / join / done） */
  stage: string
  /** 当前阶段内的百分比（0–100）；总进度是各阶段分摊后的 value */
  stagePercent: number
  /** 第几段 / 共几段 */
  segment: number
  segmentTotal: number
  /** 已完成几段 */
  segmentsDone: number
  /** 还剩几段 */
  remainingSegments: number
  /**
   * 眼下真正占着卡在采样的段号（1 起）。
   *
   * 多卡波前时三段同时在采样，`segment` 这个单值说不清，后端会把它置 0，
   * 并行宽度只能靠这个集合表达。
   */
  activeSegments: number[]
  /** 当前段采样：第几步 / 共几步 */
  step: number
  stepTotal: number
  /** 时间线里的段 id（seg03） */
  timelineSegment: string
  phase: string
  phaseLabel: string
  framesLabel: string
  /** 阶段自己带的一句话（缺省为空） */
  message: string
  /** 最后一次收到进度事件的时间。用来判断"是卡住了还是只是没上报" */
  updatedAt: number
}

export interface LogLine {
  t: number
  level: 'info' | 'warn' | 'error'
  text: string
}

export interface RunOutput {
  kind: 'image' | 'video' | 'audio'
  filename: string
  subfolder: string
  type: string
  url: string
  /** h3svc 侧的相对取片路径（后端转发用） */
  h3_path?: string
  bytes?: number
  /** 这一份成片覆盖哪些段（0 起）。空 = 整条时间线 */
  segments?: number[]
  /** 原生任务没有节点号；老产物（ComfyUI 时期）才有 */
  nodeId?: string
}

export interface RunJob {
  id: string
  promptId: string
  episodeId: string
  episodeName: string
  templateName: string
  configName: string
  baseUrl: string
  workflowName: string
  status: JobStatus
  submittedAt: number
  startedAt: number | null
  endedAt: number | null
  progress: RunProgress
  logs: LogLine[]
  outputs: RunOutput[]
  error: string
  /** 提交时套用的参数命中情况，事后排查"为什么没生效"要看它 */
  applied: number
  skipped: string[]
  /**
   * 提交时导演节点的图内 id。
   * 导演的进度事件不带 prompt_id，只有 node_id，后端靠它才能把进度归到任务上。
   */
  directorNodeId: string
  /** 这次只跑了哪几段（空 = 全跑） */
  onlySegments?: number[]
  /** 时间线里一共几段（部分运行时显示 "2/4 段" 用） */
  segmentTotal?: number
  /**
   * 时间线内容指纹（后端 `h3svc.timeline_hash`）。
   * 产物台账按它认「同一版时间线」；老任务没有这个字段，按集 + 段数兜底。
   */
  timelineHash?: string
  /** 这一跑实际走的二采档（由翻译后的请求体反推，比配置开关可信） */
  secondStage?: 'off' | 'pair' | 'direct'
  /** 后端最后一次收到这条任务相关消息的时间 */
  lastEventAt: number
  /**
   * 「待提交」草稿专用：模板测试产出的最终提交提示词原文。
   * 这类任务 status='draft'，从不进入提交/轮询链路，只在运行页展示与复制。
   */
  prompt?: string
  templateSet?: string
  templateCategory?: string
  templateTitle?: string
  templateSource?: string
}

/**
 * 这一跑是不是「镜头模板」生成的（试拍台 / 批次看板）。
 *
 * 判定不靠新字段，靠提交时留下的两个痕迹：
 *   · `episodeId` 为空 —— 模板试拍刻意不绑任何一集的缓存目录（见 TemplateDesk /
 *     useTemplateBatch 里的注释），正片任务永远有 episodeId；
 *   · `episodeName` 以「模板」开头 —— 命名是 `模板试拍_xxx` / `模板批量_xxx`。
 *
 * 两条都满足才算模板：光看名字会被用户手改的集名骗到，光看空 episodeId 又太宽
 * （将来若有别的「不绑集」的任务会误判）。运行台队列靠它打「模板」徽标，和正片分开。
 */
export function isTemplateJob(job: Pick<RunJob, 'episodeId' | 'episodeName'>): boolean {
  return !job.episodeId && /^模板/.test(job.episodeName || '')
}

export function emptyProgress(): RunProgress {
  return {
    value: 0,
    max: 0,
    stage: '',
    stagePercent: 0,
    segment: 0,
    segmentTotal: 0,
    segmentsDone: 0,
    remainingSegments: 0,
    activeSegments: [],
    step: 0,
    stepTotal: 0,
    timelineSegment: '',
    phase: '',
    phaseLabel: '',
    framesLabel: '',
    message: '',
    updatedAt: 0
  }
}

/** 后端看守自己报的那盏灯（`GET /api/run/watch`） */
export interface RunWatchStatus {
  ok: boolean
  /** 下单与监听共用的那个 client_id：进度只推给它 */
  clientId: string
  /** 当前连着进度通道的 ComfyUI 地址 */
  connected: string[]
  /** 有活跃任务、正在等的地址 */
  waitingFor: string[]
  active: number
  total: number
  lastError: string
  connections: Record<string, { closed: boolean; detail: string }>
}
