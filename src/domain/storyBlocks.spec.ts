import { describe, expect, it } from 'vitest'
import type { StoryBlock, StoryBlockMedia } from '@/domain/types'
import {
  addBlockVideo,
  appendStoryText,
  composeStoryText,
  insertStoryBlock,
  LEGACY_BLOCK_ID,
  MAX_STORY_BLOCKS,
  MAX_VIDEOS_PER_BLOCK,
  moveStoryBlock,
  newStoryBlock,
  normalizeStoryBlocks,
  patchStoryBlock,
  referenceVideoOf,
  removeBlockVideo,
  removeStoryBlock,
  setBlockReferenceVideo,
  storyBlockChars,
  storyBlockImageCount,
  storyBlockMediaCount,
  storyBlockReferenceCount,
  storyBlockReferenceSeconds,
  storyBlockVideoCount,
  videosOf
} from './storyBlocks'

const V = (fileName: string, duration?: number): StoryBlockMedia => ({
  fileName,
  name: fileName,
  ...(duration ? { duration } : {})
})

const B = (id: string, text: string, fileName?: string, videoName?: string): StoryBlock => ({
  id,
  text,
  ...(fileName ? { image: { fileName, name: fileName } } : {}),
  ...(videoName ? { videos: [V(videoName, 8.5)] } : {})
})

describe('老项目兼容与合稿', () => {
  it('没有 storyBlocks 时把整篇 story 兜底成第 1 段，id 稳定', () => {
    const a = normalizeStoryBlocks(undefined, '一人走进巷子。')
    const b = normalizeStoryBlocks(undefined, '一人走进巷子。')
    expect(a).toHaveLength(1)
    expect(a[0].id).toBe(LEGACY_BLOCK_ID)
    expect(a[0].text).toBe('一人走进巷子。')
    expect(a.map((x) => x.id)).toEqual(b.map((x) => x.id))
    expect(composeStoryText(a)).toBe('一人走进巷子。')
  })

  it('库里是脏数据也不炸：缺 id / text 不是字符串 / image 没有 fileName', () => {
    const list = normalizeStoryBlocks([
      { text: 123, image: { name: '坏图' }, videos: [{ fileName: '', name: '坏视频' }] },
      {
        id: 'ok',
        text: '另一人抬手。',
        image: { fileName: 'a.png', name: 'a.png', shared: true },
        videos: [{ fileName: 'b.mp4', name: 'b.mp4', duration: 9.25, size: 2048 }]
      }
    ])
    expect(list).toHaveLength(2)
    expect(list[0].text).toBe('')
    expect(list[0].image).toBeUndefined()
    expect(videosOf(list[0])).toHaveLength(0)
    expect(list[1].image?.shared).toBe(true)
    expect(videosOf(list[1])[0]).toMatchObject({ fileName: 'b.mp4', duration: 9.25, size: 2048 })
  })

  it('早期单 video 字段自动折进 videos，不迁移也不丢', () => {
    const list = normalizeStoryBlocks([
      { id: 'old', text: '老段', video: { fileName: 'old.mp4', name: 'old.mp4', duration: 6 } }
    ])
    expect(list[0].video).toBeUndefined()
    expect(videosOf(list[0])).toMatchObject([{ fileName: 'old.mp4', duration: 6 }])
  })

  it('video 与 videos 同时存在时不重复算同一段视频', () => {
    const list = normalizeStoryBlocks([
      {
        id: 'mix',
        text: 'x',
        video: { fileName: 'a.mp4', name: 'a.mp4' },
        videos: [{ fileName: 'a.mp4', name: 'a.mp4' }, { fileName: 'b.mp4', name: 'b.mp4' }]
      }
    ])
    expect(videosOf(list[0]).map((v) => v.fileName)).toEqual(['a.mp4', 'b.mp4'])
    expect(storyBlockVideoCount(list)).toBe(2)
  })

  it('空数组也至少有一条', () => {
    expect(normalizeStoryBlocks([], '原文')).toHaveLength(1)
  })
})

describe('合稿只拼文字：图片、段号都不能混进正文', () => {
  it('按段序拼，空段跳过，段间空行', () => {
    const blocks = [B('a', '一人走进巷子。', 'a.png'), B('b', '  '), B('c', '另一人抬手拦住。')]
    expect(composeStoryText(blocks)).toBe('一人走进巷子。\n\n另一人抬手拦住。')
    expect(storyBlockChars(blocks)).toBe(7 + 8)
    expect(storyBlockImageCount(blocks)).toBe(1)
  })

  it('同一段可同时挂图和多段视频；素材名一律不进合稿', () => {
    const blocks = [B('a', '一人走进巷子。', 'a.png', 'a.mp4'), B('b', '另一人抬手。')]
    const withTwo = addBlockVideo(blocks, 'a', V('b.mp4', 5))
    expect(storyBlockImageCount(withTwo)).toBe(1)
    expect(storyBlockVideoCount(withTwo)).toBe(2)
    expect(storyBlockMediaCount(withTwo)).toBe(3)
    expect(composeStoryText(withTwo)).toBe('一人走进巷子。\n\n另一人抬手。')
    expect(composeStoryText(withTwo)).not.toContain('a.mp4')
  })
})

describe('多视频与「设为参考」', () => {
  const base = (): StoryBlock[] => [
    {
      id: 'a',
      text: '巷战',
      videos: [V('a.mp4', 12), V('b.mp4', 8)]
    }
  ]

  it('一段只能有一个参考，设新的顶掉旧的，再点同一个 = 取消', () => {
    let list = setBlockReferenceVideo(base(), 'a', 'a.mp4')
    expect(referenceVideoOf(list[0])?.fileName).toBe('a.mp4')
    list = setBlockReferenceVideo(list, 'a', 'b.mp4')
    expect(referenceVideoOf(list[0])?.fileName).toBe('b.mp4')
    list = setBlockReferenceVideo(list, 'a', 'b.mp4')
    expect(referenceVideoOf(list[0])).toBeUndefined()
  })

  it('野值 / 空值不会留下悬空标记', () => {
    const bad = setBlockReferenceVideo(base(), 'a', 'nope.mp4')
    expect(referenceVideoOf(bad[0])).toBeUndefined()
    const dangling = normalizeStoryBlocks([
      { id: 'a', text: 'x', videos: [V('a.mp4')], referenceVideoFile: 'gone.mp4' }
    ])
    expect(referenceVideoOf(dangling[0])).toBeUndefined()
  })

  it('移除被设为参考的那段视频时，参考标记一起清掉', () => {
    const list = setBlockReferenceVideo(base(), 'a', 'a.mp4')
    const next = removeBlockVideo(list, 'a', 'a.mp4')
    expect(videosOf(next[0]).map((v) => v.fileName)).toEqual(['b.mp4'])
    expect(referenceVideoOf(next[0])).toBeUndefined()
    // 移除的不是参考那段，标记要留着
    const keep = removeBlockVideo(list, 'a', 'b.mp4')
    expect(referenceVideoOf(keep[0])?.fileName).toBe('a.mp4')
  })

  it('追加同名视频覆盖而不是重复挂；超过上限不再加', () => {
    let list = addBlockVideo(base(), 'a', { ...V('a.mp4'), duration: 20 })
    expect(videosOf(list[0])).toHaveLength(2)
    expect(videosOf(list[0])[0].duration).toBe(20)
    for (let i = 0; i < MAX_VIDEOS_PER_BLOCK + 2; i++) {
      list = addBlockVideo(list, 'a', V(`x${i}.mp4`))
    }
    expect(videosOf(list[0])).toHaveLength(MAX_VIDEOS_PER_BLOCK)
  })

  it('参考段数与时长只认有效标记', () => {
    const list = [setBlockReferenceVideo(base(), 'a', 'a.mp4')[0], B('b', '别段')]
    expect(storyBlockReferenceCount(list)).toBe(1)
    expect(storyBlockReferenceSeconds(list)).toBe(12)
  })
})

describe('增删与排序', () => {
  it('在指定段后插入，默认插到末尾', () => {
    const base = [B('a', 'A'), B('b', 'B')]
    const mid = insertStoryBlock(base, 'a')
    expect(mid.blocks.map((x) => x.text)).toEqual(['A', '', 'B'])
    const tail = insertStoryBlock(base)
    expect(tail.blocks.map((x) => x.text)).toEqual(['A', 'B', ''])
    expect(base).toHaveLength(2)
  })

  it('超过上限不再加段', () => {
    const full = Array.from({ length: MAX_STORY_BLOCKS }, (_, i) => B(`b${i}`, `${i}`))
    const r = insertStoryBlock(full)
    expect(r.id).toBeNull()
    expect(r.blocks).toHaveLength(MAX_STORY_BLOCKS)
  })

  it('删到只剩一条时清空它，图、视频、参考标记一起清，而不是删成 0 条', () => {
    const one = removeStoryBlock(
      [setBlockReferenceVideo([B('a', 'A', 'a.png', 'a.mp4')], 'a', 'a.mp4')[0]],
      'a'
    )
    expect(one).toHaveLength(1)
    expect(one[0].text).toBe('')
    expect(one[0].image).toBeUndefined()
    expect(videosOf(one[0])).toHaveLength(0)
    expect(one[0].referenceVideoFile).toBeUndefined()
    expect(removeStoryBlock([B('a', 'A'), B('b', 'B')], 'a').map((x) => x.id)).toEqual(['b'])
  })

  it('上下移不越界，patch 只改目标段', () => {
    const base = [B('a', 'A'), B('b', 'B'), B('c', 'C')]
    expect(moveStoryBlock(base, 'c', -1).map((x) => x.id)).toEqual(['a', 'c', 'b'])
    expect(moveStoryBlock(base, 'a', -1).map((x) => x.id)).toEqual(['a', 'b', 'c'])
    expect(moveStoryBlock(base, 'c', 1).map((x) => x.id)).toEqual(['a', 'b', 'c'])
    const patched = patchStoryBlock(base, 'b', {
      text: 'BB',
      videos: [V('x.mp4')]
    })
    expect(patched[1].text).toBe('BB')
    expect(videosOf(patched[1])[0].fileName).toBe('x.mp4')
    expect(base[1].text).toBe('B')
  })
})

describe('AI 稿回填：不覆盖人写好的段落', () => {
  it('只有一条空段时直接填进去', () => {
    const r = appendStoryText([B('a', '  ')], '稿子。')
    expect(r.blocks).toHaveLength(1)
    expect(r.blocks[0].text).toBe('稿子。')
    expect(r.id).toBe('a')
  })

  it('已经有内容时追加成新的一段', () => {
    const r = appendStoryText([B('a', 'A'), B('b', 'B')], '稿子。')
    expect(r.blocks).toHaveLength(3)
    expect(r.blocks.slice(0, 2).map((x) => x.text)).toEqual(['A', 'B'])
    expect(r.blocks[2].text).toBe('稿子。')
    expect(r.id).toBe(r.blocks[2].id)
    expect(composeStoryText(r.blocks)).toBe('A\n\nB\n\n稿子。')
  })

  it('空稿子不加段；满了返回 null', () => {
    expect(appendStoryText([B('a', 'A')], '   ').id).toBeNull()
    const full = Array.from({ length: MAX_STORY_BLOCKS }, (_, i) => B(`b${i}`, `${i}`))
    expect(appendStoryText(full, '稿子。').id).toBeNull()
  })

  it('newStoryBlock 每次 id 都不同', () => {
    expect(newStoryBlock().id).not.toBe(newStoryBlock().id)
  })
})
