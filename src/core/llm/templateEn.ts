/**
 * 模板 prompt 的「词条」中译英。
 *
 * 这里只翻**词条** —— 人物外观、服装、音色、镜头那一句、手改的画面描述。
 * 六段式的段名、句式、`N/A`、`[reference generation]` 全是英文常量，
 * 由 domain/shotTemplateEn 直接拼，永远不经过模型。
 *
 * 为什么改成词条级（以前是整篇译）：
 *   · 整篇译会把固定段落也交给模型，每次措辞都可能不一样 —— 实验条件悄悄变了；
 *   · 换人数档 / 换班子只动了几个词，却让整篇过期，白白再花钱译一遍；
 *   · 词条级译文能挂在主体上，**一次译好、所有模板复用**，这才是「固定」的意思。
 *
 * 一次请求译一批（JSON 进 JSON 出），比逐条调用省得多，也不会出现
 * 「同一句话，两条模板译出两种说法」。
 */
import type { AnyChatMessage } from './types'

export type TermKind = 'name' | 'look' | 'wear' | 'voice' | 'line' | 'frame' | 'brief'

export interface TermInput {
  /** 稳定键：`p1.look` / `tpl.line` / `tpl.frame` */
  key: string
  /** 中文原文 */
  zh: string
  kind: TermKind
}

const KIND_RULE: Record<TermKind, string> = {
  name: '人名，按汉语拼音音译（苏禾 → Su He、周阿婆 → Grandma Zhou），不要意译',
  look: '人物外观，写成可直接拼接的名词短语（年龄 / 脸型 / 发型 / 肤色），不要整句',
  wear: '服装与身形，写成可直接拼接的名词短语（上装、下装、鞋、体型），不要整句',
  voice: '音色，写成名词短语（年龄性别 + 质感 + 语速），不要整句',
  line: '镜头指令，写成一句可执行的英文（摄影机怎么动、画面里发生什么），祈使或一般现在时',
  frame: '画面构图描述，写成完整的一句话（谁在画面哪个位置、什么景别、占多大）',
  brief:
    '这一镜的画面与表演描述，可能有多行。逐行译成连贯的英文段落，保留换行；<Subject N> 这类占位符原样保留'
}

const SYSTEM = `你是影视视频提示词的中译英译者。输入是一个 JSON 对象（键 → 中文短语，
其中每一项都带 kind 字段说明用途）。输出一个 JSON 对象：同样的键，值是对应的英文。

硬性要求：
1. 只输出 JSON 本身：不要解释、不要前言、不要 Markdown 代码块。
2. 键名逐字保留，一个都不能少、不能多、不能改。
3. 按 kind 决定写法：
${Object.entries(KIND_RULE)
  .map(([k, v]) => `   - ${k}：${v}`)
  .join('\n')}
4. 译文里不得残留任何中文（人名也按拼音/通称处理）。
5. 不加戏、不删信息：中文说了什么就译什么，不要补光、补景、补情绪。
6. 用词统一：同一段中文出现在不同键里，译文必须一致。`

export function buildTermMessages(terms: TermInput[]): [AnyChatMessage, AnyChatMessage] {
  const payload: Record<string, { zh: string; kind: TermKind }> = {}
  for (const t of terms) payload[t.key] = { zh: t.zh, kind: t.kind }
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: JSON.stringify(payload, null, 2) }
  ]
}

/** 模型偶尔自带三反引号/一句「Here is ...」，削掉再找 JSON */
export function cleanJsonReply(text: string): string {
  let out = (text ?? '').trim()
  const fence = out.match(/^```[a-zA-Z]*\s*\n([\s\S]*?)\n?```$/)
  if (fence) out = fence[1].trim()
  const start = out.indexOf('{')
  const end = out.lastIndexOf('}')
  return start >= 0 && end > start ? out.slice(start, end + 1) : out
}

/**
 * 解析模型回的词条。
 *
 * 只认请求里出现过的键：模型多给的（或把 `zh`/`kind` 也抄回来的）一律丢，
 * 免得把一段中文写进英文 prompt。
 */
export function parseTermReply(raw: string, keys: string[]): Record<string, string> {
  const text = cleanJsonReply(raw)
  let obj: unknown
  try {
    obj = JSON.parse(text)
  } catch {
    throw new Error('英文词条解析失败：模型没按 JSON 回。重试一次通常就好')
  }
  if (!obj || typeof obj !== 'object') throw new Error('英文词条解析失败：返回值不是对象')
  const out: Record<string, string> = {}
  for (const key of keys) {
    const value = (obj as Record<string, unknown>)[key]
    if (typeof value === 'string' && value.trim()) out[key] = value.trim()
  }
  if (!Object.keys(out).length) throw new Error('英文词条解析失败：模型没有返回任何可用译文')
  return out
}

/* 台词不参与翻译，判中文时必须先把它摘掉（和 domain/lang 的 D_TAG_RE 同一个意思） */
const D_TAG = /<d>[\s\S]*?<\/d>/gi
const CJK_RUN = /[\u4e00-\u9fff][\u4e00-\u9fff，。、；：！？·「」『』（）]*/g

/** <d> 之外还剩哪些中文片段：给界面提示「这条还得手改一下」，不拦存储 */
export function leftoverChinese(en: string): string[] {
  const runs = (en.replace(D_TAG, '').match(CJK_RUN) ?? []).map((s) =>
    // 只留词本身：片段尾上的标点/括号是排版噪音，列出来反而看不清
    s.replace(/[，。、；：！？·「」『』（）()]+$/g, '').trim()
  )
  return [...new Set(runs)].filter(Boolean)
}
