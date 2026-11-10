import { describe, expect, it } from 'vitest'
import type { ChatContentPart } from './types'
import {
  buildStoryFromAssetsMessages,
  cleanStoryDraft,
  describeStoryAsset,
  STORY_FROM_ASSETS_SYSTEM,
  type StoryAssetFrames
} from './storyFromAssets'

const IMG = (name: string): StoryAssetFrames => ({ name, kind: 'image', frames: ['data:image/jpeg;base64,a'] })
const VID = (name: string, n = 3): StoryAssetFrames => ({
  name,
  kind: 'video',
  frames: Array.from({ length: n }, (_, i) => `data:image/jpeg;base64,v${i}`),
  times: [0.5, 1.5, 2.5].slice(0, n)
})

describe('素材清单说明', () => {
  it('图片写 1 张，视频写抽帧数和时间顺序', () => {
    expect(describeStoryAsset(IMG('海报.png'), 0)).toBe('1. 海报.png（图片，1 张）')
    expect(describeStoryAsset(VID('巷战.mp4'), 1)).toBe('2. 巷战.mp4（视频，按时间顺序抽 3 帧）')
  })
})

describe('按素材写故事原文：多模态消息', () => {
  const assets = [IMG('海报.png'), VID('巷战.mp4')]
  const msgs = buildStoryFromAssetsMessages({ requirement: '改成武侠风对打，拆细一点', assets })
  const parts = msgs[1].content as ChatContentPart[]

  it('system 把「只写画面里的事、不写运镜、不编造」讲清楚', () => {
    expect(msgs).toHaveLength(2)
    expect(msgs[0].role).toBe('system')
    expect(STORY_FROM_ASSETS_SYSTEM).toContain('不要写景别、机位、运镜')
    expect(STORY_FROM_ASSETS_SYSTEM).toContain('只输出故事原文正文')
  })

  it('要求是整集共用的：拆解取向的话不许被写进故事正文', () => {
    expect(STORY_FROM_ASSETS_SYSTEM).toContain('后续拆解')
    expect(STORY_FROM_ASSETS_SYSTEM).toContain('不要写进故事正文')
  })

  it('user.content 是 content parts 数组，不是字符串', () => {
    expect(Array.isArray(parts)).toBe(true)
    expect(parts[0].type).toBe('text')
  })

  it('第一条 text 带素材清单与用户要求', () => {
    const head = parts[0].type === 'text' ? parts[0].text : ''
    expect(head).toContain('【素材清单】')
    expect(head).toContain('海报.png（图片，1 张）')
    expect(head).toContain('巷战.mp4（视频，按时间顺序抽 3 帧）')
    expect(head).toContain('【我的要求】')
    expect(head).toContain('改成武侠风对打，拆细一点')
  })

  it('图片帧与视频帧按顺序送进去，每条素材都有文字标注', () => {
    const urls = parts.filter((p) => p.type === 'image_url')
    expect(urls).toHaveLength(4)
    expect(urls[0]).toEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,a', detail: 'auto' } })
    expect(urls[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,v0', detail: 'auto' } })
    expect(urls[3]).toEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,v2', detail: 'auto' } })
    const labels = parts.filter((p) => p.type === 'text' && /^素材 \d/.test(p.text))
    expect(labels).toHaveLength(2)
    expect(labels[1].type === 'text' && labels[1].text).toContain('第 1~3 帧')
  })

  it('末尾再强调一次只输出正文', () => {
    const last = parts.at(-1)
    expect(last?.type === 'text' && last.text).toContain('只输出故事原文正文')
  })

  it('没写要求时给「忠实按画面写」的兜底，不把空要求丢给模型', () => {
    const only = buildStoryFromAssetsMessages({ requirement: '  ', assets: [IMG('a.png')] })
    const head = (only[1].content as ChatContentPart[])[0]
    expect(head.type === 'text' && head.text).toContain('没写额外要求')
  })
})

describe('分段原文：用户写的文字是主线，附图只作画面参考', () => {
  const assets = [IMG('第 1 段附图「a.png」'), IMG('第 3 段附图「b.png」')]
  const blocks = [
    { text: '一人走进巷子。', imageIndex: 0 },
    { text: '另一人抬手拦住。' },
    { text: '', imageIndex: 1 }
  ]
  const msgs = buildStoryFromAssetsMessages({ requirement: '', assets, blocks })
  const parts = msgs[1].content as ChatContentPart[]
  const head = parts[0].type === 'text' ? parts[0].text : ''

  it('清单里列出每段文字与它对应的附图编号', () => {
    expect(head).toContain('【分段原文')
    expect(head).toContain('第 1 段（附图：素材 1）一人走进巷子。')
    expect(head).toContain('第 2 段（无图）另一人抬手拦住。')
    expect(head).toContain('第 3 段（附图：素材 2） 文字留空，按画面补')
  })

  it('system 讲清边界：不许凭图另编情节、输出仍是连贯正文', () => {
    expect(STORY_FROM_ASSETS_SYSTEM).toContain('分段原文')
    expect(STORY_FROM_ASSETS_SYSTEM).toContain('不许凭图另编新情节')
    expect(STORY_FROM_ASSETS_SYSTEM).toContain('不要带段号')
  })

  it('附图帧按段序送进去，空段（没字没图）不列', () => {
    const urls = parts.filter((p) => p.type === 'image_url')
    expect(urls).toHaveLength(2)
    const only = buildStoryFromAssetsMessages({
      requirement: '',
      assets: [IMG('a.png')],
      blocks: [{ text: 'A' }, { text: '' }]
    })
    const onlyHead = (only[1].content as ChatContentPart[])[0]
    expect(onlyHead.type === 'text' && onlyHead.text).toContain('第 1 段（无图）A')
    expect(onlyHead.type === 'text' && onlyHead.text).not.toContain('第 2 段')
  })

  it('没给分段原文时消息结构和以前一样', () => {
    const old = buildStoryFromAssetsMessages({ requirement: '', assets: [IMG('a.png')] })
    const oldHead = (old[1].content as ChatContentPart[])[0]
    expect(oldHead.type === 'text' && oldHead.text).not.toContain('【分段原文')
  })

  it('一段同时有图和视频时列出多个画面素材编号', () => {
    const assets = [IMG('a.png'), VID('巷战.mp4', 3), IMG('b.png')]
    const msgs = buildStoryFromAssetsMessages({
      requirement: '',
      assets,
      blocks: [
        { text: '一人走进巷子。', mediaIndexes: [0, 1] },
        { text: '另一人抬手。', mediaIndexes: [2] }
      ]
    })
    const parts = msgs[1].content as ChatContentPart[]
    const head = parts[0].type === 'text' ? parts[0].text : ''
    expect(head).toContain('第 1 段（画面：素材 1、2）一人走进巷子。')
    expect(head).toContain('第 2 段（附图：素材 3）另一人抬手。')
    // 图 + 视频 3 帧 + 图，一帧不少地按顺序送进去
    expect(parts.filter((p) => p.type === 'image_url')).toHaveLength(5)
    expect(STORY_FROM_ASSETS_SYSTEM).toContain('视频帧按时间顺序看')
  })
})

describe('生成的稿子只剥壳，不改措辞', () => {
  it('去掉 markdown 围栏与「故事原文：」前缀', () => {
    expect(cleanStoryDraft('```markdown\n一个人走进巷子。\n另一人抬手拦住。\n```')).toBe(
      '一个人走进巷子。\n另一人抬手拦住。'
    )
    expect(cleanStoryDraft('故事原文：两人对峙。')).toBe('两人对峙。')
  })

  it('去掉整段外层的中文 / 英文引号', () => {
    expect(cleanStoryDraft('「两人同时出手。」')).toBe('两人同时出手。')
    expect(cleanStoryDraft('"两人同时出手。"')).toBe('两人同时出手。')
  })

  it('普通正文原样保留，空串也不炸', () => {
    expect(cleanStoryDraft('  一人退了半步。\n\n另一人跟上去。  ')).toBe('一人退了半步。\n\n另一人跟上去。')
    expect(cleanStoryDraft('   ')).toBe('')
  })
})
