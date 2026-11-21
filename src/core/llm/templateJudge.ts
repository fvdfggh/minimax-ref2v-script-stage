/**
 * 试次的 AI 判片 —— 看抽帧，判这次出片有没有照着模板演。
 *
 * 和「人工判定」是同一张表上的两个填表人：AI 只是先写一版，档位与故障点
 * 都由人最后改。所以这里**不能**自己发明一套评价词：故障点一律取
 * `TRIAL_FAULTS`，判档只能是 pass / usable / fail（不给 unknown —— 它
 * 本来就是"还没判"的意思）。
 *
 * 两个容易判错的地方，写在提示词里：
 *   ① 白模预演是灰模、没脸、没场景 —— 不能因为"画得糙"判挂，只看走位；
 *   ② 证据只有几帧 —— 看不清就判 usable 并说明，不能硬判 pass。
 */
import {
  CAST_LABEL,
  TRIAL_FAULTS,
  composeBrief,
  defaultFrame,
  type ShotTemplate
} from '@/domain/shotTemplate'
import { cleanJsonReply } from './templateEn'
import type { AnyChatMessage, ChatContentPart } from './types'

export type JudgeVerdict = 'pass' | 'usable' | 'fail'

export interface TemplateJudgeReply {
  verdict: JudgeVerdict
  /** 只可能出现在 TRIAL_FAULTS 里 */
  faults: string[]
  reason: string
}

/**
 * 这次要判的「模板要求」。
 *
 * 提示词模板用试次自己存的那两句（试次是当时那条模板的快照），
 * 白模模板用按槽位现拼的一份 —— 它没有 line/frame，别拿空的去判。
 */
function intentOf(tpl: ShotTemplate): string {
  const cast = CAST_LABEL[String(tpl.cast)] ?? String(tpl.cast)
  if (tpl.kind === 'white') {
    return `【模板要求（白模：站位 / 动作 / 机位）】\n${composeBrief(tpl)}\n人数档：${cast}`
  }
  const frame = (tpl.frame || defaultFrame(tpl.cast, tpl.stage.group?.n)).trim()
  return `【模板要求】\n镜头：${tpl.line.trim() || '（无）'}\n画面：${frame}\n人数档：${cast}`
}

export function buildTemplateJudgeMessages(
  tpl: ShotTemplate,
  frames: string[]
): [AnyChatMessage, AnyChatMessage] {
  const system = `你是镜头模板的判片助手。用户给你一条模板的要求，和这一次试次按时间顺序抽出的若干帧。你要判断：这次出片有没有照着模板演。

判的是「模板本身有没有被演出来」，不是故事好不好看：
- 画面里的人是不是按要求的数量、相对位置、朝向在走；
- 主要动作有没有做到（动作类别与方向，不看细节表演）；
- 机位运动是否按要求（固定 / 推 / 拉 / 移 / 升降 / 跟 / 手持）；
- 有没有明显翻车：人物崩坏、肢体穿模、多人粘连、背景漂移、中途变卦。

档位只能三选一：
- pass：主体、走位、动作、机位都与模板一致，没有明显故障；
- usable：大方向对，但有一处不影响使用的偏差（动作幅度偏小、机位运动偏弱等）；
- fail：主要动作 / 走位 / 机位没做到，或出现明显故障。
看不清、帧数不够时判 usable，并在 reason 里写清「看不出什么」——不要硬判 pass。

故障点只能从这份词表里选（0~3 个，不构成故障就空数组）：
${TRIAL_FAULTS.join(' / ')}

${tpl.kind === 'white' ? '注意：这是白模预演录像（灰模、无场景、无脸、无材质）。只判人数、相对站位、朝向、主要动作与机位；不要因为没有人脸、没有场景、灰模粗糙而判挂。' : '注意：这是 AI 成片。除动作与机位外，还要看人物是否崩坏、肢体与道具是否穿模、多人是否粘连。'}

输出 JSON，不要解释文字、不要 Markdown：
{"verdict":"pass|usable|fail","faults":["词表里的故障点"],"reason":"一句话，40 字内"}`

  const parts: ChatContentPart[] = [
    {
      type: 'text',
      text: `${intentOf(tpl)}

【这次出片】按时间顺序抽了 ${frames.length} 帧（第 1 帧最早）：`
    }
  ]
  frames.forEach((url, i) => {
    parts.push({ type: 'text', text: `第 ${i + 1} 帧：` })
    parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } })
  })
  parts.push({ type: 'text', text: '请只输出判片 JSON。' })

  return [
    { role: 'system', content: system },
    { role: 'user', content: parts }
  ]
}

/**
 * 接受 `callJson` 已经解析好的对象，也接受原始字符串 —— 两条调用路都有人走，
 * 在这里统一收口，免得调用方各自补一遍 JSON.parse。
 */
export function parseJudgeReply(raw: unknown): TemplateJudgeReply {
  const obj: unknown = typeof raw === 'string' ? JSON.parse(cleanJsonReply(raw)) : raw
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('AI 判片解析失败：返回值不是对象')
  }
  const bag = obj as Record<string, unknown>
  const verdict =
    bag.verdict === 'pass' || bag.verdict === 'usable' || bag.verdict === 'fail'
      ? bag.verdict
      : null
  if (!verdict) throw new Error('AI 判片解析失败：没给出 pass / usable / fail')

  const allowed = new Set<string>(TRIAL_FAULTS)
  const faults = Array.isArray(bag.faults)
    ? [...new Set(bag.faults.filter((f): f is string => typeof f === 'string' && allowed.has(f)))].slice(0, 3)
    : []
  const reason = typeof bag.reason === 'string' ? bag.reason.trim().slice(0, 120) : ''
  return { verdict, faults, reason }
}
