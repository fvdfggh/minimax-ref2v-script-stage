/**
 * 段产物：把 ComfyUI 缓存里的一采 / 二采，挂到**交付的每一段**上。
 *
 * 产物不是独立的一摊东西 —— 它的主语是"这一段"。所以这里不提供页面，只提供
 * 交付页要用的那几件事：
 *   · 读：把这一集的时间线与**所有可连的 ComfyUI** 登记给剧本台后台，读后台
 *     同步好的一采/二采结果，并按 revision 轮询「有没有变化」；
 *   · 跑：只跑某几段（时间线 `runSelectEnabled` / `runSelection`）；
 *   · 导：把这几段的成片写到磁盘（`segment_export`，逐段/连段、一采/二采）。
 * 后两件都是导演节点的原生能力，不是剧本台另发明一套。
 *
 * 「探」不在前端做：后台自己盯住多台 ComfyUI，任务跑完或对端队列/历史变了就
 * 同步一次并落盘。浏览器关掉、换电脑、切段都不用重新问对面。
 *
 * 索引对齐有个前提：**探测/操作用的 timeline 必须和提交时那份一致**。节点按
 * index 找槽，时间线一改，第 3 段就可能落到别的位置上。所以优先用 `history`
 * 里提交时那份 `timeline_data`，拿不到才用 `domain/packInput` 现算（同一个
 * buildDirectorPack，与运行台提交路径同源）。
 */
import { computed, onActivated, onDeactivated, onScopeDispose, ref, watch, type Ref } from 'vue'
import { useMessage } from 'naive-ui'
import { useProjectStore } from '@/stores/project'
import { useRegistryStore } from '@/stores/registry'
import { useBeatStore } from '@/stores/beats'
import { useAssemblyStore } from '@/stores/assembly'
import { useWorkflowStore } from '@/stores/workflow'
import { useRunStore } from '@/stores/run'
import { useOutputsStore, type SegmentPlanLite } from '@/stores/outputs'
import { useCacheBindStore } from '@/stores/cacheBind'
import { useBusyStore } from '@/stores/busy'
import { FULL_CLIP_KEY, clipKeyOf, useClipsStore } from '@/stores/clips'
import { useLocalStore } from '@/stores/local'
import { useSchemaStore } from '@/stores/schema'
import { useServiceModelsStore } from '@/stores/serviceModels'
import { useEffectiveRun } from '@/composables/useEffectiveRun'
import {
  NO_LORA_VALUE,
  nativeModelRows,
  patchNativeModelKnob,
  type ModelConfigRow
} from '@/domain/modelConfig'
import { packSegmentOf } from '@/domain/packInput'
import {
  buildDirectorPack,
  buildDirectorPackZip,
  DEFAULT_OUTPUT_HEIGHT,
  DEFAULT_OUTPUT_WIDTH
} from '@/domain/pack'
import {
  CARD_OFF,
  SAMPLERS,
  SCHEDULERS,
  directorNodeId,
  formatCardList,
  parseCardList,
  resolveWorkflowName,
  secondStageOf,
  type RunConfig,
  type SecondStage
} from '@/domain/run'
import {
  SECOND_SAMPLER_FOLLOW,
  SECOND_STAGE_OPTIONS,
  secondTargetSize
} from '@/domain/secondPass'
import { kvGet, kvSet } from '@/db'
import { deepClone } from '@/core/plain'
import {
  STAR7_ATTENTION_BACKENDS,
  groupNodesByBranch,
  modelBranchesOf,
  modelExtrasOf,
  passModelKnobsOf,
  parseApiWorkflow,
  supportedAttentionBackends,
  type ModelBranch,
  type NodeSpec,
  type ParamValue,
  type TemplateConfig
} from '@/domain/workflow'
import { refineParamsWithSchema } from '@/domain/schema'
import type { ClipSource } from '@/core/backend'
import {
  chainLabel,
  chainOfIndex,
  expandPicksFor,
  normalizeIndices,
  pickedChainCount,
  pickSpanFor,
  segmentChains,
  segmentRangeIndices,
  selectionSummary,
  timelineSegmentCount,
  type ExportMode,
  type ExportSource
} from '@/domain/segmentOps'
import { passLabelText, passToneOf, posterUrl, secondSelectable } from '@/domain/productDisplay'
import {
  canvasFromMegapixels,
  canvasMegapixels,
  canvasRatio,
  pipelineParamsFromConfig,
  pipelineParamsPatch,
  pipelinePromptInputs,
  pipelineSummary,
  toggleCard,
  type PipelineParams
} from '@/domain/pipelineParams'
import {
  bindingOriginText,
  bindingSummary,
  bindingUsable,
  normalizeBaseUrl,
  type RemoteCacheCandidate
} from '@/domain/cacheBind'
import { resolveConfigBase } from '@/domain/comfyServer'
import type { RunOutput } from '@/domain/runJob'

/** 段号 → 留档键：与界面上的 `seg01` 同口径 */
export function segmentClipKey(index: number): string {
  return `seg${String(index + 1).padStart(2, '0')}`
}

export interface ClipPick {
  key: string
  label: string
  kind: 'segment' | 'full'
  filename: string
}

/**
 * 一次跑完的任务要给剧本台留哪些成片。
 *
 * 单段产物 → `segNN`；没有 `segments` 的那份是整片，只在**整集**运行时算数。
 * 选择运行也会合成一个 MP4，但它只合并了被勾中的第一段连续区间 —— 当整片
 * 收进来会把上一版真整片顶掉。
 */
export function clipsOfRun(outputs: RunOutput[], wholeEpisode: boolean): ClipPick[] {
  const picks: ClipPick[] = []
  for (const output of outputs) {
    if (output.kind !== 'video' || !output.filename) continue
    const segments = output.segments ?? []
    if (segments.length === 1) {
      const key = segmentClipKey(segments[0])
      picks.push({ key, label: key, kind: 'segment', filename: output.filename })
    } else if (!segments.length && wholeEpisode) {
      picks.push({ key: FULL_CLIP_KEY, label: '整片', kind: 'full', filename: output.filename })
    }
  }
  return picks
}

/**
 * 最近一次**整集**运行、并且已经合成出整片的 done 任务。
 *
 * 传进来的 `jobs` 最新在前。整片的留档键固定 `full`（覆盖语义），所以只能收
 * 最新那一版：把历史任务逐个收一遍，最后落盘的会是最老那版，每进一次页面
 * 还要把几百 MB 的旧片重新搬一遍。选择运行也会合成 MP4，但它只含被勾中的
 * 第一段连续区间，不算整片。
 */
export function newestWholeFilmJob<
  T extends {
    status: string
    episodeId: string
    onlySegments?: number[]
    outputs: Array<{ kind: string; segments?: number[] }>
  }
>(jobs: T[], episodeId: string): T | null {
  return (
    jobs.find(
      (j) =>
        j.status === 'done' &&
        j.episodeId === episodeId &&
        !(j.onlySegments?.length) &&
        j.outputs.some((o) => o.kind === 'video' && !(o.segments?.length))
    ) ?? null
  )
}

export function useSegmentProducts(active: Ref<boolean>) {
  /*
   * 交付页现在由 KeepAlive 缓存：切走时 v-if 把组件换成 comment，Vue 不再 patch
   * 这个组件，父级传下来的 `active` 会停在 true —— 4 秒轮询和忙碌遮罩就跟着
   * 在后台继续跑。用 activated / deactivated 钩子补上"在不在场"的另一半。
   */
  const keptAlive = ref(true)
  onActivated(() => { keptAlive.value = true })
  onDeactivated(() => { keptAlive.value = false })
  const liveActive = computed(() => active.value && keptAlive.value)
  const project = useProjectStore()
  const clips = useClipsStore()
  const registry = useRegistryStore()
  const beats = useBeatStore()
  const assembly = useAssemblyStore()
  const workflow = useWorkflowStore()
  const run = useRunStore()
  const outputs = useOutputsStore()
  const cacheBind = useCacheBindStore()
  const local = useLocalStore()
  const schema = useSchemaStore()
  const service = useServiceModelsStore()
  const busy = useBusyStore()
  const message = useMessage()

  /**
   * 这一页的两级就绪：
   *
   *   `configReady` —— 工作流 / 运行配置 / 缓存绑定读完了。字段、按钮、
   *                   段表都能正常显示，页面可以放人进来；
   *   `booted`     —— 再等首轮产物探测（ComfyUI 按段扫盘）回来。
   *
   * 以前只有 `booted` 一个，于是导航到交付页要干等 ComfyUI 扫完盘才见到界面
   * （实测 6 段 ≈ 1.7s，二采一并问时 ≈5.2s）。探测结果只决定"这段有没有片"，
   * 不该挡住整页 —— 它是产物区的事，交给产物区说"探测中"。
   */
  const configReady = ref(false)
  const booted = ref(false)
  const timelineSource = ref<'binding' | 'local'>('local')

  /* ------------------------------ 段计划 ------------------------------ */

  /** 与交付页同一份派生：直接读 store 里唯一的那份段视图 */
  const views = computed(() => assembly.segmentViews)

  const plan = computed<SegmentPlanLite[]>(() =>
    views.value.map((v, i) => ({
      frames: v.frames,
      beatCount: v.beats.length,
      // 第 0 段没有上一段可引用：强制 false，避免脏数据把链算歪
      refPrev: i > 0 && !!v.refPrev
    }))
  )

  /* ------------------------------ 上下文 ------------------------------ */

  const episodeId = computed(() => project.current?.id ?? '')

  /** 这一集的有效模板 + 完整运行参数（模板全局唯一，本集改动走草稿） */
  const eff = useEffectiveRun(() => episodeId.value)
  const template = eff.template
  const cfg = eff.config

  /**
   * 该集绑定到的**远程缓存**。
   *
   * 优先级排在任务列表之前：任务列表只反映"这个浏览器提交过什么"，
   * 换台机器就空了；显式绑定是用户亲口说的"这集的片在对面的 ep1 里"。
   */
  const binding = computed(() => cacheBind.forEpisode(episodeId.value))

  /** 最近一次真正提交过的任务：它的缓存目录/节点 id 才是产物真正落的地方 */
  const lastJob = computed(
    () => run.jobs.find((j) => j.episodeId === episodeId.value && j.directorNodeId) ?? null
  )

  const baseUrl = computed(
    () =>
      binding.value?.baseUrl ||
      lastJob.value?.baseUrl ||
      // 配置挂了服务就用清单里那台的当前地址（那台换了 IP 也还认得）
      resolveConfigBase(cfg.value, run.servers) ||
      ''
  )
  /**
   * 同一份缓存还能从哪些服务读。
   *
   * 产物（latent / 分段 mp4 / 连段 mp4）落在 ComfyUI 的 output 目录里，
   * 几台服务指向同一个 output 时谁都能读、谁都能导出。绑定那台只是"上次提交到
   * 哪台"，关机了也不该把这一集判死 —— 所以把所有运行配置的地址都作为候选，
   * 去掉首选、去重。
   */
  const fallbackBases = computed(() => {
    const first = normalizeBaseUrl(baseUrl.value)
    const seen = new Set<string>()
    const out: string[] = []
    // 服务清单里的地址去重：清单是权威，换台机器也能从别的输出目录读回产物
    const candidates = run.servers.map((s) => s.baseUrl)
    for (const raw of candidates) {
      const u = normalizeBaseUrl(raw || '')
      if (!u || u === first || seen.has(u)) continue
      seen.add(u)
      out.push(u)
    }
    return out
  })
  /**
   * 缓存目录名。
   *
   * 绑定的目录名可能是空串（节点自己的默认目录），所以必须按"有没有绑定"分支，
   * 不能写成 `binding?.workflowName || ...` —— 那会把空串当成没绑定。
   */
  const workflowName = computed(() => {
    if (binding.value) return binding.value.workflowName
    if (lastJob.value?.workflowName) return lastJob.value.workflowName
    return cfg.value ? resolveWorkflowName(cfg.value, project.current?.name ?? '') : ''
  })

  /* ------------------------------ 全局模板 ------------------------------ */

  /** 模板全局一份，跨集复用；下拉里列的就是这一份 */
  const templateOptions = computed(() =>
    workflow.templates.map((t) => ({ label: t.name, value: t.id }))
  )
  const boundTemplateId = computed(() => template.value?.id ?? null)

  /**
   * 选模板：切全局 active，并让当前集重新按新模板起步（清掉本集草稿）。
   * 节点参数与统一运行参数一起生效。
   */
  function selectTemplate(id: string) {
    const t = workflow.templates.find((x) => x.id === id)
    if (!t) return
    workflow.select(id)
    if (episodeId.value) workflow.resetDraft(episodeId.value)
  }

  /** 把这一集当前的改动写回全局模板（保存模板） */
  function saveCurrentTemplate(): boolean {
    return eff.saveTemplate()
  }

  /**
   * 另存为一份新模板：这一集当前生效的节点参数 + 统一运行参数一起打包。
   * 身份字段（id / name / 时间戳）不进模板 —— 模板自己就是身份。
   */
  function saveAsTemplate(name: string): string | null {
    if (!cfg.value) return null
    const {
      id: _id,
      name: _name,
      desc: _desc,
      createdAt: _ca,
      updatedAt: _ua,
      templateId: _tid,
      ...rest
    } = deepClone(cfg.value)
    const t = workflow.saveAs(name, {
      api: template.value?.api ?? null,
      values: template.value?.values ?? {},
      config: rest as TemplateConfig
    })
    // 新模板就是这一集当前的样子：清掉草稿，别在本集上再叠一层旧覆盖
    if (episodeId.value) workflow.resetDraft(episodeId.value)
    return t.id
  }

  const nodeId = computed(() => {
    if (binding.value?.nodeId) return binding.value.nodeId
    return lastJob.value?.directorNodeId || directorNodeId(template.value?.api) || ''
  })

  const canvas = computed(() => ({
    width: cfg.value?.width ?? DEFAULT_OUTPUT_WIDTH,
    height: cfg.value?.height ?? DEFAULT_OUTPUT_HEIGHT
  }))

  /**
   * 现算一份 timeline（只取它，不打 zip）。
   * 失败不抛：没有 timeline 就退化成"探测不了"，页面不能白屏。
   */
  function buildTimeline(): Record<string, unknown> | null {
    if (!views.value.length) return null
    try {
      const res = buildDirectorPack({
        projectName: project.current?.name ?? '',
        settings: project.settings,
        segments: views.value.map((v) =>
          packSegmentOf(
            v,
            project.fieldSchema,
            registry.entityById,
            registry.assets,
            project.settings
          )
        ),
        assets: registry.assets,
        // 与交付页 / 运行台同一口径（对齐下段），保证这份兜底 timeline 逐字一致
        weldSeams: views.value.some((v) => v.alignToNext === true),
        width: canvas.value.width,
        height: canvas.value.height
      })
      return res.timeline
    } catch {
      return null
    }
  }

  interface ResolvedTimeline {
    timeline: Record<string, unknown> | null
    source: 'binding' | 'local'
  }

  /**
   * 段表从哪来。
   *
   * 顺序是「绑定 → 本地重算」，越靠前越权威：
   *
   *   1. **绑定**：提交成功时顺手记下的那一份时间线（段位、帧数都是那次真正
   *      渲染用的），换台机器、换浏览器都还在；
   *   2. 本地重算：只是"还没跑过"时的预览，段被拆并过就会错位，页面上会标明。
   *
   * 缓存槽是按 timeline 的**位置**放的，所以必须拿"当时那份"，拿"现在的段"
   * 去问会把第 3 段指到第 2 段上。不再去翻远端的 history —— 剧本台不接
   * ComfyUI，任务的时间线在提交时已经由后端留过一份（台账按它算产物）。
   */
  async function resolveTimeline(): Promise<ResolvedTimeline> {
    if (binding.value?.timeline) {
      return { timeline: binding.value.timeline, source: 'binding' }
    }
    return { timeline: buildTimeline(), source: 'local' }
  }

  /** 从 timeline 的 segments 里读段表（帧数/秒数/段 id 都在里面） */
  function planFromTimeline(tl: Record<string, unknown> | null): SegmentPlanLite[] {
    const segs = Array.isArray(tl?.segments) ? (tl?.segments as Array<Record<string, unknown>>) : []
    // 只有段数对得上才敢借本地的"镜头数"：段被拆/并过之后，第 i 段已经不是同一段了
    const sameShape = plan.value.length === segs.length
    return segs.map((s, i) => {
      const snapFrames = Number(s.frameCount ?? s.length ?? 0) || 0
      /*
       * 帧长以本地为准（同形时）。timeline 可能是「绑定」或「上次提交」留下的快照：
       * 交付页切了「引用上段」，帧长家族从 17k 换到 5+17k、副帧重新分摊，
       * 快照里还是那次真正渲染用的旧帧数。段表要是照抄，段号对得上、帧长却是旧的，
       * 勾选跑片 / 导出时看到的秒数就和这一段的实际长度对不上。
       * 段数不同形时反过来 —— 缓存槽按旧 timeline 的位置放，只能用快照值。
       */
      const frames = sameShape ? plan.value[i].frames : snapFrames
      const secondsChanged = sameShape && frames !== snapFrames
      return {
        label: typeof s.id === 'string' && s.id ? s.id : `seg${String(i + 1).padStart(2, '0')}`,
        frames,
        beatCount: sameShape ? plan.value[i].beatCount : 0,
        // 帧长变过就别沿用快照的 durationSec（那是按旧帧数算的），
        // 让 outputs 按本地 frames / fps 反算；没变过仍用快照值，精度更好。
        seconds:
          !secondsChanged && Number(s.durationSec) > 0
            ? Number(s.durationSec)
            : undefined,
        // 时间线里只有 `continuityFromPrev`（接缝重叠），和「引用上段」不是一回事：
        // 段表同形时以本地段的 refPrev 为准，拿不到才退化成时间线那个字段。
        refPrev:
          i > 0 &&
          (sameShape ? !!plan.value[i].refPrev : !!s.continuityFromPrev)
      }
    })
  }

  /*
   * 最近一次探测用的 timeline，留着给下面这个响应式段表当底稿。
   * 本地段帧长一变，段表要立刻跟着变，但不必为此重发三次探测请求。
   */
  const planTimeline = ref<Record<string, unknown> | null>(null)

  /** 段表当前该显示的计划：timeline 打底，段数同形时帧长/链关系以本地为准 */
  const displayPlan = computed<SegmentPlanLite[]>(() => {
    const fromTimeline = planFromTimeline(planTimeline.value)
    return fromTimeline.length ? fromTimeline : plan.value
  })

  /* ------------------------------ 探测 ------------------------------ */

  /**
   * 这份上下文要不要重探的指纹。
   *
   * 绑定换了（目录 / 节点 / 时间线）、地址变了、段表变了，都必须重探 ——
   * 缓存槽按 timeline 的位置放，拿旧结果配新段结构就是错位。
   * 反过来，这些都没动时的重复触发全是噪音。
   */
  function probeSignature(): string {
    const b = binding.value
    return [
      // 换集必须重探：两集的段表可能长得一样（都是 3 段 3 拍），
      // 但缓存槽在各自目录里，答案完全不是一回事
      episodeId.value,
      baseUrl.value,
      b?.boundAt ?? 0,
      b?.promptId ?? '',
      b?.nodeId ?? '',
      b?.workflowName ?? '',
      // 这一集最近一次跑完的时刻：跑完了就必须重探，否则去重窗口会把
      // "刚出的片"挡在门外，用户还以为没识别到。
      lastJob.value?.endedAt ?? '',
      views.value.map((v) => `${v.frames}:${v.beats.length}:${v.refPrev ? 1 : 0}`).join(',')
    ].join('|')
  }

  /**
   * 同一份上下文，这个时间内不再重探。
   *
   * 为什么要有：进一次交付页，`binding.boundAt`（绑定加载完）、
   * `lastJob.status`（任务列表加载完、状态变 done）、`ensureLoaded` 尾部
   * 三处都会调 `refresh()`。一两百段的一集，一轮探测就要几十秒
   * （284 段实测 ≈ 60s），三处各打一轮 = 用户白等三分钟，
   * 而三轮问的是**同一份绑定、同一份段表**，答案必然一样。
   *
   * 窗口给 15 秒而不是 2 秒：切一趟页签再回来也会走这里，60 秒的请求
   * 不该被重发一遍。跑完一集的 re-probe 不靠时间，靠签名里的 `endedAt`。
   */
  const PROBE_FRESH_MS = 15000

  let refreshing = false
  /** 探的过程中又被要求探：这一轮回来再看要不要补一轮（去重会自己收敛） */
  let refreshPending = false
  let lastProbeSig = ''
  let lastProbeAt = 0

  /** `force` 只给用户显式点的「重新探测」用：跳过"刚探过"的判断 */
  async function refresh(force = false) {
    if (refreshing) {
      refreshPending = true
      return
    }
    const sig = probeSignature()
    if (!force && sig === lastProbeSig && Date.now() - lastProbeAt < PROBE_FRESH_MS) return
    refreshing = true
    try {
      // 用户显式点「重新探测」＝让后台重同步一次这份台账，不在浏览器里问节点
      if (force && outputs.scopeKey) {
        await outputs.reload()
        return
      }
      const resolved = await resolveTimeline()
      timelineSource.value = resolved.source
      planTimeline.value = resolved.timeline
      const rows = displayPlan.value
      await outputs.load(
        {
          episodeId: episodeId.value,
          baseUrl: baseUrl.value,
          // 多台 ComfyUI 一起交给后台：逐台检测变化，一台关机不影响别的台
          fallbacks: fallbackBases.value,
          nodeId: nodeId.value,
          workflowName: workflowName.value,
          timelineSource: resolved.source,
          timeline: resolved.timeline,
          fps: Number(project.settings.fps) || 24
        },
        rows
      )
      // 段数可能变了（拆/并/清空）：勾选要跟着收缩，别留下指向不存在槽位的 index。
      // 一采只收缩、不按链补（勾了哪段就是哪段）；二采仍要补齐 —— 刷新后
      // 不能留下半条链，那是二采唯一不能妥协的地方。
      picked.value = normalizeIndices(picked.value, segCount.value)
      pickedSecond.value = expandPicksFor('second', pickedSecond.value, linked.value, segCount.value)

      /*
       * 探测结果是"这一段出片了"最权威的信号，顺手记进段的台账。
       * 只认后台真同步过的结果（`probed`）：台账还没同步完时行是空的，
       * 不能拿"还没问到"去动段的台账。
       */
      if (outputs.probed && assembly.current && views.value.length === outputs.rows.length) {
        await assembly.sealProduced(assembly.current.id, views.value, outputs.rows)
      }
    } finally {
      refreshing = false
      lastProbeSig = sig
      lastProbeAt = Date.now()
    }
    // 探的过程中上下文可能又变了（换集、改绑定）：补一轮；同一份上下文的话
    // 上面那句去重会直接把这一轮挡掉，不会多打一次 ComfyUI
    if (refreshPending) {
      refreshPending = false
      await refresh()
    }
  }

  let loadedOnce = false

  /**
   * 检测变化（不是重新探测）。
   *
   * 后台同步完会 bump revision；这里每 4 秒只问一句「变了吗」，没变就是一个
   * 几十字节的回包，变了才把新行套进来。切段、点开预览、换页签都不发状态请求。
   * 只在交付页真的显示着的时候轮询 —— 它在工作台里是 v-show 常驻组件。
   */
  const PRODUCT_POLL_MS = 4000
  let pollTimer: ReturnType<typeof setInterval> | null = null

  function startPolling() {
    if (pollTimer) return
    pollTimer = setInterval(() => {
      void outputs.poll()
    }, PRODUCT_POLL_MS)
  }

  function stopPolling() {
    if (!pollTimer) return
    clearInterval(pollTimer)
    pollTimer = null
  }

  onScopeDispose(stopPolling)

  /** 后台同步进行中（首次登记、手动重探后排进队列） */
  const syncing = computed(() => outputs.syncing || outputs.loading)

  async function ensureLoaded() {
    if (loadedOnce) return
    loadedOnce = true
    let ok = false
    try {
      // 工作台只加载了 project/registry/beats/assembly；工作流、运行配置与缓存绑定要另外拉
      await Promise.all([workflow.load(), run.load(), cacheBind.load()])
      // 字段与配置齐了：产物区还在探测，但这一页已经能看了
      configReady.value = true
      // 不再去问 ComfyUI 的模型目录 / object_info：剧本台只连 h3svc，
      // 模板里已有的值照样能改，候选缺的由用户手填。
      await refresh()
      ok = true
    } finally {
      /*
       * 拉失败也要放行。
       *
       * "没探到缓存 / 后端没起" 本来就是这一页要正常显示的状态之一（页面上有
       * 「还没探测到缓存」那句话），而卡在 false 会让这一页永远打不开 ——
       * 用户对着一个转圈的屏幕，连"重试"都点不到。
       */
      configReady.value = true
      booted.value = true
      /*
       * 但"放行"不等于"成功"：失败时要把 loadedOnce 退回 false。
       *
       * 以前这里置真之后再没归零，于是后端晚起 / 网络抖一下的那一次失败，
       * 会让工作流、运行配置、缓存绑定永远停在空状态 —— 页面上那些下拉框
       * 一直空着，切走再回来也不会重试，只能整页刷新（等于重启整棵树）。
       */
      if (!ok) loadedOnce = false
    }
  }

  // 只在这一页真的显示着的时候登记 + 轮询变化（含 KeepAlive 失活）
  watch(
    liveActive,
    (on) => {
      if (on) {
        void ensureLoaded()
        startPolling()
      } else {
        stopPolling()
      }
    },
    { immediate: true }
  )

  // 换集就重新探（顺便给这一集补绑）
  watch(episodeId, () => {
    picked.value = []
    pickedSecond.value = []
    /*
     * 先把上一集的产物清掉再探。
     *
     * 探测本身是异步的（要先定 timeline 再问节点），这几百毫秒里界面上
     * 挂着的是**上一集**的一采/二采状态。不同集还可能连着不同的 ComfyUI，
     * 那就不只是旧数据，是另一台机器的数据 —— 用户手快一点就会照着它点
     * 「导出这段」，导出来的是别集的东西。
     */
    outputs.reset()
    // 还没进过交付页就不必探（进去时 ensureLoaded 会做）
    if (loadedOnce) void refresh()
  })

  /*
   * 节点参数表不再跟着地址去 ComfyUI 现取：原生链路里参数就在绑定模板上，
   * 这一页只负责把它写回模板。
   */

  // 绑定/解绑会换掉地址、目录与时间线：必须重探，否则页面还挂着上一个目录的段
  watch(
    () => binding.value?.boundAt ?? 0,
    () => {
      if (loadedOnce) void refresh()
    }
  )

  // 这一集的任务跑完之后，缓存就变了：自动重探一次，别让用户对着旧状态点"导出"
  watch(
    () => lastJob.value?.status,
    (now, before) => {
      if (now === 'done' && before !== 'done') void refresh()
    }
  )

  /*
   * 帧长变化后同步段的帧长。
   *
   * 交付页切「引用上段」→ 家族从 17k 换到 5+17k → 副帧重新分摊 → views.frames 变。
   * 段表 / 批量条里的帧数与秒数是从上一次探测的段计划里来的，不跟着重探就停在旧值。
   * 缓存槽按段位放，帧长不改变「第 i 段有没有片」，所以只刷计划字段、不重发探测。
   * 段数变了由 refresh 负责，syncPlan 自己会跳过长度不一致的情况。
   */
  watch(
    displayPlan,
    (p) => {
      if (loadedOnce) outputs.syncPlan(p)
    },
    { deep: true }
  )

  /* ------------------------------ 选段 ------------------------------ */

  /**
   * 每段是否「引用上段」。
   *
   * 引用上段的段，生成时要拿**上一段的末帧**当参考 ⇒ 它们在内容上连着一条链。
   * 但链**不是**勾选的最小单位：一采可以只勾一段（见 `togglePickFor`），
   * 只有二采才必须整条链一起走。
   *
   * 来源优先级：本地段（当前这一版交付）→ 缓存段表。本地段还在时它才是
   * "现在这版内容"的真相；本地段被清掉（只剩缓存可回放）时才看探测行。
   */
  const linked = computed<boolean[]>(() => {
    const rows = outputs.rows
    /*
     * 段表为空（还没探过 ComfyUI、或三个状态端点都没结果）时不能跟着空：
     * 那不是"形状不一致"，只是还没探测到片子，本地段仍然是唯一的真相。
     * 跟着空会让"引用上段"的箭头整排消失，而「③ 组合与缝合」上明明写着"是"。
     */
    if (views.value.length > 0 && (rows.length === 0 || views.value.length === rows.length)) {
      return views.value.map((v, i) => i > 0 && !!v.refPrev)
    }
    return rows.map((r, i) => i > 0 && !!r.refPrev)
  })

  /** 全部链（连续区间），给界面标"这一段属于哪条链" */
  const chains = computed(() => segmentChains(linked.value))

  /** 这一集有没有"引用上段"的链（没有就不必在界面上解释联动） */
  const hasChains = computed(() => chains.value.some((c) => c.length > 1))

  /** 第 i 段所在的整条链 */
  function chainOf(index: number): number[] {
    return chainOfIndex(linked.value, index)
  }

  /** 第 i 段所在链的标签；单段返回空串（不是链，不必显示） */
  function chainTag(index: number): string {
    const c = chainOf(index)
    return c.length > 1 ? chainLabel(c) : ''
  }

  /** 勾选的段索引。空 = 没选（不做事），不是"全选" */
  const picked = ref<number[]>([])

  /**
   * 二采自己那份勾选。
   *
   * 一采那份还兼着「这次跑哪几段」（批量进流水线）和左侧段列表的勾选框 ——
   * 如果导出二采时改的是同一份，用户回头一点"开始生成"就会少跑几段，
   * 而且从界面上完全看不出是什么时候被改的。所以两个来源各记一份。
   */
  const pickedSecond = ref<number[]>([])

  function pickedOf(source: ExportSource): number[] {
    return source === 'second' ? pickedSecond.value : picked.value
  }

  function setPicked(source: ExportSource, next: number[]): void {
    if (source === 'second') pickedSecond.value = next
    else picked.value = next
  }

  /**
   * 可选段的上界。
   *
   * 不能只看 `outputs.rows`：那是**ComfyUI 缓存探测**的结果，ComfyUI 没开、
   * 或这一集还没跑过，rows 就是空的。可交付的段来自本地组合（views），
   * 这时候"选中"仍然必须成立——以前按 rows 判长度，导致左侧勾选框点了没反应、
   * 「全选」也勾不上，看起来像界面坏了。
   */
  const segCount = computed(() => Math.max(outputs.rows.length, views.value.length))

  function isPicked(index: number): boolean {
    return picked.value.includes(index)
  }

  function isPickedFor(source: ExportSource, index: number): boolean {
    return pickedOf(source).includes(index)
  }

  /**
   * 这一段在当前来源下**能不能勾**。
   *
   * 一采：能。段表就是我们自己提交的那份，本地就有，没什么前提。
   * 二采：看一采 latent —— 二采是拿一采那份 latent 再采一遍，latent 不在就
   *       跑不起来（见 `domain/productDisplay.secondSelectable`）。已经出过二采
   *       缓存的段例外：导出是读磁盘，不需要 latent。
   *
   * 没探测到行（ComfyUI 没开 / 还没探过）时不拦：那时前端只有本地段表，
   * 一刀切禁掉会让整页二采都点不动，用户连"试试"都做不到。
   */
  function pickableFor(source: ExportSource, index: number): boolean {
    if (source !== 'second') return true
    const r = outputs.rows.find((x) => x.index === index)
    if (!r) return true
    return secondSelectable(r)
  }

  /** 二采下可勾的段数（几段有一采 latent 或已经有二采缓存） */
  const secondPickableCount = computed(
    () => Array.from({ length: segCount.value }, (_, i) => i).filter((i) => pickableFor('second', i)).length
  )

  /**
   * 把不可勾的段从当前勾选里摘掉。
   *
   * 用在**二采检测回来之后**：检测之前不知道哪段有 latent，勾选里可能留着
   * 上次会话选的段；检测完发现某段根本没一采 latent，还留着它只会让
   * "导出 N 段"变成一句空话。
   */
  function prunePickable(source: ExportSource): number[] {
    const before = pickedOf(source)
    const kept = before.filter((i) => pickableFor(source, i))
    if (kept.length !== before.length) setPicked(source, kept)
    return kept
  }

  /**
   * 勾一段。
   *
   * **一采（first）不按链**：勾哪段就是哪段。局部重跑是日常操作 —— 改一句台词
   * 只想重出这一段，若强制整条链，一勾就是七段一起跑（几十分钟），
   * 用户要的"只跑这一段"根本做不到。节点侧 `runSelection` 支持任意子集，
   * 上游没一起跑时，下游段会沿用上一次留在缓存里的那张末帧。
   *
   * **二采（second）按链**：二采是拿一采 latent 放大重采样，半条链进来时
   * 前后段接不上，拼片会断。这条约束只对二采成立。
   */
  function togglePickFor(source: ExportSource, index: number): boolean {
    if (index < 0 || index >= segCount.value) return false
    /*
     * 这一段自己不可勾（二采没有一采 latent）时直接拦住：
     * 勾一条缺了中间段的链，导出来还是缺段，不如当场拦住并让调用方说原因。
     */
    if (!pickableFor(source, index)) return false
    const chain = pickSpanFor(source, linked.value, index)
    if (!chain.length) return false
    const on = chain.every((i) => isPickedFor(source, i))
    if (on) {
      setPicked(
        source,
        pickedOf(source).filter((i) => !chain.includes(i))
      )
      return true
    }
    const next = new Set(pickedOf(source))
    for (const i of chain) if (i < segCount.value && pickableFor(source, i)) next.add(i)
    setPicked(
      source,
      [...next].sort((a, b) => a - b)
    )
    return true
  }

  function togglePick(index: number) {
    togglePickFor('first', index)
  }

  /*
   * 导出弹窗里的勾选：**不按链**。
   *
   * 二采"必须整条链"这条约束是给**跑**用的（采样要拿上一段的 x0 接缝）；
   * 导出只是把磁盘上早已成片的文件复制出去，不采样、不碰上游末帧 ——
   * 半条链导出不会"拼片断"，只会少两段。
   *
   * 反过来按链展开的代价却是实打实的：整集只有一条链时，点一下就在
   * "0 段"和"全部"之间跳，用户根本没法只导 seg02 + seg03。
   */
  function toggleExportPickFor(source: ExportSource, index: number): boolean {
    if (index < 0 || index >= segCount.value) return false
    if (!pickableFor(source, index)) return false
    const before = pickedOf(source)
    const next = before.includes(index)
      ? before.filter((i) => i !== index)
      : [...before, index].sort((a, b) => a - b)
    setPicked(source, next)
    return true
  }

  const allPicked = computed(
    () => segCount.value > 0 && picked.value.length >= segCount.value
  )

  function pickAllFor(source: ExportSource) {
    // 二采的「全选」只选得动可勾的段：没有一采 latent 的段选了也是白勾
    setPicked(
      source,
      Array.from({ length: segCount.value }, (_, i) => i).filter((i) => pickableFor(source, i))
    )
  }

  function pickAll() {
    pickAllFor('first')
  }

  function clearPickFor(source: ExportSource) {
    setPicked(source, [])
  }

  /**
   * 按段号区间勾选：从第 `from` 段到第 `to` 段（都是 1 起，和界面上的 seg01 对得上）。
   *
   * 一段一段点太慢：一整集几百段，想挑连续 40 段试跑或导出就是点 40 下；
   * 而「从第 12 段选到第 40 段」本来一句话就能说清。
   *
   * 两个数字写反了也认（自动交换），越界自动夹到 1..段数；只勾当前来源
   * 可勾的段（二采没有一采 latent 的段仍旧勾不上）。结果是**替换**当前
   * 勾选而不是追加 —— 和旁边的「全选 / 清空」一个语义，免得勾着勾着不知道
   * 到底是哪几段。返回实际勾上的索引。
   */
  function pickRangeFor(source: ExportSource, from: number, to: number): number[] {
    const next = segmentRangeIndices(from, to, segCount.value).filter((i) => pickableFor(source, i))
    setPicked(source, next)
    return next
  }

  function clearPick() {
    clearPickFor('first')
  }

  const pickedRows = computed(() => outputs.rows.filter((r) => picked.value.includes(r.index)))
  const pickedFrames = computed(() => pickedRows.value.reduce((s, r) => s + r.frames, 0))
  const pickedSeconds = computed(() => pickedRows.value.reduce((s, r) => s + r.seconds, 0))
  const pickedLabels = computed(() => pickedRows.value.map((r) => r.label).join('、'))
  /** 勾选覆盖了几条引用链（"这 3 段其实是 1 条链"） */
  const pickedChains = computed(() => pickedChainCount(linked.value, picked.value))
  const pickSummary = computed(() => {
    const base = selectionSummary(outputs.rows.length, picked.value)
    if (!picked.value.length || picked.value.length >= outputs.rows.length) return base
    return pickedChains.value > 1 ? `${base} · ${pickedChains.value} 条链` : base
  })

  /* ------------------------------ 远程缓存绑定 ------------------------------ */

  /** 当前绑定的一句话摘要（页头 chip） */
  const bindingText = computed(() => bindingSummary(binding.value))
  /** 这条绑定怎么来的（弹窗里说明"不用你绑"） */
  const bindingOrigin = computed(() => bindingOriginText(binding.value))
  /** 绑定拿到了时间线才谈得上预览 */
  const bindingReady = computed(() => bindingUsable(binding.value))

  /** 扫描：把对面 history 里跑过的缓存目录列出来 */
  async function scanCaches(base: string) {
    return cacheBind.scan(normalizeBaseUrl(base || baseUrl.value))
  }

  /** 把某个远程目录改绑到**当前这一集**（只在自动绑定指错时才需要） */
  function bindCache(candidate: RemoteCacheCandidate, base: string) {
    if (!episodeId.value) {
      message.warning('先选中一集再绑定缓存')
      return null
    }
    const b = cacheBind.bind(candidate, episodeId.value, normalizeBaseUrl(base || baseUrl.value))
    message.success(
      `已改绑到「${b.workflowName || '默认目录'}」（${b.segmentTotal} 段），之后改名也不会换目录`
    )
    return b
  }

  function unbindCache() {
    if (!episodeId.value) return
    cacheBind.unbind(episodeId.value)
    message.success('已解除跟随：下次生成时会按那一跑重新自动绑定')
  }

  /* --------------------------- 统一参数 + 批量进流水线 --------------------------- */

  /**
   * 跑段 = 一次普通提交，时间线里带上「选择运行」的勾选。
   *
   * 勾几段就一次提交几段：它们进的是**同一条流水线**，节点按顺序逐段生成、
   * 未勾选的段缓存原样保留。不是"每段单独点一次"。
   *
   * 提交语义与运行台完全一样 —— 同一个 buildDirectorPack / 同一个 RunConfig /
   * 同一条 run.submit 路径，选择只是多带一个 `onlySegments`。
   */
  const showRun = ref(false)
  const submitting = ref(false)

  /**
   * 统一运行参数 = 全局模板 + 这一集草稿叠加后的那一套。
   *
   * 改了就落在这一集的草稿里，点「保存模板」才写回全局；于是"重跑这一段"、
   * "批量跑 4 段"、"整片重出"用的必然是同一套数值 —— 否则同一集里各段参数
   * 飘来飘去，拼成整片时根本对不上。
   */
  const pipe = computed<PipelineParams>(() => pipelineParamsFromConfig(cfg.value))
  const pipeSummary = computed(() => pipelineSummary(pipe.value))
  const pipeReady = computed(() => !!cfg.value)

  /**
   * 真正提交上去的段。
   *
   * 一采：就是勾选本身 —— 勾哪段跑哪段，勾一段跑一段。
   * 二采：按「引用上段」补齐整条链。二采是拿一采 latent 放大重采样，
   *       半条链进来时前后段接不上，拼片会断。
   *
   * 补齐只发生在**提交这一步**，勾选框本身不动 —— 用户"我想跑这段"的意图
   * 原样留着，改为在下单前显式告诉他"二采会连带跑成 N 段"，而不是悄悄改勾选。
   */
  const submitPicks = computed(() => {
    const stage = pipe.value.secondStage
    const source: ExportSource = stage === 'off' ? 'first' : 'second'
    return expandPicksFor(source, picked.value, linked.value, segCount.value)
  })

  /**
   * 弹窗里「真正要跑」的那几段 = `submitPicks`（二采按「引用上段」补齐之后）。
   *
   * 弹窗以前显示的是 `picked`：二采只勾 1 段时写着「开始生成 1 段」，
   * 实际提交的却是补齐后的 7 段 —— 耗时、显存、以及"会重跑别的段"这件事
   * 全被藏起来了。这里按实际提交的段算标签/帧数/秒数。
   */
  const submitRows = computed(() => {
    const fps = Number(project.settings.fps) || 24
    const out: Array<{ index: number; label: string; frames: number; seconds: number }> = []
    for (const i of submitPicks.value) {
      const row = outputs.rows.find((r) => r.index === i)
      if (row) {
        out.push({ index: i, label: row.label, frames: row.frames, seconds: row.seconds })
        continue
      }
      const v = views.value[i]
      if (!v) continue
      const frames = v.frames || 0
      out.push({
        index: i,
        label: `seg${String(i + 1).padStart(2, '0')}`,
        frames,
        seconds: frames / fps
      })
    }
    return out
  })
  const submitLabels = computed(() => submitRows.value.map((r) => r.label).join('、'))
  const submitFrames = computed(() => submitRows.value.reduce((s, r) => s + r.frames, 0))
  const submitSeconds = computed(() => submitRows.value.reduce((s, r) => s + r.seconds, 0))
  const submitSummary = computed(() =>
    selectionSummary(Math.max(outputs.rows.length, views.value.length), submitPicks.value)
  )

  /** 面板上任何一处改动都落到这一集的有效运行参数 */
  function setPipe(patch: Partial<PipelineParams>) {
    if (!cfg.value) {
      message.warning('还没有模板：先在模板库导入或新建一份')
      return
    }
    const mapped = pipelineParamsPatch(patch)
    if (!Object.keys(mapped).length) return
    eff.patchConfig(mapped)
  }

  /**
   * 选卡：**可勾的卡**（0..可见数-1）。
   *
   * 以前是个下拉，候选是 `allCardSubsets()` 枚举出来的 15 种组合 —— 选项越多
   * 越难找，"就要 0 和 2 两张"得在一堆 `0,1,2` / `0,1,3` 里翻。改成打勾之后
   * 候选就是卡本身，勾几张就是几张。
   *
   * 可见数拿不到（ComfyUI 没连上 / 还没探）时，按当前已选的最高位兜底，至少
   * 让用户能看见自己选了什么，不至于一组空复选框。
   */
  /** 选卡的卡数只认这一集真正要提交的那台 h3svc（见 baseUrl 的优先级） */
  const cardLive = computed(() => run.liveOf(baseUrl.value))
  const cardCards = computed(() => cardLive.value.devices)
  const cardCount = computed(() => cardCards.value.length)
  const cardPicked = computed(() => parseCardList(pipe.value.cards))
  const cardsUnknown = computed(() => cardCount.value <= 0)
  /** 历史勾选里超出现有副本范围的号：单独列出，不混进勾选框 */
  const staleCards = computed(() =>
    cardCount.value > 0 ? cardPicked.value.filter((c) => c >= cardCount.value) : []
  )
  const unexposedCards = computed(() => {
    const exposed = new Set(cardCards.value.map((c) => c.index))
    return cardLive.value.physical.filter((p) => !exposed.has(p.index))
  })
  /** 重启参数给**全部物理卡** —— 只列没被用上的那几张会把手上的卡也弄丢 */
  const restartDevicesHint = computed(() => {
    if (!unexposedCards.value.length) return ''
    const all = cardLive.value.physical.length
      ? cardLive.value.physical.map((p) => p.index)
      : [...new Set(cardCards.value.map((c) => c.index))]
    all.sort((a, b) => a - b)
    return `--devices ${all.map((i) => `cuda:${i}`).join(',')}`
  })
  function toggleCardPipe(card: number) {
    setPipe({ cards: toggleCard(pipe.value.cards, card) })
  }
  function clearCards() {
    setPipe({ cards: CARD_OFF })
  }
  function clearStaleCards() {
    setPipe({ cards: formatCardList(cardPicked.value.filter((c) => c < cardCount.value)) })
  }

  /* -------------------- 画布：像素密度 ↔ 宽高 -------------------- */

  /** 当前画布的像素密度（百万像素，按实际宽高算，不是配置里那个"目标"） */
  const pipeMegapixels = computed(() => canvasMegapixels(pipe.value.width, pipe.value.height))
  const pipeRatio = computed(() => canvasRatio(pipe.value.width, pipe.value.height))

  /**
   * 改像素密度：保持当前比例，反解宽高（都是 32 的倍数）。
   *
   * 为什么改成"输密度"而不是选档位：档位只有 8 个，而"这一段我想用 0.12 MP 试跑"
   * 这种需求是连续的；而且宽高本来就得是 32 的倍数，档位表永远填不满。
   */
  function setPipeMegapixels(mp: number | null) {
    if (!mp || mp <= 0) return
    const { width, height } = canvasFromMegapixels(mp, pipeRatio.value)
    setPipe({ width, height })
  }

  /** 改比例：保持当前像素密度，重算宽高 */
  function setPipeRatio(ratio: number) {
    if (!ratio || ratio <= 0) return
    const { width, height } = canvasFromMegapixels(pipeMegapixels.value, ratio)
    setPipe({ width, height })
  }

  /* -------------------- 二采：一套跟一采并排的旋钮 -------------------- */

  const secondStageOptions = computed(() => SECOND_STAGE_OPTIONS)
  const secondStage = computed(() => secondStageOf(cfg.value))

  /** 二采最终尺寸（按放大节点的公式算，与节点逐字一致） */
  const secondSize = computed(() =>
    secondTargetSize(pipe.value.width, pipe.value.height, {
      mode: pipe.value.secondUpscaleMode,
      megapixels: pipe.value.secondMegapixels,
      p: pipe.value.secondPTier,
      scale: pipe.value.secondScale,
      width: pipe.value.secondWidth,
      height: pipe.value.secondHeight,
      align: pipe.value.secondAlign
    })
  )

  /**
   * 三个运行按钮：先把"跑哪一档"写进配置，再打开确认框。
   *
   * 为什么要分三个而不是一个开关：这三档在节点上是**三条不同的路径**
   * （直接出一采 / 一采 latent 接二采 / 只跑二采），代价差一倍以上，
   * 而"这次要点哪个"是按下按钮那一刻才决定的，不该藏在二级开关里。
   *
   * 档位一写进配置，`submitPicks` 就跟着变：点「仅一采」= 勾了哪段跑哪段，
   * 点后两档 = 按「引用上段」补齐整条链。勾选框本身不动，弹窗里会说补到几段。
   */
  function runStage(stage: SecondStage) {
    const c = cfg.value
    if (!c) {
      message.warning('这一集还没有可用的运行参数：先在「运行」里配好模板参数')
      return
    }
    setPipe({ secondStage: stage })
    void openRun()
  }

  /**
   * 枚举类旋钮的候选：模板上装了什么就是什么，**不再去问 ComfyUI 的
   * object_info**。常量表只是"模板里没写枚举"时的兜底。
   */
  /**
   * 枚举类旋钮的候选：优先用**这一集那台 h3svc 报的集合**，服务没到货才用
   * 本地常量兜底 —— 不同服务版本支持的采样器 / 调度器可能不一样。
   */
  function serviceOrLocal(fallback: readonly string[], fromService: string[]): string[] {
    return fromService.length ? fromService : [...fallback]
  }

  /**
   * 二采采样器：第一个固定是「跟随一采」（空串 = 不写，交给节点自己决定）。
   *
   * 节点侧是新加的 `second_sampler` widget：未接 `second_sigmas` 时"跟随一采"
   * 实际跟的是海螺二采默认的 euler，接了就是与一采同一个。
   */
  const samplerOptions = computed(() =>
    serviceOrLocal(SAMPLERS, service.samplersOf(baseUrl.value))
  )
  const schedulerOptions = computed(() =>
    serviceOrLocal(SCHEDULERS, service.schedulersOf(baseUrl.value))
  )
  const secondSamplerOptions = computed(() => [
    { label: SECOND_SAMPLER_FOLLOW, value: '' },
    ...samplerOptions.value
      .filter((v) => v && v !== SECOND_SAMPLER_FOLLOW)
      .map((v) => ({ label: v, value: v }))
  ])

  /* -------------------- 模型配置：一采 / 二采两个配置 -------------------- */

  /**
   * 两条支路的参数键由导演节点的连线反查（见 `modelBranchesOf`）。
   *
   * 为什么不按 `MiniMaxH3FP16LoaderStar7#0/1/2` 写死：导出图里节点顺序和
   * 主/B/C 对不上（实测主=1、C=18、B=22），硬编码会把"模型 B"改到模型 C 上。
   */
  const modelBranches = computed<ModelBranch[]>(() =>
    template.value?.api ? modelBranchesOf(template.value.api) : []
  )

  function templateValue(key: string | null, param: string): string {
    const tpl = template.value
    if (!tpl || !key) return ''
    const v = tpl.values[`${key}.${param}`]
    return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''
  }

  /** 两个模型配置挂在导演节点的这两条模型口上：model = 一采，model_b = 二采 */
  const PASS_MODEL_PORTS = ['model', 'model_b'] as const
  const PASS_MODEL_LABELS: Record<string, string> = {
    model: '一采模型配置',
    model_b: '二采模型配置'
  }

  /**
   * 面板的三行：模型文件 / LoRA / Star7 加速。
   *
   * 模板接了模型口时（`present` 真）改的是**全局当前模板**的值，`submit`
   * 用的就是它的 `values`，改完立即生效。`present` 为假说明这一路图上没接，
   * 控件禁用 —— 否则会被 `applyTemplateToApi` 记成 skipped，看着改了实际没跑。
   * 二采那一路没接线时，提交会用一采的配置（跟随）。
   *
   * 模板**没有**模型口（还没导入 API 基线）时退回 `nativeModelRows`：两行都
   * 直接读写运行配置的 `extras`（model / second_model 等），候选仍来自服务，
   * 不再依赖 ComfyUI 工作流。
   */
  const modelRows = computed<ModelConfigRow[]>(() => {
    const rows = modelBranches.value
      .filter((b) => (PASS_MODEL_PORTS as readonly string[]).includes(b.port))
      .map<ModelConfigRow>((b) => {
        const lora = templateValue(b.loraKey, 'lora_name')
        return {
          ...b,
          label: PASS_MODEL_LABELS[b.port] ?? b.label,
          // 模型文件下拉直接列服务上的 unet 文件名；服务按文件名自己找 checkpoint，不分种类
          unet: templateValue(b.loaderKey, 'unet_name'),
          lora,
          // 接了 LoRA 节点却没选文件名 = 不加 LoRA（ComfyUI 空名就是不合并）
          loraExplicitEmpty: !!b.loraKey && !lora,
          accel: templateValue(b.chunkKey, 'attention_backend'),
          present: !!b.loaderKey,
          canUnet: !!b.loaderKey,
          canLora: !!b.loraKey,
          canAccel: !!b.chunkKey,
          native: false
        }
      })
    if (rows.length) return rows
    // 没有 ComfyUI 的模型口：直接在运行配置的 extras 上配，候选来自服务
    return nativeModelRows(cfg.value?.extras)
  })

  /** 二采那一路有没有接线；没接线 = 二采跟随一采 */
  const secondModelWired = computed(
    () => modelRows.value.find((r) => r.port === 'model_b')?.present === true
  )

  /**
   * 模型候选来自**这一集真正要提交的那台 h3svc**（`baseUrl`）：它装了哪些
   * checkpoint / LoRA、支持哪几种 Star7 加速由服务自报。服务没到货时退回本机扫描。
   */
  const unetCandidates = computed(() => {
    // 模型文件下拉 = **这台服务**上的 unet 文件名（每台装的可能不同，换服务就换表）。
    // 服务没连上才退回本机扫描（同样是文件名）。
    const fromService = service.modelFilesOf(baseUrl.value)
    return fromService.length ? fromService : local.candidatesFor('unet_name')
  })
  const loraCandidates = computed(() => {
    const fromService = service.lorasOf(baseUrl.value)
    return fromService.length ? fromService : local.candidatesFor('lora_name')
  })

  /** Star7 加速类型：只留 h3svc 支持的几个（旧模板 schema 里可能更宽） */
  const accelCandidates = computed(() => {
    const fromService = service.backendsOf(baseUrl.value)
    if (fromService.length) return fromService
    const fromSchema = schema
      .nodeOf('MiniMaxH3ActivationChunkStar7')
      ?.params.find((p) => p.key === 'attention_backend')?.options
    const trimmed = supportedAttentionBackends(fromSchema ?? [])
    return trimmed.length ? trimmed : STAR7_ATTENTION_BACKENDS
  })

  function setModelKnob(port: string, field: 'unet' | 'lora' | 'accel', value: string) {
    const row = modelRows.value.find((r) => r.port === port)
    // 合成行（无模板模型口）：直接写运行参数的 extras
    if (row?.native) {
      if (!cfg.value) return
      eff.patchConfig({ extras: patchNativeModelKnob(cfg.value.extras, port, field, value) })
      return
    }
    const tpl = template.value
    const key = field === 'unet' ? row?.loaderKey : field === 'lora' ? row?.loraKey : row?.chunkKey
    const param =
      field === 'unet' ? 'unet_name' : field === 'lora' ? 'lora_name' : 'attention_backend'
    if (!tpl || !key) return
    eff.setValue(key, param, value)
  }

  /** LoRA 下拉：永远带一项「不加 LoRA」，显式空靠哨兵值表达 */
  const NO_LORA_OPTION = { label: '不加 LoRA（显式空）', value: NO_LORA_VALUE }
  /** 候选上限（模型目录几千个文件时，下拉别一次重建整张表） */
  const CANDIDATE_LIMIT = 300

  function loraOptions(row: ModelConfigRow): { label: string; value: string }[] {
    const opts: { label: string; value: string }[] = [NO_LORA_OPTION]
    if (row.lora) opts.push({ label: row.lora, value: row.lora })
    for (const name of loraCandidates.value) {
      if (opts.length >= CANDIDATE_LIMIT + 1) break
      if (!opts.some((o) => o.value === name)) opts.push({ label: name, value: name })
    }
    return opts
  }

  /** 哨兵 → 空串：setModelKnob 的空值会落成 `loras: []` */
  function setLoraKnob(port: string, value: string) {
    setModelKnob(port, 'lora', value === NO_LORA_VALUE ? '' : value)
  }

  /* -------------------- 通用节点：不接在三条模型支路上的节点 -------------------- */

  /**
   * 交付页「通用节点」卡片的数据。
   *
   * 和工作流控制台的「通用」组同源：按导演节点 model / model_b / model_c 的连线
   * 把三条支路摘出去，剩下的（CLIP / VAE、采样、输出、预览…）才是通用节点。
   * 从**全局当前模板**的 api 自己解析，不能用 workflow.nodes —— 那个 computed
   * 跟的是控制台里当前选中的 active 模板；这里直接取同一份 active，口径一致。
   */
  const sharedNodes = computed<NodeSpec[]>(() => {
    const tpl = template.value
    if (!tpl?.api) return []
    const list = parseApiWorkflow(tpl.api)
      .filter((n) => n.panel !== 'upscale')
      .map((n) => ({ ...n, params: refineParamsWithSchema(n.params, schema.nodeOf(n.type)) }))
    const layout = groupNodesByBranch(tpl.api, list)
    // 认不出模型支路（没导演节点 / 三个口都没接）时没得可摘，全都算通用
    return layout ? layout.shared : list
  })

  /** 卡片弹窗里改一个参数：写回这一集的有效模板 */
  function setNodeParam(nodeKey: string, param: string, value: ParamValue) {
    if (template.value) eff.setValue(nodeKey, param, value)
  }

  /** 恢复默认：整节点回到 spec 默认值 */
  function resetNodeParams(nodeKey: string) {
    if (template.value) eff.resetNode(nodeKey)
  }

  /**
   * 重新读一次 h3svc（顺带把"可见卡"填满勾选框）。
   *
   * 可见卡数以 h3svc 自己报的副本数为准（读不到就退回本机物理卡）。不探一次，
   * 勾选框就是空的 —— 而这正是用户在交付页想干的第一件事，没道理让他先去
   * 「运行」页点一下「重新读取」。
   */
  const cardsReading = ref(false)
  async function refreshCards() {
    /*
     * 探「这一集真正会提交到的那台」，不是运行配置里那台。
     * 两者可以不同：这集绑在局域网机器上出过片，运行配置却还指着本机 ——
     * 拿配置的地址去读卡，读出来的是别的机器的卡数，再照着它勾选就会
     * 提交一个对不上 `--cuda-device` 的卡号。
     */
    const url = baseUrl.value || cfg.value?.baseUrl
    if (!url) {
      message.warning('还没配 h3svc 地址（到「运行」页填一台）')
      return false
    }
    cardsReading.value = true
    try {
      const ok = await run.probe(url)
      const live = run.liveOf(url)
      if (!ok) {
        message.warning(`没连上 h3svc：${run.onlineDetail || '无响应'}，可以手填卡号`)
      } else if (live.devices.length) {
        const names = live.devices.map((d) => `卡${d.index} ${d.name}`).join('、')
        message.success(`h3svc 暴露 ${live.devices.length} 张：${names}`)
        if (restartDevicesHint.value) {
          message.warning(
            `这台机器还有 ${unexposedCards.value.length} 张卡没被服务用上，重启 h3svc 时加 ${restartDevicesHint.value}`
          )
        }
      } else {
        message.warning('连上了，但 h3svc 没报副本：手填卡号即可')
      }
      return ok
    } finally {
      cardsReading.value = false
    }
  }

  /**
   * 可见卡：进交付页且这一页真的显示着时探一次。
   *
   * 只探卡，不再取导演节点规格（那是 ComfyUI 的 object_info，剧本台不走）。
   * 交付页是 v-show 常驻的，别的阶段没必要去敲 h3svc。
   *
   * 闸门记的是"探过哪个地址"而不是布尔：换了机器就该重探。探失败也算探过，
   * 否则 h3svc 后启动的话这里会一直等着 —— 那种情况点「重新读取」。
   */
  let cardsProbedUrl = ''
  watch(
    [baseUrl, () => liveActive.value] as const,
    ([url, on]) => {
      if (!url) return
      // 模型候选也跟着这台走：换了机器就换一张候选表
      void service.ensure(url)
      if (on && url !== cardsProbedUrl) {
        cardsProbedUrl = url
        void refreshCards()
      }
    },
    { immediate: true }
  )

  /**
   * 这次提交会打到哪台机器、哪个缓存目录。
   *
   * 绑定优先：绑定就是"这一集生成时落在哪"，所以「批量进流水线」也必须写回同一个
   * 目录 —— 否则会跑到运行配置里那台默认机器上，缓存分家，回来又说找不到产物。
   */
  const submitTarget = computed(() => {
    const b = binding.value
    if (b) {
      return { baseUrl: b.baseUrl, dir: b.workflowName || '默认目录', fromBinding: true }
    }
    if (runRoute.value === 'replay') {
      return {
        baseUrl: lastJob.value?.baseUrl ?? '',
        dir: workflowName.value || '默认目录',
        fromBinding: false
      }
    }
    return {
      baseUrl: cfg.value?.baseUrl ?? '',
      dir: workflowName.value || '默认目录',
      fromBinding: false
    }
  })

  /**
   * 这一跑真正交给后端的配置：地址按绑定走，模型旋钮按模板走。
   *
   * 地址：绑定存在时只改地址，**目录名交给 `run.submit` 统一钉死** ——
   * 两边各算一遍迟早会算出两个名字（一个 slug 过、一个没 slug），
   * 那就成了"绑的是 A 目录、写进了 B"。
   *
   * 旋钮：模板上的模型配置折成两套（一采 / 二采），分别落到请求体的
   * `model|loras|attention_backend` 与 `second.model|second.loras|second.attention_backend`。
   * 交付页改的是模板上的节点值，不在这儿翻一次，界面显示的和实际跑的就不是同一套权重。
   */
  function configForSubmit(rc: RunConfig): RunConfig {
    const b = binding.value
    const tpl = template.value
    const knobs = modelExtrasOf(passModelKnobsOf(tpl?.api, tpl?.values ?? {}))
    const extras = { ...(rc.extras ?? {}), ...knobs }
    const merged = Object.keys(extras).length ? { ...rc, extras } : rc
    return b?.baseUrl ? { ...merged, baseUrl: b.baseUrl } : merged
  }

  /**
   * 这一集能不能"按当前段重建导演包"。
   *
   * 不能的情况很常见：段被清空/重排过，本地只剩缓存。这时**绝不能**拿空的
   * local segments 去编包 —— 那会提交一个"0 段"的任务，跑出来是个莫名其妙的
   * 单段视频，还会把缓存覆盖掉。改成沿用上次提交的 prompt 原文重跑。
   */
  const rebuildable = computed(
    () => views.value.length > 0 && views.value.length === outputs.rows.length
  )

  /** rebuild = 按当前段重建；replay = 沿用上次提交的配方 */
  const runRoute = computed<'rebuild' | 'replay' | 'none'>(() =>
    rebuildable.value ? 'rebuild' : lastJob.value ? 'replay' : 'none'
  )

  /**
   * 单段入口落勾选（段详情「重跑这段」、产物区的重跑键）。
   *
   * 只勾这几段，**不扩链**：一采重跑单段是常规操作，扩链等于把"重跑这一段"
   * 悄悄变成"整集重跑"。引用了上段却没带上游时给一句提示 —— 它用的是上一次
   * 留在缓存里的末帧，这是预期行为，不是跑错了。
   * 二采按链的规则只在 `togglePickFor('second')` / 导出弹窗里，不在这里。
   */
  function pickForRun(indices: number[]): void {
    const wanted = [...new Set(indices)]
      .filter((i) => Number.isInteger(i) && i >= 0 && i < segCount.value)
      .sort((a, b) => a - b)
    if (!wanted.length) return
    picked.value = wanted
    const orphans = wanted.filter((i) => linked.value[i] && !wanted.includes(i - 1))
    if (orphans.length) {
      const names = orphans.map((i) => `seg${String(i + 1).padStart(2, '0')}`).join('、')
      message.info(`${names} 引用上段：上游这次不跑，会沿用上一次留下的末帧当参考`)
    }
  }

  /**
   * 打开"批量进流水线"的确认框。
   *
   * 注意这里**不重置任何参数** —— 参数是常驻的统一那套，弹窗只是确认
   * "哪几段、打哪儿、现在什么参数"。以前每次 openRun 都把草稿刷成配置值，
   * 于是用户在面板上改完、一开弹窗又被打回去，看起来就像"参数不生效"。
   */
  async function openRun(indices?: number[]) {
    if (indices?.length) pickForRun(indices)
    if (!picked.value.length) {
      message.warning('先勾选要跑的段')
      return
    }
    showRun.value = true
  }

  async function doRun() {
    if (!episodeId.value) return
    const rc = cfg.value
    if (!rc) {
      message.warning('还没有模板：先在模板库导入或新建一份')
      return
    }
    submitting.value = true
    try {
      let job
      if (rebuildable.value) {
        job = await submitWithLocalSegments(configForSubmit(rc))
      } else if (lastJob.value) {
        // 本地段不在了：沿用那次提交的模型/参考图/时间线，参数仍用统一那套
        job = await run.resubmit(lastJob.value, {
          onlySegments: submitPicks.value,
          secondOnly: pipe.value.secondStage === 'pair',
          inputs: pipelinePromptInputs(pipe.value),
          // 二采分辨率在放大节点、sigmas 在 ManualSigmas —— 都不在导演节点上，
          // 只能把整份配置交给 resubmit，让它按图去改
          secondPass: configForSubmit(rc)
        })
      } else {
        throw new Error(
          '这一集既没有本地段、也没有可对的历史提交 —— 先在「③ 组合与缝合」生成方案再跑一次'
        )
      }
      showRun.value = false
      const ran = submitPicks.value.length
      const extra = ran > picked.value.length ? `，二采按链补到 ${ran} 段` : ''
      message.success(
        `已加入流水线：${pickSummary.value}${extra}（同一套参数）· ${job.promptId.slice(0, 8)}…`
      )
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err), { duration: 9000 })
    } finally {
      submitting.value = false
    }
  }

  /** 正常路径：按当前段现编导演包再提交（会带上最新的内容改动） */
  async function submitWithLocalSegments(rc: RunConfig) {
    const tpl = template.value
    if (!tpl) {
      throw new Error('还没选工作流模板：在运行台顶部选一份（只用来给这一跑起名）')
    }
    // 参考图本体不在内存里的话，pack 会静默丢掉每一张图（对面退化成 t2v），
    // 所以提交前必须补齐 —— 与运行台同一条规矩。
    await registry.hydrateAssetBlobs()
    const input = {
      projectName: project.current?.name ?? '',
      settings: project.settings,
      segments: views.value.map((v) =>
        packSegmentOf(v, project.fieldSchema, registry.entityById, registry.assets, project.settings)
      ),
      assets: registry.assets,
      width: canvas.value.width,
      height: canvas.value.height
    }
    // 素材本体必须随包落到 h3svc：时间线里只有文件名，对面磁盘上没有就找不到
    const built = await buildDirectorPackZip(input)
    return run.submit({
      episodeId: episodeId.value,
      episodeName: project.current?.name ?? '',
      templateName: tpl.name,
      timeline: built.timeline,
      packBlob: built.blob,
      /*
       * 地址交给这一页自己解析（绑定 > 上次任务 > 配置）。所以这里把配置副本的
       * serverId 摘掉：留着它，store 会按服务清单把地址再改一遍，实际打到的
       * 机器就和「提交目标」那行显示的不是同一台了。
       */
      config: { ...rc, baseUrl: baseUrl.value || rc.baseUrl, serverId: undefined },
      onlySegments: submitPicks.value
    })
  }

  /* ------------------------------ 分段导出 ------------------------------ */

  const showExport = ref(false)
  const exportMode = ref<ExportMode>('piecewise')
  const exportSource = ref<ExportSource>('first')

  /** 当前来源下真正要导出的那几段（一采/二采各一份，互不影响） */
  const exportPicked = computed(() => pickedOf(exportSource.value))
  /*
   * 帧数/秒数优先取探测行；没有探测结果（ComfyUI 没开、还没探过）时退回本地段。
   * 不能只认 rows —— 那样"选中 4 段 · 0f · 0.0s"会在弹窗里挂一路。
   */
  const exportPickedFrames = computed(() =>
    exportPicked.value.reduce(
      (s, i) => s + (outputs.rows.find((r) => r.index === i)?.frames ?? views.value[i]?.frames ?? 0),
      0
    )
  )
  const exportPickedSeconds = computed(() => {
    const fps = Number(project.settings.fps) || 24
    return exportPicked.value.reduce((s, i) => {
      const row = outputs.rows.find((r) => r.index === i)
      if (row) return s + row.seconds
      const f = views.value[i]?.frames ?? 0
      return s + (f > 0 ? f / fps : 0)
    }, 0)
  })
  const exportPickSummary = computed(() =>
    /*
     * 空勾选不能显示「全部 N 段」。
     *
     * `selectionSummary` 的语义是"没勾 = 全跑"，那在**运行**里成立（不勾就是
     * 全跑一遍）；但导出弹窗里的复选框是字面意义上的列表，一个都没勾却写着
     * 「全部 6 段」，用户点下去只会被拦住说"先勾选要导出的段" —— 两句话互相打脸。
     */
    exportPicked.value.length
      ? selectionSummary(Math.max(outputs.rows.length, views.value.length), exportPicked.value)
      : '一段都没勾'
  )
  const exportPickedChains = computed(() =>
    pickedChainCount(linked.value, exportPicked.value)
  )

  /** 二采：检测状态与入口（一步透传，页面别直接摸 store） */
  const secondProbing = computed(() => outputs.secondProbing)
  const secondProbedAt = computed(() => outputs.secondProbedAt)
  const secondError = computed(() => outputs.secondError)
  async function probeSecond(): Promise<number> {
    const n = await outputs.probeSecond()
    if (n < 0) message.warning(outputs.secondError || '二采状态没取到')
    return n
  }

  /**
   * 只勾"所选来源下真的有片"的段。
   * 导出弹窗里的「只选有成片的」用：比全选再逐段看状态省事。
   * 导出不按链（见 `toggleExportPickFor`）：有片的就是要导的，不再往两边补。
   */
  function pickWithClips(source: ExportSource = exportSource.value): number[] {
    const has = (i: number) => {
      const row = outputs.rows.find((r) => r.index === i)
      if (!row) return false
      return source === 'second' ? row.second.hasClip : row.first.hasClip
    }
    const wanted = Array.from({ length: segCount.value }, (_, i) => i).filter(has)
    const next = wanted.filter((i) => pickableFor(source, i) && i < segCount.value)
    setPicked(source, next)
    return next
  }

  /** 打开前把上一次的导出结果清掉：别让上一批文件混在这次的选择下面 */
  function resetExportResult() {
    outputs.exportResult = null
    outputs.exportError = ''
  }

  /**
   * 打开导出弹窗。
   *
   * `pick` 决定"没勾选时怎么办"：
   * - `all`  → 全选（顶部「导出」按钮：用户只是要导出，没表达"哪几段"）
   * - `keep` → 保持现有勾选，空了才全选（从左侧或段详情进来的，尊重用户的选择）
   * - `none` → 不补（严格的"必须先选"入口）
   */
  function openExport(indices?: number[], pick: 'all' | 'keep' | 'none' = 'keep') {
    const src = exportSource.value
    if (indices?.length) {
      const wanted = [...indices].sort((a, b) => a - b)
      // 二采按链补齐，一采只落这几段（和勾选框同一套规则）
      const filled = expandPicksFor(src, wanted, linked.value, segCount.value)
      setPicked(
        src,
        filled.filter((i) => pickableFor(src, i))
      )
    } else if (pick === 'all' && src !== 'second') {
      /*
       * 顶部「导出」= 无条件全选。
       *
       * 以前这里只在「当前一个都没勾」时才补全选，于是用户勾了 2 段、
       * 再去点顶部那颗导出，导出来的还是那 2 段 —— 和按钮旁边写的
       * 「导出全部」不是一回事。
       */
      pickAllFor(src)
    }
    if (!pickedOf(src).length) {
      if (pick === 'none') {
        message.warning('先勾选要导出的段')
        return
      }
      /*
       * 二采不在这里"全选"：哪几段真有二采成片，得等检测回来才知道。
       * 先按全选填上，检测完就分不清"用户选的"和"我们猜的"了 ——
       * 交给页面在检测完成后按结果勾（见 ensureSecondPicked）。
       */
      if (src !== 'second' && pick !== 'all') pickAllFor(src)
    }
    resetExportResult()
    showExport.value = true
  }

  /** 选中的来源下已经有几段成片 —— 提示"导出来是空的"要在点之前说 */
  const sourceClipCount = computed(() =>
    exportSource.value === 'second' ? outputs.secondCount : outputs.firstCount
  )

  async function doExport() {
    const indices = exportPicked.value
    if (!indices.length) {
      message.warning('先勾选要导出的段')
      return
    }
    try {
      const res = await outputs.exportSegments(indices, exportMode.value, exportSource.value)
      if (res.files.length) {
        message.success(`已导出 ${res.files.length} 个文件到 ${res.exportDir || '输出目录'}`)
      } else {
        message.warning('一段都没导出来：这些段在所选来源下没有可导出的缓存')
      }
      if (res.skipped.length) {
        message.warning(`${res.skipped.length} 段被跳过（见导出结果）`, { duration: 8000 })
      }
      // 导出即留档：分段与整片都在剧本台留一份
      if (res.files.length) await keepClips(res.files)
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err), { duration: 9000 })
    }
  }

  /* ------------------------------ 成片留档 ------------------------------ */

  /** 导出文件覆盖的段 → 留档键（连段是 `seg01-seg04`，再导一次还是同一个键） */
  function exportClipKey(file: { segments: number[]; filename: string }): string {
    if (!file.segments.length) return clipKeyOf(file.filename)
    if (file.segments.length === 1) return segmentClipKey(file.segments[0])
    const head = segmentClipKey(file.segments[0])
    const tail = segmentClipKey(file.segments[file.segments.length - 1])
    return `${head}-${tail}`
  }

  /**
   * 把刚导出的分段 + 这一集的整片，在剧本台各留一份。
   *
   * 为什么放在导出之后自动做、而不是再给一个按钮：h3svc 的导出目录不归剧本台
   * 管 —— 清一次缓存、重装一次服务、或者只是改了段重跑，这些片就没了。用户点
   * "导出"的意思是"这些是成片了"，那就顺手把成片收进项目里；再要一次点击才能
   * 保住，等于把风险留给忘性。
   *
   * 失败不打断导出（文件在对面还在，用户能手动重来），但必须说出来：
   * 悄悄失败会让人以为剧本台里有这份片，其实是空的。
   */
  async function keepClips(files: Array<{
    segments: number[]
    filename: string
    jobId: string
    h3JobId: string
    base: string
  }>) {
    const pid = project.currentId
    if (!pid) return
    const sources: ClipSource[] = files.map((f) => ({
      key: exportClipKey(f),
      label: exportClipKey(f),
      kind: 'segment' as const,
      base: f.base || baseUrl.value,
      jobId: f.jobId,
      h3JobId: f.h3JobId,
      filename: f.filename,
      // 导出片在 h3svc 的 exports/ 下，和任务自身的段片段不是同一个目录
      origin: 'export' as const
    }))
    // 整片：最近一次**整集**运行合成的那份（h3svc 的整片没有 segments）。
    // 选择运行的合并片只含被勾中的第一段连续区间，当整片收会把真整片顶掉。
    const latest = newestWholeFilmJob(run.jobs, episodeId.value)
    const film = latest?.outputs.find((o) => o.kind === 'video' && !(o.segments?.length))
    if (latest && film) {
      sources.push({
        key: FULL_CLIP_KEY,
        label: '整片',
        kind: 'full',
        base: latest.baseUrl || baseUrl.value,
        jobId: latest.id,
        h3JobId: latest.promptId,
        filename: film.filename
      })
    }
    try {
      // 用户点了「导出」＝明确要这一版：强制重留，不拦在幂等上
      const saved = await clips.archive(pid, sources, true)
      const bad = clips.lastFailed.length
      if (saved.length) {
        message.success(
          bad
            ? `已留档 ${saved.length} 份，${bad} 份没拉下来（见留档面板）`
            : `已留档 ${saved.length} 份到剧本台（分段${film ? ' + 整片' : ''}）`,
          { duration: 5000 }
        )
      } else if (bad) {
        message.warning(`留档没成功：${clips.lastFailed[0]?.reason ?? '未知原因'}`, { duration: 9000 })
      }
    } catch (err) {
      message.warning(`留档没成功：${err instanceof Error ? err.message : String(err)}`, {
        duration: 9000
      })
    }
  }

  /**
   * 导出结果里每条片的播放地址：**只给留档那一份**。
   *
   * 导出产物本体在 h3svc 的导出目录里，不归剧本台管；导完会自动留档到项目的
   * `assets/`（键与这里同一个）。有留档才给播放器，没留住就不播 ——
   * 剧本台里能播的，必须是剧本台里存着的。
   */
  function exportUrl(file: { segments: number[]; filename: string }): string {
    const key = exportClipKey(file)
    return key && clips.byKey.get(key) ? clips.urlOf(key) : ''
  }

  /**
   * 手动把某条整片留一份。
   *
   * 自动留档只收最近一次**整集**运行合成的整片；跑了几版、想把当前看着这版留住时
   * 靠这个按钮。键固定 `full` ⇒ 再留一次就是替换，目录里永远只有一份整片。
   */
  async function keepFilm(
    output: { filename: string },
    film?: { id: string; promptId: string; baseUrl: string }
  ) {
    const pid = project.currentId
    if (!pid || !film) return
    try {
      const saved = await clips.archive(pid, [
        {
          key: FULL_CLIP_KEY,
          label: '整片',
          kind: 'full',
          base: film.baseUrl || baseUrl.value,
          jobId: film.id,
          h3JobId: film.promptId,
          filename: output.filename
        }
      ], true)  // 手动点「留档」＝要把当前看着这版收进来，跳过幂等
      if (saved.length) message.success('整片已留一份在剧本台')
      else {
        message.warning(`整片没留住：${clips.lastFailed[0]?.reason ?? '未知原因'}`, {
          duration: 9000
        })
      }
    } catch (err) {
      message.warning(`整片没留住：${err instanceof Error ? err.message : String(err)}`, {
        duration: 9000
      })
    }
  }

  /* ------------------------------ 运行完成自动留档 ------------------------------ */

  /**
   * 任务跑完（status → 'done'）后自动把这次跑出来的成片收进剧本台留档。
   *
   * 为什么自动：用户点「一采」/「二采」/「一采+二采」之后，片落在 h3svc 那台
   * 机器的数据目录里。清一次缓存、重装一次服务就没了。跑完那一刻顺手收一份到
   * 本地，用户不用每次手动点「留档」。
   *
   * 收的是这次跑出来的成片：每段的单段文件，加上**最近一版整集运行**合成的
   * 那份整片（键固定 `full`，再跑一版就换成本次这版）。选择运行里没有整片 ——
   * 它的 `MP4_NAME` 只合并了被勾中的第一段连续区间，当整片收会把上一版真整片
   * 顶掉；历史整集任务的整片也不收，否则最新那份会被旧版覆盖。
   *
   * 去重必须**跨刷新**：任务表是后端持久化的，页面一刷新就全量读回来。以前
   * 只在组件实例里放一个 Set，刷新即空，于是每次进页面都把历史上所有 done
   * 任务重新归档一遍 —— 重新下载 mp4、刷 at、重写 clips.json，也就是
   * 「每次进入都留一次档」。现在把已归档的 jobId 记进 kv（整片另记
   * `full@jobId`，见循环里的说明）；后端另有幂等兜底（出处没变且本地文件还在
   * 就跳过），两层都不依赖"这次会话"这个前提。
   */
  const KV_ARCHIVED_JOBS = 'clip.archivedJobIds'
  const MAX_ARCHIVED_JOBS = 500
  const archivedJobIds = new Set<string>()
  let dedupeReady = false
  let autoArchiving = false
  let autoArchiveAgain = false

  function persistArchiveDedupe() {
    const ids = [...archivedJobIds]
    // 只留最近的一批：jobId 会一直攒，没必要让 kv 跟着任务表无限长
    const keep = ids.length > MAX_ARCHIVED_JOBS ? ids.slice(-MAX_ARCHIVED_JOBS) : ids
    if (keep.length !== ids.length) {
      archivedJobIds.clear()
      for (const id of keep) archivedJobIds.add(id)
    }
    void kvSet(KV_ARCHIVED_JOBS, keep).catch(() => {})
  }

  async function loadArchiveDedupe() {
    if (dedupeReady) return
    try {
      const ids = await kvGet<string[]>(KV_ARCHIVED_JOBS, [])
      if (Array.isArray(ids)) {
        for (const id of ids) {
          if (typeof id === 'string' && id) archivedJobIds.add(id)
        }
      }
    } catch {
      // 读不到就当没留过：后端幂等仍会拦住重复请求，不会重复搬文件
    }
    dedupeReady = true
    // watch 的 immediate 那次可能跑在去重表读回来之前，补一次
    void autoArchiveDoneJobs()
  }

  /**
   * 串行扫一遍：clips.archive 会写共享的 lastFailed，并发调用会互相覆盖。
   * 跑的过程中 jobs 又变了就再来一轮，别把新完成的任务漏掉。
   */
  async function autoArchiveDoneJobs() {
    if (!dedupeReady) return
    if (autoArchiving) {
      autoArchiveAgain = true
      return
    }
    autoArchiving = true
    try {
      do {
        autoArchiveAgain = false
        const pid = project.currentId
        if (!pid) continue
        /*
         * 整片只跟**最近一版**整集运行。
         *
         * `run.jobs` 最新在前，而整片的键固定 `full`（覆盖语义）。要是把历史里
         * 每个整集 done 任务的整片都收一遍，最后落盘的会是最老那版 —— 每进一次
         * 页面还要把几百 MB 的旧片重新搬一遍。
         */
        const newestWhole = newestWholeFilmJob(run.jobs, episodeId.value)
        let changed = false
        for (const job of run.jobs) {
          if (job.status !== 'done') continue
          if (job.episodeId !== episodeId.value) continue
          // 整片只在「整集」运行里收，且只认最近那一版：选择运行的合并片只
          // 覆盖被勾的段，历史整集任务的整片会把新片顶成旧版
          const whole = job.id === newestWhole?.id
          /*
           * 段片按 job.id 去重，整片记在 `full@jobId` 上。
           *
           * 分开记是因为以前只自动收单段产物：老任务的段早就留过、job.id 已经在
           * 表里，可那次的整片从没被收过。同一个键会让这份整片永远补不上。
           */
          const filmMark = `full@${job.id}`
          const wantFilm = whole && !archivedJobIds.has(filmMark)
          const wantSegments = !archivedJobIds.has(job.id)
          if (!wantFilm && !wantSegments) continue
          const base = job.baseUrl || baseUrl.value
          const sources: ClipSource[] = clipsOfRun(job.outputs, whole)
            .filter((pick) => (pick.kind === 'full' ? wantFilm : wantSegments))
            .map((pick) => ({ ...pick, base, jobId: job.id, h3JobId: job.promptId }))
          if (!sources.length) continue
          // 先占住：轮询期间 watch 可能又触发一次
          const marks: string[] = []
          if (sources.some((s) => s.kind === 'segment')) marks.push(job.id)
          if (sources.some((s) => s.kind === 'full')) marks.push(filmMark)
          for (const m of marks) archivedJobIds.add(m)
          try {
            const saved = await clips.archive(pid, sources)
            if (clips.lastFailed.length) {
              // 没收全就别记，下次进来还能补；留档失败不打断页面
              for (const m of marks) archivedJobIds.delete(m)
              continue
            }
            changed = true
            if (saved.length) {
              const withFilm = sources.some((s) => s.kind === 'full')
              message.success(
                `运行完成，已自动留档 ${saved.length} 份${withFilm ? '（含整片）' : ''}到剧本台`,
                { duration: 5000 }
              )
            }
          } catch {
            for (const m of marks) archivedJobIds.delete(m)
          }
        }
        if (changed) persistArchiveDedupe()
      } while (autoArchiveAgain)
    } finally {
      autoArchiving = false
    }
  }

  void loadArchiveDedupe()

  watch(
    () => run.jobs.map((j) => `${j.id}:${j.status}`).join(','),
    () => { void autoArchiveDoneJobs() },
    { immediate: true }
  )

  /* ------------------------------ 整片成片 ------------------------------ */

  /** 该集所有跑完的任务里，取最近几条有产物的 */
  const films = computed(() =>
    run.jobs
      .filter((j) => j.episodeId === episodeId.value && j.outputs.length)
      .slice(0, 3)
      .map((j) => ({
        id: j.id,
        promptId: j.promptId,
        baseUrl: j.baseUrl || baseUrl.value,
        at: j.endedAt ?? j.submittedAt,
        configName: j.configName,
        outputs: j.outputs.filter((o) => o.kind === 'video')
      }))
      .filter((f) => f.outputs.length)
  )

  /**
   * 重出整片。
   *
   * 为什么需要它：老版本提交时把 `CreateVideo` 留成了原生节点，导演节点的
   * uint8 帧被 `(frame * 255)` 整数回绕 ⇒ 整片是**负片**（段片段正常）。
   * 提交即整段重新采样：交付页要的是一份新片子，不看缓存里有没有。
   */
  const redoing = ref(false)

  // 下单这一步只在交付页本地有标记；报进全局，用户才不能在等 ComfyUI 接单时再点一次
  watch([submitting, redoing], ([sub, redo]) => {
    if (sub) busy.begin('deliver-submit', '正在向服务下单…')
    else busy.end('deliver-submit')
    if (redo) busy.begin('deliver-redo', '正在整片重出下单…')
    else busy.end('deliver-redo')
  })
  // 下单没回来就切走：watch 随组件停掉，再没人 end，遮罩会永久锁死
  onScopeDispose(() => {
    busy.end('deliver-submit')
    busy.end('deliver-redo')
  })

  async function redoFilm() {
    const src = lastJob.value
    if (!src) {
      message.error('找不到上一次提交：先在「运行」里跑一次')
      return
    }
    redoing.value = true
    try {
      // 不传 onlySegments ⇒ 时间线里没有 runSelection ⇒ 全段重出
      const job = await run.resubmit(src, {})
      message.success(`已提交整片重出：${job.promptId.slice(0, 8)}…（全段重新采样，跑完约需一次完整渲染的时间）`, {
        duration: 6000
      })
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err), { duration: 9000 })
    } finally {
      redoing.value = false
    }
  }

  /** 最近那条任务：提交完之后用户要能看见"跑起来了 / 跑到几成" */
  const latestJob = computed(() => run.jobs.find((j) => j.episodeId === episodeId.value) ?? null)

  function jobPct(job: { progress: { value: number; max: number } }): number {
    if (!job.progress.max) return 0
    return Math.min(100, Math.round((job.progress.value / job.progress.max) * 100))
  }

  const latestBusy = computed(
    () =>
      !!latestJob.value && ['submitting', 'queued', 'running'].includes(latestJob.value.status)
  )

  /* ------------------------------ 展示辅助 ------------------------------ */

  const passLabel = passLabelText
  const passTone = passToneOf
  const poster = posterUrl

  function at(ts: number): string {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false })
  }

  return {
    // 状态
    configReady,
    booted,
    timelineSource,
    rows: computed(() => outputs.rows),
    loading: computed(() => outputs.loading),
    error: computed(() => outputs.error),
    /** 这一轮探测到底问到了没有：没问到就不能把状态画成"未渲染" */
    probed: computed(() => outputs.probed),
    firstCount: computed(() => outputs.firstCount),
    secondCount: computed(() => outputs.secondCount),
    staleCount: computed(() => outputs.staleCount),
    baseUrl,
    /**
     * 产物实际是从哪台读到的。
     *
     * 兜底生效时会和 `baseUrl`（绑定那台）不同：那台关机了，换一台读同一份
     * 共享缓存。不显示出来的话，用户会以为「我明明关了那台，怎么还有片」。
     */
    servedBase: computed(() => outputs.ctx?.baseUrl ?? ''),
    servedFallback: computed(() => {
      const s = normalizeBaseUrl(outputs.ctx?.baseUrl ?? '')
      return !!s && s !== normalizeBaseUrl(baseUrl.value)
    }),
    workflowName,
    cfg,
    lastJob,
    latestJob,
    latestBusy,
    rebuildable,
    runRoute,
    films,
    // 读后台台账 / 检测变化
    refresh,
    syncing,
    // 选段（一采勾哪段跑哪段；二采提交时按「引用上段」的链补齐，见 submitPicks）
    linked,
    chains,
    hasChains,
    chainOf,
    chainTag,
    pickedChains,
    picked,
    pickedSecond,
    submitPicks,
    isPicked,
    isPickedFor,
    pickableFor,
    prunePickable,
    secondPickableCount,
    togglePick,
    togglePickFor,
    toggleExportPickFor,
    allPicked,
    pickAll,
    pickAllFor,
    clearPick,
    clearPickFor,
    pickRangeFor,
    pickSummary,
    pickedLabels,
    pickedFrames,
    pickedSeconds,
    // 远程缓存绑定
    binding,
    bindingText,
    bindingOrigin,
    bindingReady,
    scanCaches,
    bindCache,
    unbindCache,
    cacheScanning: computed(() => cacheBind.scanning),
    cacheCandidates: computed(() => cacheBind.candidates),
    cacheScanError: computed(() => cacheBind.scanError),
    cacheScannedBase: computed(() => cacheBind.scannedBase),
    clearCacheCandidates: cacheBind.clearCandidates,
    // 运行（统一参数 + 批量进流水线）
    showRun,
    submitting,
    pipe,
    pipeSummary,
    pipeReady,
    setPipe,
    cardCards,
    cardCount,
    cardPicked,
    cardsUnknown,
    staleCards,
    unexposedCards,
    restartDevicesHint,
    cardsReading,
    refreshCards,
    toggleCardPipe,
    clearCards,
    clearStaleCards,
    pipeMegapixels,
    pipeRatio,
    setPipeMegapixels,
    setPipeRatio,
    secondStage,
    secondStageOptions,
  secondSamplerOptions,
    secondSize,
    runStage,
    samplerOptions,
    schedulerOptions,
    modelRows,
    secondModelWired,
    unetCandidates,
    loraCandidates,
    loraOptions,
    accelCandidates,
    setModelKnob,
    setLoraKnob,
    boundTemplate: template,
    templateOptions,
    boundTemplateId,
    selectTemplate,
    saveCurrentTemplate,
    saveAsTemplate,
    sharedNodes,
    setNodeParam,
    resetNodeParams,
    submitTarget,
    submitLabels,
    submitSummary,
    submitFrames,
    submitSeconds,
    openRun,
    doRun,
    // 导出
    showExport,
    exportMode,
    exportSource,
    exportPicked,
    exportPickedFrames,
    exportPickedSeconds,
    exportPickSummary,
    exportPickedChains,
    secondProbing,
    secondProbedAt,
    secondError,
    probeSecond,
    openExport,
    doExport,
    exportUrl,
    sourceClipCount,
    segCount,
    pickWithClips,
    resetExportResult,
    exportResult: computed(() => outputs.exportResult),
    exportError: computed(() => outputs.exportError),
    exporting: computed(() => outputs.exporting),
    // 整片
    redoing,
    redoFilm,
    keepFilm,
    // 成片留档（剧本台本地那一份）
    clips,
    keepClips,
    // 展示
    passLabel,
    passTone,
    poster,
    jobPct,
    at
  }
}
