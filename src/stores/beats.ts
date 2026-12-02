import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { db, saveMany } from '@/db'
import { now } from '@/core/id'
import {
  autoSplitParts,
  insertBeats,
  mergeBeats as mergeBeatsFn,
  moveBeat as moveBeatFn,
  newBeat,
  normalizeBeat,
  normalizeOrders,
  removeBeats as removeBeatsFn,
  reorderBeats as reorderBeatsFn,
  sortBeats,
  splitBeat as splitBeatFn,
  suggestSplitCount,
  needsSplit,
  type SplitPart
} from '@/domain/beats'
import type { Beat, BeatKind, ID, ProjectSettings } from '@/domain/types'
import { AUTO_KINDS, DEFAULT_SETTINGS } from '@/domain/types'
import { VISUAL_BEAT_KEY, VISUAL_PARTS, composePerfText, composeVisualDesc } from '@/domain/visual'
import type { VisualPart } from '@/domain/visual'
import type { Stage1Beat } from '@/core/llm/prompts'

export const useBeatStore = defineStore('beats', () => {
  const beats = ref<Beat[]>([])
  const loading = ref(false)
  const generating = ref(false)

  const ordered = computed(() => sortBeats(beats.value))
  const narrativeBeats = computed(() => ordered.value.filter((b) => !AUTO_KINDS.includes(b.kind)))
  const beatById = computed(() => new Map(beats.value.map((b) => [b.id, b])))

  async function load(projectId: ID) {
    loading.value = true
    try {
      const rows = await db.beats.where('projectId').equals(projectId).toArray()
      beats.value = sortBeats(rows)
    } finally {
      loading.value = false
    }
  }

  function reset() {
    beats.value = []
  }

  function settingsFor(s?: ProjectSettings): ProjectSettings {
    return s ?? DEFAULT_SETTINGS
  }

  /**
   * 中文原文一改，之前译好的英文词条就过期了。
   * 在唯一的写库出口统一失效，避免「英文终稿」长期停留在旧译文上而没人发现。
   */
  function invalidateTranslations(prev: Beat | undefined, next: Beat): Beat {
    if (!prev) return next
    let out = next
    const drop = (enKey: 'titleEn' | 'directionEn' | 'visualDescEn') => {
      if (out[enKey] === undefined) return
      out = { ...out, [enKey]: undefined }
    }
    if (next.title !== prev.title) drop('titleEn')
    if (next.direction !== prev.direction) drop('directionEn')
    if (next.visualDesc !== prev.visualDesc) drop('visualDescEn')
    return out
  }

  async function persist(list: Beat[]) {
    const prevById = new Map(beats.value.map((b) => [b.id, b]))
    // 统一规范化：把 null / undefined / NaN 收敛掉，避免脏数据在后续流程里炸开
    const normalized = normalizeOrders(
      list.map((b) => normalizeBeat(invalidateTranslations(prevById.get(b.id), b)))
    )
    // ★ 乐观更新：先改响应式状态（输入框立刻有反馈），再后台保存。
    //   原来 await saveMany 在前，后端一慢打字就没反应。
    beats.value = normalized
    try {
      await saveMany(db.beats, normalized)
      const ids = new Set(normalized.map((b) => b.id))
      const removed = prevById.size - normalized.length
        ? [...prevById.keys()].filter((id) => !ids.has(id))
        : []
      if (removed.length) await db.beats.bulkDelete(removed)
    } catch (e) {
      console.error('[beats] persist 保存失败（状态已乐观更新）', e)
    }
    return normalized
  }


/**
 * 模型给的布尔字段宽松解析。
 * 它有时给 true，有时给 "true"，也可能干脆不给 —— 只有明确为真才算真，
 * 宁可漏标一个转场（退化成镜切，多引一段上段尾帧），也别把普通镜头标成转场。
 */
function asBool(v: unknown): boolean | undefined {
  if (v === true) return true
  if (v == null || v === false) return undefined
  const s = String(v).trim().toLowerCase()
  return s === 'true' || s === '1' || s === 'yes' ? true : undefined
}

  /* ---------------------- 阶段一：拆解结果入库 ---------------------- */

  async function replaceAll(
    projectId: ID,
    drafts: Stage1Beat[],
    /** 按段拆解时每拍来自哪一条 StoryBlock；整篇拆解不传 */
    blockIds?: Array<ID | undefined>
  ) {
    await db.beats.where('projectId').equals(projectId).delete()
    const list = drafts.map((d, i) =>
      newBeat(projectId, {
        order: i,
        kind: normalizeKind(d.kind),
        title: d.title,
        dialogue: d.kind === 'dialogue' ? (d.dialogue ?? '').trim() : undefined,
        voiceMode: d.voice === 'voiceover' || d.voice === 'inner' ? d.voice : undefined,
        entities: [],
        transitionIn: asBool(d.transition),
        storyBlockId: blockIds?.[i],
        enriched: false
      })
    )
    beats.value = sortBeats(list)
    await saveMany(db.beats, beats.value)
    return beats.value
  }

  async function appendDrafts(
    projectId: ID,
    drafts: Stage1Beat[],
    atIndex?: number,
    blockIds?: Array<ID | undefined>
  ) {
    const start = atIndex ?? beats.value.length
    const list = drafts.map((d, i) =>
      newBeat(projectId, {
        order: start + i,
        kind: normalizeKind(d.kind),
        title: d.title,
        dialogue: d.kind === 'dialogue' ? (d.dialogue ?? '').trim() : undefined,
        voiceMode: d.voice === 'voiceover' || d.voice === 'inner' ? d.voice : undefined,
        entities: [],
        transitionIn: asBool(d.transition),
        storyBlockId: blockIds?.[i],
        enriched: false
      })
    )
    return persist(insertBeats(beats.value, list, start))
  }

  function normalizeKind(kind: string): BeatKind {
    const allowed: BeatKind[] = [
      'dialogue',
      'action',
      'scene_switch',
      'establishing',
      'reaction',
      'insert'
    ]
    return (allowed.includes(kind as BeatKind) ? kind : 'action') as BeatKind
  }

  /* ------------------------ 阶段二：细节填充 ------------------------ */

  /**
   * 画面四块 / 角色四块与合成结果绑在一起写：
   *   - 改任意一块（整拍或某个角色）→ 立刻重算 `visualDesc`（下游只读合成结果）；
   *   - 反过来整段改 `visualDesc`（旧写法 / 详情弹窗 / 意见补丁）→ 清掉结构化字段：
   *     那段文字已经对不上结构了，留着只会让卡片显示一份过期内容。
   *
   * 角色四块的文本由卡片按实体名合好（`perfText`）一起传进来 —— store 不认识注册表。
   */
  function syncVisual(prev: Beat, patch: Partial<Beat>): Beat {
    const next = { ...prev, ...patch }
    const touchedPart = VISUAL_PARTS.some((p) => patch[VISUAL_BEAT_KEY[p]] !== undefined)
    const touchedPerf = patch.perf !== undefined || patch.perfText !== undefined
    if (touchedPart || touchedPerf) {
      next.visualDesc = composeVisualDesc(next, next.perfText) || undefined
      return next
    }
    if (patch.visualDesc !== undefined) {
      next.visualAction = undefined
      next.visualExpression = undefined
      next.visualGaze = undefined
      next.visualDisplacement = undefined
      next.perf = undefined
      next.perfText = undefined
    }
    return next
  }

  async function applyDetails(
    projectId: ID,
    details: Array<{
      id: string
      entities?: string[]
      speaker?: string
      focus?: string
      scene?: string
      direction?: string
      /** 按角色的四块：key 是角色名，落库时换成实体 id */
      perf?: Record<string, Partial<Record<VisualPart, string>>>
      /** 纯场景镜（画面里没有角色）的整拍画面；有四块时忽略 */
      visualDesc?: string
    }>,
    resolveEntityId: (name: string) => ID | undefined,
    /** 把实体 id 还原成名字 —— 合成 `perfText` 用；宿主手里有注册表，store 不认识 */
    nameOf: (id: ID) => string = () => ''
  ) {
    const copy = [...beats.value]
    let touched = 0
    /** 位移没写时往上找最近一次同场的位置：人物停在哪要接着上一拍，不能每拍重猜 */
    const carryDisplacement = (idx: number, sceneId: ID | undefined, eid: ID): string => {
      for (let i = idx - 1; i >= 0; i--) {
        const prev = copy[i]
        if (sceneId && prev.sceneId && prev.sceneId !== sceneId) break
        const v = (prev.perf?.[eid]?.displacement ?? '').trim()
        if (v) return v
      }
      return ''
    }
    // 同一批里前后拍互相承接：按时间顺序落，后面的拍才能看到前一拍刚写的位置
    const ordered = [...details].sort(
      (a, b) => copy.findIndex((x) => x.id === a.id) - copy.findIndex((x) => x.id === b.id)
    )
    for (const d of ordered) {
      const idx = copy.findIndex((b) => b.id === d.id)
      if (idx < 0) continue
      const b = copy[idx]
      const ids = (d.entities ?? []).map(resolveEntityId).filter((x): x is ID => !!x)
      const speakerId = d.speaker ? resolveEntityId(d.speaker) : undefined
      const focusId = d.focus ? resolveEntityId(d.focus) : undefined
      const sceneId = d.scene ? resolveEntityId(d.scene) : undefined

      // 角色名 → id；这一拍已有的角色整块覆盖，没提到的角色保留原样
      let perfPatch: Partial<Beat> = {}
      if (d.perf) {
        const rows: Record<ID, Partial<Record<VisualPart, string>>> = { ...(b.perf ?? {}) }
        let got = false
        for (const [name, raw] of Object.entries(d.perf)) {
          const eid = resolveEntityId(name)
          if (!eid || !raw) continue
          const parts: Partial<Record<VisualPart, string>> = {}
          for (const p of VISUAL_PARTS) {
            const v = typeof raw[p] === 'string' ? (raw[p] as string).trim() : ''
            if (v) parts[p] = v
          }
          if (!Object.keys(parts).length) continue
          if (!parts.displacement) {
            const carried = carryDisplacement(idx, sceneId ?? b.sceneId, eid)
            if (carried) parts.displacement = carried
          }
          rows[eid] = parts
          got = true
        }
        if (got) {
          const perfText = composePerfText(rows, nameOf)
          perfPatch = { perf: rows, perfText: perfText || undefined }
        }
      }

      const merged: Beat = {
        ...b,
        entities: ids.length ? ids : b.entities,
        speakerId: speakerId ?? b.speakerId,
        focusEntityId: focusId ?? b.focusEntityId,
        sceneId: sceneId ?? b.sceneId,
        direction: d.direction ?? b.direction,
        ...perfPatch
      }
      if (perfPatch.perf) {
        // 角色四块成为唯一来源：整拍老字段清掉，否则卡片回落到旧描述
        merged.visualAction = undefined
        merged.visualExpression = undefined
        merged.visualGaze = undefined
        merged.visualDisplacement = undefined
        merged.visualDesc = composeVisualDesc(merged, merged.perfText) || undefined
      } else if (typeof d.visualDesc === 'string' && d.visualDesc.trim()) {
        // 纯场景镜没有角色可写四块：整拍画面直接落在 visualDesc 上
        merged.visualDesc = d.visualDesc.trim()
        merged.visualAction = undefined
        merged.visualExpression = undefined
        merged.visualGaze = undefined
        merged.visualDisplacement = undefined
      }
      copy[idx] = { ...merged, enriched: true, updatedAt: now() }
      touched++
    }
    await persist(copy)
    return touched
  }

  /**
   * 阶段一：把模型给出的实体名直接绑定到片段上。
   * 场景与主体分开处理：sceneId 单独承载，entities 只放其他主体。
   * 传入 name -> id 的解析器，未登记的实体会被忽略。
   */
  async function bindEntityNames(
    mapping: Record<ID, { scene?: string; entities?: string[]; speaker?: string }>,
    resolve: (name: string) => ID | undefined
  ) {
    const copy = beats.value.map((b) => {
      const m = mapping[b.id]
      if (!m) return b
      const sceneId = m.scene ? resolve(m.scene) : undefined
      const ids = (m.entities ?? [])
        .map(resolve)
        .filter((x): x is ID => !!x && x !== sceneId)
      const speakerId = m.speaker ? resolve(m.speaker) : undefined
      return {
        ...b,
        sceneId: sceneId ?? b.sceneId,
        entities: ids.length ? ids : b.entities,
        speakerId: speakerId ?? b.speakerId,
        focusEntityId: ids.length
          ? ids.length === 1
            ? ids[0]
            : b.focusEntityId
          : (sceneId ?? b.focusEntityId)
      }
    })
    await persist(copy)
    return copy.filter((b) => !!b.sceneId || b.entities.length).length
  }

  /* --------------------------- 增删改排 --------------------------- */

  async function addBeat(projectId: ID, patch: Partial<Beat> & { title: string; kind: BeatKind }, atIndex?: number) {
    const b = newBeat(projectId, { ...patch, order: atIndex ?? beats.value.length })
    return persist(insertBeats(beats.value, [b], atIndex ?? beats.value.length))
  }

  async function updateBeat(id: ID, patch: Partial<Beat>) {
    const idx = beats.value.findIndex((b) => b.id === id)
    if (idx < 0) return
    const copy = [...beats.value]
    copy[idx] = { ...syncVisual(copy[idx], patch), updatedAt: now() }
    await persist(copy)
  }

  async function updateMany(ids: ID[], patch: Partial<Beat>) {
    const set = new Set(ids)
    const copy = beats.value.map((b) => (set.has(b.id) ? { ...b, ...patch, updatedAt: now() } : b))
    await persist(copy)
  }

  /** 每个 Beat 写各自的 patch（阶段四词条回写用） */
  async function patchBeats(patches: Array<{ id: ID; patch: Partial<Beat> }>) {
    const byId = new Map(patches.map((p) => [p.id, p.patch]))
    if (!byId.size) return beats.value
    const copy = beats.value.map((b) => {
      const patch = byId.get(b.id)
      return patch ? { ...syncVisual(b, patch), updatedAt: now() } : b
    })
    return persist(copy)
  }

  async function removeBeats(ids: ID[]) {
    return persist(removeBeatsFn(beats.value, ids))
  }

  async function moveBeat(id: ID, targetIndex: number) {
    return persist(moveBeatFn(beats.value, id, targetIndex))
  }

  async function reorder(ids: ID[]) {
    return persist(reorderBeatsFn(beats.value, ids))
  }

  async function split(
    id: ID,
    settings: ProjectSettings = DEFAULT_SETTINGS,
    parts?: SplitPart[]
  ) {
    const before = beats.value.length
    const next = splitBeatFn(beats.value, id, settings, parts)
    if (next.length === before) return false
    await persist(next)
    return true
  }

  async function splitAuto(id: ID, settings: ProjectSettings = DEFAULT_SETTINGS) {
    const beat = beats.value.find((b) => b.id === id)
    if (!beat) return false
    return split(id, settings, autoSplitParts(beat, settings))
  }

  async function merge(ids: ID[], settings: ProjectSettings = DEFAULT_SETTINGS) {
    if (ids.length < 2) return false
    const next = mergeBeatsFn(beats.value, ids, settings)
    if (next.length === beats.value.length) return false
    await persist(next)
    return true
  }

  function suggestSplit(id: ID, settings: ProjectSettings = DEFAULT_SETTINGS) {
    const beat = beats.value.find((b) => b.id === id)
    if (!beat) return 1
    return suggestSplitCount(beat, settings)
  }

  function shouldSplit(id: ID, settings: ProjectSettings = DEFAULT_SETTINGS) {
    const beat = beats.value.find((b) => b.id === id)
    if (!beat) return false
    return needsSplit(beat, settings)
  }

  async function clearAll(projectId: ID) {
    await db.beats.where('projectId').equals(projectId).delete()
    beats.value = []
  }

  return {
    beats,
    ordered,
    narrativeBeats,
    beatById,
    loading,
    generating,
    load,
    reset,
    persist,
    replaceAll,
    appendDrafts,
    applyDetails,
    bindEntityNames,
    addBeat,
    updateBeat,
    updateMany,
    patchBeats,
    removeBeats,
    moveBeat,
    reorder,
    split,
    splitAuto,
    merge,
    suggestSplit,
    shouldSplit,
    clearAll,
    settingsFor
  }
})
