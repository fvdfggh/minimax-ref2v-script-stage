/**
 * 判定站位变化：把连续且站位没有变化的片段归为一类。
 *
 * 只做一件事 —— 输出「从第几拍开始换站位」而不是给每拍贴组号：
 * 起点天然连续，模型少报 / 多报都能被下游切回合法分组（见 domain/blocking.ts）。
 *
 * 提示词里最要紧的是把「站位」和「机位」掰开：
 * 换景别、反打、切到另一个人说话，人还站在原地，那不是站位变化；
 * 有人进出画面、走动换位、换场地才是。
 */
import { BEAT_KIND_LABEL } from '@/domain/beats'
import type { BeatKind, Lang } from '@/domain/types'
import { BASE_SYSTEM } from './prompts'
import type { ChatMessage } from './types'

export interface BlockingBeatInput {
  /** 1 起的拍序号，模型输出起点时用它 */
  index: number
  title: string
  kind: string
  scene?: string
  /** 在场角色，按本场站位顺序（先出场的在左） */
  cast: string[]
  focus?: string
  direction?: string
  visualDesc?: string
  dialogue?: string
  transitionIn?: boolean
}

export interface BlockingInput {
  beats: BlockingBeatInput[]
  language?: Lang
}

function beatLine(b: BlockingBeatInput): string {
  const kind = BEAT_KIND_LABEL[b.kind as BeatKind] ?? b.kind
  const head = [
    `${b.index}. 「${b.title || '（未命名）'}」· ${kind}`,
    b.scene ? `场景：${b.scene}` : '场景：未绑定',
    b.cast.length ? `在场：${b.cast.join('、')}` : '在场：无人物',
    b.focus ? `聚焦：${b.focus}` : '',
    b.transitionIn ? '转场进入' : ''
  ]
    .filter(Boolean)
    .join(' · ')
  const body = [
    b.direction ? `镜头：${b.direction}` : '',
    b.visualDesc ? `画面：${b.visualDesc}` : '',
    b.dialogue ? `台词：${b.dialogue}` : ''
  ].filter(Boolean)
  return [head, ...body.map((x) => `   ${x}`)].join('\n')
}

export function buildBlockingMessages(input: BlockingInput): ChatMessage[] {
  const lang: Lang = input.language ?? 'zh'
  const list = input.beats.map(beatLine).join('\n')

  return [
    {
      role: 'system',
      content: `${BASE_SYSTEM}

现在是【判定站位变化】。下面按顺序给出若干片段，你只回答一件事：
**从哪一拍开始，人物的站位发生了变化。**

【什么是站位】
画面里在场的人有哪些 + 各自站在场地的什么位置（左 / 中 / 右、靠前 / 靠后）
+ 人与人之间的相对关系（谁面向谁、谁在谁旁边）。
它说的是**人在场地里的位置**，不是镜头怎么拍。

【不算站位变化】
- 换景别（中景切特写）、推拉摇移、跟拍、手持；
- 正反打 / 反打 / 过肩，只是换了个角度拍同一个位置；
- 只是换了一个人说话，或者镜头给到在场的另一个人；
- 表情、手势、小动作，但人没挪地方。

【算站位变化】
- 有人进入或离开画面；
- 有人明显地换位置（走到柜台后、走近、退开、绕到另一边）；
- 坐下 / 起身 / 转身导致相对位置或朝向变了；
- 换了场景或时间地点（包括转场进入）。

【空镜】
没有人物出场的道具特写 / 空景没有站位，**不算站位变化**，跟着前后同一场景的组走。

【怎么分组】
把"相邻且站位没有变化"的片段归为一组。每组只报**起点**（第几拍）和一句
不超过 12 字的标签，写清谁在哪、朝哪（例：「陈默在左，老周在右」「老周走到柜台后」）。
硬性要求：
1. 第一组必须从第 1 拍开始；
2. 起点按升序排列，不许重复；
3. 每一拍都属于且只属于一组（只报起点，不要报结束）；
4. 如果整段都没有人换位置，就只报一组。

只输出 JSON，不要解释、不要 Markdown：
{"groups":[{"start":1,"label":"..."}]}

用${lang === 'zh' ? '中文' : '英文'}写标签。`
    },
    {
      role: 'user',
      content: `【片段】共 ${input.beats.length} 拍，按顺序：
${list}

请输出站位分组。`
    }
  ]
}
