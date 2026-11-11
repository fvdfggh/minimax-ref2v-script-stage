/**
 * 聚合模型队列（后端 `server/hubwatch.py`）的数据形状。
 *
 * 和 `domain/runJob.ts` 同样的理由单拎出来：`stores/hub.ts` 要显示它、
 * `core/backend.ts` 要收发它、后端要生成它 —— 类型留在 store 里，backend.ts
 * 标注返回类型就得反向 import store（store 又正在 import backend）。
 *
 * 字段名必须和后端 JSON 一字不差：那是 `hubwatch.submit()` 写的键，
 * 改一边等于把另一边的读取打成 undefined（静默显示成"排队中 0 条"）。
 */

import type { VoiceCandidate, VoicePackMeta } from '@/core/voice'

export type HubJobKind =
  | 'image'
  | 'image-batch'
  | 'audio'
  | 'text'
  /** 下面三种由后端本地干活（`hubwatch.LOCAL_KINDS`）：叫 voice 模块，不 POST body */
  | 'voice'
  | 'voice-design'
  | 'voice-fix'

export type HubJobStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled'

export interface HubLogLine {
  t: number
  level: 'info' | 'warn' | 'error'
  text: string
}

/** 后端已经把它写进项目素材目录了；前端只拿 url，不再经手 base64 */
export interface HubOutput {
  /** 批量时回带的那一格（关键帧槽 / 段 id）；单张为空 */
  key: string
  kind: 'image' | 'audio'
  filename: string
  mime: string
  bytes: number
  url: string
}

export interface HubProgress {
  /** 排队中 / 正在装模型 / 正在生成 / 完成 / 失败 / 已取消 */
  phaseLabel: string
  updatedAt: number
}

/**
 * 这条产物该进哪儿 —— `to` 直接对着现有那几个写入函数命名，不发明第二套素材语义。
 *
 * 为什么要后端存着这份意图：任务是在后台跑完的，跑完那一刻**发起它的那个组件
 * 可能早就卸载了**（用户切了页、关了弹窗）。由队列 store 照着 bind 落库，
 * 「切页面就丢产物」才真的治好。
 */
/**
 * 落在一拍上的图（关键帧 / 段内参考图）。
 *
 * 字段就是 `registry.addGeneratedKeyframe` 的那一份 opts —— 单列出来是因为
 * 「立刻落库」和「队列跑完落库」要用同一个对象，两处各写一遍迟早对不上。
 */
export interface HubKeyframeBind {
  to: 'keyframe'
  beatId: string
  placement?: 'head' | 'at' | 'tail'
  frameIdx?: number
  label?: string
  actAs?: 'keyframe' | 'reference'
  genPrompt?: string
  genContext?: string
  genDialogue?: string
  plateId?: string
  plateRect?: { x: number; y: number; w: number; h: number }
  prompt?: string
  promptBrief?: string
  refAssetIds?: string[]
  /**
   * 入库之后要让位的那一格（「待合成占位」）。
   *
   * 批量出图原来在组件里是"写好新图 → 删掉占位"两步连着做；交给队列落库时
   * 组件可能已经不在了，这两步就得一起搬过来 —— 少删一步，卡片上会留着
   * 一个已经填上的空槽。
   */
  replaceAssetId?: string
  /**
   * 还要一起让位的其它格子：按「某条素材自己的提示词」出图时，
   * 那条草稿本身也要删掉（原来这是发起方在 onDone 里做的第二步）。
   */
  extraReplaceAssetIds?: string[]
}

/**
 * 落在素材库里的一张图（主体图 / 场景图 / 场景总图 / 设定图）。
 *
 * `kind: 'plate'` 那一种有个额外动作：一个场景只认最新那张当底图，
 * 新的进来旧的就得让位 —— 和关键帧的「占位让位」是同一类收尾。
 */
export interface HubGeneratedImageBind {
  to: 'generatedImage'
  kind: 'subject' | 'scene' | 'plate' | 'sheet'
  refId?: string
  label?: string
}

/**
 * 一段配音落在哪一拍上。
 *
 * `voiceId` 必填不是冗余：旧的机器配音靠文件名前缀 `voice_` 认，
 * 重新配音时要把上一条让位 —— 前缀就是那个 id 拼出来的。少了它，
 * 队列落库那一路就没法做这件收尾，同一段会叠着念两句。
 */
export interface HubVoiceoverBind {
  to: 'voiceover'
  beatId: string
  voiceId: string
  frameIdx?: number
  actAs?: 'keyframe' | 'reference'
  label?: string
  /** 跑完要让位的那格占位（和关键帧同一套规矩） */
  replaceAssetId?: string
}

/**
 * 设定图单张出图落在主体的哪个槽位。
 *
 * 单张生图（基模头 / 组头 / 三视图）以前不带 bind，产物只靠浏览器内存里等着的
 * Promise 取回：页面一刷新、弹窗一卸载，那一跑就永远丢在队列里。带上这份意图后，
 * 由 hub store 在任务跑完时直接写回 refSheet，切页面也不影响。
 */
export interface HubSheetSlotBind {
  to: 'sheetSlot'
  entityId: string
  slot: 'master' | 'head' | 'view'
  /** head / view 落到哪一组；head 且为空 = 新建一组 */
  groupId?: string
  /** view 「改提示词重出」时要替换的那张（保持位置，pickedViewId 跟着走） */
  replaceAssetId?: string
  /** head 新建组时这一组的造型变体 */
  variant?: string
  label?: string
}

export type HubBindItem =
  | HubKeyframeBind
  | HubGeneratedImageBind
  | HubVoiceoverBind
  | HubSheetSlotBind
  | { to: 'entityImage'; entityId: string }
  | { to: 'sheetImage'; entityId: string; label?: string }
  /** 固化音色的结果写回哪个主体（产物是任务行里那份 result，不是文件） */
  | { to: 'voicePack'; entityId: string }
  /**
   * 音色候选的归属标记：面板靠它把「这条任务是给哪个主体出的候选」认出来。
   * 不自动写回主体 —— 候选得人听完才决定固化哪一个。
   */
  | { to: 'voiceDesign'; entityId: string; seed?: number }

export interface HubBind {
  /** 单产物直接用；批量按 output.key 在 byKey 里对号 */
  one?: HubBindItem
  byKey?: Record<string, HubBindItem>
}

/** 出图那一刻才拿得到的参数（用户在弹窗里改过提示词 / 勾过参考图） */
export interface HubGenBindCtx {
  /** 真正发给模型的那句，含 <imageN> 点名 */
  prompt: string
  /** 最终勾上的素材 id */
  refIds: string[]
}

/**
 * 落点可以等提交那一刻再算。
 *
 * 关键帧的「用户最终改了哪句提示词、勾了哪几张参考图」在打开弹窗时还不知道，
 * 但后台队列是在提交时就把落库意图写进任务表的 —— 所以调用方给一个构造器，
 * 由弹窗在真正下单前用最终参数算出来，别让溯源字段丢在半路。
 */
export type HubBindFactory = (ctx: HubGenBindCtx) => HubBind | null

export interface HubJob {
  id: string
  kind: HubJobKind
  /** 给用户看的一句名字（"第 1 集 · 场景总图"） */
  label: string
  hubBase: string
  path: string
  /** 带了几张参考图（字节不存在任务表里，只在这里报个数） */
  refCount: number
  projectId: string
  episodeId: string
  episodeName: string
  bind: HubBind | null
  status: HubJobStatus
  error: string
  outputs: HubOutput[]
  /** 文本类任务的结果正文 */
  text: string
  /**
   * 设计 / 固化音色的结果（那两种任务的产物就是这份元数据，落盘的 wav 在音色目录里）。
   *
   * 存后端而不是存面板的局部 ref：一次设计三条候选要两分钟，人关掉抽屉那一刻
   * 结果才回来 —— 原来那些直接丢，用户看到的是「什么都没发生，但卡了两分钟」。
   */
  result?: VoiceCandidate | VoicePackMeta | null
  progress: HubProgress
  logs: HubLogLine[]
  submittedAt: number
  startedAt: number | null
  endedAt: number | null
  ms: number
  timeoutSec: number
  /** 在排第几个：0 = 正在跑，1..n = 后面等着。后端算，前端不重算 */
  queuePosition: number
  /** 前端有没有已经把它登记成素材（打卡在后端，见 hubwatch.mark_applied） */
  applied: boolean
  appliedAt: number | null
  /**
   * 后端逐份记下来的登记进度：哪些产物已经写进素材库。
   *
   * 老后端只有 applied 一个布尔，这两项可能没有 —— 那种情况下按整条判断。
   * 有了它们之后，「哪张写过了」就不再由浏览器自己记：刷新、换标签页、
   * 后端重启看到的都是同一份答案，批量里失败的那张也只重试它自己。
   */
  appliedFiles?: string[]
  appliedResult?: boolean
  /** 聚合服务这次返回的 meta 里留下来的几项：解释"为什么这次特别慢" */
  hubMeta?: { loadMs?: number; totalMs?: number; swap?: unknown }
}

/** `GET /api/hub/watch` —— 队列自述，运行状态页那盏灯 */
export interface HubWatchStatus {
  ok: boolean
  /** 一次只让一条占卡：这是单卡的唯一正确用法 */
  singleFlight: boolean
  running: string
  runningLabel: string
  runningKind: string
  hubBase: string
  phaseLabel: string
  /** 还在排队的条数 */
  pending: number
  active: number
  total: number
  lastError: string
  /*
   * 队列健康字段。老后端不返回这些，所以全部按可选处理 —— 少一个字段只该
   * 少一行提示，不该让整个面板读不出来（旧版 `/api/hub/watch` 只有上面那些）。
   */
  /** 当前这一跑已经跑了多少秒 */
  runningAgeSec?: number
  /** 这一跑按类型该在多少秒内回来 */
  runningTimeoutSec?: number
  /** 超过了时限还没回来：队列正在等它，暂时不放行下一条 */
  stalled?: boolean
  /** 自愈次数（幽灵标记 / 线程重启 / 僵死放弃都会 +1） */
  recoveries?: number
  /** 判定僵死并放弃的条数 */
  abandoned?: number
  runnerAlive?: boolean
  loopAlive?: boolean
  guardAlive?: boolean
  /** 最近一次自愈「几点 · 为什么」 */
  lastRecovery?: string
}

/** 下单：body 就是原来浏览器要直发给聚合服务的那份，后端不重新拼参数 */
export interface HubSubmitBody {
  kind: HubJobKind
  hubBase: string
  path: string
  body: Record<string, unknown>
  projectId?: string
  episodeId?: string
  episodeName?: string
  label?: string
  bind?: HubBind
  /** 提交侧想留在日志里的话，逐条给文本 */
  logs?: string[]
  timeoutSec?: number
}

export function isHubActive(status: HubJobStatus): boolean {
  return status === 'queued' || status === 'running'
}

/** 「产物该进哪儿」有没有真的写清楚（后端对没给 bind 的任务写的是 {}） */
export function hasLandingPoint(bind: HubBind | null | undefined): boolean {
  if (!bind) return false
  return !!bind.one || Object.keys(bind.byKey ?? {}).length > 0
}

/** result 类产物在登记进度里的占位名（音色包没有文件可点名） */
export const HUB_RESULT_KEY = '__result__'

/**
 * 后台任务记录里还剩哪些产物没登记 —— 这是唯一的判定来源。
 *
 * 以前前端只看一个 applied 布尔：批量里有一张失败也会整条打勾，刷新后
 * 那张就永远没人再认领；空 bind 的任务还会「一个没写却显示已登记」。
 * 现在逐份对齐后端 appliedFiles，浏览器不自己维护任何一份进度。
 */
export function pendingOutputKeys(job: HubJob): string[] {
  if (job.status !== 'done' || job.applied || !hasLandingPoint(job.bind)) return []
  const files = job.outputs.map((o) => o.filename)
  const resultKey = job.result && !job.appliedResult ? [HUB_RESULT_KEY] : []
  // 老后端没有逐份进度：整条没打勾就是全部待登记
  if (!job.appliedFiles) return [...files, ...resultKey]
  const done = new Set(job.appliedFiles)
  return [...files.filter((f) => !done.has(f)), ...resultKey]
}

/** 这条任务该不该由队列替前端落库（没有 bind 的由发起它的组件自己收尾） */
export function needsApply(job: HubJob): boolean {
  return pendingOutputKeys(job).length > 0
}

/** 批量对号：先按这一张的 key 找，找不到退回整条任务共用的那一份 */
export function bindForOutput(job: HubJob, key: string): HubBindItem | null {
  const bind = job.bind
  if (!bind) return null
  return bind.byKey?.[key] ?? bind.one ?? null
}

/**
 * 下单那一方和队列落库那一方共用的构造器。
 *
 * 为什么单拎一个函数：配音的「落在哪一帧、以什么方式、腾掉哪格占位」在提交时就定了，
 * 而真正写库是几分钟后在另一条代码路径上发生的 —— 两处各拼一遍对象，
 * 漏一个字段（比如 voiceId）就等于旧配音删不掉，两句台词叠着念。
 */
export function voiceoverBind(
  beatId: string,
  voiceId: string,
  opts: {
    frameIdx?: number
    actAs?: 'keyframe' | 'reference'
    label?: string
    replaceAssetId?: string
  } = {}
): HubVoiceoverBind {
  return {
    to: 'voiceover',
    beatId,
    voiceId,
    frameIdx: opts.frameIdx,
    actAs: opts.actAs,
    label: opts.label,
    replaceAssetId: opts.replaceAssetId
  }
}

/**
 * 这个供应商能不能交给后端队列。
 *
 * 只接管**本机回环**上的聚合服务 —— 前端不直连它：出图、配音、文本（含模型列表）
 * 都由后端发起。队列是后端进程直连目标，没有浏览器那些限制，但也因此不能替
 * 远端供应商保管 API Key（任务表会落盘，把 key 写进去等于在数据目录里留一份
 * 明文凭据）。所以非回环的供应商继续走浏览器直连。
 */
export function hubTargetFor(
  baseUrl: string,
  endpoint: 'images' | 'chat' | 'audio'
): { hubBase: string; path: string } | null {
  const raw = (baseUrl || '').trim().replace(/\/+$/, '')
  if (!raw) return null
  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
  } catch {
    return null
  }
  if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) return null
  // baseUrl 可能写成 .../v1、.../v1/images/generations 或干脆只有端口
  const root = url.pathname.match(/^.*?\/v\d+/)?.[0] || '/v1'
  const suffix = { images: 'images/generations', chat: 'chat/completions', audio: 'audio/speech' }[endpoint]
  return {
    hubBase: `${url.protocol}//${url.host}`,
    path: `${root}/${suffix}`
  }
}
