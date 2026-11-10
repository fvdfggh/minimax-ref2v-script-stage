import type { AnyChatMessage, ChatContentPart } from './types'

/**
 * 「按素材写故事原文」的提示词组装。
 *
 * 和别处最大的不同：这里 user.content 是 **content parts 数组**，把图片 /
 * 视频关键帧直接交给模型看（用户要的是「AI 直接读图」，不是先人工写一段
 * 画面描述再喂给模型）。模型的产出仍是一段纯中文文字稿，回填 project.story
 * 之后，拆主体 / 分批拆解 / 组合全部沿用原来的纯文本链路。
 *
 * 单独成文件是为了能单测：消息结构、素材顺序、清洗规则都不该埋在组件里。
 */

export interface StoryAssetFrames {
  name: string
  kind: 'image' | 'video'
  /** 图片 1 张；视频是按时间顺序抽好的若干帧，全部是 data URL */
  frames: string[]
  /** 视频抽帧时间点（秒），只用于写进文字说明，帮模型建立先后顺序 */
  times?: number[]
}

/** 故事原文里的一条单元：文字是用户写的，附图 / 视频帧只作这一段的画面参考 */
export interface StoryBlockBrief {
  text: string
  /** 这段所有画面素材在 assets 里的下标（0-based）；一段可同时有图和视频 */
  mediaIndexes?: number[]
  /** 兼容早期「一段一张图」的写法；mediaIndexes 给了就以它为准 */
  imageIndex?: number
}

export interface StoryFromAssetsInput {
  /**
   * 项目「要求」模块的内容（和拆解 / 认主体共用同一段话）。
   * 空字符串表示「忠实按画面写」；里面可能夹着拆解取向的话，本步骤只取与写稿有关的部分。
   */
  requirement: string
  assets: StoryAssetFrames[]
  /** 用户已经分好段的原文；有内容时以它作剧情主线，画面只用来补全细节 */
  blocks?: StoryBlockBrief[]
}

export const STORY_FROM_ASSETS_SYSTEM = `你是分镜编剧。下面会给你一组画面：图片，或从视频里按时间顺序抽取的关键帧。请仔细看画面，结合【我的要求】，写出一段可以直接拿去分镜拆解的中文故事原文。

规则：
1. 只写画面里发生了什么，以及按【我的要求】要怎么改；严格按时间顺序写，动作、对白各自独立成句。
2. 台词写成独立句子，不要在同一句里又写动作又写台词。
3. 不要写景别、机位、运镜、光线、音效、分镜编号 —— 那些是后续拆解阶段的事。
4. 不要编造画面里看不清的具体人名、品牌、地名；需要指代时用「一个人」「另一个人」「两人」这类中性说法。
5. 【我的要求】与画面冲突时以要求为准；没有要求就忠实按画面写出一段连贯稿。
6. 【我的要求】是整集共用的，里面可能夹着「拆细一点」「台词单独成拍」「多给反应镜头」这类**后续拆解**的要求：本步骤只采用与写稿有关的部分，拆解取向的话原样留着、不要写进故事正文，也不要因此改变输出格式。
7. 如果给了【分段原文】：那是用户已经写好的剧情主线，按顺序照它的内容写；每段的附图或视频关键帧只用来补全这一段的画面细节（人物长相、服装、环境、动作节奏），**不许凭图另编新情节、不许改写段落顺序**。视频帧按时间顺序看，只算这一段里的动作推进，不要把它拆成新的段落。输出仍是一段连贯正文，不要带段号或小标题。
8. 只输出故事原文正文：不要标题、不要 markdown、不要代码块、不要 JSON、不要任何解释或前后缀。`

/** 一条素材在清单里的说明，测试也按这个口径核对 */
export function describeStoryAsset(a: StoryAssetFrames, index: number): string {
  const n = a.frames.length
  if (a.kind === 'image') return `${index + 1}. ${a.name}（图片，1 张）`
  return `${index + 1}. ${a.name}（视频，按时间顺序抽 ${n} 帧）`
}

/**
 * 组装多模态消息。素材各自带一段文字标注，模型才知道哪几帧属于哪一条素材、
 * 视频帧的先后代表时间推进，而不是同一画面的重复。
 */
export function buildStoryFromAssetsMessages(input: StoryFromAssetsInput): AnyChatMessage[] {
  const requirement = input.requirement.trim()
  // 空段（没文字也没图）不列，免得模型以为用户写了个空剧情；
  // 段号沿用原下标，和附图名字里的「第 N 段」对得上。
  const briefs = (input.blocks ?? [])
    .map((b, index) => ({
      ...b,
      index,
      media: b.mediaIndexes?.length
        ? b.mediaIndexes
        : b.imageIndex !== undefined
          ? [b.imageIndex]
          : []
    }))
    .filter((b) => b.text.trim() || b.media.length)
  const blockLines = briefs.length
    ? [
        '',
        '【分段原文（按段序，用户已写）】',
        ...briefs.map((b) => {
          const hint = b.media.length === 1
            ? `（附图：素材 ${b.media[0] + 1}）`
            : b.media.length > 1
              ? `（画面：素材 ${b.media.map((k) => k + 1).join('、')}）`
              : '（无图）'
          return `第 ${b.index + 1} 段${hint}${b.text.trim() || ' 文字留空，按画面补'}`
        })
      ]
    : []
  const lines = [
    '【素材清单】',
    ...input.assets.map((a, i) => describeStoryAsset(a, i)),
    ...blockLines,
    '',
    '【我的要求】',
    requirement || '（没写额外要求，请忠实按画面写成一段连贯、可拆解的故事原文）',
    '',
    '下面是按清单顺序给出的画面，请看完再动笔：'
  ]

  const parts: ChatContentPart[] = [{ type: 'text', text: lines.join('\n') }]

  input.assets.forEach((a, i) => {
    const label =
      a.kind === 'video'
        ? `素材 ${i + 1}「${a.name}」的第 1~${a.frames.length} 帧（时间递增）：`
        : `素材 ${i + 1}「${a.name}」：`
    parts.push({ type: 'text', text: label })
    for (const url of a.frames) {
      parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } })
    }
  })

  parts.push({ type: 'text', text: '请只输出故事原文正文。' })

  return [
    { role: 'system', content: STORY_FROM_ASSETS_SYSTEM },
    { role: 'user', content: parts }
  ]
}

/**
 * 模型偶尔还是会裹一层 ``` 或加「故事原文：」。这里只剥壳，不改正文措辞 ——
 * 生成的稿子要原样给用户过目和编辑，不能偷偷润色。
 */
export function cleanStoryDraft(raw: string): string {
  let text = (raw ?? '').trim()
  const fence = text.match(/^```(?:[a-zA-Z0-9_-]+)?\s*\n?([\s\S]*?)\n?```$/)
  if (fence) text = fence[1].trim()
  text = text.replace(/^(故事原文|分场稿|正文)\s*[:：]\s*/, '').trim()
  // 整段被引号包住时去掉最外层那一对
  if (text.length > 1 && /^[「"']/.test(text) && /[」"']$/.test(text)) {
    const a = text[0]
    const b = text[text.length - 1]
    if ((a === '「' && b === '」') || (a === b && (a === '"' || a === "'"))) {
      text = text.slice(1, -1).trim()
    }
  }
  return text
}
