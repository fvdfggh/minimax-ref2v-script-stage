import type { Beat, Entity, ID, Lang, ProjectSettings } from './types'
import { DEFAULT_SETTINGS, isSceneEntity, isVoiceOnly, normalizeEntityType } from './types'
import { allEntityIdsOf } from './beats'
import {
  DEFAULT_LANG,
  entityCostumeDesc,
  entityName,
  entityTextDesc,
  entityVoiceDesc
} from './lang'

/* ------------------------------------------------------------------ *
 * 实体注册表 —— 全片唯一真相源
 *
 * 规范：
 *  - 会说话的角色按全片首次发声顺序分配编号，排在前面
 *  - 不说话的角色排在后面
 *  - <Subject N> 与 (Sx) 严格对应
 *  - 音色描述只在 subject_definitions 中定义一次，跨段逐字复用
 * ------------------------------------------------------------------ */

/** 去掉音色描述末尾的 (Sx)，避免同一信息存两份造成漂移 */
export function stripSxSuffix(voiceDesc: string): string {
  return voiceDesc.replace(/\s*\(S\d+\)\s*$/, '').trim()
}

/** 保证音色描述以句号结尾，供拼接 (Sx) 使用 */
export function normalizeVoiceDesc(voiceDesc: string): string {
  const base = stripSxSuffix(voiceDesc)
  if (!base) return ''
  return /[.!?]$/.test(base) ? base : `${base}.`
}

/** 该实体首次发声的 Beat 索引；不发声返回 Infinity */
export function firstSpeechIndex(entity: Entity, beats: Beat[]): number {
  for (let i = 0; i < beats.length; i++) {
    const b = beats[i]
    if (b.kind === 'dialogue' && b.speakerId === entity.id) return i
  }
  return Number.POSITIVE_INFINITY
}

/** 该实体首次出现的 Beat 索引（含场景） */
export function firstAppearIndex(entity: Entity, beats: Beat[]): number {
  for (let i = 0; i < beats.length; i++) {
    if (allEntityIdsOf(beats[i]).includes(entity.id)) return i
  }
  return Number.POSITIVE_INFINITY
}

export interface NumberAssignment {
  subjectN: number
  sx: number | null
}

/**
 * 重新分配全片编号。
 * 顺序：会说话的角色（按首次发声）→ 不说话的主体（按首次出现）→ 场景（按首次出现）。
 * 场景虽然也占 <Subject N>，但排在最后，和主体分段呈现，便于人工核对。
 * 返回 id -> 编号 的映射，不修改原对象（由调用方写库）。
 */
export function computeNumbering(entities: Entity[], beats: Beat[]): Map<ID, NumberAssignment> {
  // 只有声音的主体不进画面、不写 subject_definitions，自然也不占 <Subject N>
  const visible = entities.filter((e) => !isVoiceOnly(e))
  const scenes = visible.filter(isSceneEntity)
  const others = visible.filter((e) => !isSceneEntity(e))
  const speaking = others.filter((e) => e.kind === 'speaking')
  const silent = others.filter((e) => e.kind !== 'speaking')

  const byAppear = (list: Entity[]) =>
    [...list].sort((a, b) => {
      const ia = firstAppearIndex(a, beats)
      const ib = firstAppearIndex(b, beats)
      if (ia !== ib) return ia - ib
      return a.createdAt - b.createdAt
    })

  const bySpeech = [...speaking].sort((a, b) => {
    const ia = firstSpeechIndex(a, beats)
    const ib = firstSpeechIndex(b, beats)
    if (ia !== ib) return ia - ib
    const aa = firstAppearIndex(a, beats)
    const ab = firstAppearIndex(b, beats)
    if (aa !== ab) return aa - ab
    return a.createdAt - b.createdAt
  })

  const result = new Map<ID, NumberAssignment>()
  let n = 1
  for (const e of bySpeech) {
    result.set(e.id, { subjectN: n, sx: n })
    n++
  }
  for (const e of byAppear(silent)) {
    result.set(e.id, { subjectN: n, sx: null })
    n++
  }
  for (const e of byAppear(scenes)) {
    result.set(e.id, { subjectN: n, sx: null })
    n++
  }
  return result
}

/** 按编号排好序的三层结构，供 UI 分组展示 */
export function groupEntitiesByLayer(entities: Entity[]): {
  speaking: Entity[]
  subjects: Entity[]
  scenes: Entity[]
} {
  const sorted = [...entities].sort((a, b) => (a.subjectN ?? 9999) - (b.subjectN ?? 9999))
  return {
    speaking: sorted.filter((e) => !isSceneEntity(e) && e.kind === 'speaking'),
    subjects: sorted.filter((e) => !isSceneEntity(e) && e.kind !== 'speaking'),
    scenes: sorted.filter(isSceneEntity)
  }
}

/** 把编号写回实体；仅在发生变化时返回新对象 */
export function applyNumbering(entities: Entity[], map: Map<ID, NumberAssignment>): Entity[] {
  return entities.map((e) => {
    if (isVoiceOnly(e)) {
      if (e.subjectN == null && e.sx == null) return e
      return { ...e, subjectN: null, sx: null, updatedAt: Date.now() }
    }
    const a = map.get(e.id)
    if (!a) return e
    if (e.subjectN === a.subjectN && e.sx === a.sx) return e
    return { ...e, subjectN: a.subjectN, sx: a.sx, updatedAt: Date.now() }
  })
}

/** 编号是否与当前 Beats 一致 */
export function numberingIsStale(entities: Entity[], beats: Beat[]): boolean {
  const map = computeNumbering(entities, beats)
  return entities.some((e) => {
    if (isVoiceOnly(e)) return e.subjectN != null || e.sx != null
    const a = map.get(e.id)
    if (!a) return false
    return e.subjectN !== a.subjectN || e.sx !== a.sx
  })
}

/* ----------------------------- 标签 ----------------------------- */

export function subjectTag(entity: Entity): string {
  return `<Subject ${entity.subjectN ?? '?'}>`
}

export function sxTag(entity: Entity): string {
  return entity.sx == null ? '' : `(S${entity.sx})`
}

export function pictureTag(entity: Entity): string {
  return entity.pictureN == null ? '' : `<Picture ${entity.pictureN}>`
}

export function hasPicture(entity: Entity): boolean {
  return entity.pictureN != null
}

/* ------------------- subject_definitions 生成 ------------------- */

/**
 * 会说话角色：
 *   <Subject N> is [角色] in <Picture N>, [视觉描述], speaking with [音色描述]. (Sx)
 * 不说话角色（有图）：
 *   <Subject N> is [实体] in <Picture N>, [视觉描述].
 * 无图片实体：
 *   <Subject N> is [实体], [纯文本视觉描述].
 *
 * is / in / speaking with 是结构锚点，两种语言都保留英文；
 * 只有实体名、外观描述、音色描述跟随 workLanguage。
 *
 * `speaks` 是**本段有没有开口**，不是"这个人会不会说话"。
 * `speaking with` 是现在分词，H3 读成"这个人正在说话"——一段里两个
 * 会说话的角色同框、两个都写 speaking with，画面里就会两个人一起动嘴，
 * 哪怕这段一句台词都没有（284 段镜头模板踩过：每段 2 处 speaking with、
 * 0 句 says，生成出来全员说话）。所以音色只在真有台词时才挂上去；
 * 不传 `speaks` 时退回按 kind 判断（历史行为，给不关心段落的调用方）。
 *
 * `extra` 是额外拼进这一行的一段话：全片场景总述只在场景实体的那一行出现。
 * 一律并进同一条定义行 —— 六段式提示词里没有"场景总述"这一节，也不该多出来。
 */
export function buildSubjectDefinition(
  entity: Entity,
  lang: Lang = DEFAULT_LANG,
  speaks?: boolean,
  extra?: string
): string {
  // 中文描述可能以。结尾，一并去掉，避免出现 "。" 后再接锚点
  const look = entityTextDesc(entity, lang).trim().replace(/[.。]?$/, '')
  const wear = entityCostumeDesc(entity, lang).trim().replace(/[.。]?$/, '')
  // 有参考图：穿着已经在图里（拼接图左边认脸、右边定衣服），文字只补长相，
  // 再说一遍衣服会和图里的实际穿着抢权重。无图：文字是唯一依据，两段都要带上。
  const base = hasPicture(entity) || !wear ? look : [look, wear].filter(Boolean).join(', ')
  const visual = [base, (extra ?? '').trim()].filter(Boolean).join(', ')
  const name = entityName(entity, lang)
  const subj = `<Subject ${entity.subjectN ?? '?'}>`
  const speaking = speaks ?? entity.kind === 'speaking'

  if (hasPicture(entity)) {
    const pic = `<Picture ${entity.pictureN}>`
    if (speaking && entity.voiceDesc) {
      const voice = normalizeVoiceDesc(entityVoiceDesc(entity, lang))
      return `${subj} is ${name} in ${pic}, ${visual}, speaking with ${voice} ${sxTag(entity)}`
    }
    return `${subj} is ${name} in ${pic}, ${visual}.`
  }

  if (speaking && entity.voiceDesc) {
    const voice = normalizeVoiceDesc(entityVoiceDesc(entity, lang))
    return `${subj} is ${name}, ${visual}, speaking with ${voice} ${sxTag(entity)}`
  }
  return `${subj} is ${name}, ${visual}.`
}

/**
 * 按编号顺序生成本段 subject_definitions（只包含本段出场实体）。
 *
 * `speakerIds` 是本段真正有台词的人：只有他们写 speaking with / (Sx)。
 * 不传就是"每个人都按自己的 kind 算"（历史行为）。
 *
 * `sceneNote` 是全片场景总述：只挂在场景主体那一行上，不额外开一行 ——
 * 提示词 checklist 要求 subject_definitions 一行一个 <Subject N>，
 * 多出一行不是主体的内容会破坏这条结构。
 */
export function buildSubjectDefinitions(
  entitiesInSegment: Entity[],
  lang: Lang = DEFAULT_LANG,
  speakerIds?: Iterable<ID> | null,
  sceneNote?: string | null
): string {
  const speakers = speakerIds ? new Set(speakerIds) : null
  const note = (sceneNote ?? '').trim()
  return [...entitiesInSegment]
    .filter((e) => !isVoiceOnly(e))
    .sort((a, b) => (a.subjectN ?? 999) - (b.subjectN ?? 999))
    .map((e) =>
      buildSubjectDefinition(
        e,
        lang,
        speakers ? speakers.has(e.id) : undefined,
        note && isSceneEntity(e) ? note : undefined
      )
    )
    .join('\n')
}

/* --------------------------- 声明语句 --------------------------- */

/** 台词行：说话人 ID 在 <d> 标签外 */
export function buildDialogueLine(speaker: Entity, text: string): string {
  return `${subjectTag(speaker)} ${sxTag(speaker)} says: <d>[Chinese] ${text.trim()}</d>`
}

/**
 * 把「本段没台词的主体」定义行里的音色槽摘掉。
 *
 * 用在**存稿清洗**上：改规则之前存下来的 subject_definitions，每段都给所有
 * 会说话的角色挂了 `speaking with … (Sx)`，那些段落重跑还是「所有人都在说话」。
 * 重新生成要调 LLM，而这件事本质只是一次字符串删除 —— 按段号认出谁这一拍
 * 真开口，把其余人的 `, speaking with … (S2)` 和尾巴的 `(S2)` 去掉即可，
 * 英文稿、手改过的外观描述都原样保留。
 *
 * `speakerNs` 是本段真正开口的人的 `<Subject N>` 编号。**空集是合法的**：
 * 纯画面段本来就没人说话，该把所有人的音色槽都摘掉 —— 那正是这份东西要处理的
 * 主要场景（284 段镜头模板，0 句台词，人人挂着 speaking with）。
 */
export function stripIdleVoiceSlots(defs: string, speakerNs: Set<number>): string {
  if (!defs.trim()) return defs
  return defs
    .split('\n')
    .map((line) => {
      const m = line.match(/^<Subject\s+(\d+)>/)
      if (!m) return line
      if (speakerNs.has(Number(m[1]))) return line
      // `, speaking with 青年女声，清亮克制 (S1)` → 整段摘掉（含它前面那个逗号）
      const cut = line.replace(/,\s*speaking with\b[\s\S]*?\(S\d+\)\s*$/, '')
      // 摘掉音色后行尾要留一个句号（原来的句号跟着 (Sx) 一起被删了）
      if (cut !== line) return `${cut.replace(/[\s.。]+$/, '')}.`
      // 只剩尾部的 (S1)：音色已经被人删掉了，编号也别留着
      return line.replace(/\s*\(S\d+\)\s*$/, '')
    })
    .join('\n')
}

export function newEntity(
  projectId: ID,
  patch: Partial<Entity> & { name: string }
): Entity {
  const ts = Date.now()
  return {
    id: patch.id ?? '',
    projectId,
    name: patch.name,
    type: patch.type ? normalizeEntityType(patch.type) : 'character',
    kind: patch.kind ?? 'non_speaking',
    subjectN: patch.subjectN ?? null,
    sx: patch.sx ?? null,
    pictureN: patch.pictureN ?? null,
    voiceDesc: patch.voiceDesc ?? null,
    voiceOnly: patch.voiceOnly,
    textDesc: patch.textDesc ?? null,
    note: patch.note,
    createdAt: patch.createdAt ?? ts,
    updatedAt: ts
  }
}

export const ENTITY_TYPE_LABEL: Record<Entity['type'], string> = {
  character: '角色',
  scene: '场景',
  prop: '道具'
}

/**
 * 三类主体各自的填写口径。
 *
 * 描述字段对三类都是同一个字段（textDesc），但"该写什么"完全不同：
 * 角色写长相气质、场景写空间与光线、道具写材质与磨损。把提示写在各自身边，
 * 比给一个笼统的 placeholder 更能减少填出来一堆形容词的情况。
 */
export const ENTITY_TYPE_HINT: Record<
  Entity['type'],
  { desc: string; placeholder: string; canSpeak: boolean }
> = {
  character: {
    desc: '只写长相：脸型 / 五官 / 发型 / 肤色 / 年龄 / 骨架（穿着写到「服装与身形」）',
    placeholder: '例如：三十岁出头，寸头，颧骨高，皮肤偏白，右眉一道旧疤',
    canSpeak: true
  },
  scene: {
    desc: '环境 / 光线 / 时间 / 空间结构',
    placeholder: '例如：深夜便利店门面，冷白灯管，玻璃上贴着褪色促销海报，门外一条湿漉漉的柏油路',
    canSpeak: false
  },
  prop: {
    desc: '材质 / 尺寸 / 磨损 / 识别特征',
    placeholder: '例如：一张旧车票，边角卷起，票面印着 1998 年的日期，背面有圆珠笔写的数字',
    canSpeak: false
  }
}

export const SETTINGS_FALLBACK: ProjectSettings = DEFAULT_SETTINGS
