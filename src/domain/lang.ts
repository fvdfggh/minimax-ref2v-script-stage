import type { Beat, Entity, Lang } from './types'

export type { Lang }

/* ------------------------------------------------------------------ *
 * 流水线语言
 *
 *   zh —— 阶段①~③ 全部用中文撰写，人工审阅 / 修改都不必读英文
 *   en —— 直接生成规范英文终稿，跳过本地化阶段
 *
 * 关键设计：结构锚点在中英两种语言下都保持英文原文 ——
 *   <Subject N> / (Sx) / <Picture N> / <d> / [Shot N] At 00:00.000, /
 *   Only X is in frame. / says: / says in an off-screen voiceover: /
 *   lips remain completely closed / speaking with / fully_preserved
 * 本地化阶段只替换「自由描述」，锚点由引擎直接拼装、不经过模型，
 * 因此结构不可能被翻译改坏，校验规则也不必按语言分叉。
 * ------------------------------------------------------------------ */

/**
 * 兜底语言。
 *
 * ★ 必须与 ProjectSettings.workLanguage 的默认值（DEFAULT_SETTINGS.workLanguage = 'zh'）一致。
 * 这两处一旦不一致，就会出现最难查的一类问题：
 * 在语言字段还没写进库的项目上，「缺字段」被兜成 en，
 * 于是中文工作稿在阶段①~③ 就满屏报「必须为英文」—— 本地化还没做，校验先炸了。
 */
export const DEFAULT_LANG: Lang = 'zh'

/** 只认显式的 'en'，其余（缺失 / 非法值）一律按默认工作语言处理 */
export function normalizeLang(v: unknown): Lang {
  return v === 'en' ? 'en' : DEFAULT_LANG
}

export function isZh(lang: Lang | undefined): boolean {
  return (lang ?? DEFAULT_LANG) === 'zh'
}

export function langOf(settings: { workLanguage?: Lang } | undefined): Lang {
  return normalizeLang(settings?.workLanguage)
}

export const LANG_LABEL: Record<Lang, string> = {
  zh: '中文（阶段①~③ 中文，阶段④ 转英文）',
  en: '英文（全程直接产出英文终稿）'
}

/* ------------------------------------------------------------------ *
 * 词条解析：英文模式下优先取「英文词条」，缺失则回退原文
 * 这样本地化阶段的翻译成果是逐条落库的，可人工修正、可跨段复用
 * ------------------------------------------------------------------ */

function pick(primary: string | null | undefined, fallback: string): string {
  const v = (primary ?? '').trim()
  return v || fallback
}

export function entityName(e: Entity, lang: Lang): string {
  return isZh(lang) ? e.name : pick(e.nameEn, e.name)
}

export function entityTextDesc(e: Entity, lang: Lang): string {
  return isZh(lang) ? (e.textDesc ?? '') : pick(e.textDescEn, e.textDesc ?? '')
}

/**
 * 服装与身形。与 entityTextDesc 分开取词条：两者在出图时喂给**不同**的步骤
 * （长相只进头部图，服装只进三视图），合成一句就会让头部图里长出衣服。
 */
export function entityCostumeDesc(e: Entity, lang: Lang): string {
  return isZh(lang)
    ? (e.costumeDesc ?? '')
    : pick(e.costumeDescEn, e.costumeDesc ?? '')
}

/** 音色描述：必须跨段逐字一致，英文模式下取词条表的英文版 */
export function entityVoiceDesc(e: Entity, lang: Lang): string {
  return isZh(lang) ? (e.voiceDesc ?? '') : pick(e.voiceDescEn, e.voiceDesc ?? '')
}

export function beatTitle(b: Beat, lang: Lang): string {
  return isZh(lang) ? b.title : pick(b.titleEn, b.title)
}

export function beatDirection(b: Beat, lang: Lang): string {
  return isZh(lang) ? (b.direction ?? '') : pick(b.directionEn, b.direction ?? '')
}

export function beatVisualDesc(b: Beat, lang: Lang): string {
  return isZh(lang) ? (b.visualDesc ?? '') : pick(b.visualDescEn, b.visualDesc ?? '')
}

/** 常规镜头行的主体描述：画面细节优先，其次运镜，最后退回标题 */
export function beatShotText(b: Beat, lang: Lang): string {
  const desc = [beatVisualDesc(b, lang), beatDirection(b, lang)].filter(Boolean).join(' ')
  return desc || beatTitle(b, lang)
}

/* ------------------------------------------------------------------ *
 * 中英双语句式
 * 自由描述部分跟随语言，结构锚点固定英文
 * ------------------------------------------------------------------ */

/** 预备镜头：整段独占说话人，无台词 */
export function preshootText(lang: Lang, name: string): string {
  return isZh(lang)
    ? `Only ${name} is in frame. 无台词，动作极小。`
    : `Only ${name} is in frame, no dialogue, minimal motion.`
}

/** 段尾切镜：换场时切的是「新环境」，措辞要区别于人物入画 */
export function tailCutText(lang: Lang, tag: string, isScene: boolean): string {
  if (isZh(lang)) {
    return isScene ? `镜头切换到新环境，${tag}。` : `${tag} 入画。`
  }
  return isScene
    ? `The frame shifts to the new environment, ${tag}.`
    : `${tag} enters frame.`
}

/** 黑屏兜底：无法合法切镜时，保证最后一帧黑屏 */
export function blackText(lang: Lang): string {
  return isZh(lang) ? '最后一帧为黑屏。' : 'The final frame is black.'
}

/**
 * retention_analysis 的说明部分。
 *
 * 官方语法（ref-en §4）要求标记后写**被保留的具体特征**：
 *   `<Subject 1> (appears in [Shot 1]): fully_preserved - the blonde woman's
 *   identity, long hair, and light-pink shirt are retained.`
 * 以前这里只写「特征取自 <Picture N>」—— 只交代了来源、没交代保留了什么，
 * 模型拿不到可执行的外观描述。`attrs` 是主体词条里现成的那串长相与穿着。
 */
export function retentionNote(
  lang: Lang,
  name: string,
  attrs: string,
  pictureN: number | null
): string {
  const a = attrs.trim()
  if (isZh(lang)) {
    if (a) return `fully_preserved - ${name} 的外观与服装完整保留：${a}。`
    if (pictureN != null) return `fully_preserved - ${name} 的身份与外观以 <Picture ${pictureN}> 为准。`
    return `fully_preserved - ${name} 与上方定义一致。`
  }
  if (a) return `fully_preserved - ${name}'s appearance and outfit are retained: ${a}.`
  if (pictureN != null) return `fully_preserved - ${name}'s identity and appearance follow <Picture ${pictureN}>.`
  return `fully_preserved - ${name} matches the definition above.`
}


/* ------------------------------------------------------------------ *
 * 语言体检：本地化进度与交付门禁共用
 * ------------------------------------------------------------------ */

export const CJK_RE = /[\u4e00-\u9fff]/

const D_TAG_RE = /<d>[\s\S]*?<\/d>/g

/** 去掉 <d> 台词后是否还残留中文 */
export function hasCjkOutsideD(text: string | undefined): boolean {
  if (!text) return false
  return CJK_RE.test(text.replace(D_TAG_RE, ''))
}

/* ------------------------------------------------------------------ *
 * 交付口径：一份段字段，四个地方必须看同一份
 *
 * 段里的字段存两份（中文工作稿 / 英文终稿）。以前各看各的：
 *   ⑤ 交付页「英文有内容就用英文」、门禁看中文、打包提示词看中文 ——
 * 结果是**页面明明填满了、门禁照样报「字段 summary 为空」**，而且跑出去
 * 的提示词和页面上看到的还不是同一份。
 *
 * 现在统一到这一条：**跟着工作语言走**。
 *   zh —— 阶段①~③ 的中文工作稿（还没本地化，交付的自然是它）
 *   en —— 英文终稿；某段英文整份缺失时才退回中文工作稿（老项目 / 半本地化）
 * ------------------------------------------------------------------ */

export function deliveryFields(
  fields: Record<string, string>,
  fieldsEn: Record<string, string> | undefined,
  lang: Lang | undefined
): Record<string, string> {
  if (isZh(lang)) return fields
  const en = fieldsEn ?? {}
  return Object.values(en).some((x) => (x ?? '').trim()) ? en : fields
}

/**
 * 只有英文、没有中文的**模型字段**。
 *
 * 切到英文终稿时，模型字段（summary / overall_soundscape / non_diegetic_music）
 * 的英文会被就地写进英文那一侧，中文那一侧并不存在。再切回中文，
 * 这些字段仍然是空的 ⇒ 页面继续显示英文，看起来像「切不回去」。
 *
 * 派生字段不必进来：它们由引擎按词条各算一遍，切回中文立刻就是中文。
 */
export function enOnlyKeys(
  schema: Array<{ key: string; source?: string }>,
  zh: Record<string, string>,
  en: Record<string, string>
): string[] {
  return schema
    .filter((f) => f.source === 'llm')
    .map((f) => f.key)
    .filter((k) => (en[k] ?? '').trim() && !(zh[k] ?? '').trim())
}

/** 整段所有字段里，还有哪些字段残留了 <d> 之外的中文 */
export function cjkFields(
  schema: Array<{ key: string }>,
  fields: Record<string, string>
): string[] {
  return schema
    .map((f) => f.key)
    .filter((k) => hasCjkOutsideD(fields[k]))
}

/**
 * **跑片提交口径**：逐字段取英文，英文缺的那一项补中文。
 *
 * 为什么不直接 `deliveryFields(..., 'en')`：那个是**整份二选一**。本地化做到
 * 一半时，整份取英文会把还没翻的字段变成空格子 —— 提示词里凭空少一整段描述，
 * 比用中文更糟；整份取中文又等于白本地化。
 *
 * 逐字段补全之后：翻好的走英文，没翻的保留中文，提示词永远是"最全的那一份"。
 * 交付页的右栏（EN）也按这个口径显示缺项提示。
 */
export function promptFields(
  zh: Record<string, string>,
  en: Record<string, string> | undefined
): Record<string, string> {
  const out: Record<string, string> = { ...zh }
  for (const [k, v] of Object.entries(en ?? {})) {
    if ((v ?? '').trim()) out[k] = v
  }
  return out
}

/** 英文侧有内容、但缺了哪些字段（交付页据此提示"这一段还没翻完"） */
export function missingEnKeys(
  keys: string[],
  en: Record<string, string> | undefined
): string[] {
  const e = en ?? {}
  return keys.filter((k) => !(e[k] ?? '').trim())
}
