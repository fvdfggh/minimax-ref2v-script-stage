/**
 * 交付字段里的结构锚点拆行。
 *
 * 引擎拼给模型的文本里有 `<Picture N>` 与
 * `[Shot 2] At 00:01.500, Only 楚辞 is in frame. <Subject 1> (S1) says: <d>[Chinese] 台词</d>`。
 * 原文是提交给模型的那一份、不能动；这里只负责把它拆成「哪几段是锚点」，
 * 让交付页能画缩略图与说话人（纯展示，不改变任何字段值）。
 */

export type PromptToken =
  | { type: 'text'; text: string }
  | { type: 'picture'; n: number }
  | { type: 'subject'; n: number }

export type PromptLine =
  | { kind: 'dialogue'; subjectN: number; lead: PromptToken[]; dialogue: string; tail: string }
  | { kind: 'markup'; tokens: PromptToken[] }
  | { kind: 'plain'; text: string }

/**
 * 一处台词：前面的镜头/时间码、`<Subject N>`、可选的 `(Sx)`、
 * `says: <d>[Chinese] …</d>`（画外音 / 内心话是 `says in an off-screen voiceover:`）、尾巴。
 * 台词本体里出现 `<` 也不会截断（用非贪婪到最近的 `</d>`）。
 */
const DIALOGUE_RE =
  /^(.*?)<Subject\s+(\d+)>(?:\s*\(S\d+\))?\s*says(?:\s+in\s+an\s+off-screen\s+voiceover)?:\s*<d>(?:\[(?:Chinese|English)\])?\s*([\s\S]*?)<\/d>(.*)$/

/** 这一侧的值里有没有值得画成缩略图 / 说话人的锚点 */
export function hasPromptMarkup(text: string): boolean {
  return /<Picture\s+\d+>|says(?:\s+in\s+an\s+off-screen\s+voiceover)?:\s*<d>/.test(text)
}

function tokenize(src: string): PromptToken[] {
  const re = /<Picture\s+(\d+)>|<Subject\s+(\d+)>/g
  const out: PromptToken[] = []
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    if (m.index > last) out.push({ type: 'text', text: src.slice(last, m.index) })
    out.push(m[1] ? { type: 'picture', n: Number(m[1]) } : { type: 'subject', n: Number(m[2]) })
    last = re.lastIndex
  }
  if (last < src.length) out.push({ type: 'text', text: src.slice(last) })
  return out
}

export function parsePromptLine(line: string): PromptLine {
  const m = DIALOGUE_RE.exec(line)
  if (m) {
    return {
      kind: 'dialogue',
      subjectN: Number(m[2]),
      lead: tokenize(m[1]),
      dialogue: m[3].trim(),
      tail: m[4].trim()
    }
  }
  if (!/<Picture\s+\d+>|<Subject\s+\d+>/.test(line)) return { kind: 'plain', text: line }
  return { kind: 'markup', tokens: tokenize(line) }
}

export function parsePromptLines(text: string): PromptLine[] {
  return (text ?? '').replace(/\r\n/g, '\n').split('\n').map(parsePromptLine)
}
