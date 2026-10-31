/**
 * s2-pro 的「说话提示词」：这句台词要怎么念。
 *
 * 为什么需要这一层：
 *   s2-pro（Fish Audio S2 Pro）的情绪/语气控制**不是参数**，而是写在文本里的
 *   方括号标签 —— `[angry]`、`[whispering]`、`[laughing] [emphasis]`，也可以
 *   是完全自由的自然语言描述 `[压着火, 咬着牙说完]`。引擎侧（s2.cpp）只把
 *   text 原样 tokenize，CLI 和 HTTP 都没有 emotion 参数，所以「按情绪配音」
 *   唯一可行的做法是：送合成前，先把这句台词**怎么念**写出来。
 *
 * 于是流程变成：
 *   台词 → 说话提示词（AI 生成 / 手改 / 可复用）→ 拼成合成文本 → s2。
 *
 * 提示词单独存（`asset.voiceStyle`），不改台词本身：台词是要念的字，提示词是
 * 念法。混在一起的话，改错一个字就得从标签堆里把台词捞出来。
 *
 * 两条硬规则（都是踩过的坑）：
 *   1. **S1 的圆括号语法 S2 不认**（官方明确写了 "S2 does not interpret these tags"），
 *      从别处抄来的 `(angry)` 必须换成 `[angry]`，否则模型会把括号当普通标点念过去。
 *   2. 标签必须**落在台词前面**才作用于整句；句中的停顿、重音由用户在台词里自己写，
 *      这里不替他决定 —— 台词是用户的主场。
 */

/** 提示词长度上限：超过这个长度模型只会挑前几个，留着反而让人以为都生效了 */
export const VOICE_STYLE_MAX = 200

/**
 * s2-pro 官方给出的高频标签（官方文档 models-overview 里的常见项）。
 *
 * 不做下拉限制、也不校验 —— S2 认的是自由描述，词表只是给 AI 生成和人工挑选
 * 一个共同语汇；锁死成枚举反而丢掉了"任意描述"这个能力。
 */
export const SPEECH_STYLE_TAGS = {
  emotion: [
    'angry',
    'sad',
    'excited',
    'surprised',
    'satisfied',
    'delighted',
    'scared',
    'worried',
    'nervous',
    'frustrated',
    'depressed',
    'embarrassed',
    'moved',
    'proud',
    'confident',
    'curious',
    'confused',
    'impatient',
    'panicked',
    'furious',
    'sarcastic',
    'sincere',
    'hesitating',
    'amused'
  ],
  tone: ['whisper', 'soft', 'shouting', 'screaming', 'emphasis', 'slow', 'fast', 'breathy'],
  special: ['laugh', 'chuckling', 'sigh', 'gasp', 'pause', 'inhale', 'exhale', 'clear throat']
} as const

const PREFIX_RE =
  /^(说话提示词|说话风格|配音提示词|语气|念法|speech\s*style|speaking\s*style|voice\s*style|style|instruct)\s*[:：]\s*/i

/** 一个片段里可能塞了多个标签：`angry, slow` / `[a，b]` 都要拆开 */
function splitSeg(seg: string): string[] {
  return seg
    .split(/[,，、;；]+/)
    .map((t) => t.trim())
    .filter(Boolean)
}

/** 除标签外的内容也要立即可见：`[angry] [slow]` → ['angry','slow'] */
export function speechStyleTags(style?: string | null): string[] {
  const out: string[] = []
  const re = /\[([^\]]+)\]/g
  let m: RegExpExecArray | null
  const raw = style ?? ''
  while ((m = re.exec(raw))) {
    const tag = m[1].trim()
    if (tag) out.push(tag)
  }
  return out
}

/**
 * 把用户 / 模型给的东西收束成 s2 能吃的标签串。
 *
 * 输入可能是：`(angry) (shouting)`（S1 语法）、`angry, shouting`（裸词）、
 * `说话风格：生气`（带前缀）、或者一段带 ``` 的复制粘贴。输出只有一个形态：
 * `[angry] [shouting]` —— 中间空一格，便于人和模型都把每个标签看成独立单元。
 */
export function normalizeSpeechStyle(raw?: string | null): string {
  let s = (raw ?? '').replace(/```[a-zA-Z]*/g, '').replace(/```/g, '').trim()
  if (!s) return ''
  s = s.replace(/\r?\n+/g, ' ').replace(/\s{2,}/g, ' ')
  s = s.replace(PREFIX_RE, '')
  s = s.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim()
  if (!s) return ''
  // S1 的圆括号 → S2 的方括号（S2 不解释圆括号，会当成标点念出来）
  s = s.replace(/[（(]\s*([^()（）[\]]{1,60}?)\s*[)）]/g, '[$1]')

  const parts: string[] = []
  const re = /\[([^\]]*)\]/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(s))) {
    const outside = s.slice(last, m.index).trim()
    if (outside) parts.push(...splitSeg(outside))
    const inner = m[1].trim()
    if (inner) parts.push(...splitSeg(inner))
    last = m.index + m[0].length
  }
  const tail = s.slice(last).trim()
  if (tail) parts.push(...splitSeg(tail))

  const seen = new Set<string>()
  const tags: string[] = []
  for (const p of parts) {
    const key = p.toLowerCase().replace(/\s+/g, ' ')
    if (seen.has(key)) continue
    seen.add(key)
    tags.push(p)
    if (tags.join(' ').length > VOICE_STYLE_MAX) break
  }
  if (!tags.length) return ''
  const out = tags.map((t) => `[${t}]`).join(' ')
  return out.length > VOICE_STYLE_MAX ? out.slice(0, VOICE_STYLE_MAX).replace(/\[[^\]]*$/, '').trim() : out
}

/**
 * 真正送给 s2 的合成文本：提示词在前，台词在后。
 *
 * 为什么提示词放前面而不是逐词插入：一次配音通常整句一种基调（压着火、笑着、
 * 喘着），前置标签就够；句中要不要停顿/重音是表演细节，用户在台词里写
 * `[pause]` 更直接，也免得 AI 把人的台词改成标点。
 */
export function composeSpeechText(text: string, style?: string | null): string {
  const body = (text ?? '').trim()
  if (!body) return ''
  const tags = normalizeSpeechStyle(style)
  return tags ? `${tags} ${body}` : body
}

/** 界面上的一句话摘要（空则返回空串，调用方自己决定要不要显示） */
export function speechStyleSummary(style?: string | null): string {
  return speechStyleTags(style).join(' · ')
}
