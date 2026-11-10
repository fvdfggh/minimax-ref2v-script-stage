import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { setDbImpl, setKvImpl } from '@/db'
import { createMemoryDb, createMemoryKv } from '@/db/memory'
import { useProjectStore } from '@/stores/project'
import { referenceVideoOf, videosOf } from '@/domain/storyBlocks'
import { useStoryBlocks } from './useStoryBlocks'

/**
 * useStoryBlocks 是模块级单例，watch 只绑一次 —— 整个文件共用一个 pinia 实例，
 * 不按用例重建（重建会让 watch 一直盯着旧 store）。
 */
describe('故事原文：多条图文单元的共享状态', () => {
  it('两页共享同一份；改段落后 storyBlocks 与纯文本合稿一起落库', async () => {
    setDbImpl(createMemoryDb())
    setKvImpl(createMemoryKv())
    setActivePinia(createPinia())

    const project = useProjectStore()
    const p = await project.create('多段测试', '老原文')
    await nextTick()

    const a = useStoryBlocks()
    const b = useStoryBlocks()
    expect(a.blocks).toBe(b.blocks)
    // 老项目没有 storyBlocks：兜底成一条，原文一个字不丢
    expect(a.blocks.value).toHaveLength(1)
    expect(a.text.value).toBe('老原文')

    const id = a.add()!
    b.setText(id, '第二段。')
    expect(a.blocks.value.at(-1)?.text).toBe('第二段。')
    expect(a.text.value).toBe('老原文\n\n第二段。')
    expect(a.chars.value).toBe(3 + 4)
    expect(a.dirty.value).toBe(true)

    await a.saveBlocks()
    expect(project.current?.storyBlocks).toHaveLength(2)
    expect(project.current?.story).toBe('老原文\n\n第二段。')
    expect(a.dirty.value).toBe(false)
    expect(p.id).toBe(project.current?.id)
  })

  it('换项目时整份状态跟着切；AI 稿追加成新段，不覆盖已有段落', async () => {
    const project = useProjectStore()
    const a = useStoryBlocks()
    const q = await project.create('第二集', '另一段原文')
    await nextTick()
    expect(a.text.value).toBe('另一段原文')
    expect(a.blocks.value).toHaveLength(1)
    expect(a.dirty.value).toBe(false)

    const id = a.appendText('AI 写的稿子。')
    expect(id).not.toBeNull()
    expect(a.blocks.value).toHaveLength(2)
    expect(a.blocks.value[0].text).toBe('另一段原文')
    expect(a.blocks.value[1].text).toBe('AI 写的稿子。')
    await a.saveBlocks()
    expect(project.current?.story).toBe('另一段原文\n\nAI 写的稿子。')

    // 排序：把新段挪到最前面，合稿顺序跟着变
    a.move(id!, -1)
    await a.saveBlocks()
    expect(project.current?.story).toBe('AI 写的稿子。\n\n另一段原文')
    expect(q.id).toBe(project.current?.id)
  })

  it('外部导入 / 别处写回 story 时跟着同步，正在编辑的内容不被顶掉', async () => {
    const project = useProjectStore()
    const a = useStoryBlocks()
    await project.patch(project.current!.id, {
      story: '外部写回的原文',
      storyBlocks: undefined
    })
    await nextTick()
    expect(a.text.value).toBe('外部写回的原文')
    expect(a.blocks.value).toHaveLength(1)

    const id = a.add()!
    a.setText(id, '我还在打字')
    await nextTick()
    // 未落库时别处也写了一次，不能把这一刻的输入冲掉
    await project.patch(project.current!.id, { story: '别人写的' })
    await nextTick()
    expect(a.blocks.value.at(-1)?.text).toBe('我还在打字')
    await a.saveBlocks()
  })

  it('复用本模块其他段传过的图：候选去重、移除段不删源文件；没图不给写稿', async () => {
    const project = useProjectStore()
    const a = useStoryBlocks()
    // reuseImage 只写元数据、不碰后端，测试里不用真的上传文件
    const first = a.blocks.value[0].id
    expect(await a.reuseImage(first, { fileName: 'a.png', name: 'a.png', size: 10 })).toBe(true)
    expect(a.blocks.value[0].image).toMatchObject({ fileName: 'a.png', shared: true })
    expect(a.otherImages.value.map((x) => x.fileName)).toEqual(['a.png'])

    const second = a.add()!
    expect(await a.reuseImage(second, a.otherImages.value[0])).toBe(true)
    expect(a.imageCount.value).toBe(2)
    // 同一张图被两段用，候选里仍只有一份
    expect(a.otherImages.value).toHaveLength(1)
    await a.clearImage(second)
    expect(a.blocks.value.find((b) => b.id === second)?.image).toBeUndefined()
    expect(a.blocks.value[0].image?.fileName).toBe('a.png')

    await a.saveBlocks()
    expect(project.current?.storyBlocks?.[0].image?.shared).toBe(true)
    await a.clearImage(first)
    expect(await a.generateFromImages()).toBeNull()
    expect(a.error.value).toContain('先给某一段加张图或一段视频')
    expect(a.generating.value).toBe(false)
  })

  it('视频是独立槽：可只挂视频、可与图片共存，清视频不动图', async () => {
    const project = useProjectStore()
    const a = useStoryBlocks()
    await a.saveBlocks()
    const first = a.blocks.value[0].id

    expect(await a.reuseVideo(first, {
      fileName: 'clip.mp4',
      name: '巷战.mp4',
      kind: 'video',
      duration: 12.5
    })).toBe(true)
    expect(videosOf(a.blocks.value[0])[0]).toMatchObject({
      fileName: 'clip.mp4',
      shared: true,
      duration: 12.5
    })
    expect(a.videoCount.value).toBe(1)
    expect(a.mediaCount.value).toBe(1)
    expect(a.otherVideos.value.map((x) => x.fileName)).toEqual(['clip.mp4'])
    expect(a.otherMedia.value.map((x) => x.kind)).toEqual(['video'])

    // 同一段再挂图：两个槽互不覆盖
    expect(await a.reuseImage(first, { fileName: 'a.png', name: 'a.png' })).toBe(true)
    expect(a.imageCount.value).toBe(1)
    expect(a.videoCount.value).toBe(1)
    expect(a.mediaCount.value).toBe(2)
    await a.saveBlocks()
    expect(project.current?.storyBlocks?.[0].videos?.[0].fileName).toBe('clip.mp4')
    expect(project.current?.storyBlocks?.[0].image?.fileName).toBe('a.png')

    // 只有视频也算有素材：不该再报「先给某一段加…」
    await a.clearImage(first)
    expect(a.imageCount.value).toBe(0)
    expect(a.videoCount.value).toBe(1)
    expect(await a.generateFromMedia()).toBeNull()
    expect(a.error.value).not.toContain('先给某一段')
    expect(a.generating.value).toBe(false)

    await a.clearVideo(first)
    expect(a.videoCount.value).toBe(0)
    expect(a.mediaCount.value).toBe(0)
    await a.saveBlocks()
  })

  it('一段可挂多段视频，任选一个设为参考；取消 / 删除后标记跟着走', async () => {
    const project = useProjectStore()
    const a = useStoryBlocks()
    const first = a.blocks.value[0].id
    const pick = (name: string, duration: number) => ({
      fileName: name,
      name,
      kind: 'video' as const,
      duration
    })

    expect(await a.reuseVideo(first, pick('ref_a.mp4', 10))).toBe(true)
    expect(await a.reuseVideo(first, pick('ref_b.mp4', 20))).toBe(true)
    expect(a.videoCount.value).toBe(2)
    expect(a.otherVideos.value.map((x) => x.fileName)).toEqual(['ref_a.mp4', 'ref_b.mp4'])

    a.setReferenceVideo(first, 'ref_b.mp4')
    const b = a.blocks.value[0]
    expect(b.referenceVideoFile).toBe('ref_b.mp4')
    expect(referenceVideoOf(b)?.duration).toBe(20)
    expect(a.referenceCount.value).toBe(1)

    await a.saveBlocks()
    expect(project.current?.storyBlocks?.[0].referenceVideoFile).toBe('ref_b.mp4')
    expect(project.current?.storyBlocks?.[0].videos).toHaveLength(2)

    // 再点同一个 = 取消
    a.setReferenceVideo(first, 'ref_b.mp4')
    expect(a.referenceCount.value).toBe(0)
    // 设回来后删掉它，标记不能悬空
    a.setReferenceVideo(first, 'ref_b.mp4')
    await a.clearVideo(first, 'ref_b.mp4')
    expect(videosOf(a.blocks.value[0]).map((x) => x.fileName)).toEqual(['ref_a.mp4'])
    expect(referenceVideoOf(a.blocks.value[0])).toBeUndefined()
    await a.saveBlocks()
  })
})
