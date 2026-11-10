/**
 * 「待合成占位」的跑法：图片合成 / 语音合成。
 *
 * 为什么抽出来：同一件事现在有两个入口 ——
 *   卡片上的「保存并出图 / 保存并配音」（一格一格来）
 *   页面顶部的「批量出图 / 批量合成」（一次跑完所有配置好的格子）
 * 各写一份的话，"合成完要不要删占位 / 要不要按音频改帧数 / 落第几帧"迟早两套口径。
 * 所以真正的动作只在这里：`synthOne` 一格音频，`runGen` 一批图片。
 *
 * 两条共同点：
 *   1. **占位是有内容的草稿**（asset.draft）：跑完用真素材替换它，不留空气条目；
 *   2. **落点是它自己配的那一帧**：图片落 frameOf（段首 / 段尾 / 指定帧都折算成
 *      具体帧号），音频从 materialFrameOf 起生效 —— 这正是"内部配置"与"外部
 *      时间轴"对齐的地方。
 */
import { computed, ref } from 'vue'
import { useMessage } from 'naive-ui'
import { useProjectStore } from '@/stores/project'
import { useRegistryStore } from '@/stores/registry'
import { useImageStore } from '@/stores/images'
import { useHubStore } from '@/stores/hub'
import { useVoiceoverStore } from '@/stores/voiceover'
import { useProviderStore } from '@/stores/provider'
import { voiceSpeak } from '@/core/voice'
import { useSpeechStyle } from '@/composables/useSpeechStyle'
import { composeSpeechText } from '@/domain/voiceStyle'
import { secondsLabel } from '@/domain/audioFrames'
import { beatFrames } from '@/domain/timing'
import { actAsOf, frameOf, materialFrameOf } from '@/domain/references'
import { hubTargetFor, voiceoverBind, type HubKeyframeBind, type HubVoiceoverBind } from '@/domain/hubJob'
import type { Asset, AssetActAs, Beat, ID } from '@/domain/types'

/** 一格占位 + 它属于哪一段 */
export interface SlotPair {
  slot: Asset
  beat: Beat
}

export interface SlotRunResult {
  total: number
  ok: number
  fail: number
  firstErr: string
}

/**
 * 一次配音的结果。
 *
 * `queued` 表示字节还没回来 —— 这一跑在后端队列里，跑完由队列落库。
 * 返回 `Asset` 反而会是错的：那意味着"现在就有这张音频"，而它此刻还不存在。
 */
export interface SpeakOutcome {
  queued: boolean
  asset?: Asset
}

const EMPTY: SlotRunResult = { total: 0, ok: 0, fail: 0, firstErr: '' }

export function useSlotBatch() {
  const project = useProjectStore()
  const registry = useRegistryStore()
  const images = useImageStore()
  const hub = useHubStore()
  const voiceover = useVoiceoverStore()
  const provider = useProviderStore()
  const message = useMessage()
  /*
   * 出图和配音都不挡全屏：两样都交给后端队列，产物由队列落库。
   * 原来批量配音是几十次浏览器直连的串行长请求，busy 只是这个 composable 里的
   * 局部 ref —— 别的页面看不见，于是能在半批结果没回来时去改同一批格子；
   * 现在这一跑整个搬进队列，切页面、关抽屉都不影响它，也就没有理由按住应用。
   */

  const settings = computed(() => project.settings)
  const speechStyle = useSpeechStyle()

  /* ------------------------------ 语音 ------------------------------ */

  const synthing = ref(false)
  const synthDone = ref(0)
  const synthTotal = ref(0)
  /** 这一轮里现场补写了几条说话提示词 —— 结束时说一声，否则像凭空多了次模型调用 */
  const synthStyled = ref(0)

  /**
   * 这一格该怎么念：有存下来的就用存的；没有就现写一条并落库。
   *
   * 为什么要"现写"而不是不加：用户点的是「批量配音」，期待的是配出来的东西
   * 有情绪。让他先把每一格都去弹窗里点一次 AI，等于把批量废掉了。
   * 写不出来（没配模型 / 模型抽风）就退回不带提示词 —— 平一点比跑不动强，
   * 而且提示词栏空着，用户一眼能看出这一格没定过念法。
   */
  async function styleOf(slot: Asset, beat: Beat, text: string): Promise<string> {
    const saved = (slot.voiceStyle ?? '').trim()
    if (saved) return saved
    if (!speechStyle.ready.value) return ''
    try {
      const style = await speechStyle.suggest(beat, { text, brief: slot.voiceStyleBrief })
      await registry.updateAsset(slot.id, { voiceStyle: style })
      synthStyled.value += 1
      return style
    } catch {
      return ''
    }
  }

  /**
   * 一次配音：能进后端队列就下单不等，进不去才当场直连。
   *
   * 为什么留两条路：后端还是旧版（没有 /api/hub）时队列读必然失败，
   * 这时候把配音交给队列等于配音整体做不了；退回浏览器直连最多是"切页面会断"。
   * 两条路的落库收尾都走 `voiceover.attach` 那一份，不会一处删旧配音一处不删。
   */
  async function speak(a: {
    beat: Beat
    voiceId: ID
    text: string
    style?: string | null
    frameIdx?: number
    actAs?: AssetActAs
    replaceAssetId?: ID
    label?: string
  }): Promise<SpeakOutcome> {
    const pid = a.beat.projectId
    if (hub.queueReady) {
      const bind: HubVoiceoverBind = voiceoverBind(a.beat.id, a.voiceId, {
        frameIdx: a.frameIdx,
        actAs: a.actAs,
        label: a.label,
        replaceAssetId: a.replaceAssetId
      })
      // hubBase 只用来让队列去轮「装模型 / 模型就位」那句进度；本地任务不拿它发请求
      const target = hubTargetFor(provider.current?.baseUrl ?? '', 'audio')
      await hub.submit({
        kind: 'voice',
        hubBase: target?.hubBase ?? '',
        path: '',
        projectId: pid,
        episodeId: String(project.currentId ?? ''),
        episodeName: project.current?.name ?? '',
        label: a.label ? `${a.label} · ${a.beat.title || '片段'}` : `配音 · ${a.beat.title || '片段'}`,
        body: { voiceId: a.voiceId, text: composeSpeechText(a.text, a.style) },
        bind: { one: bind }
      })
      return { queued: true }
    }
    const blob = await voiceSpeak(a.voiceId, a.text, a.style)
    const file = new File([blob], `voice_${a.voiceId}.wav`, { type: 'audio/wav' })
    const asset = await voiceover.attach(pid, a.beat.id, file, {
      voiceId: a.voiceId,
      frameIdx: a.frameIdx,
      actAs: a.actAs,
      replaceAssetId: a.replaceAssetId,
      label: a.label
    })
    return { queued: false, asset }
  }

  /**
   * 按一格的配置合成语音。
   *
   * 帧长、占位让位、旧配音让位这些收尾都在 `voiceover.attach` 里，
   * 这里只负责"这一格该念什么、落在哪一帧"。
   */
  async function synthOne(slot: Asset, beat: Beat): Promise<SpeakOutcome> {
    const speaker = slot.voiceSpeakerId ? registry.entityById.get(slot.voiceSpeakerId) : undefined
    const text = (slot.voiceText ?? '').trim()
    if (!text) throw new Error('这格还没写要念的文本')
    if (!speaker?.voicePack) throw new Error('这格还缺音色：先选一个已固定音色的说话人')

    const frames = beatFrames(beat, settings.value)
    // s2-pro 的情绪靠文本里的标签，所以先把"怎么念"写出来再送合成（见 domain/voiceStyle）
    const style = await styleOf(slot, beat, text)
    return speak({
      beat,
      voiceId: speaker.voicePack.id,
      text,
      style,
      actAs: actAsOf(slot),
      frameIdx: materialFrameOf(slot, frames),
      replaceAssetId: slot.id
    })
  }

  /** 一批音频格：一次全排进队列（一条占卡，剩下的在后端按提交顺序等着） */
  async function runSynth(pairs: SlotPair[]): Promise<SlotRunResult | null> {
    if (synthing.value || !pairs.length) return null
    synthing.value = true
    synthTotal.value = pairs.length
    synthDone.value = 0
    synthStyled.value = 0
    let ok = 0
    let fail = 0
    let firstErr = ''
    let queuedAny = false
    try {
      for (const { slot, beat } of pairs) {
        try {
          const out = await synthOne(slot, beat)
          if (out.queued) queuedAny = true
          ok += 1
        } catch (e) {
          fail += 1
          if (!firstErr) firstErr = e instanceof Error ? e.message : String(e)
        } finally {
          synthDone.value += 1
        }
      }
    } finally {
      synthing.value = false
    }
    const styled = synthStyled.value ? `（其中 ${synthStyled.value} 格现场补写了说话提示词）` : ''
    if (fail) message.warning(`排进队列 ${ok} 格，${fail} 格失败：${firstErr}`)
    else if (queuedAny)
      message.success(
        `已排进后台队列：${ok} 格配音，跑完自动挂到各自的片段上。可以切页面、关掉这个窗口，这一跑不会断。`,
        { duration: 10000 }
      )
    else message.success(`已合成 ${ok} 格语音，占位换成了真素材${styled}`)
    return { total: pairs.length, ok, fail, firstErr }
  }

  /* ------------------------------ 图片 ------------------------------ */

  const genning = ref(false)
  const genDone = ref(0)
  const genTotal = ref(0)

  /** 一格图片能用的参考图（按它自己存的那批；找不到的静默跳过） */
  function refsOf(beatId: string, ids?: string[]) {
    if (!ids?.length) return undefined
    const byKey = new Map(images.refCandidatesFor(beatId).map((c) => [c.key, c.ref]))
    const out = ids.map((id) => byKey.get(id)).filter((r): r is NonNullable<typeof r> => !!r)
    return out.length ? out : undefined
  }

  /**
   * 一批图片格：一次 `generateBatch` 提交所有提示词（先统一编码参考图，再在服务侧逐张采样）。
   * 一次提交不是省事的写法，是单卡的硬要求 —— 逐张调用等于每张都把权重卸了再装。
   *
   * 不在这里重算提示词：提示词就是这一格配置里那句（`materialPrompt` 会把
   * 它引用到的 <Picture N> 也拼上）—— 批量出的图和单张「保存并出图」出的
   * 必须是同一句，否则同一个配置出两次长两个样。
   */
  async function runGen(pairs: SlotPair[]): Promise<SlotRunResult | null> {
    if (genning.value || !pairs.length) return null
    genning.value = true
    genTotal.value = pairs.length
    genDone.value = 0
    let ok = 0
    let fail = 0
    let firstErr = ''
    try {
      const planned = pairs.map(({ slot, beat }) => {
        const prompt = images.materialPrompt(slot)
        return {
          slot,
          beat,
          item: { key: slot.id, prompt, refs: refsOf(beat.id, slot.refAssetIds) },
          /*
           * 每一格跑完落到哪儿、腾掉哪一格占位 —— 交给队列，而不是等在这里的 for 循环。
           * 这一批要跑十几分钟，人早切走了；回来时图已经在素材库里才是对的。
           */
          bind: images.keyframeBind(beat.id, 'at', frameOf(slot, beatFrames(beat, settings.value)), prompt, {
            actAs: actAsOf(slot),
            // 存正文：参考图引用段是按 refAssetIds 现拼的，不该固化进正文
            prompt: images.materialPromptBody(slot),
            promptBrief: slot.promptBrief,
            refAssetIds: slot.refAssetIds,
            replaceAssetId: slot.id
          })
        }
      })
      const byKey: Record<string, HubKeyframeBind> = {}
      for (const one of planned) byKey[one.item.key] = one.bind
      const results = await images.generateBatch(planned.map((one) => one.item), {
        size: '1280x720',
        task: {
          label: `批量出图 ${pairs.length} 格`,
          byKey,
          episodeId: String(project.currentId ?? ''),
          episodeName: project.current?.name ?? ''
        }
      })
      const got = new Map(results.map((r) => [r.key, r]))
      for (const one of planned) {
        const res = got.get(one.item.key)
        /*
         * 队列已经认领了这一格（`applied`）：它连字节都不返回，入库和占位让位
         * 都由队列那边做 —— 这里再 attach 一次就是同一格落两张。
         * 走不到队列的那条路（远端供应商 / 后端没起）仍旧在原地逐格写回。
         */
        if (res?.applied) {
          ok += 1
        } else if (!res?.blob) {
          fail += 1
          if (!firstErr) firstErr = res?.error || '没有拿到图'
        } else {
          try {
            await images.attachBeatKeyframe(
              one.beat.id,
              res.blob,
              'at',
              one.bind.frameIdx,
              one.item.prompt,
              {
                actAs: one.bind.actAs,
                prompt: one.bind.prompt,
                promptBrief: one.bind.promptBrief,
                refAssetIds: one.bind.refAssetIds
              }
            )
            await registry.removeAsset(one.slot.id)
            ok += 1
          } catch (e) {
            fail += 1
            if (!firstErr) firstErr = e instanceof Error ? e.message : String(e)
          }
        }
        genDone.value += 1
      }
    } catch (e) {
      // 整批都起不来（没配工作流 / 没配供应商）：说清一句就够，别逐格报同一个错
      message.error(e instanceof Error ? e.message : '批量出图失败')
      return { ...EMPTY, total: pairs.length, fail: pairs.length, firstErr: String(e) }
    } finally {
      genning.value = false
    }
    if (fail) message.warning(`出图完成 ${ok} 张，${fail} 张失败：${firstErr}`)
    else message.success(`已按配置出图 ${ok} 张，占位换成了真素材`)
    return { total: pairs.length, ok, fail, firstErr }
  }

  /* ------------------------------ 进度文案 ------------------------------ */

  const genLabel = computed(() =>
    genning.value ? `出图 ${genDone.value}/${genTotal.value}` : ''
  )
  const synthLabel = computed(() =>
    synthing.value ? `合成 ${synthDone.value}/${synthTotal.value}` : ''
  )

  return {
    speak,
    synthOne,
    runSynth,
    runGen,
    synthing,
    synthDone,
    synthTotal,
    synthLabel,
    synthStyled,
    genning,
    genDone,
    genTotal,
    genLabel,
    secondsLabel
  }
}
