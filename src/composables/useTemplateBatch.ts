/**
 * 模板批量出片 —— 把 N 条模板一条一条交给 ComfyUI 队列。
 *
 * 为什么不是「打一个多段包」：一包多段出来的是一条成片，N 条模板的结论糊在
 * 同一段视频里，判不了；而且任一段挂掉整包都出不来。测试工具要的是**每条
 * 各自成片、各自记试次、挂一条不牵连别的** —— 所以这里是一包一段，排队交。
 *
 * 三条硬约束：
 *   ① 每条都是独立一镜：不引用上段、不参考下段（见 buildTemplatePack 里的
 *      refPrev / weldSeams），批量之间也不共享任何帧；
 *   ② 人数档只在**这一次的副本**上生效（`cloneAtCast`），绝不改库里的模板；
 *   ③ 参考图按 `picturePlan` 的编号取，与提示词里的 <Picture N> 同源。
 *
 * 批次状态是**全局一份**并落后台（`templateBatch.v1`）：交完 20 条、去别处
 * 转一圈再回来，看板还在，不会当成「还没提交」—— 提交本身已经发生，界面
 * 忘掉只会让人重复交一遍。
 */
import { computed, ref } from 'vue'
import { kvGet, kvSet } from '@/db'
import { buildDirectorPackZip } from '@/domain/pack'
import {
  buildTemplatePack,
  clipOfJob,
  clipSourceOf,
  cloneAtCast,
  templateRefs,
  trialSnapshot,
  type TemplateClipSource,
  type TemplateRefBlob
} from '@/domain/templateRun'
import { type ShotTemplate, type TemplateCastKind, type TemplateTrial } from '@/domain/shotTemplate'
import { CAST_SEED, castMemberOf, type TemplateCastMember } from '@/domain/templateCast'
import { backendArchiveTemplateClips } from '@/core/backend'
import { useTemplatePromptEn } from './useTemplatePromptEn'
import { useShotTemplateStore } from '@/stores/shotTemplates'
import { useTemplateCastStore } from '@/stores/templateCast'
import { useRunStore } from '@/stores/run'
import type { RunConfig } from '@/domain/run'
import { modelExtrasOf, passModelKnobsOf, type WorkflowTemplate } from '@/domain/workflow'

export type BatchStatus = 'idle' | 'packing' | 'submitting' | 'queued' | 'fail'

export interface BatchItemInput {
  tpl: ShotTemplate
  cast: TemplateCastKind
}

export interface BatchRow {
  /** 模板 id + 人数档：同一条模板将来允许排两档，键不能只用 tplId */
  key: string
  tplId: string
  name: string
  kind: ShotTemplate['kind']
  cast: TemplateCastKind
  durationSec: number
  status: BatchStatus
  runId?: string
  error?: string
}

export interface BatchStartOptions {
  wf: WorkflowTemplate
  cfg: RunConfig
  width?: number
  height?: number
}

const KV_BATCH = 'templateBatch.v1'

interface StoredBatch {
  batchId: string
  rows: BatchRow[]
  at: number
}

/* ── 全局一份：离开看板再回来，这一批还在 ─────────────────────────── */

const rows = ref<BatchRow[]>([])
const running = ref(false)
const stopping = ref(false)
const batchId = ref('')
/** 正在跑第几条（-1 表示没在跑），界面拿它高亮 */
const activeIndex = ref(-1)

let saveTimer: ReturnType<typeof setTimeout> | null = null
let lastError = ''

function persistBatch(): void {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (!batchId.value) return
  const payload: StoredBatch = {
    batchId: batchId.value,
    rows: JSON.parse(JSON.stringify(rows.value)) as BatchRow[],
    at: Date.now()
  }
  void kvSet(KV_BATCH, payload).catch((e) => {
    lastError = e instanceof Error ? e.message : String(e)
  })
}

/** 状态是逐行连改的（打包 → 提交 → 排队），合并一下，别每改一格就写一遍 */
function saveSoon(): void {
  if (saveTimer) return
  saveTimer = setTimeout(persistBatch, 200)
}

function setRow(row: BatchRow, next: Partial<BatchRow>): void {
  Object.assign(row, next)
  saveSoon()
}

export function useTemplateBatch() {
  const templates = useShotTemplateStore()
  const castStore = useTemplateCastStore()
  const run = useRunStore()
  /** 提交口径：英文终稿（中文那份只在界面上看） */
  const promptEn = useTemplatePromptEn()

  const members = (): TemplateCastMember[] => (castStore.items.length ? castStore.items : CAST_SEED)

  const total = computed(() => rows.value.length)
  const queued = computed(() => rows.value.filter((r) => r.status === 'queued').length)
  const failed = computed(() => rows.value.filter((r) => r.status === 'fail').length)
  const totalSeconds = computed(() => rows.value.reduce((sum, r) => sum + r.durationSec, 0))

  function rowKey(tplId: string, cast: TemplateCastKind): string {
    return `${tplId}@${String(cast)}`
  }

  /**
   * 回到看板时把上次这一批捡回来。
   *
   * 只在「选中的就是同一批」时恢复：`?r=` 里换了人选，说明要看的是另一批，
   * 拿旧行铺上去只会让状态对不上号。正在跑的时候不碰 —— 那批就在内存里。
   */
  async function restore(ids: string[]): Promise<boolean> {
    if (running.value) return rows.value.length > 0
    if (rows.value.length) return true
    const saved = await kvGet<StoredBatch | null>(KV_BATCH, null)
    const savedRows = saved?.rows ?? []
    if (!saved?.batchId || !savedRows.length) return false
    const same =
      savedRows.length === ids.length && savedRows.every((r) => ids.includes(r.tplId))
    if (!same) {
      rows.value = []
      batchId.value = ''
      return false
    }
    /*
     * 页面关在提交途中：这条可能已经进了队列，也可能没有 —— 状态不能假装
     * 成功，也不能假装从没点过。标成失败并写清原因，去运行台一眼就能确认。
     */
    rows.value = savedRows.map((r) =>
      r.status === 'packing' || r.status === 'submitting'
        ? { ...r, status: 'fail' as BatchStatus, error: r.error ?? '上次提交时页面关了：去运行台确认这条是否已进队列' }
        : r
    )
    batchId.value = saved.batchId
    return true
  }

  /** 选好要跑的组合，重置状态（不动库里任何东西） */
  function prepare(items: BatchItemInput[]): void {
    rows.value = items.map((item) => ({
      key: rowKey(item.tpl.id, item.cast),
      tplId: item.tpl.id,
      name: item.tpl.name,
      kind: item.tpl.kind,
      cast: item.cast,
      durationSec: item.tpl.stage.durationSec,
      status: 'idle' as BatchStatus
    }))
    batchId.value = `bt_${Date.now().toString(36)}`
    activeIndex.value = -1
    stopping.value = false
    persistBatch()
  }

  async function refsOf(tpl: ShotTemplate, cast: TemplateCastMember[]): Promise<TemplateRefBlob[]> {
    const out: TemplateRefBlob[] = []
    for (const row of templateRefs(tpl, cast)) {
      const member = castMemberOf(cast, row.memberId)
      const first = member.refs[0]
      if (!first) continue
      const resp = await fetch(castStore.refUrl(first), { cache: 'no-store' })
      if (!resp.ok) throw new Error(`读不到 ${member.name} 的参考图（HTTP ${resp.status}）`)
      const blob = await resp.blob()
      out.push({ memberId: row.memberId, memberName: member.name, pictureN: row.pictureN, fileName: first.fileName, blob })
    }
    return out
  }

  /**
   * 顺序提交。**不等出片** —— 提交完就轮到下一条，成片进度在运行台看。
   * 中途 stop() 只截断还没交的那些，已经进队列的照常跑完（撤不掉，也不该撤）。
   */
  async function start(options: BatchStartOptions): Promise<void> {
    if (running.value || !rows.value.length) return
    await templates.load()
    if (!templates.loaded) {
      throw new Error(
        templates.error ? `模板库没载入：${templates.error}` : '模板库还在载入，稍后再试'
      )
    }
    running.value = true
    stopping.value = false
    const cast = members()
    try {
      for (const [index, row] of rows.value.entries()) {
        if (stopping.value) break
        activeIndex.value = index
        setRow(row, { status: 'packing', error: undefined })
        try {
          const tpl = templates.get(row.tplId)
          if (!tpl) throw new Error('这条模板已经不在库里了')

          // 副本：换人数档只影响这一次，库里的站位与指令一个字不动
          const at = cloneAtCast(tpl, row.cast)
          /*
           * 交的是**英文终稿**。没译 / 中文改过就在这一条上译一次；
           * 译不出来只挂这一条（row.status = 'fail'），不牵连别的条目，
           * 也绝不把中文当成段正文交出去。
           */
          const prompt = await promptEn.ensureForSubmit(at)
          const refs = await refsOf(at, cast)
          const built = await buildDirectorPackZip(
            buildTemplatePack({
              tpl: at,
              prompt,
              refs,
              width: options.width ?? 864,
              height: options.height ?? 480
            })
          )

          setRow(row, { status: 'submitting' })
          // 模板上的两套模型配置（一采 / 二采）要落进 h3svc 的 extras，否则跑的是服务默认权重
          const knobs = modelExtrasOf(passModelKnobsOf(options.wf.api, options.wf.values ?? {}))
          const job = await run.submit({
            // 空 episodeId：不绑任何一集的缓存目录，批量试拍绝不盖掉正片的段缓存
            episodeId: '',
            episodeName: `模板批量_${batchId.value}_${row.tplId}_${String(row.cast)}`,
            templateName: options.wf.name,
            timeline: built.timeline,
            packBlob: built.blob,
            config: {
              ...options.cfg,
              extras: { ...(options.cfg.extras ?? {}), ...knobs }
            }
          })

          setRow(row, { runId: job.promptId, status: 'queued' })
          /*
           * 成片按段取，不导出、不拼接：模板一镜一段，产物就是这次写进任务
           * 记录的第 0 段。任务 id 提交成功就已确定，收片时后端按它定位。
           */
          const clip = clipOfJob(job, 0, '')
          templates.addTrial(row.tplId, {
            ...trialSnapshot(at, row.cast, cast, prompt),
            batch: batchId.value,
            runId: job.promptId,
            clip,
            verdict: 'unknown',
            faults: [],
            note:
              `批量 ${index + 1}/${rows.value.length}：${options.wf.name} · ${job.promptId.slice(0, 8)}…`
          })
        } catch (e) {
          setRow(row, {
            status: 'fail',
            error: e instanceof Error ? e.message : String(e)
          })
        }
      }
    } finally {
      running.value = false
      activeIndex.value = -1
      stopping.value = false
      persistBatch()
    }
  }

  function stop(): void {
    stopping.value = true
  }

  /**
   * 把本批还没收的产物一次收齐（存进 `<数据目录>/templates/clips/`）。
   *
   * 批量跑完是「20 条各自进了 ComfyUI 队列」——它们分散在 20 条模板的试次里，
   * 不点这一下，谁也不会替你回来收：进生成模块只会收当前那条模板。而 ComfyUI
   * 那套缓存不归剧本台管，过几天再回来，能收的已经 404 了。
   *
   * 幂等在后端：出处没变、文件还在就跳过。所以跑完点一次即可，重复点不重搬。
   */
  async function archiveBatch(force = false): Promise<{
    saved: number
    failed: Array<{ id: string; reason: string }>
  }> {
    await templates.load()
    const want: Array<{ tplId: string; trial: TemplateTrial }> = []
    for (const row of rows.value) {
      const tpl = templates.get(row.tplId)
      if (!tpl) continue
      for (const t of tpl.trials) {
        if (t.batch !== batchId.value) continue
        if (!t.clip) continue
        if (t.video && !force) continue
        want.push({ tplId: tpl.id, trial: t })
      }
    }
    if (!want.length) return { saved: 0, failed: [] }

    const sources = want
      .map((w) => clipSourceOf(w.trial))
      .filter((s): s is TemplateClipSource => s !== null)
    const res = await backendArchiveTemplateClips(sources, force)
    const byTrial = new Map(want.map((w) => [w.trial.id, w.tplId]))
    // unchanged 也得写回：片子早就在本机，但试次可能没记文件名
    const done = [...res.saved, ...res.unchanged]
    const patches = done
      .map((s) => ({ tplId: byTrial.get(s.id) ?? '', trialId: s.id, patch: { video: s.fileName } }))
      .filter((p) => !!p.tplId)
    if (patches.length) templates.patchTrials(patches)
    return { saved: done.length, failed: res.failed }
  }

  return {
    rows,
    running,
    stopping,
    batchId,
    activeIndex,
    total,
    queued,
    failed,
    totalSeconds,
    /** 上次落库失败的原因（只用于排查，界面不拿它当结论） */
    saveError: () => lastError,
    restore,
    prepare,
    start,
    stop,
    archiveBatch,
    rowKey
  }
}
