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
  /** 第几段 / 共几段 */
  segment: number
  segmentTotal: number
  /** 时间线里的段 id（seg03） */
  timelineSegment: string
  phase: string
  phaseLabel: string
  framesLabel: string
  remainingSegments: number
  /** 最后一次收到进度事件的时间。用来判断"是卡住了还是只是没上报" */
  updatedAt: number
}

export interface LogLine {
  t: number
  level: 'info' | 'warn' | 'error'
  text: string
}

export interface RunOutput {
  kind: 'image' | 'video'
  filename: string
  subfolder: string
  type: string
  url: string
  nodeId: string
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

export function emptyProgress(): RunProgress {
  return {
    value: 0,
    max: 0,
    segment: 0,
    segmentTotal: 0,
    timelineSegment: '',
    phase: '',
    phaseLabel: '',
    framesLabel: '',
    remainingSegments: 0,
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
