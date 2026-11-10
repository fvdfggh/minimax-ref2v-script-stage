/**
 * 一段配音落库的唯一一份语义。
 *
 * 为什么搬出来：这套收尾原来写在 `useSlotBatch.synthOne` 里，而配音现在多半是
 * 后端队列跑完的 —— 跑完那一刻，发起它的那张卡片可能早就卸载了。收尾留在组件里
 * 就等于「切页面 → 音频进了素材库，但占位没让位、旧配音还压着一句、段长没改」。
 * 两处各写一份迟早对不上，少删一条就是时间轴上两句台词叠着念。
 *
 * 帧长只在**占时间轴**的那一格上跟着音频改：参考语音不占时间轴，
 * 拿它去改段长会把一段画面无缘无故拉长（这条规矩从 synthOne 原样搬过来）。
 */
import { defineStore } from 'pinia'
import { speechFitOf, speechFramePatch } from '@/domain/audioFrames'
import { VOICEOVER_LABEL, VOICEOVER_PREFIX } from '@/domain/voiceover'
import type { Asset, AssetActAs, ID } from '@/domain/types'
import { useBeatStore } from './beats'
import { useProjectStore } from './project'
import { useRegistryStore } from './registry'

export interface VoiceoverAttachOpts {
  /** 音色包 id：文件名 `voice_<id>.wav` 由它拼 —— 重新配音靠这个前缀认旧的那条 */
  voiceId: ID
  frameIdx?: number
  actAs?: AssetActAs
  /** 入库之后要让位的那格占位 */
  replaceAssetId?: ID
  /** 不给就按「台词配音 / 合成语音 / 参考语音」这三种自己挑一个 */
  label?: string
}

export const useVoiceoverStore = defineStore('voiceover', () => {
  async function attach(projectId: ID, beatId: ID, file: File, opts: VoiceoverAttachOpts): Promise<Asset> {
    const registry = useRegistryStore()
    const beats = useBeatStore()
    const project = useProjectStore()
    const beat = beats.beatById.get(beatId)
    const onTimeline = opts.actAs !== 'reference'
    const label =
      opts.label ??
      (onTimeline ? (beat?.kind === 'dialogue' ? VOICEOVER_LABEL : '合成语音') : '参考语音')

    const asset = await registry.addBeatAsset(projectId, beatId, file, {
      kind: 'material',
      actAs: opts.actAs,
      frameIdx: opts.frameIdx,
      label
    })

    // 占位让位：本体已经有了，留着它只会让人以为还要再合成一次
    if (opts.replaceAssetId && opts.replaceAssetId !== asset.id) {
      try {
        await registry.removeAsset(opts.replaceAssetId)
      } catch {
        /* 删不掉就留着：音频已经挂上，反过来（为删占位把整条判失败）会重试出两条 */
      }
    }
    if (!onTimeline) return asset

    /*
     * 重配：这一段上一条**机器合成的**配音一起让位。
     *
     * 只认文件名前缀，不认 label —— 用户自己传进来的音频万一同名，
     * 按 label 匹配就会把人家的东西删掉。
     * `voice_` 是浏览器直连那条路拼的名字；后端队列落盘的产物叫
     * `hub-<jobId>-<key>.wav`（含 hub-），以前漏了这一种，结果重配时
     * 旧配音不删、两段台词叠着念。
     */
    const isMachineVoice = (name: string) =>
      name.startsWith(VOICEOVER_PREFIX) || name.startsWith('hub-')
    for (const old of registry.assets) {
      if (old.id === asset.id || old.refId !== beatId || old.media !== 'audio') continue
      if (old.draft || !isMachineVoice(old.originalName ?? '')) continue
      await registry.removeAsset(old.id)
    }
    /*
     * 这一段的节拍没在当前项目里（用户切去别的项目时队列才跑完）就改不了段长：
     * 音频照样落在对的项目里，回来重新配一次就会补上 —— 比拿别的项目的节拍乱改强。
     */
    if (!beat) return asset
    const patch = speechFramePatch(beat, speechFitOf(beat, registry.assets, project.settings))
    if (patch) await beats.updateBeat(beat.id, patch)
    return asset
  }

  return { attach }
})
