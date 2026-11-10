import type { FieldSync, ID } from './types'

/* ------------------------------------------------------------------ *
 * 同步清单
 *
 * 中英两份字段互为备份，任何一方或它引用的内容动了，另一方就落后了。
 * 这里只回答三件事：
 *   1. 这一格属于哪种情况（冲突 / 引用变了 / 只有一侧落后）；
 *   2. 默认该跑哪几步；
 *   3. 把清单压成「一次请求做一件事」的执行计划。
 *
 * 一个字段只给一个方向。同一段里既有"中文改了"又有"英文改了"时，
 * 绝不能把两边塞进同一次请求 —— 那等于拿中文稿覆盖英文、再拿英文稿
 * 覆盖中文，最后谁都没对齐。所以这里从不产生多方向合并。
 *
 * 不做任何写入，也不调模型。
 * ------------------------------------------------------------------ */

/** 同步一步要做的事 */
export type SyncAction =
  /** 中文变化 → 把英文重译成中文的样子 */
  | 'translate'
  /** 英文变化 → 把中文按英文回写 */
  | 'backtranslate'
  /** 引用变化 → 中文按新素材重生成 */
  | 'regen'

/** 这一格属于哪种情况；也是筛选器的一类 */
export type SyncKind = 'zh' | 'en' | 'src' | 'conflict'

export interface SyncItem {
  /** groupId + fieldKey，用作列表 key */
  id: string
  groupId: ID
  /** 第几段（1 起），界面上只认这个 */
  segNo: number
  fieldKey: string
  /** 中文字段名 */
  label: string
  kind: SyncKind
  /** 默认要跑的动作；conflict 为空，等用户定方向 */
  steps: SyncAction[]
  /** 一句话说清"为什么它在清单里" */
  reason: string
  /** 只能在人工定方向后执行 */
  needsManual: boolean
  /** 两侧现状，供行内对照 */
  zh: string
  en: string
  /**
   * 引用变了、但两份都有内容：允许「保留差异」。
   * 只有一侧有内容时不提供 —— 那等于承认缺一份终稿。
   */
  canKeep: boolean
}

export interface SyncSegmentInput {
  groupId: ID
  /** 段号，1 起 */
  segNo: number
  /** 中文字段 */
  zh: Record<string, string>
  /** 英文字段 */
  en: Record<string, string>
  /** 每个字段两侧的状态（domain/pairs.ts 的 syncOf） */
  sync: Record<string, FieldSync>
  /**
   * 这一段引用的片段/实体变过。
   *
   * 只在字段**没有**逐字段状态时兜底：有基线就听基线（它能分辨
   * "引用变了之后已经重做过"），没有基线才只能整段怀疑。
   */
  stale: boolean
  /** 引用变化的说明，例如「第 2 拍的画面描述改了」，可为空 */
  srcNote?: string
}

export interface SyncFieldMeta {
  key: string
  label: string
  /** 只有模型字段需要同步；派生字段由引擎按词条各算一遍，天然对齐 */
  source: 'llm' | 'derived'
}

const ACTION_TEXT: Record<SyncAction, string> = {
  translate: '重译英文',
  backtranslate: '回写中文',
  regen: '重生成中文'
}

export function actionText(a: SyncAction): string {
  return ACTION_TEXT[a]
}

/** 这一格是什么情况 */
export function changedText(item: SyncItem): string {
  switch (item.kind) {
    case 'zh':
      return '中文改了'
    case 'en':
      return '英文改了'
    case 'src':
      return '引用变了'
    default:
      return '两份都改了'
  }
}

/** 方向的说法：落后的一侧 → 变化点 */
export function alignText(item: SyncItem): string {
  switch (item.kind) {
    case 'zh':
      return '英文对齐中文'
    case 'en':
      return '中文对齐英文'
    case 'src':
      return '两份按新素材重做'
    default:
      return '先定方向'
  }
}

/** 这一格默认按钮上的字 */
export function itemActionText(item: SyncItem): string {
  return item.needsManual ? '先定方向' : alignText(item)
}

function trim(v: string | undefined): string {
  return (v ?? '').trim()
}

function make(seg: SyncSegmentInput, f: SyncFieldMeta, state: FieldSync): SyncItem | null {
  const zh = trim(seg.zh[f.key])
  const en = trim(seg.en[f.key])
  if (!zh && !en) return null

  const base = {
    id: `${seg.groupId}:${f.key}`,
    groupId: seg.groupId,
    segNo: seg.segNo,
    fieldKey: f.key,
    label: f.label,
    zh,
    en
  }

  switch (state) {
    case 'zh-newer':
    case 'zh-only':
      return {
        ...base,
        kind: 'zh',
        steps: ['translate'],
        reason: state === 'zh-only' ? '还没有英文' : '中文改过，英文是旧版',
        needsManual: false,
        canKeep: !!(zh && en)
      }

    case 'en-newer':
    case 'en-only':
      return {
        ...base,
        kind: 'en',
        steps: ['backtranslate'],
        reason: state === 'en-only' ? '还没有中文' : '英文改过，中文是旧版',
        needsManual: false,
        canKeep: !!(zh && en)
      }

    case 'src-newer':
      return {
        ...base,
        kind: 'src',
        steps: ['regen', 'translate'],
        reason: seg.srcNote || '引用的片段或主体改过，两份都可能过期',
        needsManual: false,
        canKeep: !!(zh && en)
      }

    case 'conflict':
      return {
        ...base,
        kind: 'conflict',
        steps: [],
        // 引用也变了就一并说出来：人定方向时要知道两份本来就旧
        reason: seg.srcNote ? `两份都改过；${seg.srcNote}` : '两份都改过，没有唯一的变化点',
        needsManual: true,
        canKeep: !!(zh && en)
      }

    default:
      return null
  }
}

/**
 * 收集所有待同步项。
 *
 * 只收模型字段：派生字段（主体定义 / 留人分析 / 详细描述）由引擎按当段素材
 * 现算，中英各渲染一遍，不存在"一份落后于另一份"。
 */
export function collectSyncItems(
  segs: SyncSegmentInput[],
  fields: SyncFieldMeta[]
): SyncItem[] {
  const out: SyncItem[] = []
  for (const seg of segs) {
    for (const f of fields) {
      if (f.source !== 'llm') continue

      const known = seg.sync[f.key]
      // 有逐字段状态就听它；没有才退回段级过期
      const state: FieldSync | undefined =
        known ?? (seg.stale ? 'src-newer' : undefined)
      if (!state) continue
      if (state === 'empty' || state === 'both' || state === 'kept') continue

      const it = make(seg, f, state)
      if (it) out.push(it)
    }
  }
  // 段号升序、段内保持字段声明顺序
  const order = new Map(fields.map((f, i) => [f.key, i]))
  return out.sort(
    (a, b) => a.segNo - b.segNo || (order.get(a.fieldKey) ?? 0) - (order.get(b.fieldKey) ?? 0)
  )
}

/** 归类统计：页面顶部那行数字 */
export interface SyncStats {
  total: number
  /** 需要人来定的 */
  manual: number
  /** 涉及几段 */
  segments: number
  byChanged: Record<SyncKind, number>
}

export function statsOf(items: SyncItem[]): SyncStats {
  const byChanged: Record<SyncKind, number> = { zh: 0, en: 0, src: 0, conflict: 0 }
  const segs = new Set<ID>()
  let manual = 0
  for (const i of items) {
    byChanged[i.kind]++
    segs.add(i.groupId)
    if (i.needsManual) manual++
  }
  return { total: items.length, manual, segments: segs.size, byChanged }
}

/* ------------------------------------------------------------------ *
 * 执行计划
 * ------------------------------------------------------------------ */

/** 一次模型请求：一步、一段、若干字段 */
export interface SyncRun {
  groupId: ID
  segNo: number
  step: SyncAction
  keys: string[]
  items: SyncItem[]
}

const STEP_ORDER: Record<SyncAction, number> = { regen: 0, translate: 1, backtranslate: 2 }

/**
 * 把清单压成执行计划。
 *
 * 合并的边界是「同一段 + 同一步」：
 *   · 同一段里多个字段都是中文落后 → 一次请求译完，省调用；
 *   · 但 translate 与 backtranslate **永远不会合进同一轮** —— 它们方向相反。
 * 顺序按段号，段内 regen → translate → backtranslate：引用变了的段，
 * 英文必须基于刚重生成的中文重译。
 */
export function planSyncRuns(items: SyncItem[]): SyncRun[] {
  const runs = new Map<string, SyncRun>()
  for (const it of items) {
    if (it.needsManual) continue
    for (const step of it.steps) {
      const runKey = `${it.groupId}:${step}`
      let run = runs.get(runKey)
      if (!run) {
        run = { groupId: it.groupId, segNo: it.segNo, step, keys: [], items: [] }
        runs.set(runKey, run)
      }
      if (!run.keys.includes(it.fieldKey)) run.keys.push(it.fieldKey)
      run.items.push(it)
    }
  }
  return [...runs.values()].sort(
    (a, b) => a.segNo - b.segNo || STEP_ORDER[a.step] - STEP_ORDER[b.step]
  )
}

/**
 * 人工定方向：把某一格改成只跑指定的一步。
 *
 * 待人工的格子本来没有 steps；用户点了「以中文为准」就给它一个方向，
 * 之后它与普通格子一样进入执行计划。
 */
export function forceStep(item: SyncItem, step: SyncAction): SyncItem {
  return { ...item, steps: [step], needsManual: false }
}

/**
 * 执行台账：一项的所有步骤都写成功，才允许记「已对齐」。
 *
 * 这正是旧实现出错的地方 —— 重生成成功、重译失败时它也记了对齐，
 * 基线一把把 zh-newer 抹成 both，英文的旧稿就再也没人管了。
 */
export function syncLedger(runs: SyncRun[]) {
  const left = new Map<string, { item: SyncItem; steps: Set<SyncAction> }>()
  for (const run of runs) {
    for (const it of run.items) {
      if (!left.has(it.id)) left.set(it.id, { item: it, steps: new Set(it.steps) })
    }
  }

  return {
    /** 一步写成功了；只结清模型真的返回了内容的字段 */
    complete(run: SyncRun, keys: string[]) {
      for (const it of run.items) {
        if (keys.includes(it.fieldKey)) left.get(it.id)?.steps.delete(run.step)
      }
    },
    /** 按段汇总可以记「已对齐」的字段 */
    settled(): Map<ID, string[]> {
      const out = new Map<ID, string[]>()
      for (const { item, steps } of left.values()) {
        if (steps.size) continue
        const arr = out.get(item.groupId) ?? []
        arr.push(item.fieldKey)
        out.set(item.groupId, arr)
      }
      return out
    },
    stats(): { done: number; total: number } {
      return {
        total: left.size,
        done: [...left.values()].filter((x) => !x.steps.size).length
      }
    }
  }
}
