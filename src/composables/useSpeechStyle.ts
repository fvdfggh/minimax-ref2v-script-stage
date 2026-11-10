/**
 * 「这句台词怎么念」—— 让文本模型给 s2-pro 写说话提示词。
 *
 * 为什么单独抽一个 composable：
 *   三个地方要用同一次生成（配置弹窗里手动点、批量配音时补缺、卡片上重写），
 *   而"给模型看的上下文"（台词、前后句、说话人、画面）只有这里拼得对。
 *   各写一份的结局是：同一个槽位，从弹窗生成和从批量生成，念出来两个味道。
 *
 * 什么时候**不**生成：模型没配好 / 台词是空的。这两种情况都退回"不带提示词合成"
 * —— 平一点总比整个配音跑不动强，而且用户能看见提示词栏是空的。
 */
import { computed } from 'vue'
import { useProviderStore } from '@/stores/provider'
import { useBeatStore } from '@/stores/beats'
import { useRegistryStore } from '@/stores/registry'
import { BEAT_KIND_LABEL } from '@/domain/beats'
import { normalizeSpeechStyle } from '@/domain/voiceStyle'
import { buildSpeechStyleMessages } from '@/core/llm/prompts'
import type { Beat, Lang } from '@/domain/types'

const HAN_RE = /[\u4e00-\u9fff]/

export function useSpeechStyle() {
  const provider = useProviderStore()
  const beats = useBeatStore()
  const registry = useRegistryStore()

  const ready = computed(() => provider.ready)

  /** 说话人那一条：名字 + 人物描述（音色已经固定，这里只要性格线索） */
  function speakerLine(beat: Beat): string {
    const id = beat.speakerId
    if (!id) return ''
    const e = registry.entityById.get(id)
    if (!e) return ''
    const name = (e.nameEn ?? '').trim() || e.name
    const desc = ((e.textDescEn ?? '') || (e.textDesc ?? '')).trim()
    return desc ? `${name} — ${desc}` : name
  }

  /** 前后各一句台词：情绪常常是接着上一句来的，模型看不到就只会按字面猜 */
  function neighbours(beat: Beat): { before: string; after: string } {
    const list = beats.ordered
    const i = list.findIndex((b) => b.id === beat.id)
    if (i < 0) return { before: '', after: '' }
    const pick = (from: number, step: -1 | 1) => {
      for (let k = from; k >= 0 && k < list.length; k += step) {
        const d = (list[k]?.dialogue ?? '').trim()
        if (d) return d
      }
      return ''
    }
    return { before: pick(i - 1, -1), after: pick(i + 1, 1) }
  }

  /**
   * 写一条提示词。`text` 是这一格真正要念的字（可能被用户改过，不是 beat.dialogue）。
   * 返回已收束成 `[tag] [tag]` 的一行；模型输出不合法时抛错，由调用方决定怎么提示。
   */
  async function suggest(
    beat: Beat,
    opts: { text: string; brief?: string; current?: string }
  ): Promise<string> {
    const text = (opts.text ?? '').trim()
    if (!text) throw new Error('这格还没有要念的文本：先写台词，再让 AI 定念法')
    if (!provider.ready) throw new Error('请先在模型设置里配置供应商：写说话提示词要用文本模型')

    const { before, after } = neighbours(beat)
    const lang: Lang = HAN_RE.test(text) ? 'zh' : 'en'
    const raw = await provider.callText(
      buildSpeechStyleMessages({
        text,
        kind: BEAT_KIND_LABEL[beat.kind] ?? String(beat.kind),
        direction: ((beat.directionEn ?? '') || (beat.direction ?? '')).trim(),
        visualDesc: ((beat.visualDescEn ?? '') || (beat.visualDesc ?? '')).trim(),
        speaker: speakerLine(beat),
        before,
        after,
        language: lang,
        brief: opts.brief?.trim(),
        current: opts.current?.trim()
      }),
      { temperature: 0.5, label: '定这句的念法' }
    )

    const style = normalizeSpeechStyle(raw)
    if (!style) throw new Error('模型没有给出可用的标签，换个说法再试一次')
    return style
  }

  return { ready, suggest }
}
