/**
 * 模板的「英文终稿」—— 提交给模型的那一份。
 *
 * 它不是一个独立文件，而是**拼出来的**：
 *   固定段落（段名 / summary / retention / N/A / 机位句式）→ 英文常量，永远不译；
 *   人物外观与音色 → 主体模块里的英文字段（一次译好，所有模板复用）；
 *   镜头一句、手改的画面描述 → 模板自己的两个词条。
 *
 * 所以这个 composable 只做一件事：**把缺的词条补齐**。
 * 换人数档、换班子、改机位都不会产生新词条 —— 拼一下就有，不花 token。
 * 补齐失败就抛错，绝不拿中文顶上去（顶上去等于静默改了实验条件）。
 */
import { computed, ref } from 'vue'
import { defaultFrame, promptDigest, type PromptEnState, type ShotTemplate } from '@/domain/shotTemplate'
import { promptEnMissing, promptEnOf, promptEnState } from '@/domain/shotTemplateEn'
import { CAST_SEED, castMemberOf, type TemplateCastMember } from '@/domain/templateCast'
import { buildTermMessages, leftoverChinese, parseTermReply, type TermInput } from '@/core/llm/templateEn'
import { useProviderStore } from '@/stores/provider'
import { useShotTemplateStore } from '@/stores/shotTemplates'
import { useTemplateCastStore } from '@/stores/templateCast'

export function useTemplatePromptEn() {
  const provider = useProviderStore()
  const templates = useShotTemplateStore()
  const castStore = useTemplateCastStore()

  /** 正在译哪一条（同一时刻只会有一条，界面据此转圈） */
  const translatingId = ref('')

  function members(): TemplateCastMember[] {
    return castStore.items.length ? castStore.items : CAST_SEED
  }

  function stateOf(tpl: ShotTemplate): PromptEnState {
    return promptEnState(tpl, members())
  }

  /** 还缺哪些词条（中文原文）：界面直接把它写出来，比「待译」清楚 */
  function missingOf(tpl: ShotTemplate): string[] {
    return promptEnMissing(tpl, members())
  }

  /** 英文终稿（实时拼装）。缺词条时对应位置仍是中文，需先补齐 */
  function textOf(tpl: ShotTemplate): string {
    return promptEnOf(tpl, members())
  }

  /** 拼出来还剩哪些中文：属于「词条漏翻了」，提示手改，不拦存储 */
  function leftoversOf(tpl: ShotTemplate): string[] {
    return leftoverChinese(textOf(tpl))
  }

  /**
   * 收集这次要译的词条。
   *
   * `force` 时连已译过的也重来（用户点「重译」就是不满意现在的措辞）；
   * 平时只收缺口 —— 这是「固定部分不重复花钱」的落点。
   */
  function collectTerms(tpl: ShotTemplate, cast: TemplateCastMember[], force = false): TermInput[] {
    const terms: TermInput[] = []
    const used = [...new Set(tpl.stage.slots.filter((s) => s.role !== 'extra').map((s) => s.profileId))]
    for (const id of used) {
      const m = castMemberOf(cast, id)
      if (force || (!m.nameEn?.trim() && m.name.trim())) terms.push({ key: `${id}.name`, zh: m.name, kind: 'name' })
      if (force || (!m.lookEn?.trim() && m.look.trim())) terms.push({ key: `${id}.look`, zh: m.look, kind: 'look' })
      if (force || (!m.wearEn?.trim() && m.wear.trim())) terms.push({ key: `${id}.wear`, zh: m.wear, kind: 'wear' })
      if (force || (!m.voiceEn?.trim() && m.voice.trim())) terms.push({ key: `${id}.voice`, zh: m.voice, kind: 'voice' })
    }

    /*
     * 手改过提示词时，交的是那一整段 —— 指令与画面描述已经被它取代，
     * 不再单独译 `line` / `frame`（译了也不会被拼进终稿）。
     */
    const zhBrief = tpl.prompt.text.trim()
    const briefFresh =
      tpl.prompt.briefFrom === promptDigest(zhBrief) && !!tpl.prompt.briefEn?.trim()
    if (tpl.prompt.locked) {
      if (zhBrief && (force || !briefFresh)) terms.push({ key: 'tpl.brief', zh: zhBrief, kind: 'brief' })
      return terms
    }

    const zhLine = tpl.line.trim()
    const lineFresh = zhLine !== '' && tpl.prompt.lineFrom === promptDigest(zhLine) && !!tpl.prompt.lineEn?.trim()
    if (zhLine && (force || !lineFresh)) terms.push({ key: 'tpl.line', zh: zhLine, kind: 'line' })

    const groupN = tpl.stage.group?.n
    const zhFrame = (tpl.frame || defaultFrame(tpl.cast, groupN)).trim()
    const frameIsDefault = zhFrame === defaultFrame(tpl.cast, groupN).trim()
    const frameFresh = tpl.prompt.frameFrom === promptDigest(zhFrame) && !!tpl.prompt.frameEn?.trim()
    if (!frameIsDefault && (force || !frameFresh)) terms.push({ key: 'tpl.frame', zh: zhFrame, kind: 'frame' })

    return terms
  }

  /**
   * 补齐英文词条（一次请求译完），然后重拼缓存。
   * 已齐时不发请求，直接返回拼装结果。
   */
  async function translate(tpl: ShotTemplate, opts: { force?: boolean } = {}): Promise<string> {
    const cast = members()
    const terms = collectTerms(tpl, cast, opts.force)
    translatingId.value = tpl.id
    try {
      if (terms.length) {
        const raw = await provider.callText(buildTermMessages(terms), {
          temperature: 0.2,
          label: '译模板英文词条'
        })
        const out = parseTermReply(raw, terms.map((t) => t.key))

        /* 主体词条写回主体：写的是「这个人」，不是「这条模板」—— 下一条模板直接复用 */
        const byMember = new Map<string, Record<string, string>>()
        let lineEn = ''
        let frameEn = ''
        let briefEn = ''
        for (const [key, en] of Object.entries(out)) {
          const dot = key.indexOf('.')
          const who = dot > 0 ? key.slice(0, dot) : key
          const field = dot > 0 ? key.slice(dot + 1) : ''
          if (who === 'tpl') {
            if (field === 'line') lineEn = en
            if (field === 'frame') frameEn = en
            if (field === 'brief') briefEn = en
            continue
          }
          const bag = byMember.get(who) ?? {}
          bag[field === 'name' ? 'nameEn' : field === 'look' ? 'lookEn' : field === 'wear' ? 'wearEn' : 'voiceEn'] = en
          byMember.set(who, bag)
        }
        for (const [id, patch] of byMember) await castStore.patch(id, patch)

        if (lineEn || frameEn || briefEn) {
          templates.setPromptLines(tpl.id, {
            ...(lineEn ? { lineEn, lineFrom: promptDigest(tpl.line.trim()) } : {}),
            ...(frameEn
              ? { frameEn, frameFrom: promptDigest((tpl.frame || defaultFrame(tpl.cast, tpl.stage.group?.n)).trim()) }
              : {}),
            ...(briefEn ? { briefEn, briefFrom: promptDigest(tpl.prompt.text.trim()) } : {})
          })
        }
      }

      /*
       * 词条落地后现拼一份返回。不再往库里写整篇英文：那份缓存没有任何
       * 读取方，只会在中文改动后留下一份对不上的旧稿。
       */
      return promptEnOf(tpl, members())
    } finally {
      translatingId.value = ''
    }
  }

  /** 提交口径：缺就补，补不出来抛错；绝不降级成中文 */
  async function ensureForSubmit(tpl: ShotTemplate): Promise<string> {
    const cast = members()
    if (promptEnState(tpl, cast) === 'ok') return promptEnOf(tpl, cast)
    const text = await translate(tpl)
    if (promptEnMissing(tpl, members()).length) {
      throw new Error('英文还没齐：有词条没译出来。打开中英对照那一栏补一下再提交')
    }
    return text
  }

  const busy = computed(() => translatingId.value !== '')

  return { translatingId, busy, members, stateOf, missingOf, textOf, leftoversOf, translate, ensureForSubmit }
}
