/**
 * 画面描述的四块：动作 / 表情 / 视线 / 位移。
 *
 * 以前「画面描述」是一段自由文字：模型每次断句都不一样，想只改一个视线，
 * 只能重读整段、再重写整段。拆成四块之后，每一块都能单独补、单独比、单独让
 * AI 重写；**存库时四块分开存，下游一律读合成结果**（`Beat.visualDesc`）——
 * 打包、出图、本地化、预演读到的仍是一段话，不用认识这四块。
 *
 * 动作只写不改变位置的身体或手上动作（擦拭、抬头、递东西）；位移只写位置——
 * 这一拍人物在画面里的位置变化（推门进来、从门口走到柜台、退后半步），没有变化
 * 就**沿用上一拍结束时的位置**（上一拍站在柜台后、坐在角落，这一拍原样照写）。
 * 没有「固定词」可填：人物停在哪只能从自己的上一拍继承，凭空补一个姿势会让
 * 站位在镜头之间跳动。
 * 进出 / 走动整句都归位移，不许拆成动作 + 位移各写一半；位移也不许留空：空着的
 * 位移会被模型自己补一个动作，人物就凭空动起来了。
 */

export const VISUAL_PARTS = ['action', 'expression', 'gaze', 'displacement'] as const
export type VisualPart = (typeof VISUAL_PARTS)[number]

/** 四块在 `Beat` 上各自的字段名 */
export const VISUAL_BEAT_KEY = {
  action: 'visualAction',
  expression: 'visualExpression',
  gaze: 'visualGaze',
  displacement: 'visualDisplacement'
} as const

export type VisualBeatKey = (typeof VISUAL_BEAT_KEY)[VisualPart]

export interface VisualParts {
  action: string
  expression: string
  gaze: string
  displacement: string
}

export interface VisualPartSource {
  visualAction?: string | null
  visualExpression?: string | null
  visualGaze?: string | null
  visualDisplacement?: string | null
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function visualPartsOf(src: VisualPartSource | null | undefined): VisualParts {
  return {
    action: asText(src?.visualAction),
    expression: asText(src?.visualExpression),
    gaze: asText(src?.visualGaze),
    displacement: asText(src?.visualDisplacement)
  }
}

/** 已经拆过四块（任意一块有字）—— 卡片据此决定显示四块还是旧写法 */
export function hasVisualParts(src: VisualPartSource | null | undefined): boolean {
  const parts = visualPartsOf(src)
  return VISUAL_PARTS.some((p) => !!parts[p])
}

/**
 * 四块合成一句话：下游只认这一句，块与块之间用中文逗号。
 *
 * 每块先剥掉结尾的句读：手动把一段整话（自带句号）改成动作时，
 * 直接拼会得到「…橙色。，站在原地」这种断句。
 */
export function composeVisualParts(parts: Partial<Record<VisualPart, string>> | null | undefined): string {
  if (!parts) return ''
  return VISUAL_PARTS.map((p) => asText(parts[p]).replace(/[。；;！!？?，,、\s]+$/, ''))
    .filter(Boolean)
    .join('，')
}

/**
 * 按角色的四块合成一段：`角色名位移，动作，表情，视线`。
 *
 * 每拍可能的角色不止一个，各自一行用「；」隔开；没填任何一块的角色直接跳过。
 * 名字由调用方给（卡片手里有实体表），这样 store 不需要认识 registry。
 *
 * 顺序是**主体 → 位移 → 动作 → 表情 → 视线**：先把人放进画面（站哪、坐哪、
 * 走过来），再写他做什么、脸上什么表情、看向哪。块与角色名之间不加冒号，
 * 块与块之间不带「动作：」这类标签 —— 提示词里要的是自然句子，标签只是
 * AI 解析用的行首标记（见 `parseVisualParts`），不进正文。
 */
const PERF_TEXT_ORDER: readonly VisualPart[] = ['displacement', 'action', 'expression', 'gaze']

export function composePerfText(
  perf: Record<string, Partial<Record<VisualPart, string>>> | null | undefined,
  nameOf: (id: string) => string
): string {
  if (!perf) return ''
  return Object.entries(perf)
    .map(([id, parts]) => {
      const body = PERF_TEXT_ORDER.map((p) =>
        asText(parts?.[p]).replace(/[。；;！!？?，,、\s]+$/, '')
      )
        .filter(Boolean)
        .join('，')
      if (!body) return ''
      const name = nameOf(id).trim()
      return name ? `${name}${body}` : body
    })
    .filter(Boolean)
    .join('；')
}

/**
 * 一拍下游用的整段画面描述。
 *
 * 新口径（按角色的四块）优先：有 `perfText` 就只认它，整拍四块不再并进去 ——
 * 否则同段动作会出现两遍。整拍四块只剩两个用途：老数据的兜底显示，以及
 * 还在按整拍写的老调用方；没有角色行时才回落到它。
 */
export function composeVisualDesc(
  src: VisualPartSource | null | undefined,
  perfText?: string | null
): string {
  return asText(perfText) || composeVisualParts(visualPartsOf(src))
}

const PART_OF_LABEL: Record<string, VisualPart> = {  动作: 'action',
  表情: 'expression',
  视线: 'gaze',
  位移: 'displacement'
}

/**
 * 解析单点 AI 的四行输出（`动作：…` / `表情：…` / `视线：…` / `位移：…`）。
 *
 * 只认行首标签：模型偶尔会多给一行解释或把某行写成「- 动作：」，剥掉这些
 * 装饰再匹配。没认出来的行直接丢掉 —— 宁可少一块让用户补，也不要把解释
 * 当成画面内容合进 `visualDesc`。
 */
export function parseVisualParts(text: string): Partial<VisualParts> {
  const out: Partial<VisualParts> = {}
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw
      .replace(/^[\s\-*•·]+/, '')
      .replace(/[*`]/g, '')
      .trim()
    const m = line.match(/^(动作|表情|视线|位移)\s*[：:]\s*(.*)$/)
    if (!m) continue
    const part = PART_OF_LABEL[m[1]]
    const value = m[2].trim()
    if (part && value) out[part] = value
  }
  return out
}
