/**
 * 镜头模板 —— 一条模板回答一件事：「这一镜怎么拍」。
 *
 * ★ 两类模板，各自独立，不互相折算（2026-11-16 重做）：
 *
 *   `white`  白模模板：站位 + 动作 + 机位，在白模引擎里搭出来。它能被精确复现，
 *            验证方式是看白模本身（人站得对不对、机位走得对不对）。**不需要模型**。
 *
 *   `prompt` 提示词模板：一句话，只讲摄影机（或只讲人怎么动），不绑人物、不绑场景、
 *            没有占位符，选中即可填。验证方式只有一个 —— 交给模型真跑，看它听没听懂。
 *            库里现成的 150 条镜头指令 + 134 条动作指令都属于这一类。
 *
 * 为什么不在两者之间做换算（上一版的错）：
 *   把「一句话」硬解释成「站位 + 机位」，等于替模型编了一套它并不认的物理，
 *   白模里走得再顺，也证明不了模型听得懂。「白模成立」和「模型听懂」是两件事，
 *   各自有各自的证据，混成一条模板的两种视图就会得出假结论。
 *
 * 人数档（单人 / 双人 / 三人 / 四人 / 多人）是**模板的适用范围**，
 * 也是测试条件：同一句指令在 1 人和 3 人下表现可能完全不同。
 * 只有这五档 —— 没有「不限」，一条模板必须说清它是几个人的镜头。
 */

/* 两份同名文件，别混：
 *   @/data/cameraTemplates            —— 镜头指令库 150 条（c/t/k/p/s/tag2），是知识
 *   @/previs/core/cameraTemplates     —— 白模引擎的运镜实现（id/label/category），是能力
 */
import { CAMERA_CATEGORY_LABELS, CAMERA_TEMPLATES as CAMERA_LIBRARY } from '@/data/cameraTemplates'
import { ACTION_CATEGORY_LABELS, ACTION_CATEGORIES, ACTION_TEMPLATES } from '@/data/actionTemplates'
import { CAMERA_TEMPLATES, cameraTemplate, cameraPatchFromTemplate } from '@/previs/core/cameraTemplates'
import { REF_SECTION_TITLE, referenceLines } from '@/domain/assetPrompt'
import {
  CAST_SEED,
  castMemberOf,
  type TemplateCastMember
} from '@/domain/templateCast'
import { MOTION_TEMPLATES, createMotionKeyframes } from '@/previs/core/motionTemplates'
import { DIRECTOR_PROJECT_VERSION } from '@/previs/core/project'
import type { OpenDirectorProject } from '@/previs/core/project'
import type {
  AspectId,
  DirectorActionClip,
  DirectorActionId,
  DirectorCameraMove,
  DirectorElement,
  DirectorElementState,
  DirectorPlan,
  DirectorSequenceShot,
  MannequinElement,
  Vec3
} from '@/previs/core/types'

/** 人数档：模板适用范围 */
export type TemplateCast = 1 | 2 | 3 | 4 | 'many'
/** 模板的人数适用范围。只有这五档，没有「不限」 */
export type TemplateCastKind = TemplateCast

export type TemplateKind = 'white' | 'prompt'
export type TemplateStatus = 'draft' | 'testing' | 'ready' | 'live' | 'off'

/**
 * 这条模板写的是哪一栏 —— 剧本台的「镜头描述」还是「画面描述」。
 *
 *   camera —— 摄影机怎么动、什么景别机位：150 条镜头指令 + 15 条白模模板
 *   action —— 画面里的人怎么动：134 条动作指令（招式 / 攻防 / 特效）
 *
 * 为什么不靠 `cat` 现判：两条线的分类表里都有一个 `combo`（复合运镜 / 连招），
 * 只看分类分不出来。归属显式存下来，`cat` 就只管筛选，不再兼任路由。
 */
export type TemplateLane = 'camera' | 'action'

export const LANE_LABEL: Record<TemplateLane, string> = { camera: '镜头', action: '动作' }

/** 这一栏在剧本台落到哪个字段 */
export const LANE_FIELD: Record<TemplateLane, 'direction' | 'visualDesc'> = {
  camera: 'direction',
  action: 'visualDesc'
}

/** 老缓存没有 `lane`：库条目按 id 前缀认，其余按镜头处理（不会把运镜写进画面） */
export function laneOf(tpl: { lane?: TemplateLane; id: string }): TemplateLane {
  if (tpl.lane === 'camera' || tpl.lane === 'action') return tpl.lane
  return tpl.id.startsWith('tpl_act_') ? 'action' : 'camera'
}

export const CAST_ORDER: TemplateCastKind[] = [1, 2, 3, 4, 'many']

export const CAST_LABEL: Record<string, string> = {
  '1': '单人',
  '2': '双人',
  '3': '三人',
  '4': '四人',
  many: '多人'
}

export const KIND_LABEL: Record<TemplateKind, string> = {
  white: '白模模板',
  prompt: '提示词模板'
}

export const KIND_HINT: Record<TemplateKind, string> = {
  white: '在白模里摆站位、动作、机位，不依赖模型，可精确复现',
  prompt: '一句话指令，交给模型执行；能不能用只能靠真跑一遍'
}

/* ------------------------------------------------------------------ *
 * 白模 / 提示词：同一镜头的两种「表达方式」
 *
 * 它们不是两套东西。一条模板要交代的事是同一份：这一镜多长、几个人、
 * 画面里谁在哪、摄影机怎么动、最后交给模型的那段话是什么。差别只在
 * **画面这一栏怎么表达**：
 *
 *   白模   —— 摆出来：站位、动作、机位都是可拖的坐标，先在 3D 里核对；
 *   提示词 —— 写出来：一句话讲运镜或动作，站位由测试条件投影成描述。
 *
 * 所以界面骨架按同一顺序排（画面 → 节奏 → 提交 prompt），只有「画面」
 * 那一块换形态，只有「节奏」里的机位与视角在白模下才由本条决定。
 * 这两处的措辞全从这张表取 —— 组件里到处写 `isPrompt ? A : B`，
 * 迟早会出现「A 改了、B 忘了」的错位。
 * ------------------------------------------------------------------ */

export interface TemplateKindMeta {
  /** 头部与左栏段头的类型名 */
  label: string
  /** 筛选胶囊里的短名：336px 的左栏放不下「提示词模板」四个字还要带数字 */
  short: string
  /** 左栏行首那一个字：清单里放不下第二个字 */
  mark: string
  /** 画面是「摆出来」还是「写出来」 */
  mode: string
  /** 「画面」那一栏的副标题 */
  canvas: string
  /** 机位 / 视角是不是这条模板自己的参数（提示词模板由指令决定） */
  ownCamera: boolean
  /** 一句话说清它靠什么成立 */
  how: string
}

export const TEMPLATE_KINDS: Record<TemplateKind, TemplateKindMeta> = {
  white: {
    label: '白模模板',
    short: '白模',
    mark: '模',
    mode: '摆出来',
    canvas: '站位 · 动作 · 机位',
    ownCamera: true,
    how: '站位可以直接在白模里核对，不依赖模型；能不能出片仍要真跑一段'
  },
  prompt: {
    label: '提示词模板',
    short: '提示词',
    mark: '词',
    mode: '写出来',
    canvas: '一句话指令 + 画面描述',
    ownCamera: false,
    how: '一句话交给模型执行，听不听得懂只能真跑一遍'
  }
}

export function kindMeta(kind: TemplateKind): TemplateKindMeta {
  return TEMPLATE_KINDS[kind]
}

export const STATUS_LABEL: Record<TemplateStatus, string> = {
  draft: '未测',
  testing: '测试中',
  ready: '待判定',
  live: '已验证',
  off: '已弃用'
}

/** 验收项：两类模板的验收标准不同，不能共用一张表 */
export type CheckKey = 'blocking' | 'camera' | 'prompt' | 'output'

export const ALL_CHECKS: Array<{ key: CheckKey; label: string; hint: string }> = [
  { key: 'blocking', label: '走位成立', hint: '人物间距、朝向、进出画都合理，没有穿模与瞬移' },
  { key: 'camera', label: '机位成立', hint: '景别、运动方向、起幅落点都对，镜头本身能看' },
  { key: 'prompt', label: '模型听懂', hint: '指令点名的运镜或动作，出片里真的发生了' },
  { key: 'output', label: '产物可用', hint: '没有畸变、没有多余人物、能直接剪进片子' }
]

const CHECK_KEYS: Record<TemplateKind, CheckKey[]> = {
  white: ['blocking', 'camera'],
  prompt: ['prompt', 'output']
}

export function checksFor(kind: TemplateKind): Array<{ key: CheckKey; label: string; hint: string }> {
  const keys = CHECK_KEYS[kind]
  return ALL_CHECKS.filter((c) => keys.includes(c.key))
}

export function emptyChecks(): Record<CheckKey, boolean> {
  return { blocking: false, camera: false, prompt: false, output: false }
}

/* ------------------------------------------------------------------ *
 * 测试班子：固定主体
 *
 * 模板是跨项目复用的知识，不能绑某一集里的真实主体。测提示词模板时必须固定
 * 主体和场景，否则换了人换了景，结论就不可比。
 *
 * 班子的数据与界面在「主体模块」：domain/templateCast + stores/templateCast。
 * 这里只负责把班子投影成提示词里的 subject_definitions 与 <Picture N>。
 * ------------------------------------------------------------------ */

export { CAST_SEED, CROWD_ID, castMemberOf, defaultCast, missingRefs, newCastMember, peopleOf } from './templateCast'
export type { CastRefImage, TemplateCastMember } from './templateCast'

/** 测试棚：提示词模板出片时的固定场景，不写进模板本身 */
export const TEST_SCENE =
  '一间浅灰背景的室内测试棚，柔和顶光，地面平整，没有家具、没有窗、没有道具、没有室外环境'

/* ------------------------------------------------------------------ *
 * 模板结构
 * ------------------------------------------------------------------ */

export interface TemplateSlot {
  id: string
  role: 'lead' | 'support' | 'extra'
  profileId: string
  /** 横向站位（米，0 = 画面中央） */
  x: number
  /** 纵向站位（米）：正 = 靠近摄影机，负 = 退到后景 */
  z: number
  /** 朝向（度，0 = 面向镜头） */
  faceDeg: number
  motion: DirectorActionId
  speak: boolean
}

/** 别人的证据：只读，永不被本地测试结论覆盖（这是这套库最要紧的一条） */
export interface TemplateEvidence {
  /** 来源编号：#18 / F1 / P5 / A3 */
  src: string
  /** 证据等级：实测稳定 / 官方示例 / 案例收录 / 实测高风险… */
  tag: string
  /** 特效批：别人用过的原文摘录 */
  quote?: string
  /** 特效批：那次实践的结果或翻车结论 */
  result?: string
  /** 特效批：可替换槽「锚点 → 备选 / 备选」 */
  swap?: string
}

/** 本地试次：自己跑出来的结论，与 evidence 严格分家 */
/**
 * 产物出处：这一段片当初是哪次 h3svc 任务出的。
 *
 * **它不是产物本身。** 试次要的是剧本台自己那份文件（`video`），这里只记
 * 「从哪儿收来的」，供后端幂等判断与以后回头找原件。不存拼好的 URL ——
 * base 会变（换机器、换端口、走隧道），存任务坐标才能重拼。
 *
 * 模板一镜一段，所以 index 恒为 0；留着这个字段是因为将来模板允许拆成
 * 两镜时不用改结构。
 */
export interface TemplateClip {
  baseUrl: string
  /** runwatch 任务 id：收片时后端靠它在任务表里定位这一跑 */
  jobId: string
  /** h3svc 任务 id：任务表被清档后仍能按它取片 */
  h3JobId: string
  index: number
  /** 模板不属于任何一集 ⇒ 空串：产物按任务归属，不落到某一集 */
  episodeId: string
}

export interface TemplateTrial {
  id: string
  /** 试次用的就是模板当前正文的快照，改文之后旧试次仍然算数 */
  line: string
  frame: string
  cast: TemplateCastKind
  prompt: string
  /** 实验条件指纹：班子 / 场景 / 时长 / 参数 变了就不能直接比 */
  setup: string
  runId?: string
  /**
   * 产物留档名：剧本台自己磁盘上那份（`templates/clips/<这个名字>`）。
   *
   * 只存文件名不存 URL —— 跟参考图同一条规矩，base 换了地址还能拼回来。
   * 有它才算「这条试次的片子真的在」，点开直接播本地；没有就说明还没收。
   */
  video?: string
  /**
   * 产物出处（不是产物）：怎么从 h3svc 把这一段收回来。
   * 留档成功后仍然保留，供「重收一遍」和排查用。
   */
  clip?: TemplateClip
  /** 首帧 / 封面 */
  cover?: string
  /** 白模抽帧（首 / 中 / 尾），本地画布抽的，秒出 */
  frames?: string[]
  /**
   * 白模预演录像：这一镜在灰模台上真走一遍，整段录成视频（模板资产 URL）。
   *
   * 与 `video` 是两件事，别合并：
   *   `video`      —— AI 按这条模板出的片，落在 `templates/clips/`，记的是文件名；
   *   `whiteClip`  —— 灰模自己演的，落在 `templates/assets/`，记的是可直接取的 URL。
   * 前者证明"模型听懂了"，后者证明"这一镜的走位与运镜连起来是什么样"。
   * 三张静帧说不清节奏（先推后摇还是边推边摇），录像能。
   */
  whiteClip?: string
  /** 批次号：批量出片时同一次提交的几条挂同一个号，用来在试次列表里归堆 */
  batch?: string
  verdict: 'pass' | 'usable' | 'fail' | 'unknown'
  faults: string[]
  note: string
  at: number
}

/**
 * 试次归因词表。
 *
 * 人工判定与 AI 判片共用这一份：各写一套的话，AI 选出来的故障点会有人工
 * 界面上根本没有的选项，判完还得再翻译一遍。
 */
export const TRIAL_FAULTS = [
  '没动',
  '方向错',
  '幅度过火',
  '中途变卦',
  '人崩',
  '多人粘连',
  '手穿模',
  '背景漂移'
] as const

export type TrialFault = (typeof TRIAL_FAULTS)[number]

export interface ShotTemplate {
  id: string
  name: string
  kind: TemplateKind
  /** 镜头线还是动作线：决定剧本台选用时落「镜头描述」还是「画面描述」 */
  lane: TemplateLane
  /** 分类 key：镜头 14 类 / 动作 18 类 / 自定义 */
  cat: string
  cast: TemplateCastKind
  tags: string[]

  /** 提示词模板的本体：一句可直接复用的指令 */
  line: string
  /** 画面描述：这句话下谁入画、占多大、在画面哪个位置 */
  frame: string

  /** 白模模板的站位；提示词模板按人数档取固定站位，只用于预览 */
  stage: {
    ratio: AspectId
    durationSec: number
    slots: TemplateSlot[]
    group?: { n: number; spread: number }
  }
  camera: { move: DirectorCameraMove; fov: number }

  /**
   * 提示词 —— **只有这一镜真正要人改的一段**（中文底稿）。
   *
   * 模板不接导演台，界面不再摊开整份六段式全文：主体定义、参考图、声音段
   * 都是系统按测试条件固定拼的，人只写「这一镜怎么演、怎么拍」。所以这里
   * 存的是 `detailed_description` 的正文（见 `composeBrief`），手改后
   * locked=true，结构再变也不覆盖；提交时它会被放回六段式的同一位置。
   *
   * 英文那份是**拼出来的**（见 domain/shotTemplateEn）：段名、句式、N/A 这些
   * 常量段落直接取英文常量，只有用户自己写的那几句需要译。所以这里存的是
   * 词条级译文（`lineEn` / `frameEn` / `briefEn`）而不是整篇译文 —— 换人数档、
   * 换班子、改机位都不会让它们过期，也就不会平白多出一次「待译」。
   *
   * `lineFrom` / `frameFrom` / `briefFrom` 是译那一刻中文的指纹：中文一改，
   * 旧译文作废。
   */
  prompt: {
    text: string
    locked: boolean
    /** 镜头那一句的英文 —— 提示词模板必须译的部分 */
    lineEn?: string
    lineFrom?: string
    /** 画面描述被手改过时的英文；默认那几档直接拼，不走这里 */
    frameEn?: string
    frameFrom?: string
    /** 手改过的那一段（`prompt.text`）的英文；白模与提示词模板共用 */
    briefEn?: string
    briefFrom?: string
  }

  status: TemplateStatus
  /**
   * 已加入「模板」——**人工收录**，不是验证结论。
   *
   * 为什么不能复用 `status`：status 会被试次改写（有时还自动推 live），
   * 而"这条我要不要用"是人的决定。两件事混在一个字段里，判挂一次就把一条
   * 好好的模板踢出库，谁也不敢跑了。
   *
   * 缺省（undefined）= 还在「验证中」：候选池。跑过、判过之后再手动加入。
   */
  listed?: boolean
  checks: Record<CheckKey, boolean>
  /** 本地试次，最新的在前 */
  trials: TemplateTrial[]
  /** 别人的证据（导入的库条目才有） */
  evidence?: TemplateEvidence

  ver: number
  uses: number
  source: string
  createdAt: number
  updatedAt: number
}

/* ------------------------------------------------------------------ *
 * 白模用的选项
 * ------------------------------------------------------------------ */

const MOTION_IDS: DirectorActionId[] = [
  'stand',
  'wait',
  'walk',
  'fast-walk',
  'step-forward',
  'step-back',
  'turn',
  'look-at',
  'look-back',
  'look-up',
  'speak',
  'listen',
  'nod',
  'reach',
  'hold',
  'pass-by',
  'face-to-face'
]

export const MOTION_CHOICES: Array<{ id: DirectorActionId; label: string }> = MOTION_IDS.map((id) => ({
  id,
  label: MOTION_TEMPLATES.find((m) => m.id === id)?.label ?? id
}))

export const CAMERA_CHOICES = CAMERA_TEMPLATES.map((c) => ({
  id: c.id,
  label: c.label,
  group: c.category
}))

export function motionLabel(id: DirectorActionId): string {
  return MOTION_TEMPLATES.find((m) => m.id === id)?.label ?? id
}

/** 分类标签：镜头库与动作库共用一张表 */
export function catLabel(cat: string): string {
  return CAMERA_CATEGORY_LABELS[cat] ?? ACTION_CATEGORY_LABELS[cat] ?? cat ?? '未分类'
}

export const CATEGORY_LABELS: Record<string, string> = { ...CAMERA_CATEGORY_LABELS, ...ACTION_CATEGORY_LABELS }

export const TEMPLATE_CATEGORIES: string[] = [...Object.keys(CAMERA_CATEGORY_LABELS), ...ACTION_CATEGORIES]

export function castCount(tpl: Pick<ShotTemplate, 'cast' | 'stage'>): number {
  if (tpl.cast === 'many') return tpl.stage.slots.filter((s) => s.role !== 'extra').length + (tpl.stage.group?.n ?? 6)
  return tpl.cast
}

/* ------------------------------------------------------------------ *
 * 槽位 → 站位（米）
 * ------------------------------------------------------------------ */

export const POSITION_PRESETS: Array<{ id: string; label: string; x: number; z: number }> = [
  { id: 'left-front', label: '左前景', x: -0.9, z: 0.7 },
  { id: 'left', label: '左侧', x: -1.1, z: 0 },
  { id: 'center', label: '中央', x: 0, z: 0 },
  { id: 'right', label: '右侧', x: 1.1, z: 0 },
  { id: 'right-front', label: '右前景', x: 0.9, z: 0.7 },
  { id: 'back', label: '后景', x: 0, z: -1.2 }
]

export function positionLabel(x: number, z: number): string {
  const side = x < -0.45 ? '画面左侧' : x > 0.45 ? '画面右侧' : '画面中央'
  const depth = z >= 0.45 ? '前景' : z <= -0.45 ? '后景' : '中景'
  return `${side}${depth}`
}

function motionTravel(motion: DirectorActionId): number {
  if (motion === 'walk') return 1.2
  if (motion === 'fast-walk') return 1.7
  if (motion === 'run') return 2.3
  if (motion === 'step-forward') return 0.7
  if (motion === 'step-back') return -0.7
  if (motion === 'pass-by') return 0.9
  return 0
}

const D2R = Math.PI / 180

function shift(position: Vec3, yawDeg: number, distance: number): Vec3 {
  return {
    x: position.x + Math.sin(yawDeg * D2R) * distance,
    y: position.y,
    z: position.z + Math.cos(yawDeg * D2R) * distance
  }
}

/* ------------------------------------------------------------------ *
 * 一条模板 → 一个单镜导演工程
 * ------------------------------------------------------------------ */

interface ActorSeed {
  key: string
  profileId: string
  role: 'lead' | 'support' | 'extra'
  x: number
  z: number
  faceDeg: number
  motion: DirectorActionId
  speak: boolean
}

function seedsOf(tpl: ShotTemplate): ActorSeed[] {
  const seeds: ActorSeed[] = tpl.stage.slots.map((slot) => ({
    key: slot.id,
    profileId: slot.profileId,
    role: slot.role,
    x: slot.x,
    z: slot.z,
    faceDeg: slot.faceDeg,
    motion: slot.motion,
    speak: slot.speak
  }))
  const group = tpl.stage.group
  if (tpl.cast === 'many' && group && group.n > 0) {
    const n = Math.min(12, Math.max(2, group.n))
    for (let i = 0; i < n; i += 1) {
      const t = n === 1 ? 0.5 : i / (n - 1)
      seeds.push({
        key: `grp-${i}`,
        profileId: 'p5',
        role: 'extra',
        x: (t - 0.5) * 2 * group.spread,
        z: -0.2 + (i % 3) * 0.55,
        faceDeg: (i % 2 ? 1 : -1) * (10 + (i % 4) * 8),
        motion: i % 3 === 0 ? 'walk' : 'wait',
        speak: false
      })
    }
  }
  return seeds
}

export function templateProject(tpl: ShotTemplate, cast: TemplateCastMember[] = CAST_SEED): OpenDirectorProject {
  const seeds = seedsOf(tpl)
  const elements: DirectorElement[] = seeds.map((seed) => {
    const profile = castMemberOf(cast, seed.profileId)
    const element: MannequinElement = {
      id: `el-${tpl.id}-${seed.key}`,
      kind: 'mannequin',
      name: seed.role === 'extra' ? '' : profile.name,
      position: { x: seed.x, y: 0, z: seed.z },
      rotationDeg: { x: 0, y: seed.faceDeg, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
      color: profile.color,
      visible: true,
      groupId: null,
      poseId: 'stand',
      joints: {},
      heightM: profile.heightM,
      identitySource: 'temporary',
      performanceProfileId: 'neutral'
    }
    return element
  })

  const elementStates: Record<string, DirectorElementState> = {}
  const actions: DirectorActionClip[] = []
  seeds.forEach((seed, index) => {
    const element = elements[index]
    const from = { ...element.position }
    const yaw = seed.faceDeg
    const to = shift(from, yaw, motionTravel(seed.motion))
    elementStates[element.id] = {
      position: { ...from },
      rotationDeg: { ...element.rotationDeg },
      scale: { ...element.scale },
      visible: true
    }
    actions.push({
      id: `act-${tpl.id}-${seed.key}`,
      elementId: element.id,
      action: seed.motion,
      startSec: 0,
      durationSec: tpl.stage.durationSec,
      from,
      to,
      fromRotationDeg: { ...element.rotationDeg },
      toRotationDeg: {
        ...element.rotationDeg,
        y: seed.motion === 'turn' ? yaw + 180 : yaw
      },
      templateId: seed.motion,
      source: 'template',
      keyframes: createMotionKeyframes(seed.motion, tpl.stage.durationSec, from, to)
    })
  })

  const named = seeds.filter((s) => s.role !== 'extra')
  const target: Vec3 = {
    x: named.length ? named.reduce((sum, s) => sum + s.x, 0) / named.length : 0,
    y: 1.1,
    z: named.length ? named.reduce((sum, s) => sum + s.z, 0) / named.length : 0
  }
  const distance: Record<string, number> = { '1': 3.0, '2': 3.6, '3': 4.1, '4': 4.5, many: 5.4, any: 3.6 }
  const away = distance[String(tpl.cast)] ?? 4
  const shot: DirectorSequenceShot = {
    id: `shot-${tpl.id}`,
    name: tpl.name,
    position: { x: target.x + 0.25, y: 1.95, z: target.z + away },
    target,
    fov: tpl.camera.fov,
    aspect: tpl.stage.ratio,
    createdAt: tpl.createdAt,
    startSec: 0,
    durationSec: tpl.stage.durationSec,
    cameraEnd: { position: { x: target.x + 0.25, y: 1.95, z: target.z + away }, target: { ...target }, fov: tpl.camera.fov },
    cameraMove: tpl.camera.move,
    elementStates,
    actions
  }
  Object.assign(shot, cameraPatchFromTemplate(shot, tpl.camera.move))

  const plan: DirectorPlan = {
    id: `plan-${tpl.id}`,
    name: '试拍',
    summary: `${CAST_LABEL[String(tpl.cast)]} · ${tpl.stage.durationSec.toFixed(1)}s · ${cameraTemplate(tpl.camera.move).label}`,
    createdAt: tpl.createdAt,
    shots: [shot]
  }
  return {
    version: DIRECTOR_PROJECT_VERSION,
    id: `tpl-${tpl.id}`,
    name: tpl.name,
    aspect: tpl.stage.ratio,
    elements,
    plans: [plan],
    activePlanId: plan.id,
    activeShotId: shot.id,
    currentFrame: 0,
    createdAt: tpl.createdAt,
    updatedAt: tpl.updatedAt
  }
}

/* ------------------------------------------------------------------ *
 * 槽位 → 六段式提示词
 * ------------------------------------------------------------------ */

const MOTION_PHRASE: Partial<Record<DirectorActionId, string>> = {
  stand: '站定不动，只有自然呼吸',
  wait: '原地等待，重心轻微换脚',
  walk: '缓步向前走，步幅不大',
  'fast-walk': '快步向前，目的明确',
  'step-forward': '向前迈一步，靠近对方',
  'step-back': '后退半步，拉开距离',
  turn: '原地转身，头肩先后回转',
  'look-at': '转头看向对方',
  'look-back': '回头看向身后',
  speak: '开口说话，手势克制',
  listen: '侧身倾听，身体朝说话者打开',
  nod: '点头应和',
  reach: '伸手向画外',
  hold: '双手托住身前物件',
  'pass-by': '从对方身侧走过',
  'face-to-face': '转身与对方正面相对'
}

/**
 * 主体 → <Picture N> 的编号。
 *
 * 只有**挂了参考图**的具名主体才占号，而且是按入画顺序从 1 开始 ——
 * 与导演包同一条规矩（编号必须连续、正文里出现的号必须有图）。
 * 没挂图的人不占号，提示词里也就不会写「以 <Picture N> 为准」，
 * 免得白模准了、出片却指向一张不存在的图。
 */
export function picturePlan(
  named: Array<{ profileId: string }>,
  cast: TemplateCastMember[]
): Map<string, number> {
  const out = new Map<string, number>()
  let n = 0
  for (const seed of named) {
    const member = castMemberOf(cast, seed.profileId)
    if (!member.refs.length || out.has(member.id)) continue
    n += 1
    out.set(member.id, n)
  }
  return out
}

/** 引用段：与剧本台的写法一致，出片时它就是「这些图锁住长相」的那一句 */
function castReferenceSection(pictures: Map<string, number>, cast: TemplateCastMember[]): string {
  const refs = [...pictures.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([memberId, pictureN]) => {
      const m = castMemberOf(cast, memberId)
      return {
        assetId: m.refs[0].id,
        pictureN,
        entityId: null,
        name: m.name,
        desc: [m.look, m.wear].filter(Boolean).join(', ')
      }
    })
  if (!refs.length) return ''
  return [REF_SECTION_TITLE, ...referenceLines(refs, true)].join('\n')
}

function subjectLine(
  member: TemplateCastMember,
  index: number,
  speak: boolean,
  picture?: number
): string {
  const voice = speak && member.voice ? `, ${member.voice}` : ''
  const lock = picture ? `，外观与服装以 <Picture ${picture}> 为准` : ''
  return `<Subject ${index + 1}> is ${member.name}, ${member.look}, ${member.wear}${voice}${lock} (S${index + 1})`
}

/**
 * 这一镜的可编辑正文 —— 界面上唯一摊开给人改的一段。
 *
 * 模板不接导演台，所以不再把 subject_definitions / summary / retention /
 * 声音段整份摊在界面上：那些段落由测试条件固定拼装，人改了反而对不上。
 * 真正该人写的是「谁在哪、做什么、机位怎么走」，也就是六段式里
 * `detailed_description` 的正文；手改后就把它放回原位（见 composePrompt）。
 */
export function composeBrief(tpl: ShotTemplate, cast: TemplateCastMember[] = CAST_SEED): string {
  return tpl.kind === 'prompt' ? briefPrompt(tpl) : briefWhite(tpl)
}

/** 提示词模板：那句话是本体，画面描述是它的测试条件投影 */
function briefPrompt(tpl: ShotTemplate): string {
  return [
    `镜头：${tpl.line.trim() || '（还没写指令）'}`,
    `画面：${(tpl.frame || defaultFrame(tpl.cast, tpl.stage.group?.n)).trim()}`
  ].join('\n')
}

export interface WhiteBriefParts {
  /** 站位、动作与连续性：落到这一拍的「画面描述」 */
  stage: string
  /** 机位运动：落到这一拍的「镜头描述」 */
  camera: string
}

/**
 * 白模模板：槽位是唯一事实，这段是它的文字投影。
 *
 * 只写**这一镜怎么演、怎么拍**，不写这一条测试的条件：
 *   - 主体用 `<Subject N>`，不写班子里的名字 —— 换项目、换人照样成立；
 *   - 背景人群不写人数 —— 人数是白模预演的测试条件，不是模板的方向；
 *   - 机位只写运动本身，不写时长 / 画幅 / 视角 —— 那三项由工作流参数与
 *     时长折帧决定，写进正文只会和实际出片打架。
 * 这样这段可以直接搬到任何环境、任何角色上使用。
 *
 * `labelOf` 让调用方把模板的槽位 1..k 对到**本拍**的主体：
 * 返回字符串就替换掉 `<Subject N>`，返回 null 就连这一行一起删掉
 * （本拍没有这么多主体，留着就是一句指向空气的话）。
 */
export function whiteBriefParts(
  tpl: ShotTemplate,
  labelOf?: (index: number) => string | null
): WhiteBriefParts {
  const seeds = seedsOf(tpl)
  const named = seeds.filter((s) => s.role !== 'extra')
  const group = tpl.cast === 'many' ? tpl.stage.group : null
  const label = (index: number) => (labelOf ? labelOf(index) : `<Subject ${index + 1}>`)
  const stage: string[] = []

  named.forEach((seed, index) => {
    const who = label(index)
    if (who == null) return
    const phrase = MOTION_PHRASE[seed.motion] ?? motionLabel(seed.motion)
    stage.push(
      `${who} 站在${positionLabel(seed.x, seed.z)}，朝向${seed.faceDeg === 0 ? '镜头' : seed.faceDeg > 0 ? '画面右侧' : '画面左侧'}，${phrase}。`
    )
  })
  const first = named.length ? label(0) : null
  if (group && first) {
    stage.push(`背景人群在${first}身后横向散布，只做缓慢走动与等待，不抢主体、不看镜头。`)
  }
  if (stage.length) {
    stage.push('面朝方向与站位在整镜内保持连续，人物不瞬移、不穿过彼此。')
  }

  const cam = cameraTemplate(tpl.camera.move)
  return {
    stage: stage.join('\n'),
    camera: `摄影机：${cam.label}，${cam.description}；一镜到底，中途不切镜、不重置机位。`
  }
}

/** 卡片上给人看的那一份：站位在前、机位在后，和剧本台的字段顺序一致 */
function briefWhite(tpl: ShotTemplate): string {
  const { stage, camera } = whiteBriefParts(tpl)
  return [stage, camera].filter(Boolean).join('\n')
}

/** 旧库里的 `prompt.text` 存的是整份六段式：升级时只留下可编辑的那一段 */
export function briefFromComposed(text: string): string {
  const hit = text.match(
    /detailed_description:\s*([\s\S]*?)(?:\n\s*overall_soundscape:|\n\s*non_diegetic_music:|$)/
  )
  return (hit ? hit[1] : text).trim()
}

export function composePrompt(tpl: ShotTemplate, cast: TemplateCastMember[] = CAST_SEED): string {
  return tpl.kind === 'prompt' ? composePromptTemplate(tpl, cast) : composePromptWhite(tpl, cast)
}

/** 白模模板：槽位是唯一事实，提示词是它的文字投影 */
function composePromptWhite(tpl: ShotTemplate, cast: TemplateCastMember[]): string {
  const seeds = seedsOf(tpl)
  const named = seeds.filter((s) => s.role !== 'extra')
  const group = tpl.cast === 'many' ? tpl.stage.group : null
  const pictures = picturePlan(named, cast)
  const lines: string[] = []
  // 人改过就用他写的那段；没改过就按槽位现拼（两份说的是同一件事）
  const brief = tpl.prompt.locked && tpl.prompt.text.trim() ? tpl.prompt.text.trim() : briefWhite(tpl)

  lines.push('subject_definitions:')
  if (!named.length) lines.push('（本模板只用背景人群，不定义具名主体）')
  named.forEach((seed, index) => {
    const member = castMemberOf(cast, seed.profileId)
    lines.push(subjectLine(member, index, seed.speak, pictures.get(member.id)))
  })
  if (group) {
    lines.push(`<Subject ${named.length + 1}> 是背景人群，约 ${group.n} 人，面目不强调，穿素色便装，只作为环境人流。`)
  }

  lines.push('', 'summary:')
  lines.push(
    pictures.size
      ? '[reference generation] 本镜为模板试拍：主体由上方 subject_definitions 的文本与末尾参考图共同定义（长相、服装以参考图为准），站位与动作由模板槽位写死，一镜到底。'
      : '[reference generation] 本镜为模板试拍：主体只由上方 subject_definitions 的纯文本定义，不使用参考图、不生成关键帧，只按下方一条模板指令演出。'
  )

  lines.push('', 'retention_analysis:')
  if (!named.length) lines.push('无具名主体需要保持。')
  named.forEach((_seed, index) => {
    lines.push(
      `<Subject ${index + 1}> (appears in [Shot 1]): fully_preserved - 外观、服装与音色按 subject_definitions 完整保留，不随模板改变。`
    )
  })

  lines.push('', 'detailed_description:', ...brief.split('\n'))

  lines.push('', 'overall_soundscape:', 'N/A', '', 'non_diegetic_music:', 'N/A')
  const refSection = castReferenceSection(pictures, cast)
  if (refSection) lines.push('', refSection)
  return lines.join('\n')
}

/**
 * 提示词模板：一句话是唯一事实。
 *
 * 结构与剧本台导演包一致，`detailed_description` 里只放两行 ——
 * 「镜头：<模板原文>」与「画面：<画面描述>」。模板本身不管人物、场景、光，
 * 那些由测试班子和测试棚固定下来，换项目时由调用方替换。
 */
function composePromptTemplate(tpl: ShotTemplate, cast: TemplateCastMember[]): string {
  const seeds = seedsOf(tpl)
  const named = seeds.filter((s) => s.role !== 'extra')
  const group = tpl.cast === 'many' ? tpl.stage.group : null
  const pictures = picturePlan(named, cast)
  const lines: string[] = []
  // 与白模同一条：手改过就用他写的那段，没改过就按指令 + 画面描述现拼
  const brief = tpl.prompt.locked && tpl.prompt.text.trim() ? tpl.prompt.text.trim() : briefPrompt(tpl)

  lines.push('subject_definitions:')
  named.forEach((seed, index) => {
    const member = castMemberOf(cast, seed.profileId)
    lines.push(subjectLine(member, index, seed.speak, pictures.get(member.id)))
  })
  if (group) {
    lines.push(`<Subject ${named.length + 1}> 是背景人群，约 ${group.n} 人，面目不强调，穿素色便装，只作为环境人流。`)
  }

  lines.push('', 'summary:')
  lines.push(
    pictures.size
      ? `[reference generation] ${named.length} 个主体由上方 subject_definitions 的文本与末尾参考图共同定义（长相、服装以参考图为准）；本段不生成关键帧、不合成镜头，只按下方一条模板指令演出。场景为${TEST_SCENE}。`
      : `[reference generation] ${named.length ? `${named.length} 个` : ''}主体只由上方 subject_definitions 的纯文本定义；本段不使用参考图、不生成关键帧、不合成镜头，只按下方一条模板指令演出。场景为${TEST_SCENE}。`
  )

  lines.push('', 'retention_analysis:')
  named.forEach((_seed, index) => {
    lines.push(
      `<Subject ${index + 1}> (appears in [Shot 1]): fully_preserved - 外观、服装与音色按 subject_definitions 完整保留，不随模板改变。`
    )
  })

  lines.push('', 'detailed_description:', ...brief.split('\n'))

  lines.push('', 'overall_soundscape:', 'N/A', '', 'non_diegetic_music:', 'N/A')
  const refSection = castReferenceSection(pictures, cast)
  if (refSection) lines.push('', refSection)
  return lines.join('\n')
}

export function promptOf(tpl: ShotTemplate, cast: TemplateCastMember[] = CAST_SEED): string {
  return tpl.prompt.locked ? tpl.prompt.text : composeBrief(tpl, cast)
}

/* ------------------------------------------------------------------ *
 * 「看的那一份」与「交的那一份」
 *
 * `promptOf` 出来的是中文底稿，只该出现在界面上（人读得懂、改得动）。
 * 真提交给模型的是英文终稿，和剧本台完全同一条规矩：中文只用于看，
 * 出片喂英文（见 domain/lang 的 promptFields 与 rules 的 lang:cjk-outside-d）。
 *
 * 英文没有「从中文推出来」的写法 —— 只能翻。所以它单独存一份，
 * 并用指纹记住翻译时的中文长什么样：中文一改，旧译文自动作废，
 * 而不是悄悄把上一版的英文交出去（那才会出现「改了却跑的还是老样子」）。
 * ------------------------------------------------------------------ */

/** 够用来判断「这段中文改没改过」，不是加密 */
export function promptDigest(text: string): string {
  const s = text.trim()
  let h = 5381
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

export type PromptEnState = 'ok' | 'missing' | 'stale'

/*
 * 英文终稿的「生成」不在这个文件里 —— 它是拼出来的，见 domain/shotTemplateEn
 * 的 composePromptEn / promptEnOf / promptEnState。
 *
 * 这里只留中文底稿那一侧：promptOf 出中文，promptDigest 给词条记指纹。
 */

/* ------------------------------------------------------------------ *
 * 提示词模板：默认画面描述
 *
 * 为什么要有这一栏：一句话只讲摄影机怎么动，但出片时模型还得知道画里站着谁、
 * 各占多大。这不是模板的一部分（模板要跨项目复用），是测试条件的投影。
 * ------------------------------------------------------------------ */

/**
 * 多人档的默认人数。
 *
 * 站位、白模人群、中英文画面描述都从 `stage.group.n` 取数 —— 这三处以前
 * 各写各的（结构默认 6、画面文案 8），用户看到的是「背景约 8 人」，
 * 白模里却只站 6 个。缺省值只留这一处。
 */
export const MANY_DEFAULT_N = 6

export function defaultFrame(cast: TemplateCastKind, groupN = MANY_DEFAULT_N): string {
  if (cast === 1) return '<Subject 1> 位于画面中央，中景，占画幅约三分之一，背景干净、没有其他人。'
  if (cast === 2)
    return '<Subject 1> 在画面中央偏左，<Subject 2> 在其右侧约一步；两人同框中景，都不遮挡对方的脸。'
  if (cast === 3)
    return '<Subject 1> 在前景中偏左，<Subject 2> 在其右，<Subject 3> 在两人身后中部；三人同框中景偏向全景。'
  if (cast === 4)
    return '四人在画面内横向排开，<Subject 4> 站在最右侧半步靠后；中全景，彼此不重叠。'
  if (cast === 'many')
    return `两位主体在前景，背景约 ${groupN} 人横向散布、疏密不匀；全景，人群不遮挡主体。`
  // 五档都在上面覆盖了；留一句兜底只为类型完整，实际走不到
  return '<Subject 1> 位于画面中央，中景，占画幅约三分之一，背景干净、没有其他人。'
}
/**
 * 换人数档（试拍台与生成模块共用）。
 *
 * 只重建站位与画面描述 —— 那句指令一个字不动。画面描述若还是上一档的默认
 * 文案就跟着换；用户手改过就留着，别把他的话覆盖掉。
 */
export function recastTemplate(tpl: ShotTemplate, cast: TemplateCastKind): void {
  const previousDefault = defaultFrame(tpl.cast, tpl.stage.group?.n)
  tpl.cast = cast
  tpl.stage.slots = defaultSlots(cast)
  tpl.stage.group = cast === 'many' ? (tpl.stage.group ?? { n: MANY_DEFAULT_N, spread: 1.8 }) : undefined
  if (!tpl.frame.trim() || tpl.frame.trim() === previousDefault.trim()) {
    tpl.frame = defaultFrame(cast, tpl.stage.group?.n)
  }
}

/** 提示词模板的固定站位：只为白模预览与 subject_definitions 服务，界面不让人调 */
export function defaultSlots(cast: TemplateCastKind): TemplateSlot[] {
  const make = (castKey: TemplateCast): TemplateSlot[] => {
    if (castKey === 'many') {
      return [
        slot('lead', 'p1', [-0.9, 0.4], -20, 'wait'),
        slot('lead', 'p2', [0.9, 0.4], 20, 'wait')
      ]
    }
    return Array.from({ length: castKey }, (_, i) => {
      if (castKey === 1) return slot('lead', 'p1', [0, 0], 0, 'wait')
      if (castKey === 2) return slot(i === 0 ? 'lead' : 'support', `p${i + 1}`, [-0.9 + i * 1.8, 0], 0, 'wait')
      if (castKey === 3) {
        const pos: Array<[number, number]> = [
          [-1.0, 0.4],
          [0.9, 0.2],
          [0, -1.0]
        ]
        return slot(i === 0 ? 'lead' : 'support', `p${i + 1}`, pos[i], 0, 'wait')
      }
      const pos: Array<[number, number]> = [
        [-1.35, 0.2],
        [-0.45, 0],
        [0.45, 0],
        [1.35, 0.2]
      ]
      return slot(i === 0 ? 'lead' : 'support', `p${i + 1}`, pos[i], 0, 'wait')
    })
  }
  return make(cast)
}

/* ------------------------------------------------------------------ *
 * 校验 / 新建
 * ------------------------------------------------------------------ */

export function validateTemplate(tpl: ShotTemplate): string[] {
  const issues: string[] = []
  if (!tpl.name.trim()) issues.push('模板还没有名字')
  if (tpl.stage.durationSec < 1 || tpl.stage.durationSec > 15) issues.push('时长要在 1–15 秒之间')

  if (tpl.kind === 'prompt') {
    if (!tpl.line.trim()) issues.push('提示词模板还没写指令')
    if (tpl.line.length > 120) issues.push('指令超过 120 字，模型会开始漏执行（建议 ≤ 60 字）')
  } else {
    if (tpl.cast !== 'many' && tpl.stage.slots.length !== tpl.cast)
      issues.push(`${CAST_LABEL[String(tpl.cast)]}档需要正好 ${tpl.cast} 个槽位`)
    if (tpl.stage.slots.length && tpl.stage.slots.every((s) => !s.x && !s.z)) issues.push('所有主体都站在同一点上，白模会穿模')
    if (!tpl.stage.slots.length) issues.push('还没有任何主体')
  }
  return issues
}

export function checksPassed(tpl: ShotTemplate): boolean {
  return checksFor(tpl.kind).every((c) => tpl.checks[c.key])
}

function slot(
  role: TemplateSlot['role'],
  profileId: string,
  pos: [number, number],
  faceDeg: number,
  motion: DirectorActionId,
  speak = false
): TemplateSlot {
  return {
    id: `s-${role}-${profileId}-${Math.round(pos[0] * 10)}-${Math.round(pos[1] * 10)}`,
    role,
    profileId,
    x: pos[0],
    z: pos[1],
    faceDeg,
    motion,
    speak
  }
}

export function emptyTemplate(kind: TemplateKind = 'white', cast: TemplateCastKind = 1): ShotTemplate {
  const now = Date.now()
  return {
    id: `tpl_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name: kind === 'prompt' ? '新的提示词模板' : `${CAST_LABEL[String(cast)]}新模板`,
    kind,
    // 新建的一律按镜头线起手：这个字段决定它填哪一栏，改成动作要人明确选一次
    lane: 'camera',
    cat: '',
    cast,
    tags: [],
    line: '',
    frame: kind === 'prompt' ? defaultFrame(cast) : '',
    stage: {
      ratio: '16:9',
      durationSec: 4,
      slots: defaultSlots(cast),
      group: cast === 'many' ? { n: MANY_DEFAULT_N, spread: 1.8 } : undefined
    },
    camera: { move: 'static', fov: 40 },
    prompt: { text: '', locked: false },
    status: 'draft',
    checks: emptyChecks(),
    trials: [],
    ver: 0,
    uses: 0,
    source: 'manual',
    createdAt: now,
    updatedAt: now
  }
}

/* ------------------------------------------------------------------ *
 * 预置白模模板（15 条）
 *
 * 只做「骨架正确」的：真正好不好看要在试拍台里看，不在这里假装已验证。
 * 已入库那几条是演示状态机用的，checks 全真、ver 1。
 * ------------------------------------------------------------------ */

interface WhiteSeedSpec {
  name: string
  cast: TemplateCast
  cat: string
  move: DirectorCameraMove
  duration: number
  fov?: number
  slots: TemplateSlot[]
  group?: { n: number; spread: number }
  checks?: Partial<Record<CheckKey, boolean>>
  status?: TemplateStatus
  tags?: string[]
}

const WHITE_SEED_SPECS: WhiteSeedSpec[] = [
  {
    name: '固定中景 · 单人等待',
    cast: 1,
    cat: 'static',
    move: 'static',
    duration: 3,
    slots: [slot('lead', 'p1', [0, 0], 0, 'wait')],
    checks: { blocking: true, camera: true },
    status: 'live',
    tags: ['定场', '待机']
  },
  {
    name: '缓推 · 单人抬眼',
    cast: 1,
    cat: 'push',
    move: 'push',
    duration: 3.5,
    slots: [slot('lead', 'p1', [0, 0.2], 0, 'look-up')],
    tags: ['情绪', '推近']
  },
  {
    name: '半环绕 · 单人转身',
    cast: 1,
    cat: 'orbit',
    move: 'orbit',
    duration: 4,
    slots: [slot('lead', 'p2', [0, 0], 0, 'turn')],
    tags: ['揭示', '环绕']
  },
  {
    name: '侧向跟拍 · 单人快步',
    cast: 1,
    cat: 'track',
    move: 'tracking',
    duration: 3,
    slots: [slot('lead', 'p2', [0, 0], 90, 'fast-walk')],
    checks: { blocking: true },
    tags: ['行动', '跟拍']
  },
  {
    name: '过肩静止 · 双人对话',
    cast: 2,
    cat: 'static',
    move: 'static',
    duration: 4,
    slots: [slot('lead', 'p1', [-0.9, 0.7], 30, 'speak', true), slot('support', 'p2', [0.9, 0.2], -30, 'listen')],
    checks: { blocking: true, camera: true },
    status: 'live',
    tags: ['对话', '过肩']
  },
  {
    name: '右横移 · 双人并肩',
    cast: 2,
    cat: 'track',
    move: 'truck-right',
    duration: 3.5,
    slots: [slot('lead', 'p1', [-0.7, 0], 0, 'walk'), slot('support', 'p2', [0.7, 0], 0, 'walk')],
    tags: ['同行', '横移']
  },
  {
    name: '拉远 · 双人僵持',
    cast: 2,
    cat: 'pull',
    move: 'pull',
    duration: 4,
    slots: [slot('lead', 'p2', [-0.8, 0], 20, 'step-back'), slot('support', 'p3', [0.8, 0], -20, 'hold')],
    tags: ['对峙', '拉远']
  },
  {
    name: '左弧线 · 双人交错',
    cast: 2,
    cat: 'orbit',
    move: 'arc-left',
    duration: 4.5,
    slots: [slot('lead', 'p1', [-0.6, 0], 0, 'pass-by'), slot('support', 'p4', [0.6, 0.3], 0, 'walk')],
    tags: ['错身', '弧线']
  },
  {
    name: '三人对话 · 中景站定',
    cast: 3,
    cat: 'static',
    move: 'static',
    duration: 4.5,
    slots: [
      slot('lead', 'p1', [-1, 0.5], 15, 'speak', true),
      slot('support', 'p2', [0.9, 0.2], -15, 'listen'),
      slot('support', 'p3', [0, -1], 0, 'wait')
    ],
    checks: { blocking: true },
    tags: ['对话', '三人']
  },
  {
    name: '缓推 · 三人围拢',
    cast: 3,
    cat: 'push',
    move: 'push',
    duration: 4,
    slots: [
      slot('lead', 'p1', [0, 0.6], 0, 'step-forward'),
      slot('support', 'p2', [-1.1, 0], 30, 'step-forward'),
      slot('support', 'p3', [1.1, 0], -30, 'step-forward')
    ],
    tags: ['围拢', '推近']
  },
  {
    name: '升镜 · 三人散开',
    cast: 3,
    cat: 'lift',
    move: 'crane-up',
    duration: 5,
    slots: [
      slot('lead', 'p1', [0, 0.3], 0, 'turn'),
      slot('support', 'p2', [-1.2, -0.2], 0, 'walk'),
      slot('support', 'p4', [1.2, -0.2], 0, 'walk')
    ],
    checks: { blocking: true, camera: true },
    tags: ['离散', '升镜']
  },
  {
    name: '四人一字 · 右横移',
    cast: 4,
    cat: 'track',
    move: 'truck-right',
    duration: 4.5,
    slots: ['p1', 'p2', 'p3', 'p4'].map((id, i) =>
      slot(i === 0 ? 'lead' : 'support', id, [-1.35 + i * 0.9, 0], 0, 'stand')
    ),
    tags: ['群像', '横移']
  },
  {
    name: '四人围拢 · 降镜',
    cast: 4,
    cat: 'lift',
    move: 'crane-down',
    duration: 5,
    slots: [
      slot('lead', 'p1', [0, 0.7], 0, 'speak', true),
      slot('support', 'p2', [-1, 0], 30, 'look-at'),
      slot('support', 'p3', [1, 0], -30, 'listen'),
      slot('support', 'p4', [0, -1], 0, 'wait')
    ],
    checks: { blocking: true, camera: true },
    tags: ['围坐', '降镜']
  },
  {
    name: '人群穿行 · 跟拍',
    cast: 'many',
    cat: 'track',
    move: 'follow',
    duration: 5,
    slots: [slot('lead', 'p1', [-0.4, 0.8], 0, 'walk'), slot('lead', 'p2', [0.6, 0.4], 10, 'fast-walk')],
    group: { n: 8, spread: 1.9 },
    checks: { blocking: true },
    tags: ['街头', '人流']
  },
  {
    name: '人群全景 · 摇臂升起',
    cast: 'many',
    cat: 'lift',
    move: 'jib-up',
    duration: 6,
    slots: [slot('lead', 'p1', [0, 0.5], 0, 'stand'), slot('support', 'p3', [0.9, -0.4], -20, 'wait')],
    group: { n: 12, spread: 2.4 },
    tags: ['全景', '群像']
  }
]

export function seedWhiteTemplates(): ShotTemplate[] {
  const now = Date.now()
  return WHITE_SEED_SPECS.map((spec, index) => {
    const tpl: ShotTemplate = {
      ...emptyTemplate('white', spec.cast),
      id: `tpl_white_${index + 1}`,
      name: spec.name,
      lane: 'camera',
      cat: spec.cat,
      tags: spec.tags ?? [],
      cast: spec.cast,
      stage: { ratio: '16:9', durationSec: spec.duration, slots: spec.slots, group: spec.group },
      camera: { move: spec.move, fov: spec.fov ?? 40 },
      checks: { ...emptyChecks(), ...spec.checks },
      status: spec.status ?? 'draft',
      ver: spec.status === 'live' ? 1 : 0,
      source: 'seed',
      createdAt: now - (WHITE_SEED_SPECS.length - index) * 3600_000,
      updatedAt: now - (WHITE_SEED_SPECS.length - index) * 3600_000
    }
    tpl.prompt.text = composeBrief(tpl)
    return tpl
  })
}

/* ------------------------------------------------------------------ *
 * 导入：150 条镜头指令 + 134 条动作指令 → 提示词模板
 *
 * 这批是真正在用的库，字段原样带进来：
 *   c 分类 / t 标题 / k 中英别名（进 tags，供搜索）/ p 正文 / s 来源 / tag2 证据等级
 * 动作批还带 q（别人原文）、ev（那次结果）、sw（可替换槽）。这些一律进 evidence，
 * 与本地试次分家 —— 库里最忌讳的就是拿别人的「实测」当自己的结论。
 * ------------------------------------------------------------------ */

/** 分类 key → 白模预览用的运镜（只影响预览，不影响提示词正文） */
const CAT_TO_MOVE: Record<string, DirectorCameraMove> = {
  static: 'static',
  push: 'push',
  pull: 'pull',
  pan: 'pan-left',
  track: 'tracking',
  lift: 'crane-up',
  orbit: 'orbit',
  focus: 'static',
  combo: 'tracking',
  angle: 'static',
  pace: 'follow',
  land: 'static',
  shake: 'handheld',
  combat: 'handheld',
  open: 'static',
  strike: 'handheld',
  kick: 'handheld',
  evade: 'handheld',
  grapple: 'handheld',
  weapon: 'handheld',
  impact: 'handheld',
  group: 'tracking',
  settle: 'static',
  fxcharge: 'static',
  fxstrike: 'handheld',
  fximpact: 'handheld',
  fxtrail: 'tracking',
  fxguard: 'static',
  fxenv: 'crane-up',
  fxtime: 'static',
  fxfinal: 'pull'
}

/**
 * 从正文推断适用人数。
 *
 * 只有五档，判不出来的一律按**单人**：单人是最小主体数，不会凭空造出一个
 * 角色来；要按双人 / 三人跑，在试拍台切一档即可（那句指令一个字不动）。
 * 「人群 / 双方」这类词才往上收窄 —— 单个「对方」不算，「停住等对方先动」
 * 仍是一个人的动作。
 */
export function inferCast(text: string): TemplateCastKind {
  if (/人群|人流|数人|四方|围拢|多主体|一队|一排人/.test(text)) return 'many'
  if (/四人/.test(text)) return 4
  if (/三人/.test(text)) return 3
  if (/双方|两人|彼此|另一方|面对面|交错|错身|对峙/.test(text)) return 2
  return 1
}

/**
 * 逐条人工核对后固化下来的覆盖表（标题 → 真实人数）。
 *
 * 正则按子串命中，有七条会判错：
 *   - 「多个主体 / 多人同框」这类镜头指令正文里根本没有「人群/围拢」字样，
 *     但画面要求的就是多人群像；
 *   - 「带倒身后一人」是三人（出拳者+被击者+身后一人），正则只看到「两人」；
 *   - 「前排两人+后排两人+居中者」共五人，「四人都纳进正面」的「四人」被截走；
 *   - 「两侧来势擦过居中者」是三人，「彼此错开」说的是两条来势不是两个人；
 *   - 「每转一次身只处理一名来者」是 1 对多，正文没有任何命中词。
 * 其余 277 条逐条读过：150 条镜头指令全是纯机位语言（主体单数指代）按单人，
 * 动作库「一方…另一方…」严格两角色按双人，群战「围拢」批按多人 —— 都不需要覆盖。
 */
const CAST_OVERRIDES: Record<string, TemplateCastKind> = {
  高位俯视看站位: 'many',
  多人同框环绕: 'many',
  撞退连锁: 3,
  逐个应对: 'many',
  前后分层: 'many',
  同时近失: 3
}

export function inferCastFor(name: string, text: string): TemplateCastKind {
  const hit = CAST_OVERRIDES[name]
  if (hit) return hit
  return inferCast(text)
}

function toPromptTemplate(
  src: { c: string; t: string; k: string; p: string; s: string; tag2: string },
  id: string,
  lane: TemplateLane,
  extra?: { quote?: string; result?: string; swap?: string },
  order = 0
): ShotTemplate {
  const cast = inferCastFor(src.t, src.p)
  const now = Date.now() - order * 1000
  return {
    id,
    name: src.t,
    kind: 'prompt',
    lane,
    cat: src.c,
    cast,
    tags: src.k ? src.k.split(/\s*\/\s*/).filter(Boolean) : [],
    line: src.p,
    frame: defaultFrame(cast),
    stage: {
      ratio: '16:9',
      durationSec: 4,
      slots: defaultSlots(cast),
      group: cast === 'many' ? { n: MANY_DEFAULT_N, spread: 1.8 } : undefined
    },
    camera: { move: CAT_TO_MOVE[src.c] ?? 'static', fov: 40 },
    prompt: { text: '', locked: false },
    status: 'draft',
    checks: emptyChecks(),
    trials: [],
    evidence: { src: src.s, tag: src.tag2, ...extra },
    ver: 0,
    uses: 0,
    source: 'library',
    createdAt: now,
    updatedAt: now
  }
}

export function importCameraTemplates(): ShotTemplate[] {
  return CAMERA_LIBRARY.map((c, i) =>
    toPromptTemplate(c, `tpl_cam_${String(i + 1).padStart(3, '0')}`, 'camera', undefined, i)
  )
}

export function importActionTemplates(): ShotTemplate[] {
  return ACTION_TEMPLATES.map((a, i) =>
    toPromptTemplate(
      a,
      `tpl_act_${String(i + 1).padStart(3, '0')}`,
      'action',
      { quote: a.q, result: a.ev, swap: a.sw },
      CAMERA_LIBRARY.length + i
    )
  )
}

export function seedPromptTemplates(): ShotTemplate[] {
  const list = [...importCameraTemplates(), ...importActionTemplates()]
  list.forEach((tpl) => {
    tpl.prompt.text = composeBrief(tpl)
  })
  return list
}

export function seedTemplates(): ShotTemplate[] {
  return [...seedWhiteTemplates(), ...seedPromptTemplates()]
}
