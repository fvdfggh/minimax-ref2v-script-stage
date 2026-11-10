import { isVoiceOnly } from '@/domain/types'
import type { Beat, Entity, FieldSchema, Group } from '@/domain/types'
import type { ChatMessage } from './types'

/* ------------------------------------------------------------------ *
 * 阶段意见 —— 把自然语言诉求变成可审查的结构化补丁
 *
 * 设计要点：
 *  1. 模型只输出补丁，不输出整份改好的内容。整份改写会顺手润色没被点到的
 *     地方，用户根本看不出改了什么。
 *  2. 定位一律用「序号」而不是 id。模型抄不透明 id 极容易抄错，
 *     而序号就是它在清单里看到的东西。
 *  3. 应用顺序固定：实体 → 片段 → 分组 → 段字段；
 *     一旦动了片段或分组，段字段补丁就作废（系统会让受影响的段重新生成），
 *     避免模型按旧结构算出来的段号被套到新结构上。
 * ------------------------------------------------------------------ */

export type AdviceStage =
  | 'subjects'
  | 'split'
  | 'enrich'
  | 'previs'
  | 'assemble'
  | 'complete'
  | 'localize'
  | 'sync'
  | 'deliver'

export const ADVICE_STAGE_LABEL: Record<AdviceStage, string> = {
  subjects: '主体登记',
  split: '① 拆解',
  enrich: '② 细节填充',
  previs: '白模预演',
  assemble: '③ 组合与缝合',
  complete: '③ 字段补全',
  localize: '④ 中英本地化',
  sync: '同步',
  deliver: '⑤ 交付'
}

/** 本阶段的"主场"职责：模型越级改别的对象时，要有意识这是越级 */
const STAGE_DUTY: Record<AdviceStage, string> = {
  subjects: '主体的新增 / 删除 / 改名、类型（角色 / 场景 / 道具）、是否说话、音色、长相、服装。分镜与段字段不在这里，去对应阶段。',
  split: '片段的新增 / 删除 / 拆分、标题、类型（kind）、台词原文、场景与主体绑定。实体登记不在这里，在「主体登记」页。',
  enrich: '每个镜头的镜头描述 direction（景别 / 机位，默认固定机位）、画面 visualDesc、聚焦主体 focus、说话人、主体与场景绑定。',
  previs: '白模预演里的机位（位置 / 注视点 / 视角 / 运镜）、人物站位与朝向、动作片段的新增 / 删除 / 调整。分镜文字与组合结构不在这里。',
  assemble: '分段的边界（在哪一刀切开、哪几段合并）、某段是否引用上一段。',
  complete: '各段模型字段的内容：summary / overall_soundscape / non_diegetic_music。',
  localize: '英文词条（实体名 / 音色 / 外观、片段标题 / 运镜 / 画面）与各段的英文模型字段。',
  sync: '中文工作稿与英文终稿之间对不齐的段字段：只改该重译或该回写的那一侧。',
  deliver: '按校验结果收尾：字段写法的违规项、以及需要回上游调整的结构问题。'
}

/* --------------------------- 补丁结构 --------------------------- */

/**
 * 补丁一律是「部分」的：
 *   字段不出现 = 不改（默认）
 *   字段为 null = 清空
 *   字段有值   = 改成这个值
 * 所以模型只该返回真正要改的那几个字段，不要把整个对象抄一遍。
 */
export interface AdviceBeatPatch {
  op: 'update' | 'insert' | 'delete'
  /** 片段序号，1 起，对应下方清单里的编号。update / delete 必填 */
  index?: number
  /** insert：插在这个序号之后；0 表示插到最前面 */
  afterIndex?: number
  title?: string | null
  kind?: string
  dialogue?: string | null
  direction?: string | null
  visualDesc?: string | null
  /** 下面几项填实体「名称」，不是 id；null 表示解绑 */
  scene?: string | null
  entities?: string[]
  speaker?: string | null
  focus?: string | null
  /** 本地化阶段用：英文词条 */
  titleEn?: string | null
  directionEn?: string | null
  visualDescEn?: string | null
  reason?: string
}

/**
 * 「分块选中」的字段块词表。
 *
 * 细节填充页让用户先勾"这次要改哪些块"（镜头描述 / 画面描述 / 场景 / 主体…），
 * 模型只被允许输出这些字段的补丁。这里同时是 UI 的 chips 顺序和硬过滤白名单，
 * 两边不能各写一份 —— 否则界面上没勾的字段照样会被模型改掉。
 */
export const ADVICE_BEAT_BLOCKS = [
  { key: 'direction', label: '镜头描述' },
  { key: 'visualDesc', label: '画面描述' },
  { key: 'scene', label: '场景' },
  { key: 'entities', label: '主体' },
  { key: 'speaker', label: '说话人' },
  { key: 'focus', label: '聚焦' },
  { key: 'title', label: '标题' },
  { key: 'kind', label: '类型' },
  { key: 'dialogue', label: '台词' }
] as const

export type AdviceBeatBlock = (typeof ADVICE_BEAT_BLOCKS)[number]['key']

export const ADVICE_BEAT_BLOCK_KEYS: AdviceBeatBlock[] = ADVICE_BEAT_BLOCKS.map((b) => b.key)

export const ADVICE_BEAT_BLOCK_LABEL: Record<AdviceBeatBlock, string> = Object.fromEntries(
  ADVICE_BEAT_BLOCKS.map((b) => [b.key, b.label])
) as Record<AdviceBeatBlock, string>

export interface AdviceEntityPatch {
  op: 'update' | 'insert' | 'delete'
  /** 用名称定位；insert 时是新实体的名字 */
  name: string
  type?: string
  kind?: 'speaking' | 'non_speaking'
  voiceDesc?: string | null
  textDesc?: string | null
  /** 穿什么 / 体型。与 textDesc 分开：头部图只读长相，三视图才读这一段 */
  costumeDesc?: string | null
  nameEn?: string | null
  voiceDescEn?: string | null
  textDescEn?: string | null
  costumeDescEn?: string | null
  reason?: string
}

export interface AdviceGroupPatch {
  op: 'split' | 'merge' | 'refPrev'
  /** split：在第 N 个片段之前切开（片段序号，1 起） */
  atBeatIndex?: number
  /** merge：第 fromSegment 段到第 toSegment 段合并（段号 1 起） */
  fromSegment?: number
  toSegment?: number
  /** refPrev：段号，1 起 */
  segment?: number
  refPrev?: boolean
  reason?: string
}

export interface AdviceFieldPatch {
  /** 段号，1 起 */
  segment: number
  key: string
  value: string
  /** 写哪一侧：zh = 中文工作稿，en = 英文终稿。缺省按阶段默认 */
  lang?: 'zh' | 'en'
  reason?: string
}

/**
 * 白模预演的补丁。
 *
 * 预演不回头改分镜：镜头来自 Beat，机位 / 站位 / 动作只落 `previs:<pid>` 这份记录。
 * 所以这里只有"改镜头内既有对象"和"增删动作"，没有新增 / 删除镜头的操作 ——
 * 要加减镜头请回拆解阶段。
 */
export type AdvicePrevisOp = 'camera' | 'blocking' | 'action-insert' | 'action-update' | 'action-delete'

export interface AdvicePrevisPatch {
  op: AdvicePrevisOp
  /** 镜头序号，1 起，对应预演清单里的编号 */
  shot: number
  /** 人物名称；blocking / action-* 必填 */
  who?: string
  /** 动作序号（这一镜里的第几个动作，1 起）；action-update / action-delete 必填 */
  action?: number
  /** 动作类型（见清单里的动作词表）；action-insert 必填，action-update 可改 */
  actionId?: string
  /** 动作时间（秒），相对本镜开头 */
  startSec?: number
  durationSec?: number
  /** 位移（米，正 = 朝当前朝向向前，负 = 后退）。仅走位类动作有意义 */
  distance?: number
  /** 转身角度（度，正 = 右转）。仅 turn 类动作有意义 */
  turn?: number
  /** 站位（米） */
  position?: [number, number, number]
  /** 朝向（度） */
  rotationY?: number
  cameraPosition?: [number, number, number]
  cameraTarget?: [number, number, number]
  fov?: number
  cameraMove?: string
  reason?: string
}

export interface StageAdvice {
  /** 一句话说明你打算怎么改 */
  summary?: string
  beats?: AdviceBeatPatch[]
  entities?: AdviceEntityPatch[]
  groups?: AdviceGroupPatch[]
  fields?: AdviceFieldPatch[]
  previs?: AdvicePrevisPatch[]
  /** 用补丁表达不了、需要人工处理的事 */
  notes?: string
}

/* --------------------------- 输入 --------------------------- */

/**
 * 选中范围：用户先勾片段块 / 字段块，再提意见。
 *
 * 注意两个口径：
 *   - `beatIndexes` 是**清单序号**（1 起），不是 beat id —— 补丁本来就用序号定位，
 *     过滤时不必再做一次 id 映射。
 *   - 范围只收紧、不扩权：没传 = 全片，传了 = 只允许改这些片段、这些字段。
 */
export interface AdviceFocus {
  beatIndexes?: number[]
  beatBlocks?: AdviceBeatBlock[]
}

export interface AdviceSegmentBrief {
  index: number
  beats: Beat[]
  fields: Record<string, string>
  /** 英文侧字段；同步阶段要两侧并排看才知道该改哪边 */
  fieldsEn?: Record<string, string>
  /** 模型字段是否已过期 */
  stale: boolean
}

export interface AdvicePrevisActionBrief {
  index: number
  action: string
  startSec: number
  durationSec: number
}

export interface AdvicePrevisActorBrief {
  name: string
  position: [number, number, number]
  rotationY: number
  actions: AdvicePrevisActionBrief[]
}

export interface AdvicePrevisShotBrief {
  index: number
  title: string
  cameraMove: string
  cameraPosition: [number, number, number]
  cameraTarget: [number, number, number]
  fov: number
  actors: AdvicePrevisActorBrief[]
}

export interface AdvicePrevisBrief {
  shots: AdvicePrevisShotBrief[]
  /** 可选运镜词表（由预演页提供，避免这里再维护一份） */
  moves: string[]
  /** 可选动作词表 */
  actions: string[]
}

export interface AdviceInput {
  stage: AdviceStage
  /** 用户的原话 */
  request: string
  beats: Beat[]
  entities: Entity[]
  groups?: Group[]
  segments?: AdviceSegmentBrief[]
  schema: FieldSchema[]
  /** 预演阶段：镜头 / 站位 / 动作清单 */
  previs?: AdvicePrevisBrief
  /** 本次允许模型越级到什么程度，用于收紧范围 */
  scope?: 'auto' | 'entities' | 'beats' | 'beats-fields' | 'groups' | 'segments'
  /** 分块选中：只改选中的片段 / 字段块。缺省 = 全片全字段 */
  focus?: AdviceFocus
}

/**
 * 把模型回的补丁硬裁剪到「选中的块」里。
 *
 * 提示词只是"请"，模型偶尔会越界（顺手改了没勾的片段、写了没勾的字段、甚至
 * 返回一条 delete / insert 把编号整体挪走）。所以预览和应用之前必须再过一道：
 *   - 限定片段时只留落在选中序号上的 `update`；insert / delete 一律丢，
 *     否则清单编号会漂移，剩下的补丁全指错对象；
 *   - 限定字段块时把补丁里其它字段删掉，一条补丁被删空就整条丢；
 *   - 主体 / 分段 / 段字段 / 预演补丁全清掉：选几块镜头不等于授权改登记表。
 *
 * 无 focus（或 focus 为空）时原样返回，其它阶段的行为一点不变。
 */
const BEAT_PATCH_META = new Set(['op', 'index', 'afterIndex', 'reason'])

export function limitAdviceToFocus(advice: StageAdvice, focus?: AdviceFocus | null): StageAdvice {
  const indexes = focus?.beatIndexes?.length ? new Set(focus.beatIndexes) : null
  const blocks = focus?.beatBlocks?.length ? new Set<string>(focus.beatBlocks) : null
  if (!indexes && !blocks) return advice

  const beats = (advice.beats ?? [])
    .filter((p) => {
      if (indexes && (p.op !== 'update' || p.index == null || !indexes.has(p.index))) return false
      if (!blocks) return true
      return Object.keys(p).some((k) => !BEAT_PATCH_META.has(k) && blocks.has(k))
    })
    .map((p) => {
      if (!blocks) return p
      const next: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(p)) {
        if (BEAT_PATCH_META.has(k) || blocks.has(k)) next[k] = v
      }
      // op / index 等元信息始终保留（见 BEAT_PATCH_META），所以这里仍是完整补丁
      return next as unknown as AdviceBeatPatch
    })

  return {
    ...advice,
    beats,
    entities: [],
    groups: [],
    fields: [],
    previs: []
  }
}

/* --------------------------- 生成 --------------------------- */

function beatLine(
  b: Beat,
  i: number,
  nameOf: (id?: string | null) => string,
  isVisual: (id: string) => boolean = () => true,
  focused = false
): string {
  const parts = [`${i + 1}.`, `[${b.kind}]`, b.title || '（无标题）']
  if (b.dialogue) parts.push(`台词「${b.dialogue}」`)
  if (b.sceneId) parts.push(`场景「${nameOf(b.sceneId)}」`)
  // 旁白只有声音，不该出现在「主体」里，否则模型会把它当画面人物改写
  const subs = (b.entities ?? []).filter(isVisual).map((id) => nameOf(id)).filter(Boolean)
  if (subs.length) parts.push(`主体「${subs.join('+')}」`)
  if (b.speakerId) parts.push(`说话人「${nameOf(b.speakerId)}」`)
  if (b.focusEntityId && isVisual(b.focusEntityId)) {
    parts.push(`聚焦「${nameOf(b.focusEntityId)}」`)
  }
  if (b.direction) parts.push(`运镜「${b.direction}」`)
  if (b.visualDesc) parts.push(`画面「${b.visualDesc}」`)
  if (b.titleEn) parts.push(`英文标题「${b.titleEn}」`)
  if (focused) parts.push('★ 本次选中')
  return `- ${parts.join(' ')}`
}

export function buildAdviceMessages(input: AdviceInput): ChatMessage[] {
  const { stage, request, beats, entities, schema } = input
  const duty = STAGE_DUTY[stage]

  const entityById = new Map(entities.map((e) => [e.id, e]))
  const nameOf = (id?: string | null) => (id ? (entityById.get(id)?.name ?? '(已删除)') : '')

  const ordered = [...beats].sort((a, b) => a.order - b.order)

  const isVisual = (id: string) => {
    const e = entityById.get(id)
    return !e || !isVoiceOnly(e)
  }
  // 分块选中：清单里给选中的片段打 ★，其余仍全文给模型当上下文
  const focusIndexes = input.focus?.beatIndexes?.length ? new Set(input.focus.beatIndexes) : null
  const beatTable = ordered
    .map((b, i) => beatLine(b, i, nameOf, isVisual, focusIndexes ? focusIndexes.has(i + 1) : false))
    .join('\n')

  const focusBlocks = input.focus?.beatBlocks ?? []
  const focusRules = [
    focusIndexes
      ? `\n★ 本次范围限制：用户只选中了清单里标「★ 本次选中」的 ${focusIndexes.size} 个片段。没标 ★ 的片段只作上下文，严禁出现在任何补丁里；本次不要新增 / 删除片段，否则清单编号会整体挪位。`
      : '',
    focusBlocks.length
      ? `\n★ 本次字段限制：片段补丁只允许写 ${focusBlocks.join(' / ')} 里的字段（可以只写其中几个），其它字段以及 entities / groups / fields / previs 补丁一律不要输出。`
      : ''
  ].join('')

  const entityTable = entities
    .map((e) => {
      if (isVoiceOnly(e)) {
        const parts = [`- ${e.name}`, `[${e.type}/${e.kind}]`, '旁白（只有声音，不进画面）']
        if (e.voiceDesc) parts.push(`音色「${e.voiceDesc}」`)
        if (e.nameEn) parts.push(`英文名「${e.nameEn}」`)
        return parts.join(' ')
      }
      const parts = [`- ${e.name}`, `[${e.type}/${e.kind}]`]
      if (e.pictureN != null) parts.push(`<Picture ${e.pictureN}>`)
      if (e.voiceDesc) parts.push(`音色「${e.voiceDesc}」`)
      if (e.textDesc) parts.push(`外观「${e.textDesc}」`)
      if (e.nameEn) parts.push(`英文名「${e.nameEn}」`)
      return parts.join(' ')
    })
    .join('\n')

  const groupTable = input.segments?.length
    ? input.segments
        .map((s) => {
          const ids = s.beats.map((b) => ordered.findIndex((x) => x.id === b.id) + 1).filter((n) => n > 0)
          return `- 第 ${s.index} 段：片段 ${ids.join(', ') || '（空）'}（${s.beats.length} 拍）`
        })
        .join('\n')
    : ''

  const showBothLangs = stage === 'sync'
  const fieldTable = input.segments?.length
    ? input.segments
        .map((s) => {
          const rows = schema
            .filter((f) => f.source === 'llm')
            .map((f) => {
              const zh = (s.fields[f.key] ?? '').trim() || '（空）'
              if (!showBothLangs) return `    ${f.key}: ${zh}`
              const en = (s.fieldsEn?.[f.key] ?? '').trim() || '（空）'
              return `    ${f.key}: 中文「${zh}」 / 英文「${en}」`
            })
            .join('\n')
          return `- 第 ${s.index} 段${s.stale ? '（★ 上游已改，当前内容可能过期）' : ''}\n${rows}`
        })
        .join('\n')
    : ''

  const num3 = (v: number) => (Math.round(v * 100) / 100).toFixed(2)
  const vec = (v: [number, number, number]) => `(${num3(v[0])}, ${num3(v[1])}, ${num3(v[2])})`
  const previsTable = input.previs?.shots.length
    ? input.previs.shots
        .map((shot) => {
          const head = `- 镜头 ${shot.index}「${shot.title}」 机位 ${vec(shot.cameraPosition)} 注视 ${vec(shot.cameraTarget)} 视角 ${num3(shot.fov)}° 运镜 ${shot.cameraMove}`
          if (!shot.actors.length) return head
          const actors = shot.actors
            .map((actor) => {
              const acts = actor.actions.length
                ? actor.actions
                    .map(
                      (a) =>
                        `      ${a.index}. ${a.action} 从 ${num3(a.startSec)}s 起，持续 ${num3(a.durationSec)}s`
                    )
                    .join('\n')
                : '      （无动作）'
              return `    人物「${actor.name}」 站位 ${vec(actor.position)} 朝向 ${num3(actor.rotationY)}°\n${acts}`
            })
            .join('\n')
          return `${head}\n${actors}`
        })
        .join('\n')
    : ''

  const scopeHint: Record<NonNullable<AdviceInput['scope']>, string> = {
    auto: '按用户诉求决定改哪些对象',
    entities: '只增删改实体，不要动片段、分组与段字段',
    beats: '只改片段本身，不要动分组与段字段',
    'beats-fields': '可以改片段，也可以改各段的模型字段',
    groups: '只调整分段边界，不要改片段内容',
    segments: '只改段字段内容，不要动片段与分组'
  }

  /*
   * 每个 tab 只允许动自己那摊东西 —— 不然「主体登记」里一句意见会顺手改分镜，
   * 用户根本不知道结构被谁动了。
   */
  const stageRules = [
    stage === 'subjects'
      ? '\n12. 这个阶段只允许 entities 补丁：beats / groups / fields / previs 一律不要出现。'
      : '',
    stage === 'sync'
      ? '\n12. 这个阶段只允许 fields 补丁，且每条必须写 lang（zh 或 en）：只改与另一侧对不齐的那一侧。\n13. 另一侧已经正确时不要顺手重写；只有两侧都错才两条都改。'
      : '',
    stage === 'previs'
      ? `\n12. 这个阶段只允许 previs 补丁：beats / entities / groups / fields 一律不要出现。
13. 镜头与动作的定位一律用清单里的序号；镜头不能增删，只能改机位；动作可以新增、删除、调整。
14. 坐标单位是米，沿用清单里的坐标系；朝向 0° = 朝 +Z，+90° = 朝 +X。
15. 只改用户点到的人与镜头，不要顺手重排整条时间轴，也不要改镜头时长。
16. actionId 只能从【动作词表】里选，cameraMove 只能从【运镜词表】里选；用户没提运镜就不要改它。`
      : ''
  ].join('')

  const previsVocab =
    stage === 'previs'
      ? `
  previs[]   预演补丁（仅本阶段）
             op          必填：camera | blocking | action-insert | action-update | action-delete
             shot        镜头序号，1 起
             who         人物名称；blocking / action-* 必填
             action      动作序号（这一镜里的第几个动作，1 起）；action-update / action-delete 必填
             actionId    动作类型；action-insert 必填
             startSec / durationSec   动作起止（秒，相对本镜开头）
             distance    走位位移（米，正 = 朝当前朝向向前，负 = 后退）
             turn        转身角度（度，正 = 右转）
             position    [x, y, z] 站位（米）
             rotationY   朝向（度）
             cameraPosition / cameraTarget   [x, y, z] 机位 / 注视点
             fov         垂直视角（度）
             cameraMove  运镜类型`
      : ''

  return [
    {
      role: 'system',
      content: `你是影视分镜流水线里的审阅助手。用户对当前阶段的结果提出意见，
你的任务是判断「哪些对象需要改、改成什么」，输出结构化补丁交给用户逐条审查。

当前阶段：${ADVICE_STAGE_LABEL[stage]}
这个阶段的分内职责是：${duty}
如果用户的意见涉及别的层面，可以越级修改对应对象 —— 以用户意图为准，
但要在 reason 里说明这是越级改动。本次允许范围：${scopeHint[input.scope ?? 'auto']}

硬性要求：
1. 只输出补丁，不要输出整份改写后的内容。没被点到的对象一律不要出现在补丁里。
2. ★★ 补丁是「部分」的 —— 只输出你要改的那几个字段，其余字段一律不要写进 JSON。
   - 字段不出现 = 不改，这是默认行为，**不要为了"填满模板"而把整个对象抄一遍**；
   - 关键：如果你只改场景，就只返回 scene，不要带 title / direction / visualDesc；
     如果只改说话人，就只返回 speaker，不要带 entities。
     带不相关内容会被当成"你确实想改它"，风险很大。
   - 想清空某个字段，显式写 null（例："direction": null），不要写空字符串。
3. 定位一律用清单里的「序号」或「名称」，不要编造 id。
   - 片段序号是 1 起，对应全片清单里的编号；
   - 插入用 afterIndex 表示"插在这个序号之后"，0 表示插到最前面。
4. 每条补丁都必须写 reason，一句话说清为什么改。
5. 只改必须改的。不要顺手润色、不要重排顺序、不要改风格、不要补充用户没提的内容。
6. 台词（dialogue）是纯台词本身，不要加角色名、引号、<d> 标签或任何格式标记。
   拆细片段时按「一个 Beat 一个镜头、只做一件事」执行：
   - 一条 Beat 里又有动作又有台词 = 拆粗了：把动作拆成一条独立的 action 拍放在前面，
     台词留在原拍（或紧跟其后新 insert 一条），台词拍的 title 只写「谁 + 怎么发话」。
   - 台词拍之后跟着的动作（放下杯子 / 转身走开 / 低头沉默）同样单独 insert 一条，排在其后。
   - 听者的表情、沉默、眼神变化 → insert 一条 reaction，不要留在台词拍里。
   - 只把 title 改短不算拆细：结构上真的多出一条拍才算。
7. 实体名必须与「实体清单」里已有名称或你在 entities 里新增的名称完全一致。
8. 如果本次要「增删片段」或「调整分段边界」，就不要输出 fields ——
   段号是按当前结构算的，结构一变就失效，系统会让受影响的段重新生成。
   只改片段内容（标题 / 运镜 / 画面 / 台词）不影响段号，可以照常输出 fields。
9. 如果用户的诉求靠补丁表达不了（例如需要人工重新讲故事），写进 notes，不要硬改。
10. 如果用户的意见本身有歧义、或者你判断不需要改动，输出空的补丁数组并把原因写进 summary。
11. 输出必须是合法 JSON，不要输出解释文字或 Markdown 代码块标记。${stageRules}${focusRules}

可用的字段名（这是词表，不是让你填满的模板）：
  summary    一句话说明你打算怎么改（可选）
  beats[]    片段补丁
             op          必填：update | insert | delete
             index       片段序号，1 起；update / delete 必填
             afterIndex  仅 insert：插在这个序号之后，0 = 插到最前面
             可改字段    title / kind / dialogue / direction / visualDesc /
                         scene / entities / speaker / focus /
                         titleEn / directionEn / visualDescEn
                         （改 direction 时按常规镜头语言：默认固定机位的切镜，
                           大多数镜头只写景别 + 角度；只有用户明确要求或剧情确实
                           需要时才加一个运镜，不要顺手给每拍都加运动）
  entities[] 实体补丁
             op          必填：update | insert | delete
             name        必填，用名称定位；insert 时是新实体的名字
             可改字段    type / kind / voiceDesc / textDesc / costumeDesc /
                         nameEn / voiceDescEn / textDescEn / costumeDescEn
                         （textDesc 只写长相，穿着写 costumeDesc：两者分别喂给
                          头部图和三视图，混在一起两边衣服永远对不上）
  groups[]   分段补丁
             op          必填：split | merge | refPrev
             split  →    atBeatIndex（在第 N 个片段之前切）
             merge  →    fromSegment, toSegment
             refPrev →   segment, refPrev
  fields[]   段字段补丁
             segment     段号，1 起
             key         字段名
             value       新内容
             lang        写哪一侧：zh | en（同步阶段必填；其它阶段缺省按当前阶段）
  notes      补丁表达不了、需要人工处理的事（可选）${previsVocab}

每条补丁还可以带 reason（一句话说明为什么改）。

最小示例 —— 只把第 3 个片段的场景换掉、再删掉第 5 个片段：
{
  "summary": "第 3 个片段的场景绑错了，第 5 个片段与第 4 个重复",
  "beats": [
    { "op": "update", "index": 3, "scene": "九幽毒渊", "reason": "原本绑错了场景" },
    { "op": "delete", "index": 5, "reason": "与第 4 个片段重复" }
  ]
}
注意这个例子里**没有**出现 title / direction / entities —— 因为不需要改它们。`
    },
    {
      role: 'user',
      content: `【全片片段清单（共 ${ordered.length} 个）】
${beatTable || '-（无）'}

【实体清单（共 ${entities.length} 个）】
${entityTable || '-（无）'}
${groupTable ? `\n【当前分段结构】\n${groupTable}` : ''}
${fieldTable ? `\n【各段模型字段现状】\n${fieldTable}` : ''}
${stage === 'previs' && previsTable ? `\n【白模预演镜头清单（共 ${input.previs?.shots.length ?? 0} 个）】\n${previsTable}` : ''}
${stage === 'previs' && input.previs ? `\n【运镜词表】${input.previs.moves.join(' / ')}\n【动作词表】${input.previs.actions.join(' / ')}` : ''}
${focusIndexes || focusBlocks.length ? `\n【本次范围】${focusIndexes ? `只改标 ★ 的 ${focusIndexes.size} 个片段` : '全片片段'}${focusBlocks.length ? `，且只允许改：${focusBlocks.join(' / ')}` : ''}。范围外的对象一律不动。` : ''}

【用户的意见】
${request}

请输出补丁。`
    }
  ]
}
