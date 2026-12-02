/**
 * 单点助手：一次只干一件小事的提示词。
 *
 * 为什么和 prompts.ts 分开：
 *   prompts.ts 里的那几支是**流水线**的整段任务（整篇拆解、整批补全、整段字段），
 *   一跑就是几十条片段 / 一屏字段。用户在这些页面上想改的往往只是"这一拍的画面
 *   描述"或"这个角色的音色"，让模型重新跑一遍整批，既慢又会顺手改坏别处。
 *
 * 所以这里每一支都只输出**一个字段**（或一拍拆成几拍），输入也只带这一条上下文。
 * 三条硬规矩写在所有提示词里：
 *   1. 只输出要求的那一项，格式是纯文本（不套 JSON，少一层解析失败）；
 *   2. 不改用户已有的措辞里没被要求改的部分（重写不是"重编"）；
 *   3. 不引入原文之外的人物 / 道具 / 剧情。
 */

import type { EntityType, Lang, VoiceMode } from '@/domain/types'
import { BEAT_KIND_LABEL } from '@/domain/beats'
import { BASE_SYSTEM } from './prompts'
import type { ChatMessage } from './types'

/* ------------------------------------------------------------------ *
 * 一拍的单个字段
 * ------------------------------------------------------------------ */

export type BeatWriteField = 'direction' | 'visualDesc'

export interface BeatWriteCast {
  name: string
  /** 长相（textDesc） */
  look?: string
  /** 服装（costumeDesc） */
  costume?: string
  /** <Picture N>；0 = 纯文本实体 */
  pictureN?: number
  /** 这一拍说话的人 */
  speaking?: boolean
}

export interface BeatWriteInput {
  field: BeatWriteField
  beat: {
    title: string
    kind: string
    dialogue?: string
    /** 台词方式：画外音 / 内心话的画面里，嘴唇不动 */
    voiceMode?: VoiceMode
    frames: number
    fps: number
    /** 当前值：让模型知道"在改哪一句"，而不是从零重写 */
    current?: string
  }
  scene?: string
  cast: BeatWriteCast[]
  /** 前后各一拍的标题：只用来判断"这一拍从哪来、往哪去"，不参与输出 */
  prevTitle?: string
  nextTitle?: string
  /** 用户给的一句要求（可空） */
  requirement?: string
  language?: Lang
}

const DIRECTION_RULES = `【镜头描述】只写机位语言，不写人物与剧情。
必须写到：景别（特写 / 近景 / 中景 / 全景 …）+ 机位角度（平视 / 俯拍 / 仰拍 / 过肩 …）
- 默认固定机位：大多数镜头只写景别与角度，不写运镜 —— 切镜本身就是最常用的镜头语言。
- 只有这一拍确实需要镜头移动时才加一个运镜（缓推 / 拉远 / 横移 / 跟拍 / 手持）。
- 一次只给一个运镜：写"推近 + 横移 + 升起"这种叠三层的，下游根本执行不了。
- 不写动作、表情、台词、环境细节、光线 —— 那些属于画面描述，重复写会互相打架。
- 台词拍用固定机位：说话时运动会让口型对不上。
- 不写镜头编号、时间码、"第几拍"这类元信息。`

const VISUAL_RULES = `【画面描述】拆成四块写，固定顺序、固定标签，每块一行：
  动作：不改变位置的身体或手上动作（擦拭、抬头、递东西）
  表情：脸上的表情
  视线：看向哪里
  位移：人物与空间的关系 —— 这一拍的位置变化（推门进来、从门口走到柜台、退后半步）；
        没有变化就照写上一拍结束时的位置（上一拍站在柜台后、坐在角落，这一拍原样照写），
        不要用「站着」「坐着」这类泛词兜底
- 只要跟进出、走动有关，整句都归「位移」：「推门进来」就是位移，
  不要拆成动作「推门」+ 位移「走进店里」；同一件事只写一块。
- **位移这一行永远不许留空**：没有位置变化就照写上一刻的位置 ——
  空着会被下游补成动作，人物就凭空动起来了；但也不能拿「站着 / 坐着」去固定，
  上一拍站在哪、坐在哪，这一拍就写哪。
- 每块一句短语，不加句号，不要"他/她"开头的铺陈。
- 台词拍例外：动作只写手停在哪、此刻保持的姿态；不许写说话前的动作
  （抬头 / 转身 / 伸手 / 递 / 推门 / 坐下 …）—— 动作在这一拍之前已经演完了。
- ★ 四块只写**这个角色本人此刻的动作 / 表情 / 视线 / 位置**，不写环境、也不写角色状态：
  雨、光线、地面水渍、背景人群、道具状态一律不写 —— 那些属于场景总述
  （「雨水顺着帽檐往下滴，脚边积成一小片」这种整句要删掉）；
  长相、体型、服装、湿透 / 受伤这类身体状态在主体定义里已经写好，这里**根本不写**，别再定义一遍。
- 四块只写角色身上看得见的东西；不写景别 / 机位 / 运镜（那是镜头描述的事），也不写台词原文。
- 一拍只写一个动作。多个动作并列（"推门进来，环顾四周，走向柜台"）就说明该拆拍了，
  这里只保留最贴近这一拍标题的那一个。
- 出场名单里的「长相 / 服装」只用来认人和防止换人换衣，**不要把长相、体型、服装写进四块**：
  用名字指代（在画面里可用 <Subject N>）就够了 —— 外观在主体定义里已经写过一遍，
  这里再描述一遍就是同一张脸写两遍。
- 不要写"参考图""Picture 1""保留特征"这类制作笔记，直接写画面。`

export function buildBeatWriteMessages(input: BeatWriteInput): ChatMessage[] {
  const lang: Lang = input.language ?? 'zh'
  const rules = input.field === 'direction' ? DIRECTION_RULES : VISUAL_RULES
  const b = input.beat
  const sec = b.fps > 0 ? (b.frames / b.fps).toFixed(2) : '?'
  const cast = input.cast
    .map((c) => {
      const bits = [
        c.speaking ? '（这一拍说话）' : '',
        c.look ? `长相：${c.look}` : '',
        c.costume ? `服装：${c.costume}` : ''
      ].filter(Boolean)
      return `- ${c.name}${c.pictureN ? `（<Picture ${c.pictureN}>）` : ''}${bits.length ? ` — ${bits.join('；')}` : ''}`
    })
    .join('\n')

  const isVisual = input.field !== 'direction'
  const lengthHint = !isVisual
    ? lang === 'zh'
      ? '8~20 字，一行，不加句号'
      : '5~12 words, one line, no period'
    : lang === 'zh'
      ? '四行，按顺序以「动作：」「表情：」「视线：」「位移：」开头，每块 4~14 字，不加句号'
      : 'four lines starting with "Action:", "Expression:", "Gaze:", "Displacement:" — 3~8 words each'

  return [
    {
      role: 'system',
      content: `${BASE_SYSTEM}

现在是【只改一拍的${isVisual ? '画面描述（四块）' : '镜头描述'}】。
下游会把你的输出**直接覆盖**到这个字段上，所以只准输出这一项内容本身。

${rules}

输出要求：
1. 只输出改写后的这一项内容：${lengthHint}。
2. 不要标题、不要引号、不要 Markdown、不要中文解释${
        isVisual
          ? '；四个标签行就是全部输出，不要在标签外再写说明'
          : `、不要"${lang === 'zh' ? '镜头描述：' : 'Shot: '}"这类前缀`
      }。
3. 用${lang === 'zh' ? '中文' : '英文'}写（${lang === 'zh' ? '这一阶段是中文工作稿，之后统一本地化' : 'downstream comes after localization'}）。
4. 用户给了【当前写法】时，是让你在它基础上改：保留其中成立的信息，
   只修掉不合规则的地方（例如台词拍里的动作、堆叠的运镜）；用户没提到的不要另起一套。
5. 不要引入上面【出场】之外的人物或道具，不要编造原文没有的剧情。`
    },
    {
      role: 'user',
      content: `【这一拍】${b.title || '（未命名）'} · ${BEAT_KIND_LABEL[b.kind as keyof typeof BEAT_KIND_LABEL] ?? b.kind} · ${b.frames} 帧（${sec}s）
${b.dialogue ? `【台词】${b.dialogue}${b.voiceMode === 'inner' ? '（内心话）' : b.voiceMode === 'voiceover' ? '（画外音）' : ''}\n` : ''}${
        b.voiceMode === 'inner'
          ? '【台词方式】内心话：说话人在画面里，嘴唇不动，只写表情与视线，不要写说话动作。\n'
          : b.voiceMode === 'voiceover'
            ? '【台词方式】画外音：这一拍不是他张嘴说的，画面里的人物嘴唇不动，不要写说话动作。\n'
            : ''
      }${input.scene ? `【场景】${input.scene}\n` : ''}${
        input.prevTitle ? `【上一拍】${input.prevTitle}\n` : ''
      }${input.nextTitle ? `【下一拍】${input.nextTitle}\n` : ''}
【出场（长相 / 服装只用来认人，不要复写进画面）】
${cast || '-（纯场景镜，没有人）'}
${b.current ? `\n【当前写法】${b.current}\n` : ''}${input.requirement ? `\n【我的要求】${input.requirement}\n` : ''}
请直接输出${isVisual ? '这四行' : '镜头描述'}。`
    }
  ]
}

/* ------------------------------------------------------------------ *
 * 把一拍拆细
 * ------------------------------------------------------------------ */

export interface BeatSplitInput {
  beat: {
    title: string
    kind: string
    dialogue?: string
    direction?: string
    visualDesc?: string
    frames: number
    fps: number
  }
  scene?: string
  /** 前后拍标题：让模型知道这一拍在整场里的位置，避免拆出重复内容 */
  prevTitle?: string
  nextTitle?: string
  /** 一句要求（"拆成三拍""把动作和台词分开"…） */
  requirement?: string
  language?: Lang
}

/** 模型返回的一拍：weight 是相对时长，由调用方折算成帧 */
export interface BeatSplitPart {
  title: string
  kind: string
  dialogue?: string
  direction?: string
  visualDesc?: string
  weight?: number
}

export function buildBeatSplitMessages(input: BeatSplitInput): ChatMessage[] {
  const lang: Lang = input.language ?? 'zh'
  const b = input.beat
  const sec = b.fps > 0 ? (b.frames / b.fps).toFixed(2) : '?'
  const free = lang === 'zh' ? '中文' : '英文'

  return [
    {
      role: 'system',
      content: `${BASE_SYSTEM}

现在是【把一拍拆细】——只拆这一拍，不碰别的片段。

拆的判据（满足任意一条就该拆）：
- 一拍里写了两个以上的动作（"推门进来，环顾四周，走向柜台"）；
- 台词拍里带着说话前的动作（"抬头看他，把硬币推回去" + 一句台词）；
- 一拍盖住了两个镜头该有的时间（默认 36 帧 ≈ 1.5 秒，超过 90 帧基本就是拆粗了）。

硬性要求：
1. 只输出 2~4 拍，按发生顺序排列。不要拆成 5 拍以上（那不是拆细，是重写）。
2. 台词必须**完整**落在某一拍里：不许改字、不许断句、不许拆成两条 dialogue。
   台词拍前面若有动作，把动作单独排成一条 action 拍放在它前面。
3. kind 只能取：action、dialogue、reaction、insert。
   - 说话本身 → dialogue（dialogue 字段写纯台词，不带角色名与引号）；
   - 听者的反应 / 沉默 → reaction；
   - 特写道具或细节 → insert；
   - 其余动作 → action。
4. title 用${free}，一句话，动词开头或"谁 + 做什么"，10~20 字。
5. weight 是这一拍占的**相对时长**（1~3 的整数）：动作大的、台词长的给 2~3，
   一个眼神 / 一次特写给 1。不要把 weight 全填成一样 —— 那是没判断。
6. direction / visualDesc 可以省略：拆出来的新拍还没细填，交给后面的补全阶段。
   如果原拍已经有这两项，就把它们分配到各自合适的那一拍上，不要重复写同一句。
7. 不新增原文没有的人物、道具、台词；不改变剧情顺序。

输出 JSON（只输出这些字段，不要解释）：
{
  "beats": [
    { "title": "${free}标题", "kind": "action", "weight": 2, "dialogue": "仅 dialogue 拍有" }
  ]
}`
    },
    {
      role: 'user',
      content: `【要拆的这一拍】${b.title || '（未命名）'} · ${BEAT_KIND_LABEL[b.kind as keyof typeof BEAT_KIND_LABEL] ?? b.kind} · ${b.frames} 帧（${sec}s）
${b.dialogue ? `【台词】${b.dialogue}\n` : ''}${b.direction ? `【镜头】${b.direction}\n` : ''}${
        b.visualDesc ? `【画面】${b.visualDesc}\n` : ''
      }${input.scene ? `【场景】${input.scene}\n` : ''}${
        input.prevTitle ? `【上一拍】${input.prevTitle}\n` : ''
      }${input.nextTitle ? `【下一拍】${input.nextTitle}\n` : ''}${input.requirement ? `\n【我的要求】${input.requirement}\n` : ''}
请给出拆分结果。`
    }
  ]
}

/* ------------------------------------------------------------------ *
 * 主体的单个描述字段
 * ------------------------------------------------------------------ */

export type EntityWriteField = 'textDesc' | 'costumeDesc' | 'voiceDesc'

export interface EntityWriteInput {
  field: EntityWriteField
  entity: {
    name: string
    type: EntityType
    kind: string
    textDesc?: string | null
    costumeDesc?: string | null
    voiceDesc?: string | null
  }
  /** 原文里提到这个名字的片段（可空） */
  storyExcerpt?: string
  /** 项目里其他主体的名字：避免把配角写进这个人的描述 */
  peers?: string[]
  requirement?: string
  language?: Lang
}

const ENTITY_RULES: Record<EntityWriteField, string> = {
  textDesc: `【长相】只写"这个人是/这个东西是什么样"，供头部两步（基模头 / 组头）出图。
必须写到：脸型、五官、发型、肤色、年龄感、体型骨架、一个标志性细节
（脸上的疤 / 眼镜 / 常年不刮的胡茬 …）。
- **绝对不许写穿着**（衣服 / 鞋 / 配饰 / 制服）：头部图只画头肩，写进去会被裁成一团，
  三视图又会拿同一句话画全身，两边永远对不上。穿着写到「服装与身形」。
- 不许写动作、表情、情绪、剧情、人物关系。
- 场景 / 道具没有"脸"：写空间结构、材质、色调、光源方向与标志性陈设。`,
  costumeDesc: `【服装与身形】只写这一套造型，供三视图出全身。
必须写到：款式、颜色、材质、鞋、配饰；以及体型（高矮胖瘦 / 肩宽 / 姿态）。
- 不重复长相（脸型五官发型），不写动作、表情、剧情。
- 同一套造型要能跨镜头复用：不要写"雨淋湿了""沾了血"这种只属于某一拍的状态。`,
  voiceDesc: `【音色】写一句给音色设计模型用的描述，不是台词、不是性格分析。
必须写到：年龄与性别、音高、音质（沙哑 / 清亮 / 浑厚 / 发紧）、说话方式
（语速、气口、口音）、气质底色。
- 形如：「青年男声，偏低的音高，略带沙哑，说话慢，尾音压着，疲惫但坚定」。
- 不写"他/她"的剧情、不写说了什么、不写情绪变化（音色是固定的，情绪属于某一拍）。
- 一句话，不超过 40 字（英文 25 words）。`
}

export function buildEntityWriteMessages(input: EntityWriteInput): ChatMessage[] {
  const lang: Lang = input.language ?? 'zh'
  const e = input.entity
  const current =
    input.field === 'textDesc' ? e.textDesc : input.field === 'costumeDesc' ? e.costumeDesc : e.voiceDesc
  const label =
    input.field === 'textDesc' ? '长相' : input.field === 'costumeDesc' ? '服装与身形' : '音色'

  return [
    {
      role: 'system',
      content: `${BASE_SYSTEM}

现在是【只写一个主体的一个描述字段：${label}】。
下游会把你的输出直接存成这个字段，跨段逐字复用 —— 所以只输出这一项内容本身。

${ENTITY_RULES[input.field]}

硬性要求：
1. 只输出描述正文：不要标题、不要引号、不要 Markdown、不要"${label}："前缀。
2. 用${lang === 'zh' ? '中文（这一阶段是中文工作稿，之后统一本地化）' : '英文'}写。
3. 原文里给了信息的，一律以原文为准；原文没写的，按名字、身份、场景合理设定，
   设定要**能拍**（具体到颜色、材质、形状），不要"看起来很特别"这种空话。
4. 已有【当前写法】时，在它基础上改：保留成立的信息，只补缺的、修不合规矩的。
5. 不要把这个主体之外的人写进来：每个角色各有各的描述，混在一起会让两个角色越长越像。`
    },
    {
      role: 'user',
      content: `【主体】${e.name} · ${e.type} · ${e.kind === 'speaking' ? '会说话' : '不说话'}
${e.textDesc ? `【已有长相】${e.textDesc}\n` : ''}${
        e.costumeDesc ? `【已有服装】${e.costumeDesc}\n` : ''
      }${e.voiceDesc ? `【已有音色】${e.voiceDesc}\n` : ''}${
        input.storyExcerpt ? `\n【原文里提到 TA 的地方】\n${input.storyExcerpt}\n` : ''
      }${input.peers?.length ? `\n【同项目里还有】${input.peers.slice(0, 6).join('、')}\n` : ''}${
        current ? `\n【当前写法】${current}\n` : ''
      }${input.requirement ? `\n【我的要求】${input.requirement}\n` : ''}
请直接输出${label}。`
    }
  ]
}

/* ------------------------------------------------------------------ *
 * 设定图 · 出图提示词（基模头 / 组头 / 三视图）
 *
 * 设定图那几步要喂给图像模型的都是一句**英文出图提示词**（模型吃英文最稳）。
 * 界面上默认给的是模板拼出来的那句；用户嫌模板死板、想按这个主体的具体
 * 长相 / 服装 / 造型变体让模型现写一句，就走这里。
 *
 * 三个槽位画的东西完全不同，提示词不能共用一套口径：
 *
 *   master —— 基模头：只有一张脸的头肩像，**不设计服装**（塞不下整套衣服，
 *             硬写会把构图撑成半身）；
 *   head   —— 组头：拿基模头当底图**编辑**，重点是"什么不许变"，只改造型；
 *   view   —— 三视图：全身转身图，也是唯一要写清服装的一步。
 *
 * 输出直接落进出图弹窗的提示词框，用户还能再手改 —— 所以要求它
 * "只输出一句提示词正文"。
 * ------------------------------------------------------------------ */

export type SheetPromptSlot = 'master' | 'head' | 'view'

export interface SheetPromptInput {
  name: string
  /** 长相（textDesc，中文底稿） */
  look?: string | null
  /** 服装与身形（costumeDesc，中文底稿） */
  costume?: string | null
  /** 这一组的造型变体（可空） */
  variant?: string
  /** 用户补的一句要求（可空） */
  requirement?: string
  /** 画的是哪一步，默认三视图（老调用方不用改） */
  slot?: SheetPromptSlot
}

const SHEET_SYSTEM: Record<SheetPromptSlot, string> = {
  master: `现在是【为一个人物的"基模头"（头部参考图）写一句出图提示词】。
下游把这句直接喂给图像生成模型，画的是**头肩像：只有一张脸，正面平视**。

硬性要求：
1. **只输出这一句提示词正文**：不要标题、不要引号、不要 Markdown、不要解释。
2. 用**英文**写，一到三句话，具体到脸型、五官、肤色、发型发色、发际线、年龄感。
3. **只写头面**：脸型骨相、眼睛鼻子嘴、眉毛、肤色、发型与发色、发际线、胡须。
4. **绝对不写衣服**：这一步不设计服装，领口只当不存在。写了外套/配饰，模型就会把构图撑成半身。
5. 构图按头肩像写：头与整段脖颈进画、肩膀入镜、头顶留白；不要特写、不要裁头顶。
6. 不许写动作、表情、剧情、镜头语言；不许引入第二个人物或道具。
7. 有【长相】以原文为准；没写的按名字和身份合理设定，要"能画"，别写空话。`,
  head: `现在是【为一个人物的"组头"写一句出图提示词】。
下游拿**基模头当底图做编辑**，画的是同一个人、只换头部造型。

硬性要求：
1. **只输出这一句提示词正文**：不要标题、不要引号、不要 Markdown、不要解释。
2. 用**英文**写，一到三句话，写成**编辑指令**（Edit the reference portrait, keep the exact same person）。
3. 先写死"不许变"：脸型骨相、眼睛鼻子嘴、眉毛、肤色、发际线、年龄感、性别、族裔 —— 换脸就白做了。
4. 有【造型变体】时，只把这个变体落到**头部**（发型 / 胡须 / 妆 / 头饰 / 领口），其余照抄。
5. 版式与底图一致：头肩像、正面平视、头与脖颈完整、肩膀入镜。
6. 不许写整套服装、不许写动作表情、不许引入第二个人物或道具。
7. 已有信息的以原文为准；没写的按名字和身份合理设定。`,
  view: `现在是【为一个人物的"三视图设定图"写一句出图提示词】。
下游把这句直接喂给图像生成模型，画的是**同一张脸的全身转身图：正 / 侧 / 背三个视角并排**。

硬性要求：
1. **只输出这一句提示词正文**：不要标题、不要引号、不要 Markdown、不要解释。
2. 用**英文**写（图像模型吃英文最稳），一到三句话，具体到颜色、材质、款式、体型。
3. 内容必须覆盖：同一张脸（face / hair 保持一致）、全身服装与身形（costume / build）、
   三个视角并排（front / side / back turnaround）。
4. 长相和服装**分开写清**：脸只描述头面，衣服只描述穿着与体型，别混成一句。
5. 不许写动作、表情、剧情、镜头语言；不许引入第二个人物或道具。
6. 有【造型变体】时，把变体落到**头部造型**（发型 / 胡须 / 妆 / 头饰）上，身体服装不变。
7. 已有信息的以原文为准；没写的按名字和身份合理设定，要"能画"，别写空话。`
}

const SHEET_ASK: Record<SheetPromptSlot, string> = {
  master: '请直接输出这句基模头出图提示词（英文）。',
  head: '请直接输出这句组头出图提示词（英文）。',
  view: '请直接输出这句三视图出图提示词（英文）。'
}

export function buildSheetPromptMessages(input: SheetPromptInput): ChatMessage[] {
  const e = input
  const slot: SheetPromptSlot = e.slot ?? 'view'
  // 头部两步不写服装：喂了服装，模型就会把"这一件"画进头肩像里
  const costume = slot === 'view' ? e.costume : null
  return [
    { role: 'system', content: `${BASE_SYSTEM}\n\n${SHEET_SYSTEM[slot]}` },
    {
      role: 'user',
      content: `【主体】${e.name}
${e.look ? `【长相】${e.look}\n` : ''}${costume ? `【服装与身形】${costume}\n` : ''}${
        e.variant ? `\n【造型变体】${e.variant}\n` : ''
      }${input.requirement ? `\n【我的要求】${input.requirement}\n` : ''}
${SHEET_ASK[slot]}`
    }
  ]
}
