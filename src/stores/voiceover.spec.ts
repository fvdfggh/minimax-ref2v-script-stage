/**
 * 配音落库的唯一一份收尾。
 *
 * 这套语义现在同时服务两条路：后端队列跑完由 hub store 调、队列不可用时
 * 浏览器直连当场调。两处只要有一处少做一步，用户看到的就是「时间轴上两句台词
 * 叠着念」或者「空槽还留着、像没合成」。所以这里逐条钉住：占位让位、
 * 机器合成的旧配音让位（但用户自己传的不许动）、参考语音不改段长。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const h = vi.hoisted(() => {
  const state = {
    assets: [] as any[],
    beat: null as any,
    removed: [] as string[],
    patches: [] as Array<{ id: string; patch: any }>
  }
  const addBeatAsset = vi.fn(async (_pid: string, beatId: string, _file: File, opts: any) => {
    const asset = {
      id: 'new-1',
      projectId: 'p1',
      refId: beatId,
      media: 'audio',
      kind: 'material',
      label: opts.label,
      frameIdx: opts.frameIdx,
      actAs: opts.actAs,
      originalName: 'voice_vp1.wav',
      durationSec: 3,
      draft: false
    }
    state.assets.push(asset)
    return asset
  })
  const removeAsset = vi.fn(async (id: string) => {
    state.removed.push(id)
    state.assets = state.assets.filter((a) => a.id !== id)
  })
  const updateBeat = vi.fn(async (id: string, patch: any) => {
    state.patches.push({ id, patch })
  })
  return { state, addBeatAsset, removeAsset, updateBeat }
})

vi.mock('./registry', () => ({
  useRegistryStore: () => ({
    get assets() {
      return h.state.assets
    },
    addBeatAsset: h.addBeatAsset,
    removeAsset: h.removeAsset
  })
}))

vi.mock('./beats', () => ({
  useBeatStore: () => ({
    get beatById() {
      return new Map(h.state.beat ? [[h.state.beat.id, h.state.beat]] : [])
    },
    updateBeat: h.updateBeat
  })
}))

vi.mock('./project', () => ({
  useProjectStore: () => ({ settings: { fps: 24, maxSegmentFrames: 1000 } })
}))

import { useVoiceoverStore } from './voiceover'
import { VOICEOVER_LABEL } from '@/domain/voiceover'
import type { Asset, Beat } from '@/domain/types'

function beat(over: Partial<Beat> = {}): Beat {
  return {
    id: 'b1',
    projectId: 'p1',
    kind: 'dialogue',
    dialogue: '还有热的东西吗？',
    // 手动帧长 10：3 秒音频（72 帧 + 7 帧尾留白）一定比它长，改帧这一步才看得见
    manualFrames: true,
    estFrames: 10,
    ...over
  } as Beat
}

function asset(over: Partial<Asset>): Asset {
  return { id: 'x', projectId: 'p1', refId: 'b1', media: 'audio', kind: 'material', ...over } as Asset
}

const file = new File([new Uint8Array([1, 2, 3])], 'voice_vp1.wav', { type: 'audio/wav' })

let vo: ReturnType<typeof useVoiceoverStore>

beforeEach(() => {
  setActivePinia(createPinia())
  h.state.assets = []
  h.state.beat = null
  h.state.removed = []
  h.state.patches = []
  h.addBeatAsset.mockClear()
  h.removeAsset.mockClear()
  h.updateBeat.mockClear()
  vo = useVoiceoverStore()
})

describe('voiceover.attach', () => {
  it('占位让位：本体已经挂上，那格空槽留着只会让人以为还要再合成一次', async () => {
    h.state.beat = beat()
    h.state.assets = [asset({ id: 'slot-1', label: '待配音', draft: true })]
    const got = await vo.attach('p1', 'b1', file, { voiceId: 'vp1', frameIdx: 0, replaceAssetId: 'slot-1' })
    expect(got.id).toBe('new-1')
    expect(h.removeAsset).toHaveBeenCalledWith('slot-1')
  })

  it('重配：机器合成的旧配音让位，但文件名不认识（用户自己传的）不许动', async () => {
    h.state.beat = beat()
    h.state.assets = [
      asset({ id: 'old-1', label: VOICEOVER_LABEL, originalName: 'voice_vp0.wav', durationSec: 1 }),
      asset({ id: 'user-1', label: VOICEOVER_LABEL, originalName: 'my_take.wav', durationSec: 1 })
    ]
    await vo.attach('p1', 'b1', file, { voiceId: 'vp1', frameIdx: 0 })
    expect(h.state.removed).toContain('old-1')
    expect(h.state.removed).not.toContain('user-1')
    expect(h.state.removed).not.toContain('new-1')
  })

  it('参考语音不占时间轴：既不让位旧配音，也不改段长', async () => {
    h.state.beat = beat()
    h.state.assets = [asset({ id: 'old-1', label: VOICEOVER_LABEL, originalName: 'voice_vp0.wav', durationSec: 1 })]
    await vo.attach('p1', 'b1', file, { voiceId: 'vp1', actAs: 'reference' })
    expect(h.state.removed).toEqual([])
    expect(h.updateBeat).not.toHaveBeenCalled()
    // 没有传 label 时按「参考语音」记：素材库那一栏要一眼看出它不占时间轴
    expect(h.addBeatAsset.mock.calls[0][3]).toMatchObject({ actAs: 'reference', label: '参考语音' })
  })

  it('占时间轴的那一格按音频时长改段长（3 秒 → 79 帧 @24fps）', async () => {
    h.state.beat = beat()
    await vo.attach('p1', 'b1', file, { voiceId: 'vp1', frameIdx: 0 })
    expect(h.updateBeat).toHaveBeenCalledWith('b1', { estFrames: 79, manualFrames: true })
    expect(h.addBeatAsset.mock.calls[0][3]).toMatchObject({ label: VOICEOVER_LABEL })
  })

  it('片段不在当前项目里时改不了段长：音频照样落库，不拿别的项目的节拍乱改', async () => {
    h.state.beat = null
    await vo.attach('p1', 'b1', file, { voiceId: 'vp1', frameIdx: 0 })
    expect(h.addBeatAsset).toHaveBeenCalledTimes(1)
    expect(h.updateBeat).not.toHaveBeenCalled()
  })
})
