/**
 * 一条模板 → 一次真实的出片提交。
 *
 * 模板试拍与剧本台出片的区别只有一个：**没有段**。模板就一镜，所以这里
 * 直接造一个只有一段的导演包（`buildDirectorPack` 是唯一出口，不另写一套
 * 时间线拼装 —— 两边各写一份，缓存槽编号迟早对不上）。
 *
 * 三条硬规矩：
 *   ① 参考图只认**挂了图的成员**，编号与提示词里的 <Picture N> 是同一份
 *      （`picturePlan` 一个函数，两处共用）；
 *   ② 段长按模板时长 × 帧率，交给 pack 去对齐 17k 家族，别在这里自己凑；
 *   ③ **不引用上段、不参考下段**：试拍是独立一镜 —— 接上一段的尾帧会把别处
 *      的画面缝进来；要下一段的尾帧缓存（weldSeams）更糟，新时间线首跑根本
 *      没有那份缓存，导演节点会在 Phase 1 之前直接中止。
 *      这两个开关在这里显式写死 false，不靠 pack 的缺省值（缺省会随版本漂移，
 *      而「模板批量互相参考」正是最难事后发现的一类脏数据）。
 */
import { DEFAULT_SETTINGS, type Asset, type ProjectSettings } from './types'
import { buildDirectorPack, type PackBuildInput, type PackSegmentInput } from './pack'
import { picturePlan, recastTemplate, type ShotTemplate, type TemplateCastKind, type TemplateClip, type TemplateTrial } from './shotTemplate'
import { castMemberOf, type TemplateCastMember } from './templateCast'

/** 一个成员的一张参考图（已经取回字节，pack 要把它塞进 zip） */
export interface TemplateRefBlob {
  memberId: string
  memberName: string
  pictureN: number
  fileName: string
  blob: Blob
}

/** 这一条模板要用的参考图清单 —— 与提示词里的 <Picture N> 严格同一套编号 */
export function templateRefs(
  tpl: ShotTemplate,
  cast: TemplateCastMember[]
): Array<{ memberId: string; memberName: string; pictureN: number; refId: string; fileName: string }> {
  const named = tpl.stage.slots.filter((s) => s.role !== 'extra')
  const pictures = picturePlan(named, cast)
  const out: Array<{ memberId: string; memberName: string; pictureN: number; refId: string; fileName: string }> = []
  for (const [memberId, pictureN] of [...pictures.entries()].sort((a, b) => a[1] - b[1])) {
    const member = castMemberOf(cast, memberId)
    const ref = member.refs[0]
    if (!ref) continue
    out.push({ memberId, memberName: member.name, pictureN, refId: ref.id, fileName: ref.fileName })
  }
  return out
}

function assetOf(ref: TemplateRefBlob, now: number): Asset {
  return {
    id: `tplref_${ref.memberId}_${ref.pictureN}`,
    projectId: 'templates',
    pictureN: ref.pictureN,
    fileName: ref.fileName,
    originalName: ref.fileName,
    label: ref.memberName,
    blob: ref.blob,
    kind: 'subject',
    media: 'image',
    actAs: 'reference',
    strength: 0,
    desc: '',
    refAssetIds: [],
    createdAt: now,
    updatedAt: now
  } as Asset
}

export interface TemplatePackOptions {
  tpl: ShotTemplate
  prompt: string
  refs: TemplateRefBlob[]
  fps?: number
  width?: number
  height?: number
}

/** 只有一段的导演包 */
export function buildTemplatePack(options: TemplatePackOptions): PackBuildInput {
  const { tpl, prompt, refs } = options
  const settings: ProjectSettings = {
    ...DEFAULT_SETTINGS,
    fps: options.fps ?? DEFAULT_SETTINGS.fps,
    outputWidth: options.width ?? DEFAULT_SETTINGS.outputWidth,
    outputHeight: options.height ?? DEFAULT_SETTINGS.outputHeight
  }
  const fps = settings.fps
  const frames = Math.max(24, Math.round(tpl.stage.durationSec * fps))
  const segment: PackSegmentInput = {
    id: `seg_${tpl.id}`,
    frames,
    prompt,
    // 独立一镜：上一段的尾帧不接，下一段的尾帧也不钉（详见文件头 ③）
    refPrev: false,
    continuityFromPrev: false,
    continuityToNext: false,
    refImages: refs.map((r) => ({
      pictureN: r.pictureN,
      fileName: r.fileName,
      originalName: r.fileName,
      blob: r.blob
    }))
  }
  const now = Date.now()
  return {
    projectName: `模板试拍-${tpl.id}`,
    settings,
    segments: [segment],
    assets: refs.map((r) => assetOf(r, now)),
    width: options.width,
    height: options.height,
    // 写死 false：weldSeams 一旦为真，导演节点会去要下一段的尾帧缓存
    weldSeams: false
  }
}

/** 打包 + 直接看结论：警告要给用户看，不要吞掉 */
export function packTemplate(options: TemplatePackOptions): ReturnType<typeof buildDirectorPack> {
  return buildDirectorPack(buildTemplatePack(options))
}

/* ------------------------------------------------------------------ *
 * 批量
 *
 * **一条一包，不是一包多段。** 这两者的区别不是性能，是能不能判：
 *   · 一包多段 = 一次任务 = 一条成片，N 条模板的结论全糊在同一段视频里，
 *     「第 3 条是站位错了还是人崩了」只能靠掐帧猜；而且任一段挂掉，整包都出不来；
 *   · 一条一包 = N 个任务排在 ComfyUI 队列里，各自成片、各自记试次、各自判，
 *     挂一条不牵连别的。
 * 所以批量只是「把 N 个独立单段包按顺序交上去」，包内仍然只有一段 ——
 * 不引用上段、不参考下段这件事在每条里都成立，不需要额外开关。
 * ------------------------------------------------------------------ */

/**
 * 按另一个人数档临时重排一镜（**不改库里的模板**）。
 *
 * 批量里同一条模板可能被放到不同的测试条件下看，但那是「这一次的跑法」，
 * 不该把库里的站位一起改掉 —— 后台静默改模板是最难查的一类事故。
 */
export function cloneAtCast(tpl: ShotTemplate, cast: TemplateCastKind): ShotTemplate {
  const copy = JSON.parse(JSON.stringify(tpl)) as ShotTemplate
  if (copy.cast !== cast) recastTemplate(copy, cast)
  return copy
}

/** 批量：按提交顺序一件一件打包，互不引用 */
export function buildTemplateBatch(plans: TemplatePackOptions[]): PackBuildInput[] {
  return plans.map((plan) => buildTemplatePack(plan))
}

/* ------------------------------------------------------------------ *
 * 产物：按段取，但**收进剧本台自己存**
 *
 * 剧本台那边的产物口径是「一段一个缓存槽」：导演节点把每段编码好的 mp4 放在
 * ComfyUI 的固定位置。模板一镜一段，所以收的永远是 index 0 那一段 ——
 * 不导出、不拼接（`exportSegments(..., 'continuous')` 是把相邻段接成长片，
 * 模板只有一段，接出来只是一条假长片）。
 *
 * 但**试次不能只记那个槽位的坐标**：那段缓存归 ComfyUI 管，清一次缓存、
 * 换一版工作流、换台机器打开，试次就只剩 404。所以提交时记「出处」，
 * 跑完由后端把它收一份到 `<数据目录>/templates/clips/`，试次记本地文件名。
 * ------------------------------------------------------------------ */

/**
 * 收产物要交给后端的参数：**出处** + 试次 id（后端据此定文件名）。
 *
 * 原生链路下产物的坐标就是「哪次任务 + 第几段」。任务表被清档时，后端还能
 * 按 `h3JobId` + `base` 直接向 h3svc 取片；只给段号/节点/工作流的话，
 * 换一版实现就全对不上了。
 */
export interface TemplateClipSource {
  id: string
  base: string
  /** runwatch 任务 id */
  jobId?: string
  /** h3svc 任务 id */
  h3JobId?: string
  index: number
  /** 一采（原生任务每段只有一份最终片，仅作备注） */
  variant: '1st'
  episodeId: string
}

/** 从试次的出处推出「怎么收这一份」；没有出处（没记下任务）就收不了 */
export function clipSourceOf(trial: Pick<TemplateTrial, 'id' | 'clip'>): TemplateClipSource | null {
  const c = trial.clip
  if (!c) return null
  return {
    id: trial.id,
    base: c.baseUrl,
    jobId: c.jobId,
    h3JobId: c.h3JobId,
    index: c.index,
    variant: '1st',
    episodeId: c.episodeId
  }
}

/**
 * 提交那一刻就能记下的**出处**（不是产物）：这一段将来从哪儿收。
 *
 * 提交成功后任务 id 已经确定，不用等跑完；收的时机是「跑完之后」——
 * 进生成模块时扫一遍，收到就写 `video`。
 */
export function clipOfJob(
  job: { id: string; promptId: string; baseUrl: string },
  index = 0,
  episodeId = ''
): TemplateClip {
  return {
    baseUrl: job.baseUrl,
    jobId: job.id,
    h3JobId: job.promptId,
    index,
    episodeId
  }
}

/**
 * 试次底稿 —— 单条与批量共用一个口径。
 *
 * `setup` 是**可比性指纹**：班子（谁、有没有图）、测试棚、时长、画幅。两次
 * 试次 setup 不同就不该直接比结论（换人换时长都会让「模型听没听懂」变成别的问题）。
 */
export function trialSnapshot(
  tpl: ShotTemplate,
  cast: TemplateCastKind,
  members: TemplateCastMember[],
  prompt: string
): Omit<TemplateTrial, 'verdict' | 'faults' | 'note'> {
  const onSet = [...new Set(tpl.stage.slots.filter((s) => s.role !== 'extra').map((s) => s.profileId))]
  const setup = `${onSet
    .map((id) => {
      const m = castMemberOf(members, id)
      return `${m.name}${m.refs.length ? '有图' : '无图'}`
    })
    .join('/')} · 测试棚 · ${tpl.stage.durationSec.toFixed(1)}s · ${tpl.stage.ratio}`
  return {
    // 批量里几条试次常常同一毫秒落库，id 必须带随机尾，不能只靠时间戳
    id: `tr_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    line: tpl.line,
    frame: tpl.frame,
    cast,
    prompt,
    setup,
    at: Date.now()
  }
}
