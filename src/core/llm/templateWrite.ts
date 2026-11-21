/**
 * 提示词模板的两个可写字段 —— 一句指令、一句画面描述。
 *
 * 和剧本台的单点 AI（assist.ts）同一个路数：一次只写一个字段，纯文本、
 * 不套 JSON，只输出正文。差别在这两条的用途：
 *
 *   line  —— 这条模板的**本体**，剧本台选用时原样填进镜头/画面描述。
 *            所以它必须能跨项目复用：不写人名、地点、场景、光。
 *   frame —— 这一条模板的**测试条件投影**：按人数档谁入画、占多大、
 *            在哪个位置。它跟着 cast 走，不跟着某一场戏走。
 *
 * 两条都只准用 `<Subject N>` 指代主体 —— 模型顺手写进「苏禾」的话，
 * 这条模板换项目就不能用了，而这条库里绝大多数条目正是要跨项目复用的。
 */
import { CAST_LABEL, defaultFrame, type TemplateCastKind, type TemplateLane } from '@/domain/shotTemplate'
import type { ChatMessage } from './types'

export type TemplateWriteField = 'line' | 'frame'

export interface TemplateWriteInput {
  field: TemplateWriteField
  /** 镜头线写机位，动作线写人物走位 */
  lane: TemplateLane
  name?: string
  cast: TemplateCastKind
  /** 多人档的背景人数；其它档忽略 */
  groupN?: number
  /** 写画面描述时把已有指令带上，让构图和这句话对得上 */
  line?: string
  current?: string
  requirement?: string
}

const LINE_RULES: Record<TemplateLane, string> = {
  camera: `【镜头指令】只写摄影机怎么动（或明确不动）。
- 默认固定机位：大多数镜头写「固定机位，摄影机全程不移动」就够了，切镜本身就是镜头语言。
- 确实需要运动时只给一种（缓推 / 拉远 / 横移 / 升 / 降 / 跟拍 / 手持），不要叠两层。
- 不写人物动作、台词、场景、光线、时间、声音；也不写景别与角度之外的元信息。`,
  action: `【动作指令】只写人物怎么动。
- 一拍一件事：走近 / 转身 / 坐下 / 回头 / 停住，只挑最贴近的一个，不串成一长串。
- 指代人物用「主体」「所有人」「其余人」，不写具体姓名与职业。
- 不写机位、景别、场景、光线、时间、台词。`
}

const FRAME_RULES = `【画面描述】只写画面上**静态**的占位关系。
- 按人数档写清谁在画内：用 <Subject 1> … <Subject N> 指代，不写名字。
- 写到：前后景关系、各占画幅多大、彼此是否遮挡；多人时写清排列与疏密。
- 不写动作过程、机位运动、场景与光、台词；它不是剧情描述，是构图条件。
- 背景保持干净，只出现人数档里的主体；多人档可写背景人群的人数与散布，但不抢主体。`

function lengthHint(field: TemplateWriteField): string {
  return field === 'line' ? '16~40 个字，一行，不加句号' : '30~70 个字，一段话'
}

export function buildTemplateWriteMessages(input: TemplateWriteInput): [ChatMessage, ChatMessage] {
  const fieldName = input.field === 'line' ? (input.lane === 'camera' ? '镜头指令' : '动作指令') : '画面描述'
  const rules = input.field === 'line' ? LINE_RULES[input.lane] : FRAME_RULES
  const castLabel = CAST_LABEL[String(input.cast)]

  const context: string[] = [`【模板】${input.name?.trim() || '（未命名）'} · ${castLabel}`]
  if (input.field === 'frame') {
    if (input.line?.trim()) context.push(`【已有指令】${input.line.trim()}`)
    context.push(`【这一档的默认画面描述（可作参照，不必照抄）】${defaultFrame(input.cast, input.groupN)}`)
  }
  if (input.current?.trim()) context.push(`【当前写法】${input.current.trim()}`)
  if (input.requirement?.trim()) context.push(`【我的要求】${input.requirement.trim()}`)

  return [
    {
      role: 'system',
      content: `你是镜头模板库的撰写助手。库里一条模板，就是一句可以**跨项目复用**的话，之后会被填进剧本台某一拍的镜头或画面描述里。

现在是【只写这一条模板的${fieldName}】。下游会把你的输出直接覆盖到这一个字段上，所以只准输出这一项内容本身。

${rules}

硬性要求：
1. 只输出正文：${lengthHint(input.field)}。不要标题、不要引号、不要 Markdown、不要编号、不要解释、不要「${fieldName}：」这类前缀。
2. 模板要能放在任何项目、任何演员身上：不写具体人名、职业、地点、道具、台词；
   需要指代人物时用「主体」「人物」，写画面描述时用 <Subject N>。
3. 用户给了【当前写法】时，在它基础上改：保留成立的信息，只修不合规则的；
   用户没提到的不要另起一套。
4. 用户给了【我的要求】时，以它为准；但不得因此违反上面的规则
   （例如要求里点名了角色，也要把名字换成「主体」）。
5. 一句话只表达一件事，不写多段、不列清单。`
    },
    {
      role: 'user',
      content: `${context.join('\n')}

请直接输出${fieldName}。`
    }
  ]
}

/**
 * 模型偶尔会带上前缀、引号或代码块。这里只清壳，不改写内容 ——
 * 清完是空的说明它没写出来，由调用方报错，不静默写一个空字段。
 */
export function cleanTemplateText(raw: string): string {
  let out = (raw ?? '').replace(/\r\n/g, '\n').trim()
  const fence = out.match(/^```[a-zA-Z]*\s*\n?([\s\S]*?)\n?```$/)
  if (fence) out = fence[1].trim()
  out = out.replace(/^(镜头指令|动作指令|指令|画面描述|画面|详细描述)\s*[:：]\s*/i, '')
  out = out.replace(/^["'“”「『]+/, '').replace(/["'“”」』]+$/, '')
  return out
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .join(' ')
    .trim()
}
