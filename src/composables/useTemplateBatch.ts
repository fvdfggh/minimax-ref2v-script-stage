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
 */
import { computed, ref } from 'vue'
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
import type { WorkflowTemplate } from '@/domain/workflow'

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

export function useTemplateBatch() {
  const templates = useShotTemplateStore()
  const castStore = useTemplateCastStore()
  const run = useRunStore()
  /** 提交口径：英文终稿（中文那份只在界面上看） */
  const promptEn = useTemplatePromptEn()

  const rows = ref<BatchRow[]>([])
  const running = ref(false)
  const stopping = ref(false)
  const batchId = ref('')
  /** 正在跑第几条（-1 表示没在跑），界面拿它高亮 */
  const activeIndex = ref(-1)

  const members = (): TemplateCastMember[] => (castStore.items.length ? castStore.items : CAST_SEED)

  const total = computed(() => rows.value.length)
  const queued = computed(() => rows.value.filter((r) => r.status === 'queued').length)
  const failed = computed(() => rows.value.filter((r) => r.status === 'fail').length)
  const totalSeconds = computed(() => rows.value.reduce((sum, r) => sum + r.durationSec, 0))

  function rowKey(tplId: string, cast: TemplateCastKind): string {
    return `${tplId}@${String(cast)}`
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
    const api = options.wf.api
    if (!api) throw new Error('选中的工作流没有 API JSON，先去运行台导入一份')
    running.value = true
    stopping.value = false
    const cast = members()
    try {
      for (const [index, row] of rows.value.entries()) {
        if (stopping.value) break
        activeIndex.value = index
        row.status = 'packing'
        row.error = undefined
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

          row.status = 'submitting'
          const job = await run.submit({
            // 空 episodeId：不绑任何一集的缓存目录，批量试拍绝不盖掉正片的段缓存
            episodeId: '',
            episodeName: `模板批量_${batchId.value}_${row.tplId}_${String(row.cast)}`,
            templateName: options.wf.name,
            api,
            values: options.wf.values as Record<string, string | number | boolean>,
            timeline: built.timeline,
            packBlob: options.cfg.usePackImport ? built.blob : null,
            packFilename: built.filename,
            config: options.cfg
          })

          row.runId = job.promptId
          row.status = 'queued'
          /*
           * 成片按段取，不导出、不拼接：模板一镜一段，产物就是这次写进缓存的那
           * 一格（index 0）。导演节点没认出来时（directorNodeId 空）就没有坐标，
           * 试次里也不假装有片。
           */
          const clip = job.directorNodeId ? clipOfJob(job, 0, '') : undefined
          templates.addTrial(row.tplId, {
            ...trialSnapshot(at, row.cast, cast, prompt),
            batch: batchId.value,
            runId: job.promptId,
            clip,
            verdict: 'unknown',
            faults: [],
            note:
              `批量 ${index + 1}/${rows.value.length}：${options.wf.name} · ${job.promptId.slice(0, 8)}…` +
              (clip ? '' : '（没认出导演节点，取不到成片）')
          })
        } catch (e) {
          row.status = 'fail'
          row.error = e instanceof Error ? e.message : String(e)
        }
      }
    } finally {
      running.value = false
      activeIndex.value = -1
      stopping.value = false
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
    prepare,
    start,
    stop,
    archiveBatch,
    rowKey
  }
}
