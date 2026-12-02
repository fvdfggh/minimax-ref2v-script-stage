/**
 * 分段产物（一采 / 二采）—— **只读剧本台后台的段产物台账**。
 *
 * 这里曾经是「前端直连节点扫盘」：进页面扫一次、切段扫一次、每次都拿整份
 * 时间线去问对面。后来改成：后台（server/products.py）自己盯着 h3svc 的任务表，
 * 有结果就同步一次结果落盘；浏览器只做三件事 —— 登记「这一集问哪份时间线、
 * 哪台机器」、读快照、按 revision 轮询变化。
 *
 * 于是：关掉浏览器结果也在、换台电脑打开也在；页面永远不会因为「正在问对面」
 * 而把缓存说成「没渲染」。
 *
 * 索引对齐的规矩没变：缓存槽按 timeline 的 index 放，所以登记给后台的必须是
 * **和提交时同一份** timeline。时间线一改，后台会另开一份台账（key 里带哈希）。
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import {
  productsRegister,
  productsSnapshot,
  productsSync,
  runExport,
  type ProductPassState,
  type ProductScope
} from '@/core/backend'
import {
  parseExportResult,
  type ExportMode,
  type ExportSource,
  type SegmentExportResult
} from '@/domain/segmentOps'
import { canSecondSampleOf } from '@/domain/productDisplay'

/** 一遍（一采 / 二采）在某一段上的状态 */
export interface PassOutput {
  /** 有现成的 mp4 片段，能直接播 */
  hasClip: boolean
  /** 张量帧还在（能导出，但没编码成片段） */
  hasFrames: boolean
  /** 只剩 latent（要重新 VAE 解码才能出片段） */
  hasLatent: boolean
  /** 这份缓存属于被顶掉的旧组 ⇒ 段内容改过了，画面是旧的 */
  stale: boolean
  /** 取片地址（同源 /api/run/file）；没有片子时为空 */
  url: string
  /** h3svc 上的文件名 */
  filename: string
  bytes: number
  /** 这一遍出自哪次任务（导出按任务分组、留档靠它定位） */
  jobId: string
  h3JobId: string
  base: string
}

export interface SegmentProduct {
  index: number
  /** 段的显示名（timeline 里的 id，如 seg01）；本地计划回退时是 "seg01" */
  label: string
  /** 这一段的目标帧数（来自 timeline / 段计划，不是缓存里的） */
  frames: number
  seconds: number
  beatCount: number
  /** 这一段是否「引用上段」（二采勾选按它成链） */
  refPrev: boolean
  first: PassOutput
  second: PassOutput
  firstUrl: string
  secondUrl: string
  /** 一采 latent 在场 ⇒ 可以跑二采 */
  canSecondSample: boolean
}

export interface ProductContext {
  /** 这一集（后台按集存台账） */
  episodeId?: string
  /**
   * 首选的那台 h3svc。后台同步成功后会回填成真正给出结果的那台
   * （`servedBase`）—— 取片 / 导出都跟着它走。
   */
  baseUrl: string
  /** 同一份缓存还能从哪些服务读；一起交给后台，逐台检测变化 */
  fallbacks?: string[]
  nodeId: string
  workflowName: string
  /** 这份 timeline 从哪来：提交时绑定的那份 / 本地按当前段重算 */
  timelineSource: 'binding' | 'local'
  /** 提交时那份 timeline（对象形式） */
  timeline: Record<string, unknown> | null
  fps: number
}

/** 一段的目标帧数/镜头数/显示名，由调用方（timeline 或段的交付计划）提供 */
export interface SegmentPlanLite {
  frames: number
  beatCount: number
  label?: string
  /** timeline 里已经给了秒数就直接用（省得按 fps 反算） */
  seconds?: number
  /** 这一段是否引用上段（决定它和上一段是不是同一条链） */
  refPrev?: boolean
}

/** `load()` 的可选项（保留只为兼容调用方：后台一次就把两遍都同步了） */
export interface LoadOptions {
  second?: boolean
}

function emptyPass(): PassOutput {
  return {
    hasClip: false,
    hasFrames: false,
    hasLatent: false,
    stale: false,
    url: '',
    filename: '',
    bytes: 0,
    jobId: '',
    h3JobId: '',
    base: ''
  }
}

/** 台账里一遍的状态 → 本地行（缺的字段按空值补） */
function passOf(raw: ProductPassState | undefined): PassOutput {
  return {
    ...emptyPass(),
    ...(raw ?? {})
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** 两遍状态是否一模一样（用来判断能不能直接复用上一版的行对象） */
function samePass(a: PassOutput, b: PassOutput): boolean {
  return (
    a.hasClip === b.hasClip &&
    a.hasFrames === b.hasFrames &&
    a.hasLatent === b.hasLatent &&
    a.stale === b.stale &&
    a.url === b.url &&
    a.filename === b.filename &&
    a.bytes === b.bytes &&
    a.jobId === b.jobId &&
    a.h3JobId === b.h3JobId &&
    a.base === b.base
  )
}

export const useOutputsStore = defineStore('outputs', () => {
  const rows = ref<SegmentProduct[]>([])
  const loading = ref(false)
  const error = ref('')
  const loadedAt = ref(0)
  /** 这次登记用的上下文（排查"为什么全空"时要能看见它） */
  const ctx = ref<ProductContext | null>(null)
  /** 后台这份台账到底同步过没有（false ⇒ 下面的状态都不可信） */
  const probed = ref(false)
  /** 后台正在同步（首次登记 / 手动重探后排进队列） */
  const syncing = ref(false)
  /** 轮询进行中（防止 4 秒一波的慢请求叠起来） */
  const polling = ref(false)
  /** 当前这一集对应的台账 key */
  const scopeKey = ref('')
  /** 上次看到的修订号：轮询只问「有没有变」，没变就一个几十字节的回包 */
  const revision = ref(-1)
  /** 后台最后一次同步成功的时间 */
  const snapshotAt = ref(0)
  /** 上次探测用的段表 —— 导出/刷新要拿它重建，不能每次重算（段表得同源） */
  const lastPlan = ref<SegmentPlanLite[]>([])

  /** 分段导出的状态：进行中 / 最近一次结果 / 错误 */
  const exporting = ref(false)
  const exportResult = ref<SegmentExportResult | null>(null)
  const exportError = ref('')

  /** 二采的单独状态（后台台账里已经含二采，这里只保留给导出弹窗的入口语义） */
  const secondProbing = ref(false)
  const secondProbedAt = ref(0)
  const secondError = ref('')

  const firstCount = computed(() => rows.value.filter((r) => r.first.hasClip).length)
  const secondCount = computed(() => rows.value.filter((r) => r.second.hasClip).length)
  const staleCount = computed(
    () => rows.value.filter((r) => r.first.stale || r.second.stale).length
  )
  /** 结果实际是从哪台读到的（可能不是绑定那台） */
  const servedBase = computed(() => ctx.value?.baseUrl ?? '')

  function blank(plan: SegmentPlanLite[], c: ProductContext): SegmentProduct[] {
    return plan.map((p, i) => ({
      index: i,
      label: p.label || `seg${String(i + 1).padStart(2, '0')}`,
      frames: p.frames,
      seconds: p.seconds ?? (p.frames > 0 && c.fps > 0 ? p.frames / c.fps : 0),
      beatCount: p.beatCount,
      refPrev: i > 0 && !!p.refPrev,
      first: emptyPass(),
      second: emptyPass(),
      // 取片地址由台账给（每段出自哪次任务都可能不同），不能按段号拼
      firstUrl: '',
      secondUrl: '',
      canSecondSample: false
    }))
  }

  /** 把后台那一份台账套到本地段计划上（段表仍以本地为准，状态以后台为准） */
  function applyScope(scope: ProductScope): void {
    const c = ctx.value
    const plan = lastPlan.value
    if (!c || !plan.length) return
    scopeKey.value = scope.key
    revision.value = scope.revision
    snapshotAt.value = scope.syncedAt
    syncing.value = scope.pending

    // 兜底换了机器：取片 / 导出地址都得跟着换，否则播的是关机那台的地址。
    // 原首选不能因此丢掉 —— 它仍是这台集登记过的一台，导出时还要能换回来。
    const used = scope.servedBase || c.baseUrl
    const nextFallbacks = [
      ...new Set([c.baseUrl, ...(c.fallbacks ?? [])].filter(Boolean))
    ].filter((b) => b !== used)
    // 地址没变就别换 ctx 的引用：换一次，所有从 ctx 派生的地址都要重算一遍
    const sameCtx =
      used === c.baseUrl && nextFallbacks.join('|') === (c.fallbacks ?? []).join('|')
    const effective: ProductContext = sameCtx
      ? c
      : { ...c, baseUrl: used, fallbacks: nextFallbacks }
    if (!sameCtx) ctx.value = effective

    const byIndex = new Map(scope.segments.map((s) => [Number(s.index), s]))
    /*
     * 逐行复用上一版的对象。
     *
     * 段列表是 284 行，每一次轮询带回来的 revision 变化都会走到这里。以前无条件
     * 新建 284 个对象，引用全变 ⇒ 依赖 rows 的行全部重渲，一次刷新就是整列。
     * 状态真没变的行原样返回旧对象，行组件的 props 不变，patch 时直接跳过。
     */
    const prev = new Map(rows.value.map((r) => [r.index, r]))
    rows.value = blank(plan, effective).map((row) => {
      const s = byIndex.get(row.index)
      const f: PassOutput = passOf(s?.first)
      const second: PassOutput = passOf(s?.second)
      const sample = s?.sample
      const secondFixed: PassOutput = {
        ...second,
        hasLatent: second.hasLatent || !!sample?.hasSecondLatent
      }
      const canSecond = canSecondSampleOf(f, sample)
      const firstUrl = f.hasClip ? f.url : ''
      const secondUrl = secondFixed.hasClip ? secondFixed.url : ''
      const old = prev.get(row.index)
      if (
        old &&
        old.label === row.label &&
        old.frames === row.frames &&
        old.seconds === row.seconds &&
        old.beatCount === row.beatCount &&
        old.refPrev === row.refPrev &&
        old.firstUrl === firstUrl &&
        old.secondUrl === secondUrl &&
        old.canSecondSample === canSecond &&
        samePass(old.first, f) &&
        samePass(old.second, secondFixed)
      ) {
        return old
      }
      return {
        ...row,
        first: f,
        second: secondFixed,
        firstUrl,
        secondUrl,
        canSecondSample: canSecond
      }
    })
    probed.value = scope.syncedAt > 0
    // 后台一次就把二采与二采可用性问回来了，不用再为导出弹窗单独发请求
    secondProbedAt.value = scope.syncedAt > 0 ? scope.syncedAt : 0
    secondError.value = ''
    error.value =
      scope.probeError ||
      (scope.pending && !scope.syncedAt
        ? '后台正在同步这一段的结果（首次同步、或对面还没重启到新节点时可能要几十秒）'
        : '')
    loadedAt.value = Date.now()
  }

  /**
   * 登记这一集 + 读后台快照。
   *
   * 不发任何节点状态请求：后台已有结果就直接显示，没有就由后台线程
   * 同步一次，页面按 `poll()` 拿到变化。
   */
  async function load(
    c: ProductContext,
    plan: SegmentPlanLite[],
    _opts: LoadOptions = {}
  ): Promise<void> {
    ctx.value = c
    probed.value = false
    syncing.value = false
    error.value = ''
    secondProbedAt.value = 0
    secondError.value = ''
    scopeKey.value = ''
    revision.value = -1
    snapshotAt.value = 0
    rows.value = blank(plan, c)
    lastPlan.value = plan
    if (!plan.length) return
    if (!c.baseUrl) {
      error.value = '没有可用的 h3svc 地址：先到「运行」里配一台出片服务。'
      return
    }
    if (!c.timeline) {
      error.value = '还没生成导演包时间线：先在「运行」里提交过一次，或确认交付页有段。'
      return
    }

    loading.value = true
    try {
      const bases = [...new Set([c.baseUrl, ...(c.fallbacks ?? [])].filter(Boolean))]
      const scope = await productsRegister({
        episodeId: c.episodeId ?? '',
        baseUrl: c.baseUrl,
        bases,
        workflowName: c.workflowName,
        nodeId: c.nodeId,
        timeline: JSON.stringify(c.timeline)
      })
      applyScope(scope)
    } catch (err) {
      // 连不上后端 ≠ 没出片：明说"没读到台账"，别把整集画成"未渲染"
      error.value = `段产物台账没读到：${errText(err)}`
    } finally {
      loading.value = false
    }
  }

  /**
   * 检测变化：只比 revision，没变就是一个几十字节的回包。
   * 由交付页的常驻轮询调用（后台自己也是按变化触发同步，两边都不扫全量）。
   */
  async function poll(): Promise<boolean> {
    const key = scopeKey.value
    const c = ctx.value
    if (!key || !c || !lastPlan.value.length || polling.value) return false
    polling.value = true
    try {
      const snap = await productsSnapshot(c.episodeId ?? '', revision.value, key)
      if (!snap.changed || !snap.scopes?.length) {
        syncing.value = snap.syncing
        return false
      }
      const scope = snap.scopes.find((s) => s.key === key)
      if (!scope) return false
      applyScope(scope)
      return true
    } catch {
      // 后端临时没起：保留上一次的结果，别把整集闪成"没片"
      return false
    } finally {
      polling.value = false
    }
  }

  /**
   * 二采入口：后台台账里本来就有二采，所以这里只把「再查一次」排进后台队列，
   * 顺手读一次变化，不再单独打节点。
   */
  async function probeSecond(): Promise<number> {
    if (!lastPlan.value.length) return -1
    if (!probed.value) {
      secondError.value = '后台还没同步过产物：等首次同步完成，或点「重新探测」'
      return -1
    }
    secondProbing.value = true
    try {
      try {
        await productsSync({ key: scopeKey.value })
      } catch {
        /* 排队失败不影响读已有快照 */
      }
      await poll()
      return secondCount.value
    } finally {
      secondProbing.value = false
    }
  }

  /**
   * 手动「重新探测」：把这份台账排进后台同步队列（HTTP 里不等 h3svc）。
   * 结果由常驻轮询带回来。
   */
  async function reload(): Promise<void> {
    if (!scopeKey.value) {
      if (ctx.value && lastPlan.value.length) await load(ctx.value, lastPlan.value)
      return
    }
    try {
      await productsSync({ key: scopeKey.value })
      syncing.value = true
    } catch (err) {
      error.value = `没能通知后台重新同步：${errText(err)}`
    }
    await poll()
  }

  /**
   * 分段导出。
   *
   * 原生链路下导出是**按任务**做的：h3svc 只会拼「它自己那一跑」里的段。
   * 台账里每段的一采 / 二采都记了出自哪次任务，所以按（选中的遍 → 任务 id）
   * 分组，一组发一次 `/api/run/jobs/{id}/export`，再把文件汇总回来。
   *
   * 连段（continuous）要求相邻段来自同一次任务 —— 跨任务没有先后关系可拼，
   * 硬拼出来是一条时间轴错乱的片子，不如直接拒绝并说清原因。
   */
  async function exportSegments(
    indices: number[],
    mode: ExportMode,
    source: ExportSource
  ): Promise<SegmentExportResult> {
    if (!indices.length) throw new Error('没勾选任何段')
    const passLabel = source === 'second' ? '二采' : '一采'
    const h3Source = source === 'second' ? '2nd' : '1st'
    const picked = [...new Set(indices)].sort((a, b) => a - b)
    const groups = new Map<
      string,
      { jobId: string; h3JobId: string; base: string; indices: number[] }
    >()
    const skipped: Array<{ index: number; reason: string }> = []
    for (const index of picked) {
      const row = rows.value.find((r) => r.index === index)
      const pass = source === 'second' ? row?.second : row?.first
      if (!row || !pass?.hasClip || !pass.jobId) {
        skipped.push({ index, reason: `第 ${index + 1} 段没有${passLabel}成片` })
        continue
      }
      const group = groups.get(pass.jobId) ?? {
        jobId: pass.jobId,
        h3JobId: pass.h3JobId,
        base: pass.base,
        indices: []
      }
      group.indices.push(index)
      groups.set(pass.jobId, group)
    }
    if (mode === 'continuous' && groups.size > 1) {
      throw new Error(
        '连段只能拼同一次任务里的相邻段：当前勾选跨了多次运行。改成「逐段」，或只选同一次运行里的段。'
      )
    }

    exporting.value = true
    exportError.value = ''
    try {
      const files: SegmentExportResult['files'] = []
      const allSkipped = [...skipped]
      let exportDir = ''
      for (const group of groups.values()) {
        const res = await runExport(group.jobId, {
          mode,
          source: h3Source,
          indices: group.indices
        })
        const parsed = parseExportResult(res, {
          jobId: group.jobId,
          h3JobId: group.h3JobId,
          base: group.base
        })
        files.push(...parsed.files)
        allSkipped.push(...parsed.skipped)
        if (parsed.exportDir) exportDir = parsed.exportDir
      }
      const result: SegmentExportResult = {
        files,
        skipped: allSkipped,
        exportDir,
        mode,
        source: h3Source
      }
      exportResult.value = result
      return result
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      exportError.value = text
      throw err
    } finally {
      exporting.value = false
    }
  }

  /**
   * 本地段的帧长 / 链关系变了：只把段表里的计划字段刷成新值，不重发登记。
   * 缓存槽按段位放，帧长不改变「第 i 段有没有片」。
   */
  function syncPlan(plan: SegmentPlanLite[]): void {
    if (!ctx.value || !rows.value.length || plan.length !== rows.value.length) return
    const fps = ctx.value.fps
    lastPlan.value = plan
    rows.value = rows.value.map((row, i) => {
      const p = plan[i]
      return {
        ...row,
        label: p.label || row.label,
        frames: p.frames,
        seconds: p.seconds ?? (p.frames > 0 && fps > 0 ? p.frames / fps : 0),
        beatCount: p.beatCount,
        refPrev: i > 0 && !!p.refPrev
      }
    })
  }

  function reset(): void {
    rows.value = []
    error.value = ''
    probed.value = false
    syncing.value = false
    polling.value = false
    loading.value = false
    ctx.value = null
    scopeKey.value = ''
    revision.value = -1
    snapshotAt.value = 0
    loadedAt.value = 0
    lastPlan.value = []
    exporting.value = false
    exportResult.value = null
    exportError.value = ''
    secondProbing.value = false
    secondProbedAt.value = 0
    secondError.value = ''
  }

  return {
    rows,
    loading,
    syncing,
    polling,
    error,
    probed,
    scopeKey,
    revision,
    snapshotAt,
    servedBase,
    ctx,
    lastPlan,
    loadedAt,
    exporting,
    exportResult,
    exportError,
    secondProbing,
    secondProbedAt,
    secondError,
    firstCount,
    secondCount,
    staleCount,
    load,
    reload,
    poll,
    syncPlan,
    probeSecond,
    exportSegments,
    reset
  }
})
