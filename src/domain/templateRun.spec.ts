import { describe, expect, it } from 'vitest'
import { buildDirectorPack, buildDirectorPackZip } from './pack'
import { buildTemplateBatch, buildTemplatePack, clipOfJob, clipSourceOf, cloneAtCast, trialSnapshot } from './templateRun'
import { composePrompt, emptyTemplate, type ShotTemplate } from './shotTemplate'
import { defaultCast } from './templateCast'

function line(cast: ShotTemplate['cast'] = 2): ShotTemplate {
  const t = emptyTemplate('prompt', cast)
  t.name = '测试模板'
  t.line = '固定机位，人物保持不动，只让摄影机缓慢推近。'
  return t
}

function packOf(t: ShotTemplate) {
  return buildTemplatePack({ tpl: t, prompt: composePrompt(t, defaultCast()), refs: [] })
}

describe('模板试拍包：一镜到底，不接前后', () => {
  it('包内只有一段，refPrev / continuity 两个方向都关掉', () => {
    const pack = packOf(line())
    expect(pack.segments).toHaveLength(1)
    expect(pack.segments[0].refPrev).toBe(false)
    expect(pack.segments[0].continuityFromPrev).toBe(false)
    expect(pack.segments[0].continuityToNext).toBe(false)
    // 缺省值会随 pack 版本漂移，这条守的是「显式写死」
    expect(pack.weldSeams).toBe(false)
  })

  it('时间线上段间引导是关的 —— 首跑不该去要任何上一段的缓存', () => {
    const built = buildDirectorPack(packOf(line()))
    const output = (built.timeline as { output?: { continuityEnabled?: boolean } }).output
    expect(output?.continuityEnabled).toBe(false)
  })

  it('段长按模板时长 × 帧率算，短模板也至少给 24 帧', () => {
    const pack = packOf(line())
    expect(pack.segments[0].frames).toBeGreaterThanOrEqual(24)
  })

  it('真能打成 zip —— 批量提交前那一步不能只是「类型上过得去」', async () => {
    const built = await buildDirectorPackZip(packOf(line()))
    expect(built.blob.size).toBeGreaterThan(0)
    expect(built.filename).toMatch(/\.zip$/)
    const segs = (built.timeline as { segments?: Array<{ continuityFromPrev?: boolean; continuityToNext?: boolean }> })
      .segments
    expect(segs).toHaveLength(1)
    expect(segs?.[0].continuityFromPrev).toBe(false)
    expect(segs?.[0].continuityToNext).toBe(false)
  })
})

describe('模板批量：一条一包', () => {
  it('N 条 → N 个包，每包仍然只有一段（不是一包 N 段）', () => {
    const packs = buildTemplateBatch([line(1), line(2), line(4)].map((t) => ({
      tpl: t,
      prompt: composePrompt(t, defaultCast()),
      refs: []
    })))
    expect(packs).toHaveLength(3)
    expect(packs.every((p) => p.segments.length === 1)).toBe(true)
    expect(packs.every((p) => p.segments[0].refPrev === false && p.weldSeams === false)).toBe(true)
  })

  it('换人数档只改副本：库里的模板一个字不动', () => {
    const base = line(2)
    const before = JSON.stringify(base)
    const at4 = cloneAtCast(base, 4)
    expect(at4.cast).toBe(4)
    expect(at4.stage.slots).toHaveLength(4)
    expect(JSON.stringify(base)).toBe(before)
    // 同一个档位不重建，省得把用户挪过的站位冲掉
    const same = cloneAtCast(base, 2)
    expect(same.stage.slots).toEqual(base.stage.slots)
  })
})

describe('试次底稿', () => {
  it('同一次批量里几条试次 id 不会撞', () => {
    const t = line()
    const a = trialSnapshot(t, 2, defaultCast(), 'p')
    const b = trialSnapshot(t, 2, defaultCast(), 'p')
    expect(a.id).not.toBe(b.id)
  })

  it('setup 记下班子与是否有图 —— 换人换图就不能直接比结论', () => {
    const t = line()
    const snap = trialSnapshot(t, 2, defaultCast(), 'p')
    expect(snap.setup).toContain('测试棚')
    expect(snap.setup).toContain('无图')
    expect(snap.cast).toBe(2)
    expect(snap.prompt).toBe('p')
  })
})

/**
 * 产物口径：**剧本台自己存，不指向 ComfyUI 的缓存槽**。
 *
 * 试次里记两样东西：出处（`clip`，从哪儿收）和收好之后的本地文件名（`video`）。
 * 绝不记拼好的 `/api/comfy/clip?...` 地址 —— 那段缓存会被清、会被顶、换台机器
 * 打开就 404，而试次是几个月后还要回看的实验记录。
 */
describe('产物：记出处、存本地', () => {
  it('出处恒为 index 0 —— 一条模板只有一段', () => {
    const clip = clipOfJob({ baseUrl: 'http://a:8188', directorNodeId: 'node7', workflowName: 'wf_x' })
    expect(clip).toEqual({
      baseUrl: 'http://a:8188',
      nodeId: 'node7',
      workflowName: 'wf_x',
      index: 0,
      episodeId: ''
    })
  })

  it('交给后端的是出处参数，不是拼好的播放地址', () => {
    const src = clipSourceOf({
      id: 'tr_demo',
      clip: clipOfJob({ baseUrl: 'http://a:8188', directorNodeId: 'node7', workflowName: 'wf_x' })
    })
    expect(src).toEqual({
      id: 'tr_demo',
      base: 'http://a:8188',
      nodeId: 'node7',
      workflowName: 'wf_x',
      index: 0,
      variant: '1st',
      episodeId: ''
    })
    // 出处里不能出现播放地址：那等于又回去指向别人的缓存
    expect(JSON.stringify(src)).not.toContain('/api/')
  })

  it('没有出处就收不了 —— 不假装有片', () => {
    expect(clipSourceOf({ id: 'tr_x' })).toBeNull()
  })

  it('包内只有一段 —— 所以「连段」在模板里没有意义', () => {
    const built = buildDirectorPack(packOf(line()))
    const segments = (built.timeline as { segments?: unknown[] }).segments ?? []
    expect(segments).toHaveLength(1)
  })
})
