<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import {
  NAlert,
  NButton,
  NCheckbox,
  NInput,
  NInputNumber,
  NModal,
  NPopconfirm,
  NRadioButton,
  NRadioGroup,
  NSelect,
  NSwitch,
  NTag,
  useMessage
} from 'naive-ui'
import { useRouter } from 'vue-router'
import FieldRow from '@/components/FieldRow.vue'
import { fieldHint, fieldLabel } from '@/domain/fieldLabels'
import { hasCjkOutsideD, type Lang } from '@/domain/lang'
import { useProjectStore } from '@/stores/project'
import { useBeatStore } from '@/stores/beats'
import { useRegistryStore } from '@/stores/registry'
import { useAssemblyStore } from '@/stores/assembly'
import { usePipelineStore } from '@/stores/pipeline'
import { useProviderStore } from '@/stores/provider'
import { useGateStore } from '@/stores/gate'
import { useBusyStore } from '@/stores/busy'
import SegmentOutput from '@/components/deliver/SegmentOutput.vue'
import PromptRichText from '@/components/deliver/PromptRichText.vue'
import AssetPreview from '@/components/AssetPreview.vue'
import { useSegmentProducts } from '@/composables/useSegmentProducts'
import { EXPORT_MODE_OPTIONS, EXPORT_SOURCE_OPTIONS, type ExportSource } from '@/domain/segmentOps'
import { segProductHint } from '@/domain/productDisplay'
import {
  DEFAULT_COMFY_URL,
  SECOND_SEED_FIXED,
  SECOND_STAGE_OPTIONS,
  secondStageOf,
  type SecondStage
} from '@/domain/run'
import { CANVAS_RATIOS, canvasMegapixels } from '@/domain/pipelineParams'
import { MEGAPIXEL_PIXELS, sigmasStepCount } from '@/domain/secondPass'
import SectionNav, { type SectionNavItem } from '@/components/SectionNav.vue'
import StageAdvice from '@/components/StageAdvice.vue'
import FixIssuesDialog from '@/components/FixIssuesDialog.vue'
import { splitIssuesByScope } from '@/domain/rules'
import { groupFields } from '@/domain/fieldGroups'
import type { FixPatch } from '@/core/llm/prompts'
import { deepClone } from '@/core/plain'
import { composeSegmentText } from '@/domain/derive'
import { hasPromptMarkup } from '@/domain/promptMarkup'
import { isComposable } from '@/domain/beats'
import { packSegmentOf } from '@/domain/packInput'
import {
  buildDirectorPack,
  buildDirectorPackZip,
  CANVAS_MULTIPLE,
  DEFAULT_OUTPUT_HEIGHT,
  DEFAULT_OUTPUT_WIDTH,
  alignMiniMaxFrameCount,
  preferredDurationSecFromFrames,
  snapCanvas,
  type PackBuildInput
} from '@/domain/pack'
import { secondsFromFrames } from '@/domain/timing'
import { formatPad } from '@/domain/frames'
import type { Asset, Entity, FieldSchema, FieldSideBy, ID, ProjectSettings } from '@/domain/types'
import type { SegmentView } from '@/stores/assembly'
import InfoTip from '@/components/common/InfoTip.vue'
import AiWrite from '@/components/common/AiWrite.vue'
import NodeDialog from '@/components/workflow/NodeDialog.vue'
import type { NodeSpec } from '@/domain/workflow'

const props = defineProps<{
  /** 只在真正处于交付页时才去探产物缓存（组件是 v-show 常驻的） */
  active?: boolean
}>()

const router = useRouter()
const project = useProjectStore()
const beats = useBeatStore()
const registry = useRegistryStore()
const assembly = useAssemblyStore()
const pipeline = usePipelineStore()
const provider = useProviderStore()
const gate = useGateStore()
const busy = useBusyStore()
const message = useMessage()

/**
 * 段的产物（一采/二采）与段级操作（只跑这段、导出这段）。
 *
 * 产物不单独开一页：它属于"这一段"，所以能力都挂在这一页上 —— 段列表里看得见
 * 每段有没有片，段详情里直接能播、能重跑、能导出。
 */
const {
  rows: prodRows,
  loading: prodLoading,
  error: prodError,
  probed: prodProbed,
  configReady,
  firstCount: prodFirstCount,
  secondCount: prodSecondCount,
  staleCount: prodStaleCount,
  timelineSource,
  baseUrl,
  servedBase,
  servedFallback,
  workflowName,
  refresh: refreshProducts,
  syncing: prodSyncing,
  picked,
  pickedSecond,
  submitPicks,
  isPicked,
  togglePick,
  linked,
  chains,
  hasChains,
  chainTag,
  chainOf,
  pickedChains,
  allPicked,
  pickAll,
  clearPick,
  pickSummary,
  pickedLabels,
  pickedFrames,
  pickedSeconds,
  showRun,
  submitting,
  pipe,
  pipeSummary,
  pipeReady,
  setPipe,
  cardList,
  cardPicked,
  cardsUnknown,
  visibleCardCount,
  cardsReading,
  refreshCards,
  toggleCardPipe,
  clearCards,
  pipeMegapixels,
  pipeRatio,
  setPipeMegapixels,
  setPipeRatio,
  secondStage,
  secondStageOptions,
  secondSamplerOptions,
  secondSize,
  secondSigmasWired,
  runStage,
  taskTypeOptions,
  samplerOptions,
  schedulerOptions,
  runModelOptions,
  secondRunModelOptions,
  modelRows,
  activeModelPort,
  unetCandidates,
  loraCandidates,
  accelCandidates,
  setModelKnob,
  boundTemplate,
  templateOptions,
  boundTemplateId,
  selectTemplate,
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
  showExport: showSegExport,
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
  isPickedFor,
  pickableFor,
  prunePickable,
  secondPickableCount,
  toggleExportPickFor,
  pickAllFor,
  clearPickFor,
  pickRangeFor,
  openExport: openSegExport,
  doExport: doSegExport,
  exportUrl,
  pickWithClips,
  exportResult: segExportResult,
  exportError: segExportError,
  exporting: segExporting,
  films,
  redoing,
  redoFilm,
  keepFilm,
  clips,
  latestJob,
  latestBusy,
  rebuildable,
  runRoute,
  cfg: runCfg,
  lastJob,
  binding,
  bindingText,
  bindingOrigin,
  bindingReady,
  scanCaches,
  bindCache,
  unbindCache,
  cacheScanning,
  cacheCandidates,
  cacheScanError,
  clearCacheCandidates,
  passLabel,
  passTone,
  poster,
  jobPct,
  booted,
  at
} = useSegmentProducts(computed(() => props.active ?? true))

/**
 * 模型配置下拉的候选：当前值永远排在最前。
 *
 * 本机扫描和 object_info 都会变（换机器、删文件、节点升级），当前值哪怕已经
 * 不在候选里也要留住 —— 否则控件显示空白，用户会以为"没配"而随手改掉。
 */
function withCurrent(cur: string, list: string[]): { label: string; value: string }[] {
  const out: string[] = []
  if (cur) out.push(cur)
  for (const v of list) if (!out.includes(v)) out.push(v)
  return out.map((v) => ({ label: v, value: v }))
}

/* ------------------------------ 模板：选择与另存 ------------------------------ */

const showSaveTemplate = ref(false)
const saveTemplateName = ref('')

function openSaveTemplate() {
  saveTemplateName.value = `${boundTemplate.value?.name ?? '当前配置'} 副本`
  showSaveTemplate.value = true
}

/** 选模板：节点参数和统一运行参数整套生效，只绑定当前这一集 */
function onSelectTemplate(id: string | null) {
  if (!id) return
  selectTemplate(id)
  message.success('已套用模板：节点参数与统一运行参数一起生效')
}

/** 另存：当前集的节点参数 + 统一运行参数打包成一份新的全局模板 */
function commitSaveTemplate() {
  const name = saveTemplateName.value.trim()
  if (!name) {
    message.warning('先给模板起个名字')
    return
  }
  if (!saveAsTemplate(name)) {
    message.error('当前还没有可保存的运行配置')
    return
  }
  showSaveTemplate.value = false
  message.success(`已另存为模板「${name}」，全局可用`)
}

/* ------------------------------ 通用节点卡片 ------------------------------ */

/**
 * 第 5 块：不接在三条模型支路上的节点，点卡片开参数弹窗。
 * 弹窗复用交付页的 NodeDialog，改的值写进这一集绑定的模板（和模型配置
 * 同一份 values），所以改完不用再去控制台点一遍。
 */
const showNodeDialog = ref(false)
const dialogNode = ref<NodeSpec | null>(null)

function openSharedNode(n: NodeSpec) {
  dialogNode.value = n
  showNodeDialog.value = true
}

/** 这张卡片动过几个参数：和默认值比，改过的直接标在卡片脚上 */
function changedCount(n: NodeSpec): number {
  const values = boundTemplate.value?.values
  if (!values) return 0
  return n.params.filter((p) => {
    const v = values[`${n.key}.${p.key}`]
    return v !== undefined && v !== p.default
  }).length
}

/* ------------------------------ 画布：像素密度 ------------------------------ */

/**
 * 画布不再用"固定档位"选：档位永远填不满（宽高得是 32 的倍数），
 * 而"这一段用 0.12 MP 试跑"是连续的。这里给一个密度输入 + 比例，宽高由它们算。
 */
const mpValue = computed(() => Math.round(pipeMegapixels.value * 1000) / 1000)

/** 当前比例落在哪个档上；对不上就是「自定义」 */
const ratioValue = computed(() => {
  const hit = CANVAS_RATIOS.find((r) => Math.abs(r.value - pipeRatio.value) < 0.02)
  return hit ? String(hit.value) : 'custom'
})

const ratioOptions = computed(() => [
  ...CANVAS_RATIOS.map((r) => ({ label: r.label, value: String(r.value) })),
  { label: `自定义 ${pipeRatio.value.toFixed(3)}`, value: 'custom' }
])

function applyRatio(v: string) {
  if (v === 'custom') return
  setPipeRatio(Number(v))
}

/** 二采：三态标签 + 提示 */
const secondStageText = computed(
  () =>
    secondStageOptions.value.find(
      (o: { value: SecondStage; label: string; hint: string }) =>
        o.value === pipe.value.secondStage
    )?.label ?? '仅一采'
)
const secondStageHint = computed(
  () =>
    secondStageOptions.value.find(
      (o: { value: SecondStage; label: string; hint: string }) =>
        o.value === pipe.value.secondStage
    )?.hint ?? ''
)
/**
 * 二采的「像素密度」框：面板上只留这一个输入（其余三档挪到运行页的节点控制台）。
 *
 * 老配置如果是 p 档 / 倍率 / 指定尺寸，框里显示的是**当前目标尺寸换算出来的密度**
 * ——填的是"结果有多重"，而不是把原来的档位偷偷改成像素量；一旦用户动手改，才
 * 落成像素量档（否则改了没反应，比不改更糟）。
 */
/**
 * 二采步数：节点上就是 sigmas 条数 − 1。
 *
 * 面板的 sigmas 留空 = 「用图上现有接线」，这时步数得看**那条线上写的是什么**：
 * 写死 3 步会和图上接的 `ManualSigmas`（常常 2 条 = 1 步）对不上 ——
 * 用户按 3 步做预期、实际跑 1 步，是最难自查的一类错。
 * 线上也不是 ManualSigmas（交给 BasicScheduler 之类）时，才退回节点默认的 3 步。
 */
const secondSteps = computed(() => {
  const own = pipe.value.secondSigmas.trim()
  if (own) return sigmasStepCount(own)
  const wired = sigmasStepCount(secondSigmasWired.value)
  return wired > 0 ? wired : 3
})

const secondMegapixelsShown = computed(() => {
  if (pipe.value.secondUpscaleMode === 'megapixels') return pipe.value.secondMegapixels
  const { width, height } = secondSize.value
  return Math.round(((width * height) / MEGAPIXEL_PIXELS) * 100) / 100
})

function setSecondMegapixels(mp: number | null) {
  if (!mp || mp <= 0) return
  setPipe({
    secondUpscaleMode: 'megapixels',
    secondMegapixels: Math.round(mp * 100) / 100
  })
}

const activeSegment = ref(0)

/** 顶部标签只放得下 host:port，整条 URL 放 title 里 */
function hostOf(url: string): string {
  return String(url || '').replace(/^https?:\/\//, '').replace(/\/+$/, '')
}

/*
 * 首屏只等「这一页该有的东西都到了」，不等 ComfyUI 的产物探测。
 *
 *   configReady —— 工作流 / 运行配置 / 缓存绑定读完了，字段和段表都是真的；
 *   clips.loading —— 留档清单（一句话的事）。
 *
 * 产物探测（"这段到底出片了没"）按段扫对面的盘，实测 ~270–450ms/段，6 段
 * 就 1.7s，以前还要连二采一起问，5 秒起步 —— 而它只决定产物区显示什么。
 * 所以现在改用 `productsPending` 单独表达：页面上先按"探测中"画，只把
 * 依赖探测结果的动作（导出类）disable 掉，而不是把整页锁死。
 * 跑段（批量进流水线）不受影响 —— 段表和参数都来自本地组合，探测只回答
 * "这段出片了没"，跑不跑与它无关。
 */
const fieldsReady = computed(() => configReady.value && !clips.loading)
/** 首轮产物探测还没回来：依赖它的动作先别放行 */
const productsPending = computed(() => !booted.value)

watch(
  [() => props.active ?? true, fieldsReady],
  ([on, ready]) => {
    // 只在真的站在这一页上才登记：组件是 v-show 常驻的，人在别的 tab 时
    // 这些加载还没发生，那时候不该拦整个应用。
    if (on && !ready) busy.begin('deliver-boot', '正在读取交付字段…')
    else busy.end('deliver-boot')
  },
  { immediate: true }
)
// 字段还没齐就退出这一集：watch 随组件停掉，没人 end，遮罩会把项目列表也一起锁死
onBeforeUnmount(() => {
  busy.end('deliver-boot')
  busy.end('pack-export')
})

/**
 * 进这一页才开始补素材本体，且**不 await**。
 *
 * 补它是为了导演包（要 blob 才能把参考图塞进 zip），跟首屏无关；
 * 后台慢慢下，用户看他的段表和参数，互不打扰。素材少的集基本秒完，
 * 导出那一刻 `doExportPack()` 会再确保一次（幂等，已经有的直接跳过）。
 */
let hydratedOnce = false
watch(
  () => props.active ?? true,
  (on) => {
    if (!on || hydratedOnce) return
    hydratedOnce = true
    void registry.hydrateAssetBlobs()
  },
  { immediate: true }
)
const showSchema = ref(false)
const showFix = ref(false)
const schemaDraft = ref<FieldSchema[]>([])

const settings = computed<ProjectSettings>(() => project.settings)
const schema = computed(() => project.fieldSchema)
const list = computed(() => beats.ordered)
const current = computed(() => assembly.current)

const views = computed(() => {
  if (!current.value) return []
  return assembly.buildSegmentViews(
    current.value,
    list.value,
    settings.value,
    registry.entityById,
    project.fieldSchema,
    registry.assets
  )
})

const active = computed(() => views.value[activeSegment.value] ?? null)

/* ------------------------------------------------------------------ *
 * 段连接设置（左侧选择框）
 *
 * 「引用上段」决定帧长家族（17k / 5+17k），一改就要清副帧重新分摊；
 * 「对齐下段」是导演节点 align_to_next 的接缝焊接，默认关 —— 首跑没有
 * 下一段的首帧视频缓存，打开会让节点在 Phase 1 之前直接中止。
 *
 * 两个值都落在 Group 上（段级人工值），交付页改完 ③ 组合页读的是同一份。
 * 帧长不在这里手工搬运：views 是派生，段头/左侧清单/导演包 timeline
 * 全都从它现算，家族变了自然同步。
 * ------------------------------------------------------------------ */

/*
 * 两个选项挂在**每一段**的选段框下面，不是"当前激活段"的独立面板。
 * 所以下面所有 helper 一律按段下标取，绝不读 activeSegment —— 否则改第 5 段时
 * 会把值写到正在编辑的那一段身上。
 */
type SegView = (typeof views.value)[number]
const lastIndex = computed(() => views.value.length - 1)

/**
 * 导演包按「引用上段」选网格：引用 → 17k，不引用 → 5+17k。
 * 两边同一套规则，所以引用上段少掉的 5 帧会原样带进 timeline，不再被加回来。
 */
function packFramesOf(v: SegView) {
  return alignMiniMaxFrameCount(v.frames, v.refPrev)
}
function framesShifted(v: SegView) {
  return packFramesOf(v) !== v.frames
}
function framesTitleOf(v: SegView) {
  const base = `${v.frames} 帧 · ${v.refPrev ? '17k（引用上段）' : '5+17k（独立段）'} 家族`
  return framesShifted(v)
    ? `${base}；导演包按该网格重新对齐为 ${packFramesOf(v)} 帧`
    : `${base}；导演包导出帧长一致`
}

/** 下一段是否已经出片：焊接要的是「下一段的首帧缓存」，首跑必然没有 */
function nextProducedOf(i: number) {
  const n = views.value[i + 1]
  return !!n && (n.result?.state === 'ready' || n.result?.state === 'moved')
}
function alignRiskOf(v: SegView, i: number) {
  return v.alignToNext === true && !nextProducedOf(i)
}

/**
 * 没手动设过、但接缝自动判成顺接 —— 勾选框走 indeterminate（横线），
 * 别让人误以为「没勾」就等于「不焊」。勾一次写 true、再取消写 false 才定死。
 */
function alignAutoOnOf(v: SegView) {
  return v.alignToNext === undefined && v.nextSeam?.continuityToNext === true
}

async function changeRefPrev(i: number, value: boolean) {
  const v = views.value[i]
  if (!v || !current.value || i === 0) return
  await assembly.setGroupRefPrev(current.value.id, v.group.id, value)
  // setGroupRefPrev 会清掉 pad，让副帧按新家族重新分摊；views.frames 随之重算。
  // 段头、左侧清单、导演包 timeline 都从 views 现算，这里不必再手工同步一遍。
  message.info(
    `seg${String(i + 1).padStart(2, '0')}：` +
      (value ? '已改为引用上段（帧长吸附到 17k）' : '已改为不引用上段（帧长吸附到 5+17k）')
  )
}

async function changeAlignToNext(i: number, value: boolean) {
  const v = views.value[i]
  if (!v || !current.value || i === lastIndex.value) return
  await assembly.setGroupAlignToNext(current.value.id, v.group.id, value)
}

/**
 * 英文终稿已经就绪的段数（英文侧有任意内容就算翻过）。
 *
 * 跑片提交的是英文（见 `domain/packInput` 的 promptFields），所以"还差几段"
 * 是交付页最该盯的数字 —— 缺的那几段会静默回退中文，跑出来和预期不一样。
 */
const enReadyCount = computed(
  () => views.value.filter((v) => Object.values(v.fieldsEn ?? {}).some((x) => (x ?? '').trim())).length
)

/** 模型字段基于旧内容生成、现在已不可信的段数 */
const staleCount = computed(() => views.value.filter((v) => v.stale).length)

/**
 * 过期的是哪几段。
 *
 * 只说「有 7 段过期」，用户得自己一段段翻；这里给出段号，点一下就切到那一段。
 */
const staleRows = computed(() =>
  views.value.map((v, i) => ({ v, i })).filter(({ v }) => v.stale)
)

/** 过期的原因（优先说具体是哪一拍 / 哪个主体变了） */
function staleWhyText(v: SegmentView): string {
  const why = v.staleWhy
  if (!why || why.unknown) return '内容与生成时不一致'
  const bits: string[] = []
  if (why.beats.length) bits.push(`${why.beats.length} 拍改过`)
  if (why.removed.length) bits.push(`少掉 ${why.removed.length} 拍`)
  if (why.entities.length) {
    const names = why.entities
      .slice(0, 2)
      .map((id) => registry.entityById.get(id)?.name ?? '主体')
      .join('、')
    bits.push(`主体 ${names}${why.entities.length > 2 ? ' 等' : ''}的词条变过`)
  }
  return bits.length ? bits.join(' · ') : '内容与生成时不一致'
}

/**
 * 不在任何段里的片段：它们不会出现在交付结果里。
 * 只数「可组合」的片段 —— 缺绑定的片段单独用 unboundCount 提示，
 * 两者的修复路径不同（并入相邻段 vs 补实体绑定），混在一起会误导。
 */
const orphanCount = computed(() => {
  const asm = current.value
  if (!asm) return 0
  const assigned = new Set(asm.groups.flatMap((g) => g.beatIds))
  return list.value.filter((b) => isComposable(b) && !assigned.has(b.id)).length
})

/** 缺场景/说话人绑定的片段：组合时被跳过（或带着校验错误进组），交付前必须补上 */
const unboundCount = computed(() => list.value.filter((b) => !isComposable(b)).length)

/**
 * 英文终稿里残留中文的字段（本地化没做干净的信号）。
 *
 * 只看英文侧，不看"当前工作语言是哪边"——双栏之后英文侧一直在屏上，
 * 它脏没脏跟语言开关无关；而中文侧本来就该是中文，不算问题。
 */
const cjkFields = computed(() => {
  const out: string[] = []
  for (const v of views.value) {
    const en = v.fieldsEn ?? {}
    for (const f of project.fieldSchema) {
      if (hasCjkOutsideD(en[f.key])) out.push(`${f.key}@${v.group.id}`)
    }
  }
  return out
})

const globalIssues = computed(() => {
  if (!views.value.length) return []
  return assembly.globalIssues(
    views.value,
    registry.entities,
    list.value,
    settings.value,
    registry.entityById,
    project.fieldSchema
  )
})

const stats = computed(() => {
  const errors = views.value.reduce((s, v) => s + v.issues.filter((i) => i.level === 'error').length, 0)
  const warns = views.value.reduce((s, v) => s + v.issues.filter((i) => i.level === 'warn').length, 0)
  return {
    errors: errors + globalIssues.value.filter((i) => i.level === 'error').length,
    warns: warns + globalIssues.value.filter((i) => i.level === 'warn').length
  }
})

/** 本段（含全片级）里能靠改写字段修掉的问题数 */
const fixableCount = computed(() => {
  if (!active.value) return 0
  return splitIssuesByScope([...active.value.issues, ...globalIssues.value]).field.length
})

/**
 * 侧边目录：段概览 + 按模块分组的字段 + 检查区块。
 *
 * 目录必须和页面用同一套分组（都来自 fieldGroups），否则会出现
 * 「页面上一共四组、目录里字段平铺成一串」—— 找字段还是得从头扫一遍。
 */
const fieldNav = computed<SectionNavItem[]>(() => {
  const v = active.value
  if (!v) return []
  const out: SectionNavItem[] = [
    { id: 'dl-overview', label: '段概览' },
    { id: 'dl-output', label: '本段产物' }
  ]
  for (const g of fieldGroups.value) {
    out.push({ id: `dl-g-${g.id}`, label: g.label, heading: true })
    for (const f of g.fields) {
      const empty = !fieldValue(f.key).trim()
      out.push({
        id: `dl-f-${f.key}`,
        // 目录是给人扫的，不是给导出对的：用中文名，英文 key 留在字段的悬停浮层里
        label: fieldLabel(f) || f.key,
        hint: empty ? '空' : undefined,
        tone: empty ? 'err' : 'default'
      })
    }
  }
  if (v.issues.length) out.push({ id: 'dl-seg-check', label: '本段检查', hint: `${v.issues.length}`, tone: 'err' })
  if (globalIssues.value.length)
    out.push({ id: 'dl-global-check', label: '全片检查', hint: `${globalIssues.value.length}`, tone: 'warn' })
  return out
})

/**
 * 当前段的产物行。
 *
 * 段数对不上（本地拆/并过、或历史时间线拿不到）时给 null，让区块说清"对不上"，
 * 不要拿相邻的槽位凑一个画面出来。
 */
const activeProduct = computed(() => prodRows.value[activeSegment.value] ?? null)

/** 探不到这一段时的原因，直接说给人听 */
const prodHint = computed(() => {
  if (!prodRows.value.length) {
    if (!views.value.length) return '这一集还没有可交付的段'
    return '这一集还没生成过：跑一次之后，产物会自动挂到每一段上'
  }
  // 整集一段成片都没有、但缓存目录是绑着的：多半是有任务被中断/失败过，
  // 节点在提交时就把段位表改成了新哈希（文件没写出来），旧缓存于是"看不见"了。
  if (prodFirstCount.value === 0 && prodSecondCount.value === 0 && binding.value) {
    return '整集都没探到成片：若有任务中途失败/被中断，段位表可能被它改写了 —— 点「整片成片 → 重出整片」会按上次配方重跑（缓存命中，通常几十秒）'
  }
  if (activeSegment.value >= prodRows.value.length) {
    return `缓存里只有 ${prodRows.value.length} 段，当前是第 ${activeSegment.value + 1} 段`
  }
  return ''
})

/* ---------------- 远程缓存绑定 ---------------- */

const showBind = ref(false)
/** 弹窗里可编辑的 ComfyUI 地址（不直接改运行配置，避免"只是看看"就把配置改了） */
const bindBase = ref('')

/** 段表是从哪来的：绑定 / 上次提交 / 本地现编 —— 决定"这个段位准不准" */
const timelineSourceLabel = computed(
  () =>
    ({
      binding: '绑定的缓存目录',
      job: '上次提交的时间线',
      local: '本地按当前段现编'
    })[timelineSource.value] ?? '本地现编'
)

/**
 * 打开缓存详情。
 *
 * **不再自动扫 history**：绑定在生成时就自动落好了，这个弹窗是"看/纠偏"用的，
 * 不是必经步骤。扫一次要拉十几 MB，没必要因为点开看一眼就付这个代价。
 */
function openBind() {
  bindBase.value = baseUrl.value || runCfg.value?.baseUrl || DEFAULT_COMFY_URL
  showBind.value = true
}

function doBind(c: (typeof cacheCandidates.value)[number]) {
  bindCache(c, bindBase.value)
  showBind.value = false
}

/** 候选的结局标签（缓存可不可信，一眼能看出来） */
const CACHE_STATUS: Record<string, { text: string; tone: 'success' | 'warning' | 'default' }> = {
  success: { text: '出片成功', tone: 'success' },
  error: { text: '失败 · 可能留有一采缓存', tone: 'warning' },
  unknown: { text: '状态未知', tone: 'default' }
}

function cacheStatus(status: string) {
  return CACHE_STATUS[status] ?? CACHE_STATUS.unknown
}

/** 这一条是不是当前绑定的那个目录 */
function isBound(c: (typeof cacheCandidates.value)[number]): boolean {
  const b = binding.value
  return !!b && b.workflowName === c.workflowName && b.nodeId === c.nodeId
}



/** 段列表每行的产物小结 */
function productHint(i: number) {
  const r = prodRows.value.find((x) => x.index === i) ?? prodRows.value[i]
  if (!r) return { text: '—', tone: 'default' as const }
  // 没探到 ≠ 没有：把"没问到"写成"未渲染"会让人以为整集白跑了
  if (!prodProbed.value) return { text: '未探测', tone: 'default' as const }
  return segProductHint(r.first, r.second)
}

/**
 * 导出弹窗里每段的状态：**只按当前选的来源看**。
 *
 * 段列表那边显示的是"这段有没有片"（一采/二采合并），而导出必须说清
 * "在一采下有没有片"——只有二采的段，切到一采导出就是空的，这个差别
 * 得在选择的时候看得见，而不是导出完发现少了段。
 */
function sourceStateOf(i: number) {
  const r = prodRows.value.find((x) => x.index === i)
  if (!r) return { tone: 'default' as const, text: '无缓存' }
  // 一采还没探到：导出弹窗也得说"没问到"，不能说"未渲染"
  if (!prodProbed.value) return { tone: 'default' as const, text: '未探测' }
  const second = exportSource.value === 'second'
  // 二采还没问过节点：这时候显示"未渲染"是错的，会让人以为这段没做二采
  if (second && (secondDetecting.value || !secondProbedAt.value)) {
    return { tone: 'default' as const, text: secondDetecting.value ? '检测中…' : '待检测' }
  }
  const p = second ? r.second : r.first
  if (p.hasClip) return { tone: 'success' as const, text: p.stale ? '旧片' : '有片' }
  if (p.hasFrames) return { tone: 'warning' as const, text: '有帧' }
  if (p.hasLatent) return { tone: 'warning' as const, text: '仅 latent' }
  /*
   * 二采说"未渲染"是错的：它压根没进过这次的生成规程。分开讲才看得懂
   * —— "待跑二采"是能做还没做（一采 latent 在），"无一采 latent"是想跑也跑不了。
   * 这正是二采能不能选中的依据：不是"这次有没有生成"，而是"有没有一采 latent"。
   */
  if (second) {
    return r.canSecondSample
      ? { tone: 'warning' as const, text: '待跑二采' }
      : { tone: 'default' as const, text: '无一采 latent' }
  }
  return { tone: 'default' as const, text: '未渲染' }
}

/** 这一段在当前来源下能不能勾（一采都行；二采要先有一采 latent） */
function selectableAt(i: number): boolean {
  return pickableFor(exportSource.value, i)
}

/**
 * 点导出弹窗里的一段。
 *
 * 除了"勾/取消"，还要挡住**不可勾**的段并说清原因：二采没有一采 latent 时，
 * 勾上去也只能导出 0 个文件，不如当场告诉他缺什么。
 */
function toggleExportSeg(i: number): void {
  if (exportKind.value !== 'clips') return
  // 导出不按链：按链展开会让「只导这两段」做不到（整集一条链时点一下就是 0 或全部）
  const ok = toggleExportPickFor(exportSource.value, i)
  if (ok) return
  if (exportSource.value === 'second' && !selectableAt(i)) {
    message.warning(
      `seg${String(i + 1).padStart(2, '0')} 勾不上：这一段没有一采 latent，二采要先有一采 latent 才能跑`,
      { duration: 6000 }
    )
  }
}

/**
 * 区间勾选：从第几段到第几段。
 *
 * 段号是 1 起的，和每段左边的 `seg01` 对得上 —— 用户对着段列表说话时说的是
 * 「从 12 到 40」，不是索引 11..39。终点留空就是到最后一段（框里会垫着总段数），
 * 只填一头也能用。批量条和导出弹窗共用这一份状态：在哪一处填完，另一处打开时
 * 还是这几个数。
 */
const rangeFrom = ref<number | null>(1)
const rangeTo = ref<number | null>(null)

/** 段数变了之后，已经填的终点不能超过实际段数（换集/删段时会发生） */
watch(
  () => views.value.length,
  (n) => {
    if (!n) return
    if (rangeFrom.value !== null) rangeFrom.value = Math.min(Math.max(1, rangeFrom.value), n)
    if (rangeTo.value !== null) rangeTo.value = Math.min(Math.max(1, rangeTo.value), n)
  }
)

/**
 * 按区间勾选。
 *
 * 走 `pickRangeFor` 而不是在这里循环：二采哪几段能勾（要先有一采 latent）
 * 只有 composable 那边知道，界面上再算一遍迟早和它不一致。
 */
function applySegmentRange(source: ExportSource): void {
  const total = views.value.length
  if (!total) return
  const from = rangeFrom.value ?? 1
  const to = rangeTo.value ?? total
  const span = Math.min(total, Math.max(from, to)) - Math.max(1, Math.min(from, to)) + 1
  const hit = pickRangeFor(source, from, to)
  if (!hit.length) {
    message.warning(`第 ${from}–${to} 段里没有能勾的段`)
    return
  }
  // 顺带把详情钉到区间第一段：勾完立刻能看到这一段是什么，不用自己滚回去找
  activeSegment.value = hit[0]
  // 只勾上一部分（二采缺 latent）时要说清，不然"我明明选到 40"会以为是界面的锅
  if (source === 'second' && hit.length < span) {
    message.info(`第 ${from}–${to} 段里勾上了 ${hit.length} 段：其余没有一采 latent，二采跑不了`)
  }
}

/**
 * 一次性把存量的 subject_definitions 按新规则修干净。
 *
 * 这段文字是**存稿**：规则修正（只有本段真开口的人才写 speaking with）之前
 * 生成的段落，每个会说话的角色都挂着 `speaking with … (Sx)`，不修就重跑，
 * 画面里还是所有人一起动嘴。这里只删那一小段文字 —— 不调模型、不动外观、
 * 中英两侧各改各的，整集几百段几秒钟刷完。
 */
const restripping = ref(false)

async function restripVoiceSlots(): Promise<void> {
  const pid = project.currentId
  if (!pid || !views.value.length) return
  restripping.value = true
  try {
    /*
     * 段 → 本段真开口的人（<Subject N>）。
     * 说话关系在 beats 上（kind / speakerId），这里只把它翻成段号。
     */
    const byGroup = new Map<string, Set<number>>()
    for (const v of views.value) {
      const ns = new Set<number>()
      for (const b of v.narrativeBeats) {
        if (b.kind !== 'dialogue' || !b.speakerId) continue
        const n = registry.entityById.get(b.speakerId)?.subjectN
        if (n != null) ns.add(n)
      }
      byGroup.set(v.group.id, ns)
    }
    const changed = await assembly.stripIdleVoiceSlots(pid, (gid) => byGroup.get(gid) ?? new Set())
    if (changed) message.success(`已重写 ${changed} 段的主体定义：没台词的人不再带 speaking with`)
    else message.info('主体定义已经是新写法，没有需要改的段')
  } finally {
    restripping.value = false
  }
}

/**
 * 二采的「提前检测」。
 *
 * 一采的选择完全由前端说了算：段表就是我们提交出去的那份，有没有片看本地缓存槽
 * 就够了。二采不行——它可能在另一轮任务、另一台机器，甚至 ComfyUI 界面上手动
 * 产出，前端收不到任何通知。所以每次进二采都现问一次节点，问回来再按结果勾选。
 */
const SECOND_PROBE_TTL = 90_000
const secondDetecting = ref(false)

/** 二采状态是什么时候问回来的（给界面一句"刚检过"的凭据） */
const secondProbedText = computed(() => {
  if (!secondProbedAt.value) return '还没检测'
  const d = new Date(secondProbedAt.value)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss} 检测`
})

/** 这次检测的结果：有几段真有二采成片（检测失败时是 null） */
const secondClipCount = computed(() =>
  prodRows.value.filter((r) => r.second.hasClip).length
)

async function detectSecond(force = false) {
  if (secondDetecting.value || exportSource.value !== 'second') return
  const fresh =
    !!secondProbedAt.value && Date.now() - secondProbedAt.value < SECOND_PROBE_TTL
  if (force || !fresh) {
    secondDetecting.value = true
    try {
      await probeSecond()
    } finally {
      secondDetecting.value = false
    }
  }
  /*
   * 检测回来才知道哪段有一采 latent：把不可勾的段从二采勾选里摘掉。
   * 留着它们会让主按钮写「导出二采 4 段」，实际却 0 个文件。
   */
  const kept = prunePickable('second')
  // 只补一次：用户自己调整过的勾选不能被检测结果覆盖
  if (!kept.length) pickWithClips('second')
}

// 切到二采就检一次；切回一采不动（一采那份勾选是用户刚才亲手挑的）
watch(exportSource, (src) => {
  if (src === 'second' && showSegExport.value) void detectSecond()
})

/** 当前勾选里，按当前来源真的有片的段数（导出按钮上直接说清楚） */
const pickedClipCount = computed(
  () => exportPicked.value.filter((i) => sourceStateOf(i).tone === 'success').length
)

/** 另一个来源勾了几段（两份互不影响，要让用户看得见） */
const exportOtherCount = computed(() => {
  const other: number[] = exportSource.value === 'second' ? picked.value : pickedSecond.value
  return other.length
})

/** 一采覆盖情况（没探测到缓存时别显示成「0/4 段有一采」，那是假话） */
const clipSummary = computed(() => {
  // 首轮探测还在跑：既不能说"0 段有片"，也不必说"还没探测到"
  if (productsPending.value) return `${views.value.length} 段 · 正在探测缓存…`
  if (!prodRows.value.length) return `${views.value.length} 段 · 还没探测到缓存`
  return `${prodFirstCount.value}/${prodRows.value.length} 段有一采`
})

/** 来源按钮上的计数；没探测到缓存时不编数字 */
function sourceLabel(src: { value: ExportSource; label: string }) {
  if (!prodRows.value.length) return src.label
  if (src.value === 'second') {
    // 没问过就是没问过：写「0/4」等于替对面断言"一段都没做二采"
    if (secondDetecting.value) return `${src.label}（检测中…）`
    if (!secondProbedAt.value) return src.label
    return `${src.label}（${prodSecondCount.value}/${prodRows.value.length}）`
  }
  return `${src.label}（${prodFirstCount.value}/${prodRows.value.length}）`
}

/** 导出目录一键复制：用户下一步多半要去文件管理器里看这些片 */
async function copyExportDir() {
  const dir = segExportResult.value?.exportDir
  if (!dir) return
  try {
    await navigator.clipboard.writeText(dir)
    message.success('已复制导出目录')
  } catch {
    message.warning('剪贴板不可用，请手动复制')
  }
}

/** 整片弹窗 */
const showFilm = ref(false)

/* ------------------------------------------------------------------ *
 * 成片留档：剧本台本地那一份
 *
 * ComfyUI 的 output 与缓存都不归剧本台管，清了就没了。留档把成片收进
 * 项目自己的 assets 目录（打包项目会一起带走），交付页这里只是它的入口。
 * ------------------------------------------------------------------ */

const showClips = ref(false)

function openClips() {
  showClips.value = true
  const pid = project.currentId
  if (pid) void clips.load(pid)
}

/** 字节数说人话：整片动辄几百兆，看 "123456789" 判断不出什么 */
function clipSize(bytes: number): string {
  if (!bytes) return '—'
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

async function removeClip(key: string, label: string) {
  const pid = project.currentId
  if (!pid) return
  try {
    await clips.remove(pid, key)
    message.success(`已删掉「${label}」这份留档（ComfyUI 上的原件没动）`)
  } catch (err) {
    message.error(`删除失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

// 切集要换一份留档清单：同一个组件实例会一直挂着，不跟着项目走就会串台
watch(
  () => project.currentId,
  (pid) => {
    if (pid) void clips.load(pid)
  },
  { immediate: true }
)

/** 段字段的权威值（终稿那一份） */
/**
 * 这个字段"算不算有内容"：两侧任一有字就算。
 *
 * 双栏之后不能再只看当前工作语言那一侧 —— 英文翻好了、中文没写（或反过来）
 * 都是正常状态，只按一侧判空会把它们标成"空的"。
 */
function fieldValue(key: string): string {
  return sideText(key, 'zh') || sideText(key, 'en')
}

/* ------------------------------------------------------------------ *
 * 草稿式编辑：失焦才写库
 *
 * 为什么要带「基线」：段字段在别处也能改 —— ④ 补全页生成、AI 修复、
 * 另一个窗口里手改。只存"我输入的值"不够，提交时分不清"库里的值变了"
 * 是别人改的、还是我自己上一次提交的结果。基线 = 开始编辑那一刻库里的值，
 * 三者一对比就知道有没有人插进来。
 * ------------------------------------------------------------------ */

interface FieldDraft {
  value: string
  /** 开始编辑时库里的值 */
  base: string
}

const drafts = ref<Record<string, FieldDraft>>({})
/*
 * 草稿键带上语言：`段 | zh|en | 字段`。
 *
 * 双栏之后同一个字段在屏上同时有两格，只按「段|字段」存会让两侧互相覆盖 ——
 * 在英文格里打一个字，中文格跟着变，提交时还会把两边写成同一份。
 */
const draftKey = (groupId: ID, key: string, lang: Lang) => `${groupId}|${lang}|${key}`

/** 库里某一侧的权威值（不是草稿）。zh = 中文工作稿，en = 英文终稿 */
function libValue(key: string, lang: Lang): string {
  const v = active.value
  if (!v) return ''
  const side = lang === 'en' ? v.fieldsEn : v.fields
  return side?.[key] ?? ''
}

function draftOf(groupId: ID, key: string, lang: Lang): string {
  const d = drafts.value[draftKey(groupId, key, lang)]
  if (d) return d.value
  return libValue(key, lang)
}

function onDraft(groupId: ID, key: string, lang: Lang, value: string) {
  const k = draftKey(groupId, key, lang)
  const prev = drafts.value[k]
  drafts.value = {
    ...drafts.value,
    [k]: { value, base: prev?.base ?? libValue(key, lang) }
  }
}

/**
 * 这个字段是否有"别人先改了"的冲突：
 * 我动过它（value ≠ base），而库里的值也变了（≠ base 且 ≠ 我的输入）。
 */
function draftConflict(groupId: ID, key: string, lang: Lang): boolean {
  const d = drafts.value[draftKey(groupId, key, lang)]
  if (!d || d.value === d.base) return false
  const lib = libValue(key, lang)
  return lib !== d.base && lib !== d.value
}

/** 放弃自己的输入，换成库里（别处写入）的值 */
function adoptLibValue(groupId: ID, key: string, lang: Lang) {
  const k = draftKey(groupId, key, lang)
  const next = { ...drafts.value }
  delete next[k]
  drafts.value = next
}

async function commitField(groupId: ID, key: string, lang: Lang, by: FieldSideBy = 'user') {
  const k = draftKey(groupId, key, lang)
  const d = drafts.value[k]
  if (!d) return
  const next = { ...drafts.value }
  delete next[k]
  drafts.value = next

  const pid = project.currentId
  if (!pid) return

  const lib = libValue(key, lang)
  // 值没变就没有写库的必要（也避免无谓地把别人的改动时间戳刷掉）
  if (d.value === lib) return
  const conflicted = d.value !== d.base && lib !== d.base

  /*
   * 写到**这一格对应的那一侧**：中文格写 zh、英文格写 en。
   *
   * 原来是"写当前工作语言那一侧"—— 双栏之后这条规则会变成：在英文格里改，
   * 却把中文稿覆盖了，而且界面上看不出任何变化（改的是看不见的另一侧）。
   *
   * by 记下是谁写的：手打的写 user，「AI 写」走同一条提交路径但要写 ai ——
   * 靠这个才能在字段头上区分"手改"和"AI 生成"，不再一律当成人工锁定。
   */
  const side = lang
  if (key === 'summary') await assembly.setSummary(pid, groupId, d.value, side, by)
  else await assembly.setField(pid, groupId, key, d.value, side, by)

  if (conflicted) {
    message.warning(
      `${key} 在别处被改过，已按你这里的版本保存；想用对方的值请点字段上的「采用新值」`,
      { duration: 6000 }
    )
  }
}

/** 切换段 / 切走 tab 之前把未提交的草稿落库 */
async function commitAll() {
  const v = active.value
  if (!v) return
  const prefix = `${v.group.id}|`
  const pending = Object.keys(drafts.value).filter((k) => k.startsWith(prefix))
  for (const k of pending) {
    // 键是 `段 | 语言 | 字段`，这里只剥掉段号，语言和字段名都得带回去
    const [lang, key] = k.slice(prefix.length).split('|')
    await commitField(v.group.id, key, (lang as Lang) ?? 'zh')
  }
}

watch(
  () => active.value?.group.id,
  async (_next, prev) => {
    if (prev) await commitAll()
  }
)

/**
 * 离开交付 tab（组件是 v-show 常驻的，不会卸载）也要落库。
 * 不落的话输入框里的内容停在草稿里，切回来看着还在、实际没存进后端，
 * 另一个窗口读到的就是旧值 —— 这就是"两处数据不一样"的来源。
 */
watch(
  () => props.active,
  async (now, before) => {
    if (before && !now) await commitAll()
  }
)

/** 切项目 / 离开工作台会把组件卸载掉，草稿得抢在之前发出去 */
onBeforeUnmount(() => {
  window.removeEventListener('resize', autosizeAll)
  void commitAll()
})

/* ---------------- 存稿来源 ---------------- */

/**
 * 这一侧有存稿时，是谁写进去的。
 *
 * 缺 `by` 的是早期版本或程序同步 —— 不能据此断言"人工锁定"：
 * AI 生成的摘要曾经也被当成手改。
 */
function sideOrigin(
  key: string,
  lang: Lang
): { label: string; cls: string; title: string } | null {
  const v = active.value
  if (!v) return null
  const side = assembly.fieldSide(v.group.id, key, lang)
  if (!side?.v) return null
  if (side.by === 'user') {
    return { label: '手改', cls: 'warn', title: '这一侧是人工改的，引擎和 AI 都不会自动覆盖' }
  }
  if (side.by === 'ai') return { label: 'AI 写', cls: 'info', title: '这一侧是模型生成的' }
  return { label: '已写入', cls: 'mute', title: '这一侧有存稿；早期版本写入的，没记下来源' }
}


function rowsFor(groupId: ID, key: string, lang: Lang) {
  const text = draftOf(groupId, key, lang)
  // 空字段给两行放提示语；有内容就按内容行数来 ——
  // 一刀切「最少两行」会让一行字的字段白占 19px，六个字段就是一百多像素的空跑道
  if (!text.trim()) return 2
  return Math.min(18, Math.max(1, text.split('\n').length))
}

/**
 * 文本框高度按内容实测。
 *
 * rows 只能数换行符，可长段落是"软折行"的：一行 200 字的 description 在 1150px
 * 宽的条里折成三行，rows=1 会把后两行直接裁掉（看起来像内容丢了）。
 * scrollHeight 才是真实高度，量它一次就好。
 */
function autosizeEl(el: HTMLTextAreaElement | null) {
  if (!el) return
  el.style.height = 'auto'
  // 60vh 封顶：再长的字段交给 textarea 自己滚，别把整页顶下去
  el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.6)}px`
}
function autosizeAll() {
  nextTick(() => {
    document
      .querySelectorAll<HTMLTextAreaElement>('#dl-fields textarea.dl-field-input')
      .forEach((el) => autosizeEl(el))
  })
}
function onFieldInput(groupId: ID, key: string, lang: Lang, e: Event) {
  const el = e.target as HTMLTextAreaElement
  onDraft(groupId, key, lang, el.value)
  autosizeEl(el)
}

/** 当前段某一侧的值（含未提交的草稿）——模板里少写几个字 */
function sideText(key: string, lang: Lang): string {
  const v = active.value
  return v ? draftOf(v.group.id, key, lang) : ''
}

/**
 * 名字徽章的颜色：两侧都空才算「空」（红），任一侧有冲突给「warn」。
 * 只按英文侧判空的话，还没本地化的项目会整页标红 —— 那是「还没做」，不是「做错了」。
 */
function fieldTone(key: string): 'plain' | 'empty' | 'warn' {
  const v = active.value
  if (!v) return 'plain'
  const zh = sideText(key, 'zh')
  const en = sideText(key, 'en')
  if (!zh.trim() && !en.trim()) return 'empty'
  if (draftConflict(v.group.id, key, 'zh') || draftConflict(v.group.id, key, 'en')) return 'warn'
  return 'plain'
}

/* ---------------- 锚点渲染：<Picture N> 缩略图 + 说话人 ---------------- */

/**
 * 交付字段默认按锚点渲染：`<Picture N>` 画成小缩略图、台词行画成
 * 「左边说话人头像 + 右边台词」。
 *
 * 只影响这一页的显示：提交给模型的仍是原文，点「原文」就切回 textarea 直接改字。
 */
const rawSides = ref<Set<string>>(new Set())
const rawKey = (key: string, lang: Lang) => `${key}|${lang}`

function isRawSide(key: string, lang: Lang) {
  return rawSides.value.has(rawKey(key, lang))
}

/** 这一侧有锚点、且没被切到原文 → 用渲染视图 */
function isRichSide(key: string, lang: Lang) {
  return hasPromptMarkup(sideText(key, lang)) && !isRawSide(key, lang)
}

function toggleSideRaw(key: string, lang: Lang) {
  const k = rawKey(key, lang)
  if (rawSides.value.has(k)) rawSides.value.delete(k)
  else rawSides.value.add(k)
  // 切回原文时 textarea 是新挂上的：量一次高度，否则软折行会被 rows 裁掉
  autosizeAll()
}

/** Picture N → 参考图（同一编号取第一张） */
const picturesById = computed(() => {
  const m = new Map<number, { url: string | null; name: string }>()
  for (const a of registry.assets) {
    if (a.pictureN > 0 && !m.has(a.pictureN)) {
      m.set(a.pictureN, {
        url: registry.assetUrl(a),
        name: a.label || a.originalName || `P${a.pictureN}`
      })
    }
  }
  return m
})

/** Subject N → 说话人（头像取它自己的参考图） */
const subjectsByN = computed(() => {
  const m = new Map<number, { url: string | null; name: string }>()
  for (const e of registry.entities) {
    if (e.subjectN == null) continue
    m.set(e.subjectN, {
      name: e.name,
      url: e.pictureN != null ? (picturesById.value.get(e.pictureN)?.url ?? null) : null
    })
  }
  return m
})

/* ---------------- 缩略图 / 头像点击预览 ---------------- */

/**
 * 和素材库、细节填充共用一层 AssetPreview：Esc / 点遮罩就回到原处，
 * 不用新开标签页（那会丢掉当前这一段和字段滚动位置）。
 */
const previewOpen = ref(false)
const previewAsset = ref<Asset | null>(null)
const previewHint = ref('')

/** 按「当前缩略图显示的那个 url」反查 Asset，保证预览的正是被点中的那张 */
function assetOfShownUrl(url: string | null | undefined): Asset | null {
  if (!url) return null
  // assetUrl 现在带 ?v= 破缓存；缩略图和这里可能差一拍版本号，按去掉 query
  // 后的地址比，别让「参考图刚重拼完点预览」变成「还没绑定参考图」。
  const bare = (u: string) => u.split('?')[0]
  const target = bare(url)
  return (
    registry.assets.find((a) => {
      const u = registry.assetUrl(a)
      return u !== null && (u === url || bare(u) === target)
    }) ?? null
  )
}

function openRichPreview(p: { kind: 'picture' | 'subject'; n: number }) {
  const shown =
    p.kind === 'picture' ? picturesById.value.get(p.n) : subjectsByN.value.get(p.n)
  const asset = assetOfShownUrl(shown?.url)
  if (!asset) {
    message.warning(
      p.kind === 'picture' ? `P${p.n} 还没绑定参考图` : `S${p.n} 还没绑定参考图`
    )
    return
  }
  previewAsset.value = asset
  previewHint.value = p.kind === 'picture' ? `交付字段 · P${p.n}` : `说话人 · S${p.n}`
  previewOpen.value = true
}

/* 弹窗 teleport 到 body：切到别的阶段 / 整个工作台失活时收掉，别浮在人家的页面上 */
watch(
  () => props.active,
  (now) => {
    if (!now) previewOpen.value = false
  }
)
onDeactivated(() => {
  previewOpen.value = false
})

/* 切段、切窗口宽度都会让同一段文字折成不同行数 —— 都要重量 */
watch([activeSegment, () => active?.value?.group.id], autosizeAll, { flush: 'post' })

/*
 * 切段不再触发任何探测：后台盯着多台 ComfyUI，结果有变化就同步一次到台账，
 * 页面按 revision 读到新行。选段只是换视图，不该让对面重新扫一遍缓存。
 */
onMounted(() => {
  autosizeAll()
  window.addEventListener('resize', autosizeAll)
})

/* ---------------- AI 修复 ---------------- */

async function applyPatches(patches: FixPatch[]) {
  const v = active.value
  const pid = project.currentId
  if (!v || !pid) return

  for (const p of patches) {
    // 交付是英文优先：AI 修复写英文侧
    const side: Lang = 'en'
    if (p.field === 'summary') await assembly.setSummary(pid, v.group.id, p.value, side, 'ai')
    else await assembly.setField(pid, v.group.id, p.field, p.value, side, 'ai')
  }

  // 清掉本段未提交的草稿，否则旧草稿会在失焦时把刚写入的值盖回去
  const prefix = `${v.group.id}|`
  const next = { ...drafts.value }
  for (const k of Object.keys(next)) if (k.startsWith(prefix)) delete next[k]
  drafts.value = next

  message.success(`已应用 ${patches.length} 项修复`)
}

const SOURCE_LABEL: Record<string, string> = {
  derived: '引擎派生',
  llm: '模型生成',
  manual: '人工填写'
}

/**
 * 字段来源对应的胶囊样式。
 * 原来是 script 里硬编码的两个色值（#eaf0ff / #e9f7ef），和全站令牌是两套；
 * 现在统一成 .chip 变体：派生=信息蓝、模型=通过绿、人工=中性灰。
 */
const SOURCE_CHIP: Record<string, string> = {
  derived: 'info',
  llm: 'ok',
  manual: 'mute'
}

/**
 * 字段分组（主体 / 叙事 / 画面 / 声音 / 其他）。
 *
 * 分组是纯函数（domain/fieldGroups），这里只负责把 schema 喂进去 ——
 * 目录、导出预览以后要分组时用同一套口径，别各写一份。
 */
const fieldGroups = computed(() => groupFields(schema.value))

/** 这一组里还空着几个字段：卡头上直接说"这组还缺 2 个" */
function groupEmptyCount(g: { fields: FieldSchema[] }): number {
  return g.fields.filter((f) => !fieldValue(f.key).trim()).length
}

/** 检查卡头上的计数（错误 / 警告分开数，别混成一个数字） */
function countLevel(list: Array<{ level: string }>, level: 'error' | 'warn'): number {
  return list.filter((i) => i.level === level).length
}

/** 调阶段三的同一个补全流程：模型补全 llm 字段，写回本页可继续手工微调 */
async function fillSegments(targets: typeof views.value) {
  // 与 ④ 页同一条门禁：③ 有结构错误时补出来的字段，修完段又全过期
  if (!gate.gates.assemble.passed) {
    message.error(`还不能生成字段：${gate.gates.assemble.errors[0] ?? ''}`, { duration: 8000 })
    return
  }
  if (!provider.ready) {
    message.warning('请先配置模型供应商')
    return
  }
  if (!targets.length || !project.currentId) return

  const tasks = targets.map((v) => ({
    id: v.group.id,
    schema: schema.value,
    beats: v.beats,
    entities: registry.entities,
    seamFromPrev: v.seam,
    nextSeam: v.nextSeam,
    // 上下文用交付口径那份：英文优先，让模型看到的是最全的那一份
    existing: {
      ...v.delivery,
      summary: assembly.getSummary(v.group.id, 'en') || v.delivery.summary || ''
    },
    frames: v.frames,
    index: views.value.findIndex((x) => x.group.id === v.group.id)
  }))

  const res = await pipeline.fillSegments(
    tasks,
    settings.value,
    async (taskId, fields, err) => {
      if (err) return
      const summary = fields.summary
      const rest: Record<string, string> = { ...fields }
      delete rest.summary
      // 交付补全生成的是英文，写英文侧
      const side: Lang = 'en'
      if (summary) await assembly.setSummary(project.currentId!, taskId, summary, side, 'ai')
      if (Object.keys(rest).length)
        await assembly.setFields(project.currentId!, taskId, rest, side, 'ai')
    },
    2,
    'en'
  )

  if (res.failed) message.warning(`成功 ${res.ok} 段，失败 ${res.failed} 段`)
  else message.success(`${res.ok} 段已补全`)
}

function genSummary() {
  if (active.value) void fillSegments([active.value])
}

function genAllSummaries() {
  void fillSegments(views.value)
}

/* ------------------------------------------------------------------ *
 * 单字段 AI
 *
 * 整段补全（段头那颗）是"这段我还没写，先铺一版"；这里这颗是
 * "六段里只有声景不满意，重写这一段这一项"。两者都得有 ——
 * 前者一次六字段会顺手改掉已经调好的两句，后者才敢反复点。
 *
 * 实现上复用同一条补全流程（同一份提示词、同一套字段规则），
 * 只是把 schema 收窄到这一个字段：模型看到的上下文完全一样，
 * 所以不会出现"单独生成"和"整段生成"两种口径。
 * ------------------------------------------------------------------ */

/** 正在生成哪一格：`groupId|fieldKey` */
const aiField = ref('')

const AI_FIELD_PRESETS: Record<string, string[]> = {
  summary: ['别重复台词', '点明主体保留自哪张参考图'],
  retention_analysis: ['说明悬念落在哪一拍', '别用夸张的宣传语'],
  detailed_description: ['逐拍写，不要概括', '补上光线与质感', '台词拍别写动作'],
  overall_soundscape: ['补上环境底噪', '别写配乐', '台词段：留出说话的气口'],
  non_diegetic_music: ['这段不要配乐，填 N/A', '给一段克制的弦乐']
}

async function genField(f: FieldSchema, brief = '', lang: Lang = 'en') {
  const v = active.value
  if (!v || !project.currentId || f.source !== 'llm') return
  if (!gate.gates.assemble.passed) {
    message.error(`还不能生成字段：${gate.gates.assemble.errors[0] ?? ''}`, { duration: 8000 })
    return
  }
  if (!provider.ready) {
    message.warning('请先配置模型供应商')
    return
  }

  const busyKey = `${v.group.id}|${f.key}|${lang}`
  aiField.value = busyKey
  try {
    const fields = await pipeline.runSegmentFill(
      {
        schema: [f],
        groupBeats: v.beats,
        entities: registry.entities,
        seamFromPrev: v.seam,
        nextSeam: v.nextSeam,
        existing: {
          ...(lang === 'en' ? v.fieldsEn : v.fields),
          summary: assembly.getSummary(v.group.id, lang) || ''
        },
        segmentIndex: views.value.findIndex((x) => x.group.id === v.group.id),
        segmentTotal: views.value.length,
        frames: v.frames,
        requirement: brief.trim() || undefined
      },
      // 生成哪一侧就按哪种语言要求模型：在英文格里点「AI 写」却吐中文，
      // 是双栏里最容易踩的坑（模型只看 settings，不看你要填哪一格）
      { ...settings.value, workLanguage: lang }
    )
    const value = (fields[f.key] ?? '').trim()
    if (!value) throw new Error('模型没有返回这一项内容')
    // 走草稿 → 提交：和手打一样落库，但来源记成 ai —— 字段头上要能区分出来
    onDraft(v.group.id, f.key, lang, value)
    await commitField(v.group.id, f.key, lang, 'ai')
    message.success(`${fieldLabel(f)} 已生成${lang === 'en' ? '（英文）' : ''}`)
  } catch (e) {
    message.error((e as Error).message || '生成失败', { duration: 8000 })
  } finally {
    aiField.value = ''
  }
}

function copyText(text: string) {
  navigator.clipboard.writeText(text)
  message.success('已复制')
}

function exportJson() {
  return assembly.exportAssembly(views.value, schema.value, settings.value)
}

/**
 * 预览框里那份 JSON。
 *
 * 模板里直接写 `:value="exportJson()"` 的话，**每一次重渲染**都会把整份交付包
 * 重新序列化一遍（几十段 × 每段全字段），滚动、切换 tab 都会触发。
 * computed 只在 views/schema/settings 真变时才重算。
 */
const exportJsonText = computed(() => exportJson())

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

function download() {
  downloadBlob(
    new Blob([exportJson()], { type: 'application/json' }),
    `${project.current?.name ?? 'segments'}-deliverable.json`
  )
  message.success('已导出')
}

/* ---------------- 导出弹窗（选类型 + 选段，都在弹窗里） ---------------- */

type ExportKind = 'clips' | 'pack'

/**
 * 导出是一个独立的弹窗：先选"导什么"，再在里面选"哪几段"。
 *
 * 以前是两条路——顶部「导出」只出导演包、且段是写死的全片；「分段导出」要
 * 先回左侧列表勾选。同一件事被拆成两处，用户很容易在左侧勾了半天、
 * 又点了顶部那个（它根本不管勾选），或者反过来。
 */
const exportKind = ref<ExportKind>('clips')

function openExportDialog(kind: ExportKind = exportKind.value, pick: 'all' | 'keep' = 'all') {
  exportKind.value = kind
  openSegExport(undefined, pick)
  // 上次停在二采：这次打开同样要先检一遍，不能拿上一批旧结果让人挑
  if (showSegExport.value && exportSource.value === 'second') void detectSecond()
}

/** 段详情里的「导出这段」：带上这一段的链，打开同一个弹窗 */
function openExportOne(index: number) {
  exportKind.value = 'clips'
  openSegExport([index], 'keep')
  if (showSegExport.value && exportSource.value === 'second') void detectSecond()
}

/* ---------------- 导演包导出 ---------------- */

const packWidth = ref(DEFAULT_OUTPUT_WIDTH)
const packHeight = ref(DEFAULT_OUTPUT_HEIGHT)
const packBusy = ref(false)

watch(
  () => [settings.value.outputWidth, settings.value.outputHeight],
  ([w, h]) => {
    packWidth.value = Number(w) || DEFAULT_OUTPUT_WIDTH
    packHeight.value = Number(h) || DEFAULT_OUTPUT_HEIGHT
  },
  { immediate: true }
)

const packInput = computed<PackBuildInput>(() => ({
  projectName: project.current?.name ?? '',
  settings: settings.value,
  // 段级参考素材（关键帧 / 音视频）也在这里摊平，与运行台共用同一份实现
  segments: views.value.map((v) =>
    packSegmentOf(v, schema.value, registry.entityById, registry.assets, settings.value)
  ),
  assets: registry.assets,
  /*
   * 左侧「对齐下段」勾了任一段，才允许把段级 continuityToNext 写进包里（重抽专用）。
   * 默认关：首跑没有下一段首帧缓存，写了节点会在 Phase 1 之前直接中止。
   * 它与段间引导（引用上段 / continuityEnabled，由每段 refPrev 决定）互不影响。
   * 三处构造 timeline 的地方（交付页 / 运行台 / 产物页兜底）口径必须一致。
   */
  weldSeams: views.value.some((v) => v.alignToNext === true),
  width: packWidth.value,
  height: packHeight.value
}))

/**
 * 素材本体（参考图 / 关键帧 / 音视频）有没有补进内存。
 *
 * 它只服务「导演包」：pack 里 `if (!a.blob) continue`，缺 blob 的参考图会被
 * 静默丢掉，所以打包前必须补、打包前的 warnings 也必须等补完再算（否则
 * 会误报"没有上传任何素材"）。但它和首屏无关 —— 以前在 onMounted 里 await，
 * 一集几十个素材全量下载完才放人进页面，纯属白等。
 * 现在改成挂载后后台补 + 导出前再确保一次。
 */
const assetsReady = computed(() => registry.blobsReady)

/** 导出前就把问题摆出来，别等导入端静默清空槽位才发现 */
const packWarnings = computed(() => {
  if (!views.value.length) return []
  // 图片本体还没补回来时算出来的警告是假的（会误报"没有上传任何素材"）
  if (!assetsReady.value) return []
  try {
    return buildDirectorPack(packInput.value).warnings
  } catch {
    return []
  }
})

/** 每段对面会显示的秒数（24fps 重算后的帧数要能对上） */
const packTotalSec = computed(() =>
  views.value.reduce((s, v) => s + preferredDurationSecFromFrames(v.frames), 0)
)

/* ---------------- 导出门禁：error 级问题不再静默放行 ---------------- */

/** 当前交付页上全部 error 级问题（段级 + 全片级） */
const exportErrors = computed(() => {
  const out: Array<{ ruleId: string; message: string }> = []
  for (const v of views.value)
    for (const i of v.issues) if (i.level === 'error') out.push(i)
  for (const i of globalIssues.value) if (i.level === 'error') out.push(i)
  return out
})

const showPackConfirm = ref(false)

async function exportPack() {
  if (!views.value.length) return
  if (exportErrors.value.length) {
    showPackConfirm.value = true
    return
  }
  await doExportPack()
}

async function doExportPack() {
  packBusy.value = true
  busy.begin('pack-export', '正在打导演包')
  try {
    // 打包要的是素材本体：后台那次可能还没下完，这里再确保一次（幂等）
    if (!registry.blobsReady) await registry.hydrateAssetBlobs()
    const w = snapCanvas(packWidth.value, DEFAULT_OUTPUT_WIDTH)
    const h = snapCanvas(packHeight.value, DEFAULT_OUTPUT_HEIGHT)
    packWidth.value = w
    packHeight.value = h
    if (project.currentId) await project.updateSettings({ outputWidth: w, outputHeight: h })

    const res = await buildDirectorPackZip({ ...packInput.value, width: w, height: h })
    downloadBlob(res.blob, res.filename)
    message.success(res.warnings.length ? `导演包已导出（${res.warnings.length} 条提醒）` : '导演包已导出')
  } catch (err) {
    message.error(`导演包导出失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    packBusy.value = false
    busy.end('pack-export')
  }
}

function openSchema() {
  // project.fieldSchema 是响应式数组（Proxy），structuredClone 会抛 DataCloneError
  schemaDraft.value = deepClone(schema.value)
  showSchema.value = true
}

async function saveSchema() {
  await project.updateFieldSchema(schemaDraft.value)
  showSchema.value = false
  message.success('字段 Schema 已保存')
}

function addSchemaRow() {
  schemaDraft.value.push({
    key: `field_${schemaDraft.value.length + 1}`,
    label: '',
    order: schemaDraft.value.length + 1,
    source: 'manual',
    editable: true,
    required: false,
    lang: 'any'
  })
}

function moveSchema(idx: number, dir: -1 | 1) {
  const to = idx + dir
  if (to < 0 || to >= schemaDraft.value.length) return
  const arr = schemaDraft.value
  ;[arr[idx], arr[to]] = [arr[to], arr[idx]]
}
</script>

<template>
  <div style="height: 100%; display: flex; flex-direction: column">
    <div class="panel-head dl-head" style="border-radius: 0">
      <div class="row" style="gap: 10px; flex-wrap: wrap; min-width: 0">
        <span class="dl-title">交付</span>
        <n-tag size="small" :bordered="false">{{ views.length }} 段</n-tag>
        <!--
          以前这里是「中文工作稿 / 英文终稿」二选一 —— 但双栏之后两侧同时在屏上，
          再挂一个"当前是哪份"的牌子只会让人以为另一侧是废的。
          改成报**英文终稿的覆盖进度**：跑片提交的是英文，缺几段才是真问题。
        -->
        <n-tag v-if="!views.length" size="small" :bordered="false" type="warning">中文工作稿</n-tag>
        <n-tag
          v-else-if="enReadyCount === views.length"
          size="small"
          type="success"
          :bordered="false"
        >
          英文终稿
        </n-tag>
        <n-tag
          v-else
          size="small"
          :type="enReadyCount ? 'warning' : 'default'"
          :bordered="false"
          :title="'英文终稿还没翻完的段，跑片时会用中文工作稿顶上'"
        >
          {{ enReadyCount ? `英文 ${enReadyCount}/${views.length} 段` : '仅中文（未本地化）' }}
        </n-tag>
        <n-tag v-if="stats.errors" size="small" type="error" :bordered="false">
          {{ stats.errors }} 个错误
        </n-tag>
        <n-tag v-if="stats.warns" size="small" type="warning" :bordered="false">
          {{ stats.warns }} 个警告
        </n-tag>
        <!--
          探测没回来时不能说「一采 0/6 段」—— 那是把"还没问"说成"问过了没有"。
          段表本身（帧数/秒数）来自本地组合，照常显示。
        -->
        <n-tag v-if="productsPending" size="small" :bordered="false">正在探测产物…</n-tag>
        <template v-else>
          <!--
            探测没回来时写「一采 0/284」等于把"没问到"说成"一段都没出片"。
            所以只有真问到过才报数，否则明说「未探到」。
          -->
          <n-tag v-if="prodRows.length && prodProbed" size="small" type="success" :bordered="false">
            一采 {{ prodFirstCount }}/{{ prodRows.length }}
          </n-tag>
          <!-- 后台正在把结果同步进台账：不是"没片"，别用 0/N 吓人 -->
          <n-tag v-if="prodSyncing" size="small" :bordered="false" :title="'后台正在同步各台 ComfyUI 的产物结果'">
            后台同步中…
          </n-tag>
          <n-tag
            v-else-if="prodRows.length"
            size="small"
            type="warning"
            :bordered="false"
            :title="prodError || '产物状态没取到：点「重新探测」再试一次'"
          >
            一采 未探到
          </n-tag>
          <!--
            二采是**进了导出弹窗才现问**的（首屏不问，省掉两轮按段扫盘）。
            没问过就别写「二采 0/6」—— 那读起来是"一段都没做"，而事实是"没问"。
          -->
          <n-tag v-if="prodRows.length && secondProbedAt" size="small" type="info" :bordered="false">
            二采 {{ prodSecondCount }}/{{ prodRows.length }}
          </n-tag>
          <n-tag v-if="prodStaleCount" size="small" type="warning" :bordered="false">
            {{ prodStaleCount }} 段缓存在旧内容上
          </n-tag>
          <!--
            绑定那台没响应、换了另一台读同一份共享缓存：说清楚"是经谁读到的"，
            否则用户会疑惑「这台明明关了，怎么还有片、还能导出」。
          -->
          <n-tag
            v-if="servedFallback"
            size="small"
            type="warning"
            :bordered="false"
            :title="`${baseUrl} 没响应，产物是从 ${servedBase} 读到的（几台服务指向同一个 output，缓存是同一份）`"
          >
            经 {{ hostOf(servedBase) }} 读取
          </n-tag>
        </template>
      </div>
      <div class="row" style="gap: 8px; flex-wrap: wrap; justify-content: flex-end; margin-left: auto">
        <n-button
          size="small"
          title="这一集的产物缓存目录：生成时自动绑定，剧集改名也不换目录"
          @click="openBind"
        >
          缓存目录
          <span class="tag-chip bind-chip" :class="{ ok: bindingReady }" style="margin-left: 6px">
            {{ bindingText }}
          </span>
        </n-button>
        <n-button
          size="small"
          :loading="prodLoading"
          title="重新读一遍 ComfyUI 缓存：段号与缓存槽是否还对得上"
          @click="refreshProducts(true)"
        >
          重新探测
        </n-button>
        <n-button size="small" :disabled="!films.length" @click="showFilm = true">
          整片成片
          <span v-if="films.length" class="tag-chip" style="margin-left: 6px">{{ films.length }}</span>
        </n-button>
        <n-button
          size="small"
          :title="
            clips.count
              ? `剧本台里存了 ${clips.count} 份成片（分段 + 整片），换台机器、清对面缓存都不影响`
              : '把成片在剧本台留一份：导出时自动收，也可以在这里补'
          "
          @click="openClips"
        >
          留档
          <span v-if="clips.count" class="tag-chip is-clip" style="margin-left: 6px">
            {{ clips.count }}
          </span>
        </n-button>
        <n-button size="small" @click="openSchema">字段配置</n-button>
        <n-button
          size="small"
          type="warning"
          ghost
          :disabled="!active || !fixableCount || !provider.ready"
          @click="showFix = true"
        >
          AI 修复问题{{ fixableCount ? `（${fixableCount}）` : '' }}
        </n-button>
        <n-button size="small" :disabled="!views.length || !provider.ready" @click="genAllSummaries">
          全部段 AI 生成
        </n-button>
        <n-button
          size="small"
          type="primary"
          :disabled="!views.length || productsPending"
          :title="
            !views.length
              ? '还没有可交付的段：先去「③ 组合与缝合」生成方案'
              : productsPending
                ? '正在探测产物：等这一段问完再导出（不然段表显示的全是「未渲染」）'
                : `打开导出弹窗：选类型（分段成片 / 导演包）与要导出的段，共 ${views.length} 段`
          "
          @click="openExportDialog()"
        >
          导出
        </n-button>
      </div>
    </div>

    <!-- 统一运行参数：一条通栏，作用于本集所有段（不是"这一次运行"的草稿） -->
    <details v-if="views.length" class="pipe-bar">
      <summary class="pipe-head">
        <span class="pipe-title">统一运行参数</span>
        <!-- 模板切换紧跟标题从左侧排；只有「展开 / 收起」留在最右 -->
        <span class="pipe-tpl" @click.stop>
          <n-select
            size="tiny"
            :value="boundTemplateId"
            :options="templateOptions"
            placeholder="选择模板"
            style="width: 168px"
            @update:value="(v: string | null) => onSelectTemplate(v)"
          />
          <n-button size="tiny" @click="openSaveTemplate">另存为模板</n-button>
        </span>
        <span class="tag-chip pipe-chip" :class="{ ok: pipeReady }">{{ pipeSummary }}</span>
        <span class="muted pipe-hint">本集所有段共用一套 · 改完立即写回运行配置</span>
        <span class="pipe-toggle"></span>
      </summary>

      <div class="pipe-groups">
        <!-- 一采：一次采样的全部旋钮，按「模型与采样 / 调度 / 画布」三段收进来 -->
        <section class="mod mod-first mod-tall">
          <header class="mod-head">
            <span class="mod-tag">1</span>
            <span class="mod-title">一采参数</span>
            <InfoTip size="sm" :width="280" text="三个运行按钮都要先走这一段。" />
            <span class="mod-meta mono">{{ pipe.width }} × {{ pipe.height }}</span>
          </header>
          <div class="mod-body">
            <div class="fieldset">
              <div class="fieldset-head">模型与采样</div>
              <div class="pipe-grid">
                <label class="param">
                  <span>模型口</span>
                  <n-select
                    size="small"
                    :value="pipe.runModel"
                    :options="runModelOptions.map((s) => ({ label: s, value: s }))"
                    @update:value="(v: string) => setPipe({ runModel: v })"
                  />
                </label>
                <label class="param">
                  <span>种子</span>
                  <n-input-number
                    size="small"
                    :show-button="false"
                    :value="pipe.seed"
                    :disabled="pipe.randomSeed"
                    @update:value="(v: number | null) => setPipe({ seed: v ?? 0 })"
                  />
                </label>
                <label class="param">
                  <span>随机种子</span>
                  <n-switch
                    size="small"
                    :value="pipe.randomSeed"
                    @update:value="(v: boolean) => setPipe({ randomSeed: v })"
                  />
                </label>
                <label class="param">
                  <span>步数</span>
                  <n-input-number
                    size="small"
                    :min="1"
                    :max="200"
                    :value="pipe.steps"
                    @update:value="(v: number | null) => setPipe({ steps: v ?? 1 })"
                  />
                </label>
                <label class="param">
                  <span>CFG</span>
                  <n-input-number
                    size="small"
                    :min="0"
                    :max="30"
                    :step="0.05"
                    :value="pipe.cfg"
                    @update:value="(v: number | null) => setPipe({ cfg: v ?? 1 })"
                  />
                </label>
                <label class="param">
                  <span>采样器</span>
                  <n-select
                    size="small"
                    filterable
                    :value="pipe.sampler"
                    :options="samplerOptions.map((s) => ({ label: s, value: s }))"
                    @update:value="(v: string) => setPipe({ sampler: v })"
                  />
                </label>
                <label class="param">
                  <span>调度器</span>
                  <n-select
                    size="small"
                    filterable
                    :value="pipe.scheduler"
                    :options="schedulerOptions.map((s) => ({ label: s, value: s }))"
                    @update:value="(v: string) => setPipe({ scheduler: v })"
                  />
                </label>
              </div>
            </div>

            <div class="fieldset">
              <div class="fieldset-head">调度曲线</div>
              <div class="pipe-grid">
                <label class="param">
                  <span>shift 视频</span>
                  <n-input-number
                    size="small"
                    :min="0.01"
                    :max="100"
                    :step="0.5"
                    :value="pipe.shiftVideo"
                    @update:value="(v: number | null) => setPipe({ shiftVideo: v ?? 12 })"
                  />
                </label>
                <label class="param">
                  <span>shift 音频</span>
                  <n-input-number
                    size="small"
                    :min="0.01"
                    :max="100"
                    :step="0.5"
                    :value="pipe.shiftAudio"
                    @update:value="(v: number | null) => setPipe({ shiftAudio: v ?? 3 })"
                  />
                </label>
                <label class="param">
                  <span>用 sigmas</span>
                  <n-switch
                    size="small"
                    :value="pipe.useSigmas"
                    @update:value="(v: boolean) => setPipe({ useSigmas: v })"
                  />
                </label>
                <label class="param param-wide">
                  <span>sigmas</span>
                  <n-input
                    size="small"
                    :value="pipe.sigmas"
                    placeholder="留空 = 不动图上现有调度；例：0.85, 0.5（1 步）"
                    @update:value="(v: string) => setPipe({ sigmas: v })"
                  />
                </label>
                <div v-if="pipe.sigmas.trim()" class="param-hint">
                  接了 sigmas 之后步数 = 条数 − 1 =
                  <b>{{ sigmasStepCount(pipe.sigmas) }}</b> 步，上面那个「步数」不再参与调度。
                </div>
              </div>
            </div>

            <div class="fieldset">
              <div class="fieldset-head">
                画布与任务
                <InfoTip
                  size="sm"
                  :width="340"
                  text="宽高由「密度 ÷ 比例」反解并按 32 取整（导演包会 snap 到 32）；改比例保持密度不变。&#10;帧率 / 总帧数 / 参考图上限在运行页。"
                />
              </div>
              <div class="pipe-grid">
                <label class="param param-wide">
                  <span>任务类型</span>
                  <n-select
                    size="small"
                    :value="pipe.taskType"
                    :options="taskTypeOptions"
                    @update:value="(v: string) => setPipe({ taskType: v })"
                  />
                </label>
                <!-- 画布就在一采里：只给一个密度，右边直接读出分辨率 -->
                <label class="param param-wide canvas-line">
                  <span>像素密度</span>
                  <div class="canvas-row">
                    <n-input-number
                      size="small"
                      class="canvas-mp"
                      :min="0.1"
                      :max="16"
                      :step="0.1"
                      :value="mpValue"
                      @update:value="(v: number | null) => setPipeMegapixels(v)"
                    />
                    <span class="canvas-unit">MP</span>
                    <span class="canvas-arrow">→</span>
                    <span class="canvas-out mono">{{ pipe.width }} × {{ pipe.height }}</span>
                    <n-select
                      size="small"
                      class="canvas-ratio"
                      :value="ratioValue"
                      :options="ratioOptions"
                      @update:value="(v: string) => applyRatio(v)"
                    />
                  </div>
                </label>
              </div>
            </div>
          </div>
        </section>

        <!-- 二采：节点上只有模型口 / 种子 / 采样器 / sigmas / 放大尺寸这几样，所以只给这几样 -->
        <section class="mod mod-second">
          <header class="mod-head">
            <span class="mod-tag">2</span>
            <span class="mod-title">二采参数</span>
            <InfoTip
              size="sm"
              :width="400"
              :text="
                '跑不跑由底部三个运行按钮决定。\n\n' +
                `种子是节点内置的固定值（${SECOND_SEED_FIXED}），不跟一采的随机种子。调度器不参与 —— 二采恒走显式 sigmas，σ 的形状就是那串 sigmas 本身（换采样器只换解法，不改 σ）。\n\n` +
                `密度写在放大节点上，1.0 MP = 1024²（一采 ${pipe.width}×${pipe.height} → 二采 ${secondSize.width}×${secondSize.height}）；要精确 720p / 按倍率 / 指定尺寸，到交付页改同一个放大节点。`
              "
            />
            <span class="mod-meta mono">
              {{ secondSize.width }} × {{ secondSize.height }}
            </span>
          </header>
          <div class="mod-body">
            <div class="fieldset">
              <div class="fieldset-head">模型与采样</div>
              <div class="pipe-grid">
                <label class="param">
                  <span>模型口</span>
                  <n-select
                    size="small"
                    :value="pipe.secondRunModel"
                    :options="secondRunModelOptions.map((s) => ({ label: s, value: s }))"
                    @update:value="(v: string) => setPipe({ secondRunModel: v })"
                  />
                </label>
                <label class="param">
                  <span>种子</span>
                  <n-input-number
                    size="small"
                    :min="0"
                    :step="1"
                    :value="pipe.secondSeed"
                    title="二采固定种子（节点内置 20240）：走自己的噪声场，不跟一采的种子，也不跟一采的「随机种子」"
                    @update:value="(v: number | null) => setPipe({ secondSeed: v ?? SECOND_SEED_FIXED })"
                  />
                </label>
                <label class="param">
                  <span>采样器</span>
                  <n-select
                    size="small"
                    :value="pipe.secondSampler"
                    :options="secondSamplerOptions"
                    title="二采自己的求解器。选「跟随一采」= 与一次采样同一个；节点未接 second_sigmas 时跟的是海螺二采默认的 euler"
                    @update:value="(v: string) => setPipe({ secondSampler: v })"
                  />
                </label>
                <!-- 二采没有步数输入：步数就是 sigmas 条数 − 1，这里只把它显示出来 -->
                <div class="param">
                  <span>步数</span>
                  <span class="readout mono" title="步数 = sigmas 条数 − 1">
                    {{ secondSteps }} 步
                  </span>
                </div>
              </div>
            </div>

            <div class="fieldset">
              <div class="fieldset-head">σ 与放大</div>
              <div class="pipe-grid">
                <label class="param param-wide">
                  <span>sigmas</span>
                  <n-input
                    size="small"
                    :value="pipe.secondSigmas"
                    placeholder="留空 = 用图上现有接线；例：0.85, 0.5（1 步）"
                    @update:value="(v: string) => setPipe({ secondSigmas: v })"
                  />
                </label>
                <!-- 二采的画布同理：一个密度，右边给放大后的分辨率 -->
                <label class="param param-wide canvas-line">
                  <span>像素密度</span>
                  <div class="canvas-row">
                    <n-input-number
                      size="small"
                      class="canvas-mp"
                      :min="0.1"
                      :max="16"
                      :step="0.1"
                      :value="secondMegapixelsShown"
                      @update:value="(v: number | null) => setSecondMegapixels(v)"
                    />
                    <span class="canvas-unit">MP</span>
                    <span class="canvas-arrow">→</span>
                    <span class="canvas-out mono">
                      {{ secondSize.width }} × {{ secondSize.height }}
                    </span>
                    <span class="canvas-times">×{{ secondSize.scale }}</span>
                  </div>
                </label>
              </div>
            </div>
          </div>
        </section>

        <!-- 选卡：右列第二块（二采下面）。多卡只有复制型，没有可调的切分 -->
        <section class="mod mod-cards mod-right2">
          <header class="mod-head">
            <span class="mod-tag">3</span>
            <span class="mod-title">选卡</span>
            <InfoTip
              size="sm"
              :width="380"
              :text="
                '复制型：每张卡装一份完整模型。\n勾几张就走几张，段按「段 n → 卡 n % 卡数」轮流落卡并走波前 —— 没有可调的切分。\n清缓存 = 提交前清掉本集这一跑的缓存（换 TE kernel / 量化后必清）。' +
                (cardsUnknown ? '\n当前没读到 ComfyUI 的可见卡数，勾选仍会原样写进 pipeline_cards。' : '')
              "
            />
            <span class="mod-meta mono">
              {{ cardPicked.length ? `${cardPicked.length} 张` : '单卡' }}
            </span>
          </header>
          <div class="mod-body">
            <div class="fieldset">
              <div class="fieldset-head">用哪几张</div>
              <div class="card-picks">
                <n-checkbox
                  v-for="c in cardList"
                  :key="c"
                  size="small"
                  :checked="cardPicked.includes(c)"
                  @update:checked="() => toggleCardPipe(c)"
                >
                  卡 {{ c }}
                  <!-- 配置里存着、但 ComfyUI 这次看不见：提交会被拦，先标出来 -->
                  <span v-if="visibleCardCount > 0 && c >= visibleCardCount" class="card-unseen">
                    不可见
                  </span>
                </n-checkbox>
                <!-- ComfyUI 没连上时读不到可见卡数：给个手填口，别让这一项变成死路 -->
                <n-input
                  v-if="!cardList.length"
                  size="small"
                  style="width: 140px"
                  :value="pipe.cards"
                  placeholder="0,1,2 或 关闭"
                  @update:value="(v: string) => setPipe({ cards: v })"
                />
                <span v-if="!cardList.length" class="card-empty">
                  {{
                    cardsReading
                      ? '正在读可见卡…'
                      : '没读到可见卡（ComfyUI 没连上）：点右边「重新读取」，或直接手填'
                  }}
                </span>
                <!-- 动作贴着勾选行右端，不另起一行（另起一行会空出一条假分隔） -->
                <span class="card-actions">
                  <n-button size="tiny" quaternary :loading="cardsReading" @click="refreshCards">
                    重新读取
                  </n-button>
                  <n-button size="tiny" quaternary :disabled="!cardPicked.length" @click="clearCards">
                    全不选（单卡）
                  </n-button>
                </span>
              </div>
            </div>

            <div class="fieldset">
              <div class="pipe-grid">
                <label class="param">
                  <span>当前</span>
                  <span class="readout mono">
                    {{ cardPicked.length ? '卡 ' + cardPicked.join(',') : '关闭（单卡原样）' }}
                  </span>
                </label>
                <label class="param">
                  <span>清缓存</span>
                  <n-switch
                    size="small"
                    :value="pipe.clearCacheOnSubmit"
                    @update:value="(v: boolean) => setPipe({ clearCacheOnSubmit: v })"
                  />
                </label>
              </div>
            </div>
          </div>
        </section>
        <!-- 模型配置：主 / B / C 三条支路各自的模型文件、LoRA 与 Star7 加速类型 -->
        <section class="mod mod-model">
          <header class="mod-head">
            <span class="mod-tag">4</span>
            <span class="mod-title">模型配置</span>
            <InfoTip
              size="sm"
              :width="460"
              :text="
                '三条支路是按导演节点的 model / model_b / model_c 连线反查出来的，不是按节点序号硬编码 —— 换一份工作流也对得上（实测导出图里主=1、模型 C=18、模型 B=22，按序号猜一定会串位）。\n\n' +
                '这里改的值写进这一集绑定的工作流模板，和交付页里改的是同一份；提交时一起套到图上。\n' +
                '本机没扫到模型清单时，下拉可以直接输入文件名。'
              "
            />
            <span class="mod-meta mono">
              {{
                modelRows.length
                  ? `${activeModelPort === 'model_b' ? '模型 B' : activeModelPort === 'model_c' ? '模型 C' : '主模型'} 在跑`
                  : '未导入工作流'
              }}
            </span>
          </header>
          <div class="mod-body">
            <div v-if="!modelRows.length" class="mod-note">
              当前模板还没有 API 工作流基线。补齐 API 工作流基线后，这里会按导演节点的三条模型口自动列出主模型 / 模型 B / 模型 C。
            </div>
            <div v-else class="model-matrix">
              <div class="mm-row mm-head">
                <span class="mm-label"></span>
                <span v-for="r in modelRows" :key="r.port" class="mm-col">
                  {{ r.label }}
                  <span v-if="r.port === activeModelPort" class="mm-live">当前</span>
                </span>
              </div>

              <div class="mm-row">
                <span class="mm-label">模型文件</span>
                <n-select
                  v-for="r in modelRows"
                  :key="r.port + '-unet'"
                  size="small"
                  filterable
                  tag
                  :value="r.unet || null"
                  :options="withCurrent(r.unet, unetCandidates)"
                  :disabled="!r.present"
                  :placeholder="r.present ? '选模型文件' : '这一路没有 loader 节点'"
                  @update:value="(v: string) => setModelKnob(r.port, 'unet', v)"
                />
              </div>

              <div class="mm-row">
                <span class="mm-label">LoRA</span>
                <n-select
                  v-for="r in modelRows"
                  :key="r.port + '-lora'"
                  size="small"
                  filterable
                  tag
                  :value="r.lora || null"
                  :options="withCurrent(r.lora, loraCandidates)"
                  :disabled="!r.loraKey"
                  :placeholder="r.loraKey ? '选 LoRA' : '这一路没接 LoRA'"
                  @update:value="(v: string) => setModelKnob(r.port, 'lora', v)"
                />
              </div>

              <div class="mm-row">
                <span class="mm-label">Star7 加速</span>
                <n-select
                  v-for="r in modelRows"
                  :key="r.port + '-accel'"
                  size="small"
                  filterable
                  :value="r.accel || null"
                  :options="withCurrent(r.accel, accelCandidates)"
                  :disabled="!r.chunkKey"
                  :placeholder="r.chunkKey ? '选加速类型' : '这一路没有 Star7 分块节点'"
                  @update:value="(v: string) => setModelKnob(r.port, 'accel', v)"
                />
              </div>
            </div>
            <p v-if="modelRows.length" class="mod-note">
              模型文件换的是 loader 上的 unet_name；LoRA 只换文件，强度仍在交付页里调；Star7 加速类型按支路各存一份（sm75 与 sm80+ 的档位不通用）。
            </p>
          </div>
        </section>

        <!-- 通用节点：不接在三条模型支路上的节点，点卡片配参数 -->
        <section class="mod mod-shared">
          <header class="mod-head">
            <span class="mod-tag">5</span>
            <span class="mod-title">通用节点</span>
            <InfoTip
              size="sm"
              :width="430"
              :text="
                '按导演节点的 model / model_b / model_c 连线反查，三条支路以外的节点归到这里：CLIP / VAE、采样、输出、预览等。\n' +
                '点卡片改参数，值写进这一集绑定的工作流模板，和交付页里的「通用」组是同一份。\n' +
                '放大节点不在这里 —— 它在「二采」里单独配。'
              "
            />
            <span class="mod-meta mono">{{ sharedNodes.length }} 个节点</span>
          </header>
          <div class="mod-body">
            <div v-if="!sharedNodes.length" class="mod-note">
              当前模板还没有 API 工作流基线。补齐 API 工作流基线后，这里会列出通用节点的参数卡片。
            </div>
            <div v-else class="shared-grid">
              <div
                v-for="n in sharedNodes"
                :key="n.key"
                class="shared-card"
                @click="openSharedNode(n)"
              >
                <div class="sc-title">{{ n.title }}</div>
                <div class="sc-type mono">{{ n.type }}</div>
                <div class="sc-foot">
                  <span>{{ n.params.length }} 个参数</span>
                  <span v-if="changedCount(n)" class="sc-changed">{{ changedCount(n) }} 项已改</span>
                  <span v-else class="sc-edit">点击配置</span>
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>

      <div class="pipe-foot" style="display: flex; align-items: center; gap: 4px">
        <span>输出 / 预览等通用节点在上面的卡片里配，和交付页是同一份</span>
        <InfoTip
          :width="420"
          :text="
            '选段后「批量进流水线」就是一次提交：勾中的段在同一份时间线里依次生成，未勾选的段缓存原样保留。\n' +
            '带「引用上段」的段在一采可以单段跑（上游不跑时沿用上次末帧），二采才按整条链补齐。' +
            (runCfg ? `参数写入「${runCfg.name}」。\n` : '\n') +
            '导演台剩下那批冷门参数（global_prompt、各种开关）在运行页的「导演台其余参数」里。'
          "
        />
        <n-button size="tiny" text type="primary" @click="router.push('/studio?view=comfy')">运行台 →</n-button>
      </div>
    </details>

    <div v-if="!views.length" class="empty" style="flex: 1">
      <div>还没有可交付的段，先到「阶段三 · 组合与缝合」生成方案</div>
    </div>

    <div v-else style="flex: 1; min-height: 0; display: flex">
      <!-- 段列表 + 批量条（竖排：批量条钉在顶部，下面的列表自己滚） -->
      <div class="seg-rail">
      <!-- 列头：说明下面每段的两个勾选框是什么，语义只写一次 -->
      <div class="seg-rail-head">
        <span>段连接 · 引用上段 / 对齐下段</span>
        <InfoTip
          size="sm"
          :width="360"
          text="引用上段：用上一段末帧起画，帧长吸附到 17k 家族（比不引用少 5 帧）；导演包会同时写入段间引导（continuityEnabled / continuityFromPrev），让导演台按同一条 17k 网格接住，这 5 帧不会再被加回来。切换会清掉副帧重新分摊，段头与导出包同步重算。&#10;对齐下段：导演节点的接缝焊接（锥形重绘衔接），要求下一段已有首帧视频缓存；新时间线首跑必须关，否则节点会在 Phase 1 之前中止。它与段间引导是两套独立开关。&#10;横线＝没手动设过，沿用接缝自动判定；勾一次再取消才算明确关闭。焊接是全局开关，勾任一段即打开。"
        />
      </div>

      <!-- 批量条：选段 + 三个运行按钮常驻顶部。参数是统一那套，不是"这一次的草稿" -->
      <div class="bulk-bar">
        <div v-if="views.length" class="row" style="gap: 6px; flex-wrap: wrap">
          <n-checkbox
            :checked="allPicked"
            @update:checked="(val: boolean) => (val ? pickAll() : clearPick())"
          >
            <span style="font-size: 12px">全选</span>
          </n-checkbox>
          <span class="muted" style="font-size: 11.5px">{{ pickSummary }}</span>
        </div>

        <!--
          区间选段：段号按 seg01 数，不是数组下标。
          段多起来以后「全选」和逐段点之间没有别的办法 —— 挑连续的一批
          试跑或导出就得点几十下。
        -->
        <div v-if="views.length" class="seg-range">
          <span class="seg-range-k">从</span>
          <n-input-number
            v-model:value="rangeFrom"
            size="tiny"
            :min="1"
            :max="views.length"
            :show-button="false"
            placeholder="1"
            style="width: 46px"
          />
          <span class="seg-range-k">到</span>
          <n-input-number
            v-model:value="rangeTo"
            size="tiny"
            :min="1"
            :max="views.length"
            :show-button="false"
            :placeholder="String(views.length)"
            style="width: 52px"
          />
          <n-button
            size="tiny"
            secondary
            :title="`勾上第 ${rangeFrom ?? 1}–${rangeTo ?? views.length} 段（替换当前勾选）`"
            @click="applySegmentRange('first')"
          >
            选这段
          </n-button>
        </div>

        <!--
          存量修正：规则改过之后，已生成的段落里每段都给所有会说话的角色挂着
          speaking with，不清就重跑还是全员动嘴。只删文字，不调模型。
        -->
        <div v-if="views.length" class="seg-range">
          <n-popconfirm
            :show-icon="false"
            positive-text="重写"
            negative-text="算了"
            @positive-click="restripVoiceSlots"
          >
            <template #trigger>
              <n-button size="tiny" quaternary :loading="restripping" style="padding: 0 4px">
                重写主体定义
              </n-button>
            </template>
            把每段 subject_definitions 里「本段没台词」的主体的 speaking with … (Sx) 摘掉。
            只删这一小段文字：不调模型、不动外观描述，中英稿各改各的。
          </n-popconfirm>
          <span class="muted" style="font-size: 11px">旧段落重跑前点一次</span>
        </div>

        <div v-if="picked.length" class="muted" style="font-size: 11px; line-height: 1.6">
          {{ pickedLabels }} · {{ pickedFrames }}f · {{ pickedSeconds.toFixed(1) }}s
        </div>
        <div v-if="hasChains" class="muted seg-chain-hint">
          引用上段成链<template v-if="picked.length">（当前勾选覆盖 {{ pickedChains }} 条链）</template>
          <InfoTip
            size="sm"
            :width="330"
            text="一采勾哪段跑哪段（上游不跑时沿用上次末帧）· 二采自动按整条链补齐。"
          />
        </div>
        <div class="row" style="gap: 6px; flex-wrap: wrap">
          <n-button
            v-if="prodRows.length && !productsPending"
            size="tiny"
            :title="
              picked.length
                ? `打开导出弹窗，已按当前勾选带入 ${picked.length} 段`
                : '打开导出弹窗：在里面直接选段'
            "
            @click="openExportDialog('clips', 'keep')"
          >
            分段导出
          </n-button>
          <n-button
            v-for="o in secondStageOptions"
            :key="o.value"
            size="tiny"
            :type="o.value === 'off' ? 'default' : 'primary'"
            :secondary="o.value === 'off'"
            :title="`${o.label}：${o.hint}`"
            :disabled="!picked.length || !pipeReady"
            :loading="submitting && pipe.secondStage === o.value"
            @click="runStage(o.value)"
          >
            {{ o.label }}
          </n-button>
        </div>
      </div>

      <div class="seg-rail-list">
        <div
          v-for="(v, i) in views"
          :key="v.group.id"
          class="panel seg-item"
          :class="{ on: activeSegment === i, picked: isPicked(i) }"
          @click="activeSegment = i"
        >
          <!--
            每段两行：上行是「选段 + 段号 + 状态 + 帧数」（保持单行紧凑），
            下行就是这一段的「引用上段 / 对齐下段」，紧跟选段框。
            两个选项不再收进"当前激活段"面板 —— 七八段排下来要能一眼扫全，
            逐段点开面板等于把连接关系藏起来。
          -->
          <div class="seg-main">
            <n-checkbox
              class="seg-cb"
              :checked="isPicked(i)"
              size="small"
              @click.stop
              @update:checked="togglePick(i)"
            />
            <span class="seg-no mono">seg{{ String(i + 1).padStart(2, '0') }}</span>
            <span
              v-if="i > 0 && linked[i]"
              class="seg-ref"
              :title="`引用上段：生成时用 seg${String(i).padStart(2, '0')} 的末帧当参考，两段同属一条链`"
            >
              ↳
            </span>
            <span
              v-if="v.alignToNext === true"
              class="seg-align"
              title="对齐下段：本段尾帧焊接到下一段首帧（导演节点接缝锥形重绘）"
            >
              ⇥
            </span>
            <span class="seg-tags">
              <span v-if="v.over" class="tag-chip err">超限</span>
              <span
                v-else-if="v.nextSeam?.kind === 'transition'"
                class="tag-chip warn"
              >
                {{ v.nextSeam.blackFallback ? '黑屏' : '转场' }}
              </span>
              <span
                v-if="v.issues.some((x) => x.level === 'error')"
                class="tag-chip seg-errc"
              >
                {{ v.issues.filter((x) => x.level === 'error').length }} 错
              </span>
              <span class="tag-chip seg-prod" :class="productHint(i).tone">
                {{ productHint(i).text }}
              </span>
            </span>
            <!-- 帧长跟着家族即时重算；17k 家族导出会被 H3 向上对齐，这里也标出来 -->
            <span class="seg-frames mono" :title="framesTitleOf(v)">
              {{ v.frames }}f<span
                v-if="framesShifted(v)"
                class="seg-frames-shift"
              >→{{ packFramesOf(v) }}</span>
            </span>
          </div>

          <!--
            挂在这一段的选段框下面：所有段常驻展示，改哪段就写哪段。
            两个连接选项竖排、各占一行并靠右对齐；帧长家族标签留在左侧，
            不跟选项抢位置。
          -->
          <div class="seg-opts" @click.stop>
            <span
              class="seg-opt-fam"
              :class="{ 'is-ref': v.refPrev }"
              :title="framesTitleOf(v)"
            >
              {{ v.refPrev ? '17k' : '5+17k' }}
            </span>
            <div class="seg-opt-stack">
              <n-checkbox
                size="small"
                :checked="v.refPrev"
                :disabled="i === 0"
                :title="i === 0 ? '首段没有上一段可引用' : '用上一段末帧起画，帧长落在 17k 家族'"
                @update:checked="(val: boolean) => changeRefPrev(i, val)"
              >
                <span class="seg-opt-lb">引用上段</span>
              </n-checkbox>
              <n-checkbox
                size="small"
                :checked="v.alignToNext === true"
                :indeterminate="alignAutoOnOf(v)"
                :disabled="i === lastIndex"
                :title="
                  i === lastIndex
                    ? '末段没有下一段可对齐'
                    : alignAutoOnOf(v)
                      ? '没手动设过：接缝自动判成顺接，焊接开启时会跟着对齐。勾一次再取消可明确关闭'
                      : '把本段尾帧焊接到下一段首帧'
                "
                @update:checked="(val: boolean) => changeAlignToNext(i, val)"
              >
                <span class="seg-opt-lb">对齐下段</span>
              </n-checkbox>
            </div>
          </div>
          <div v-if="alignRiskOf(v, i)" class="seg-opt-warn">
            下一段还没出片：首跑请关掉「对齐下段」
          </div>
        </div>
      </div>

      </div>

      <!-- 字段编辑 -->
      <div style="flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column">
        <div style="flex: 1; min-height: 0; position: relative; display: flex">
        <div class="scroll-pane" id="dl-fields" style="flex: 1; padding: 10px 12px 18px">
        <div v-if="orphanCount" class="dl-warnbar is-err">
          有 {{ orphanCount }} 个片段不在任何段里，不会出现在交付结果里。
          <InfoTip :width="300" text="去「③ 组合与缝合」把它们并入相邻段。" />
        </div>
        <div v-if="unboundCount" class="dl-warnbar is-err">
          有 {{ unboundCount }} 个片段缺场景 / 说话人绑定，交付结果不可信。
          <InfoTip
            :width="360"
            text="组合时这些片段会被跳过，或带着「未指定场景」错误留在段里。&#10;回「② 细节填充」补好绑定，再回「③」重新组合。"
          />
        </div>
        <div v-if="staleCount" class="stale-box">
          <div class="stale-line">
            <b>{{ staleCount }} 段模型字段已过期</b>
            <InfoTip
              size="sm"
              :width="340"
              text="上游片段或主体改过，这些段的字段是在旧内容上生成的。&#10;回「③ 组合与缝合」下面那块，点「补空缺 + 重生成过期」。"
            />
          </div>
          <div class="stale-chips">
            <button
              v-for="s in staleRows"
              :key="s.v.group.id"
              class="tag-chip warn stale-chip"
              :title="`${staleWhyText(s.v)}（点击切到这一段）`"
              @click="activeSegment = s.i"
            >
              seg{{ String(s.i + 1).padStart(2, '0') }}
            </button>
          </div>
        </div>
        <div v-if="enReadyCount < views.length" class="dl-mini">
          还有 {{ views.length - enReadyCount }} 段没有英文终稿，跑片时这几段会退回中文
          <InfoTip
            :width="380"
            text="跑片提交的是英文终稿（参考图槽位 / 镜头语法在导入端只认英文）。&#10;到「④ 中英本地化」做一次转换：派生字段由引擎用英文词条重渲染，模型字段（summary / overall_soundscape / non_diegetic_music）需要翻译一遍。"
          />
        </div>
        <div v-if="cjkFields.length" class="dl-mini is-err">
          英文终稿里还有 {{ cjkFields.length }} 处字段残留中文
          <InfoTip
            :width="320"
            text="多半是词条表没翻全。回「④ 中英本地化」补翻词条后再看。"
          />
        </div>

        <!--
          这一条只是"有几个错、要不要叫 AI 修"，不值得按 n-alert 的规格给
          （图标 + 内边距 + 1.65 行高，一条提示吃掉 95px）。
          压成一行自绘条：数字、说明、按钮并排，30px。
        -->
        <div
          v-if="active && active.issues.filter((i) => i.level === 'error').length"
          class="dl-errbar"
        >
          <span class="dl-errbar-n">
            {{ active.issues.filter((i) => i.level === 'error').length }}
          </span>
          <span class="dl-errbar-txt">
            个错误需要处理
            <span v-if="fixableCount" class="dl-errbar-sub">
              · 其中 {{ fixableCount }} 个可交给 AI 修
            </span>
          </span>
          <span class="dl-field-spacer" />
          <n-button
            size="tiny"
            type="warning"
            ghost
            :disabled="!fixableCount || !provider.ready"
            @click="showFix = true"
          >
            AI 修复
          </n-button>
        </div>

        <template v-if="active">
          <div id="dl-overview" class="panel dl-block">
            <div class="panel-head">
              <div class="row" style="gap: 8px">
                <span class="dl-seg-no mono">
                  seg{{ String(activeSegment + 1).padStart(2, '0') }}
                </span>
                <span class="mono" style="font-size: 12px; color: var(--label)">
                  {{ active.rawFrames }}
                  <span
                    v-if="active.padTotal"
                    :style="{ color: active.padTotal > 0 ? 'var(--warn-ink)' : 'var(--accent-ink)' }"
                  >
                    {{ formatPad(active.padTotal) }}
                  </span>
                  = {{ active.frames }} 帧
                </span>
                <span class="muted mono" style="font-size: 12px">
                  {{ secondsFromFrames(active.frames, settings.fps).toFixed(3) }}s ·
                  {{ active.beats.length }} 拍
                </span>
                <span class="chip" :class="active.aligned ? 'ok' : 'err'">
                  {{ active.refPrev ? '17k · 引用上段' : '5+17k · 不引用' }}
                </span>
                <span
                  v-if="chainTag(activeSegment)"
                  class="tag-chip seg-chain"
                  :title="`这一段引用上段，和 ${chainTag(activeSegment)} 是一条链。一采可以只跑这一段（沿用上次末帧），二采要整条链一起跑`"
                >
                  链 {{ chainTag(activeSegment) }}
                </span>
                <span v-if="active.over" class="chip err">超限</span>
              </div>
              <div class="row" style="gap: 8px">
                <n-button size="small" :disabled="!provider.ready" @click="genSummary">
                  AI 补全本段字段
                </n-button>
                <n-button
                  size="small"
                  @click="copyText(composeSegmentText(schema, active.fields))"
                >
                  复制全文
                </n-button>
              </div>
            </div>
          </div>

          <div v-if="prodError" class="dl-warnbar" :title="prodError">{{ prodError }}</div>

          <!-- 这一段的产物就长在这一段上：一采/二采 + 只作用于这段的两个动作 -->
          <SegmentOutput
            id="dl-output"
            :row="activeProduct"
            :loading="prodLoading || productsPending"
            :probed="prodProbed"
            :hint="productsPending ? '正在探测这一段的产物…' : prodHint"
            :result="active?.result ?? null"
            @run="openRun([activeSegment])"
            @export="openExportOne(activeSegment)"
          />

          <!--
            字段按语义分组。
            六个字段一路平铺时，人只能用「第几个」来记位置；分组之后每个模块
            有自己的颜色身份和一句说明，「这段还缺什么」变成「哪个模块还空着」。
          -->
          <section
            v-for="g in fieldGroups"
            :key="g.id"
            :id="'dl-g-' + g.id"
            class="dl-mod"
            :class="`tone-${g.tone}`"
          >
            <header class="dl-mod-head">
              <span class="dl-mod-bar" aria-hidden="true" />
              <span class="dl-mod-title">{{ g.label }}</span>
              <span class="chip mute mono">{{ g.fields.length }}</span>
              <span class="dl-mod-hint">{{ g.hint }}</span>
              <span v-if="groupEmptyCount(g) > 0" class="chip warn" style="margin-left: auto">
                {{ groupEmptyCount(g) }} 个空
              </span>
            </header>

            <div class="dl-mod-body">
              <FieldRow
                v-for="f in g.fields"
                :key="f.key"
                :id="'dl-f-' + f.key"
                class="dl-field"
                :label="fieldLabel(f)"
                :field-key="f.key"
                :tone="fieldTone(f.key)"
              >
                <!--
                  双栏：左中文工作稿、右英文终稿。

                  为什么要并排：本地化做完以后，交付的是英文，但中文稿仍然是
                  "这段话本来是什么意思"的唯一参照 —— 只显示一侧，另一侧就变成
                  要来回切标签才能确认的暗知识。并排之后改英文时眼睛随时能对上原意。
                -->
                <div class="dl-dual">
                  <!-- 左：中文工作稿 -->
                  <div class="dl-side is-zh">
                    <div class="dl-side-head">
                      <span class="dl-side-tag">中</span>
                      <span v-if="!sideText(f.key, 'zh').trim()" class="dl-side-flag err">空</span>
                      <span
                        v-if="sideOrigin(f.key, 'zh')"
                        class="dl-side-flag"
                        :class="sideOrigin(f.key, 'zh')?.cls"
                        :title="sideOrigin(f.key, 'zh')?.title"
                      >
                        {{ sideOrigin(f.key, 'zh')?.label }}
                      </span>
                      <span
                        v-if="draftConflict(active.group.id, f.key, 'zh')"
                        class="dl-side-flag warn"
                        title="你改这个字段的同时，别处也改过它"
                      >
                        外部已更新
                      </span>
                      <span class="dl-field-spacer" />
                      <button
                        v-if="draftConflict(active.group.id, f.key, 'zh')"
                        class="dl-mini"
                        @click="adoptLibValue(active.group.id, f.key, 'zh')"
                      >
                        采用新值
                      </button>
                      <button class="dl-mini" @click="copyText(sideText(f.key, 'zh'))">复制</button>
                      <button
                        v-if="hasPromptMarkup(sideText(f.key, 'zh'))"
                        class="dl-mini"
                        :title="
                          isRawSide(f.key, 'zh')
                            ? '回到缩略图 / 说话人视图（提交给模型的仍是原文）'
                            : '看原文、直接改字；渲染只改这页的显示，提交内容不变'
                        "
                        @click="toggleSideRaw(f.key, 'zh')"
                      >
                        {{ isRawSide(f.key, 'zh') ? '渲染' : '原文' }}
                      </button>
                    </div>
                    <PromptRichText
                      v-if="isRichSide(f.key, 'zh')"
                      :text="sideText(f.key, 'zh')"
                      :pictures="picturesById"
                      :subjects="subjectsByN"
                      @preview="openRichPreview"
                    />
                    <textarea
                      v-else
                      class="dl-field-input"
                      :rows="rowsFor(active.group.id, f.key, 'zh')"
                      :value="draftOf(active.group.id, f.key, 'zh')"
                      :placeholder="f.promptHint ?? ''"
                      @input="onFieldInput(active.group.id, f.key, 'zh', $event)"
                      @blur="commitField(active.group.id, f.key, 'zh')"
                    />
                  </div>

                  <!-- 右：英文终稿（跑片时提交的就是这一份） -->
                  <div class="dl-side is-en">
                    <div class="dl-side-head">
                      <span class="dl-side-tag is-en">EN</span>
                      <span v-if="!sideText(f.key, 'en').trim()" class="dl-side-flag err">空</span>
                      <span class="dl-side-src" :class="SOURCE_CHIP[f.source] ?? 'mute'">
                        {{ SOURCE_LABEL[f.source] ?? f.source }}
                      </span>
                      <span
                        v-if="sideOrigin(f.key, 'en')"
                        class="dl-side-flag"
                        :class="sideOrigin(f.key, 'en')?.cls"
                        :title="sideOrigin(f.key, 'en')?.title"
                      >
                        {{ sideOrigin(f.key, 'en')?.label }}
                      </span>
                      <span class="dl-field-spacer" />
                      <AiWrite
                        v-if="f.source === 'llm'"
                        :title="`生成「${fieldLabel(f)}」的英文`"
                        :hint="fieldHint(f) || f.promptHint || '只重写这一项，其余字段不动。'"
                        :presets="AI_FIELD_PRESETS[f.key] ?? ['换个写法', '别堆形容词，写具体']"
                        :busy="aiField === `${active.group.id}|${f.key}|en`"
                        :disabled="
                          !provider.ready ||
                          (!!aiField && aiField !== `${active.group.id}|${f.key}|en`)
                        "
                        :disabled-reason="provider.ready ? '另一个字段正在生成' : '还没配置文本模型'"
                        variant="chip"
                        label="AI 写"
                        :placement="'bottom-end'"
                        @run="(brief: string) => genField(f, brief, 'en')"
                      />
                      <button class="dl-mini" @click="copyText(sideText(f.key, 'en'))">复制</button>
                      <button
                        v-if="hasPromptMarkup(sideText(f.key, 'en'))"
                        class="dl-mini"
                        :title="
                          isRawSide(f.key, 'en')
                            ? '回到缩略图 / 说话人视图（提交给模型的仍是原文）'
                            : '看原文、直接改字；渲染只改这页的显示，提交内容不变'
                        "
                        @click="toggleSideRaw(f.key, 'en')"
                      >
                        {{ isRawSide(f.key, 'en') ? '渲染' : '原文' }}
                      </button>
                    </div>
                    <PromptRichText
                      v-if="isRichSide(f.key, 'en')"
                      :text="sideText(f.key, 'en')"
                      :pictures="picturesById"
                      :subjects="subjectsByN"
                      @preview="openRichPreview"
                    />
                    <textarea
                      v-else
                      class="dl-field-input"
                      :rows="rowsFor(active.group.id, f.key, 'en')"
                      :value="draftOf(active.group.id, f.key, 'en')"
                      placeholder="英文终稿（跑片提交的就是这一份）"
                      @input="onFieldInput(active.group.id, f.key, 'en', $event)"
                      @blur="commitField(active.group.id, f.key, 'en')"
                    />
                  </div>
                </div>
              </FieldRow>
            </div>
          </section>

          <section v-if="active.issues.length" id="dl-seg-check" class="dl-check">
            <header class="dl-check-head">
              <span class="dl-check-bar warn" aria-hidden="true" />
              <span class="dl-check-title">本段检查</span>
              <span v-if="countLevel(active.issues, 'error')" class="chip err">
                {{ countLevel(active.issues, 'error') }} 错
              </span>
              <span v-if="countLevel(active.issues, 'warn')" class="chip warn">
                {{ countLevel(active.issues, 'warn') }} 警告
              </span>
              <span class="dl-mod-hint">这一段自己的问题，改字段就能修</span>
            </header>
            <div class="dl-check-body">
              <div
                v-for="(i, k) in active.issues"
                :key="k"
                class="issue"
                :class="i.level"
              >
                <span class="mono" style="opacity: 0.7">{{ i.ruleId }}</span>
                <span>{{ i.message }}</span>
              </div>
            </div>
          </section>
        </template>

        <section v-if="globalIssues.length" id="dl-global-check" class="dl-check">
          <header class="dl-check-head">
            <span class="dl-check-bar" aria-hidden="true" />
            <span class="dl-check-title">全片检查</span>
            <span v-if="countLevel(globalIssues, 'error')" class="chip err">
              {{ countLevel(globalIssues, 'error') }} 错
            </span>
            <span v-if="countLevel(globalIssues, 'warn')" class="chip warn">
              {{ countLevel(globalIssues, 'warn') }} 警告
            </span>
            <span class="dl-mod-hint">跨段的问题：主体、参考图、衔接</span>
          </header>
          <div class="dl-check-body">
            <div v-for="(i, k) in globalIssues" :key="k" class="issue" :class="i.level">
              <span class="mono" style="opacity: 0.7">{{ i.ruleId }}</span>
              <span>{{ i.message }}</span>
            </div>
          </div>
        </section>
        </div>
        <SectionNav v-if="fieldNav.length >= 2" title="本段字段" container="#dl-fields" :items="fieldNav" />
        </div>
      </div>
    </div>

    <StageAdvice
      stage="deliver"
      :presets="['这几个校验错误帮我修掉', '整体节奏太拖，帮我压缩一下', '检查一遍有没有中文残留']"
    />

    <n-modal
      v-model:show="showPackConfirm"
      preset="card"
      title="交付页还有校验错误"
      style="max-width: 640px"
    >
      <n-alert type="error" :bordered="false" style="margin-bottom: 12px">
        有 {{ exportErrors.length }} 个 error 级问题（帧数超限 / 未对齐 / 参考图缺失等）
        <InfoTip
          :width="330"
          text="直接导出的话，MiniMax 导入端可能静默降级：参考图槽位被清空、段退化成 t2v。"
        />
      </n-alert>
      <div style="max-height: 240px; overflow: auto">
        <div
          v-for="(i, k) in exportErrors.slice(0, 10)"
          :key="k"
          class="issue error"
        >
          <span class="mono" style="opacity: 0.7">{{ i.ruleId }}</span>
          <span>{{ i.message }}</span>
        </div>
        <div v-if="exportErrors.length > 10" class="muted" style="font-size: 12px; margin-top: 4px">
          … 还有 {{ exportErrors.length - 10 }} 条
        </div>
      </div>
      <template #footer>
        <div class="row" style="justify-content: flex-end; gap: 8px">
          <n-button @click="showPackConfirm = false">返回修复</n-button>
          <n-button
            type="warning"
            :loading="packBusy"
            @click="
              showPackConfirm = false;
              doExportPack()
            "
          >
            仍然导出
          </n-button>
        </div>
      </template>
    </n-modal>

    <n-modal v-model:show="showSchema" preset="card" title="字段配置" style="max-width: 820px">
      <div class="dl-mini">
        字段可随意增删改序
        <InfoTip
          :width="330"
          text="派生字段由引擎自动生成，模型生成字段由大模型补全，人工字段只由你填写。"
        />
      </div>
      <div
        v-for="(f, i) in schemaDraft"
        :key="i"
        class="panel"
        style="padding: 10px; margin-bottom: 8px"
      >
        <div class="row" style="gap: 8px; flex-wrap: wrap">
          <n-input
            size="small"
            style="width: 180px"
            :value="f.key"
            placeholder="key"
            @update:value="(v: string) => (schemaDraft[i].key = v)"
          />
          <n-select
            size="small"
            style="width: 120px"
            :value="f.source"
            :options="[
              { label: '引擎派生', value: 'derived' },
              { label: '模型生成', value: 'llm' },
              { label: '人工填写', value: 'manual' }
            ]"
            @update:value="(v: string) => (schemaDraft[i].source = v as FieldSchema['source'])"
          />
          <n-input
            size="small"
            style="flex: 1; min-width: 180px"
            :value="f.promptHint ?? ''"
            placeholder="给模型的说明 / 占位提示"
            @update:value="(v: string) => (schemaDraft[i].promptHint = v)"
          />
          <n-button size="tiny" quaternary @click="moveSchema(i, -1)">↑</n-button>
          <n-button size="tiny" quaternary @click="moveSchema(i, 1)">↓</n-button>
          <n-button size="tiny" quaternary type="error" @click="schemaDraft.splice(i, 1)">
            删除
          </n-button>
        </div>
      </div>
      <n-button size="small" dashed block @click="addSchemaRow">+ 新增字段</n-button>
      <template #footer>
        <div class="row" style="justify-content: flex-end">
          <n-button @click="showSchema = false">取消</n-button>
          <n-button type="primary" @click="saveSchema">保存</n-button>
        </div>
      </template>
    </n-modal>

    <!-- 缓存目录：这一集的产物落在对面哪个目录（生成时自动绑定，这里只用于查看/纠偏） -->
    <n-modal
      v-model:show="showBind"
      preset="card"
      title="缓存目录（生成时自动绑定）"
      style="width: 760px; max-width: calc(100vw - 40px)"
    >
      <div class="dlg">
        <div class="kv wide">
          <span>
            当前目录
            <span v-if="binding" class="tag-chip bind-chip ok">{{ bindingText }}</span>
            <span v-else class="tag-chip">待生成</span>
          </span>
          <n-button v-if="binding" size="tiny" quaternary @click="unbindCache">解除跟随</n-button>
        </div>
        <div v-if="binding" class="muted" style="font-size: 11.5px">
          {{ bindingOrigin }} ·
          <span class="mono">{{ binding.workflowName || '默认目录' }}</span>
          <span v-if="binding.segmentTotal"> · {{ binding.segmentTotal }} 段</span>
          <span v-if="binding.boundAt"> · {{ at(binding.boundAt) }}</span>
        </div>
        <div v-if="binding" class="muted mono" style="font-size: 11px; overflow-wrap: anywhere">
          {{ binding.baseUrl }} · 节点 {{ binding.nodeId }} · 提交
          {{ binding.promptId.slice(0, 8) }} · 段表 {{ timelineSourceLabel }}
        </div>
        <n-alert
          v-if="binding && !bindingReady"
          type="warning"
          :show-icon="false"
          style="font-size: 12px"
        >
          这条绑定没带时间线，段位对不上，预览会退回「上次提交 / 本地现编」的段表。
          <InfoTip :width="260" text="在下面改绑一次即可拿到时间线。" />
        </n-alert>

        <div class="dl-mini" style="margin-bottom: 0">
          绑定是生成时自动落下的，改名不会换目录
          <InfoTip
            :width="400"
            text="这一集第一次跑成功，缓存目录就跟着记下来，之后预览、分段导出、「批量进流水线」都写回同一个目录。&#10;目录名钉在这条记录里，对面磁盘上的缓存不会「消失」—— 只有想主动换一个目录时，才需要在下面改绑。"
          />
        </div>

        <details class="bind-more">
          <summary>改绑到别的目录（不常用）</summary>
          <div class="bind-scan" style="margin-top: 10px">
            <n-input
              v-model:value="bindBase"
              size="small"
              placeholder="ComfyUI 地址，如 http://127.0.0.1:8188"
            />
            <n-button size="small" :loading="cacheScanning" @click="scanCaches(bindBase)">
              扫描远程缓存
            </n-button>
          </div>
          <div class="muted" style="font-size: 11.5px">
            扫描读的是对面的 <span class="mono">/history</span>
            <InfoTip
              size="sm"
              :width="330"
              text="每份 prompt 里的导演节点都带着缓存目录（workflow_name）与当时那份时间线，所以换台机器、换浏览器都能认出来。"
            />
          </div>

          <n-alert v-if="cacheScanError" type="warning" :show-icon="false" style="font-size: 12px">
            {{ cacheScanError }}
          </n-alert>

          <div v-if="cacheCandidates.length" class="cand-list">
            <div v-for="c in cacheCandidates" :key="`${c.workflowName}|${c.nodeId}`" class="cand">
              <div class="cand-main">
                <div class="row" style="gap: 6px; flex-wrap: wrap">
                  <span class="mono" style="font-weight: 600">{{ c.workflowName || '默认目录' }}</span>
                  <span class="tag-chip" :class="cacheStatus(c.status).tone">
                    {{ cacheStatus(c.status).text }}
                  </span>
                  <span class="tag-chip">{{ c.segmentTotal }} 段</span>
                  <span v-if="isBound(c)" class="tag-chip bind-chip ok">当前目录</span>
                </div>
                <div class="muted" style="font-size: 11px; margin-top: 3px">
                  节点 {{ c.nodeId }} · {{ c.outputCount }} 个产物 · 提交
                  {{ c.promptId.slice(0, 8) }}<span v-if="c.at"> · {{ at(c.at) }}</span>
                </div>
              </div>
              <n-button size="tiny" :disabled="isBound(c)" @click="doBind(c)">
                {{ isBound(c) ? '已是当前' : '改绑到这里' }}
              </n-button>
            </div>
          </div>
          <div v-else-if="!cacheScanning && !cacheScanError" class="muted" style="font-size: 12px">
            还没扫到缓存目录。
          </div>
        </details>
      </div>
      <template #footer>
        <div class="row" style="justify-content: flex-end; gap: 8px">
          <n-button size="small" quaternary @click="clearCacheCandidates">清空列表</n-button>
          <n-button size="small" @click="showBind = false">关闭</n-button>
        </div>
      </template>
    </n-modal>

    <!-- 批量进流水线：一次提交，勾中的段在同一条流水线里依次生成 -->
    <n-modal
      v-model:show="showRun"
      preset="card"
      :title="`批量进流水线 · ${secondStageText}`"
      style="width: 640px; max-width: calc(100vw - 40px)"
    >
        <div class="dlg">
        <div class="kv">
          <span>这一次跑</span>
          <span>{{ secondStageText }}</span>
        </div>
        <div class="kv">
          <span></span>
          <span class="muted" style="font-size: 11.5px; line-height: 1.6">{{ secondStageHint }}</span>
        </div>
        <div class="kv">
          <span>进入流水线</span>
          <span class="mono">{{ submitLabels }}</span>
        </div>
        <div class="kv">
          <span>规模</span>
          <span>{{ submitSummary }} · {{ submitFrames }} 帧 · {{ submitSeconds.toFixed(1) }}s</span>
        </div>
        <div class="kv">
          <span>统一参数</span>
          <span>
            <span class="muted" style="font-size: 11px">本集所有段共用一套</span>
            <span class="mono">{{ pipeSummary }}</span>
          </span>
        </div>
        <div class="kv">
          <span>来源</span>
          <span>
            {{ binding ? '本集缓存目录' : lastJob ? '本机任务' : '本地配置' }} ·
            段表 {{ timelineSourceLabel }}
          </span>
        </div>

        <template v-if="runRoute === 'rebuild'">
          <div class="kv">
            <span>运行配置</span>
            <span>{{ runCfg?.name || '（无）' }}</span>
          </div>
          <div class="kv">
            <span>目标</span>
            <span class="mono" style="overflow-wrap: anywhere">
              {{ submitTarget.baseUrl || '—' }} · {{ submitTarget.dir }}
              <span v-if="submitTarget.fromBinding" class="tag-chip bind-chip ok">本集目录</span>
            </span>
          </div>
          <div class="dl-mini" style="margin: 2px 0 4px">
            <template v-if="submitPicks.length > picked.length">
              勾中的 {{ picked.length }} 段按「引用上段」补到
              <b>{{ submitPicks.length }} 段</b>走同一条流水线（二采半条链跑不了）
            </template>
            <template v-else>
              勾中的 {{ submitPicks.length }} 段走同一条流水线（一次提交 / 一份时间线 / 一套参数）
            </template>
            <InfoTip
              :width="400"
              :text="
                '节点按顺序逐段生成，未勾选的段缓存原样保留。导演包按当前段内容现编，所以段落里改过的文字会生效。' +
                (submitPicks.length > picked.length
                  ? `\n当前档位是二采：半条链跑不了，已按「引用上段」补到 ${submitPicks.length} 段一起跑。`
                  : hasChains
                    ? '\n其中「引用上段」的段，上游这次没一起勾时会沿用上一次留下的末帧作参考。'
                    : '')
              "
            />
          </div>
          <div class="muted" style="font-size: 11px">
            要改参数回交付页的「统一运行参数」
            <InfoTip size="sm" :width="280" text="改完这里跟着变 —— 不在弹窗里另设一套。" />
          </div>
        </template>
        <template v-else-if="runRoute === 'replay'">
          <div class="kv">
            <span>沿用配方</span>
            <span class="mono">{{ lastJob?.promptId.slice(0, 8) }} · {{ lastJob?.configName }}</span>
          </div>
          <div class="kv">
            <span>目标</span>
            <span class="mono" style="overflow-wrap: anywhere">
              {{ submitTarget.baseUrl || '—' }} · {{ submitTarget.dir }}
              <span v-if="submitTarget.fromBinding" class="tag-chip bind-chip ok">本集目录</span>
            </span>
          </div>
          <div class="dl-mini" style="margin: 2px 0 4px">
            段内容不在本地（只剩缓存）：沿用上次提交的原始请求
            <InfoTip
              :width="400"
              text="没法现编导演包，所以模型、参考图、时间线照旧；种子 / 步数 / CFG / 采样器 / 调度器 / shift / 画布 / 帧率 / 选卡都按本集统一参数重打，选择运行改成勾中的这几段。&#10;想用当前内容重跑，请先回到「③ 组合与缝合」。"
            />
          </div>
        </template>
        <div v-else class="dl-mini is-err" style="margin: 2px 0 4px">
          没有本地段，也没有可对的历史提交，跑不了
          <InfoTip :width="280" text="先在「③ 组合与缝合」生成方案，再去「运行」提交一次。" />
        </div>
        <n-alert v-if="latestBusy" type="warning" :show-icon="false" style="font-size: 12px">
          最近一次提交还在跑（{{ latestJob?.progress.phaseLabel || '排队中' }}·{{ jobPct(latestJob!) }}%）：
          现在再提交会和它抢同一份缓存目录与显存，建议等它跑完。
        </n-alert>
      </div>
      <template #footer>
        <div class="row" style="justify-content: flex-end; gap: 8px">
          <n-button size="small" quaternary @click="showRun = false">取消</n-button>
          <n-button
            size="small"
            type="primary"
            :loading="submitting"
            :disabled="runRoute === 'none'"
            @click="doRun"
          >
            开始生成 {{ submitPicks.length }} 段
          </n-button>
        </div>
      </template>
    </n-modal>

    <!--
      导出弹窗：先选"导什么"，再选"哪几段"，都在这里完成。
      以前分成两个弹窗——顶部「导出」只管导演包、段写死全片；「分段导出」要先回
      左侧列表勾选。同一件事拆成两处，勾选状态还互相影响，很难猜到该点哪个。
    -->
    <n-modal
      v-model:show="showSegExport"
      preset="card"
      title="导出"
      style="width: 920px; max-width: calc(100vw - 40px)"
    >
      <div class="dlg ex-dlg">
        <!-- ① 导什么 -->
        <div class="ex-kinds">
          <button
            type="button"
            class="ex-kind"
            :class="{ on: exportKind === 'clips' }"
            @click="exportKind = 'clips'"
          >
            <span class="ex-kind-top">
              <span class="ex-kind-name">分段成片</span>
              <span class="tag-chip">{{ clipSummary }}</span>
            </span>
            <span class="ex-kind-hint">
              缓存成片复制出来
              <InfoTip size="sm" :width="260" text="不重新渲染、不占队列。" />
            </span>
          </button>
          <button
            type="button"
            class="ex-kind"
            :class="{ on: exportKind === 'pack' }"
            @click="exportKind = 'pack'"
          >
            <span class="ex-kind-top">
              <span class="ex-kind-name">导演包</span>
              <span class="tag-chip">{{ views.length }} 段 · 约 {{ packTotalSec.toFixed(1) }}s</span>
            </span>
            <span class="ex-kind-hint">
              MiniMax H3 Director「导入导演包」用：zip；或给人看的 JSON
            </span>
          </button>
        </div>

        <!-- ② 哪几段 -->
        <div class="ex-section">
          <div class="ex-sec-head">
            <span class="ex-sec-title">导出哪些段</span>
            <div class="row" style="gap: 6px; flex-wrap: wrap; align-items: center">
              <span class="muted mono" style="font-size: 11px">{{ exportPickSummary }}</span>
              <template v-if="exportKind === 'clips'">
                <n-button size="tiny" @click="pickAllFor(exportSource)">全选</n-button>
                <n-button size="tiny" @click="pickWithClips(exportSource)">只选有成片的</n-button>
                <n-button
                  size="tiny"
                  quaternary
                  :disabled="!exportPicked.length"
                  @click="clearPickFor(exportSource)"
                >
                  清空
                </n-button>
              </template>
            </div>
          </div>

          <!-- 区间勾选：一大片连续段不必从全选里减，也不必逐段点 -->
          <div v-if="exportKind === 'clips'" class="seg-range">
            <span class="seg-range-k">从第</span>
            <n-input-number
              v-model:value="rangeFrom"
              size="tiny"
              :min="1"
              :max="views.length"
              :show-button="false"
              placeholder="1"
              style="width: 52px"
            />
            <span class="seg-range-k">段到第</span>
            <n-input-number
              v-model:value="rangeTo"
              size="tiny"
              :min="1"
              :max="views.length"
              :show-button="false"
              :placeholder="String(views.length)"
              style="width: 58px"
            />
            <span class="seg-range-k">段</span>
            <n-button size="tiny" @click="applySegmentRange(exportSource)">选这段</n-button>
            <span class="muted" style="font-size: 11px; margin-left: 2px">按段号，替换当前勾选</span>
          </div>

          <div class="ex-grid" :class="{ locked: exportKind === 'pack' }">
            <button
              v-for="(v, i) in views"
              :key="v.group.id"
              type="button"
              class="ex-seg"
              :class="{
                on: isPickedFor(exportSource, i) && exportKind === 'clips',
                off: exportKind === 'clips' && !selectableAt(i)
              }"
              :title="
                exportKind === 'clips' && !selectableAt(i)
                  ? `seg${String(i + 1).padStart(2, '0')} · ${v.frames}f · 没有一采 latent，二采跑不了`
                  : `seg${String(i + 1).padStart(2, '0')} · ${v.frames}f · ${productHint(i).text}`
              "
              @click="toggleExportSeg(i)"
            >
              <span class="ex-seg-no mono">seg{{ String(i + 1).padStart(2, '0') }}</span>
              <span v-if="i > 0 && linked[i]" class="ex-seg-ref" title="引用上段（属于同一条链）">↳</span>
              <span class="ex-seg-frames mono">{{ v.frames }}f</span>
              <span class="ex-seg-state" :class="`s-${sourceStateOf(i).tone}`">
                {{ sourceStateOf(i).text }}
              </span>
            </button>
          </div>

          <div v-if="exportKind === 'pack'" class="dl-mini">
            导演包总是导出全部 {{ views.length }} 段
            <InfoTip :width="300" text="段号必须连续，导入端按顺序铺时间线 —— 这里的勾选只作用于「分段成片」。" />
          </div>
          <div v-else-if="exportSource === 'second'" class="dl-mini">
            <!-- 二采是进这一屏才现问的：没问回来之前不能说"0/6 段可跑" -->
            <template v-if="secondDetecting || !secondProbedAt">正在检测能跑二采的段…</template>
            <template v-else>
              二采要先有一采 latent（本集 {{ secondPickableCount }}/{{ views.length }} 段可跑）
            </template>
            <InfoTip
              :width="360"
              :text="
                '没有 latent 的段是灰的、勾不上（二采是拿一采那份 latent 再采一遍，不是重新生成）。' +
                '\n导出按单段勾选：已成片直接复制，不需要「引用上段」的整条链 —— 勾哪段导哪段。'
              "
            />
          </div>
          <div v-else-if="hasChains" class="dl-mini">
            一采按单段勾选（当前覆盖 {{ exportPickedChains }} 条链）
            <InfoTip :width="340" text="「引用上段」只在跑二采时才按整条链补齐 —— 导出读的是已成片，不牵扯上游末帧。" />
          </div>
          <div v-else class="dl-mini">点一段即选中；勾中有 {{ pickedClipCount }} / {{ exportPicked.length }} 段真的有片</div>
        </div>

        <!-- ③ 类型专属选项 -->
        <div v-if="exportKind === 'clips'" class="ex-section">
          <div class="kv">
            <span>模式</span>
            <n-radio-group v-model:value="exportMode" size="small">
              <n-radio-button
                v-for="m in EXPORT_MODE_OPTIONS"
                :key="m.value"
                :value="m.value"
                :label="m.label"
              />
            </n-radio-group>
          </div>
          <div class="muted" style="font-size: 11.5px; margin-left: 76px">
            {{ EXPORT_MODE_OPTIONS.find((m) => m.value === exportMode)?.hint }}
          </div>
          <div class="kv" style="margin-top: 8px">
            <span>来源</span>
            <div class="row" style="gap: 8px; flex-wrap: wrap; align-items: center">
              <n-radio-group v-model:value="exportSource" size="small">
                <n-radio-button
                  v-for="src in EXPORT_SOURCE_OPTIONS"
                  :key="src.value"
                  :value="src.value"
                  :label="sourceLabel(src)"
                />
              </n-radio-group>
              <template v-if="exportSource === 'second'">
                <span class="muted mono" style="font-size: 11px">
                  {{ secondDetecting ? '正在问节点…' : secondProbedText }}
                </span>
                <n-button
                  size="tiny"
                  quaternary
                  :loading="secondDetecting"
                  title="二采可能是别处产出的，重新问一次 ComfyUI"
                  @click="detectSecond(true)"
                >
                  重新检测
                </n-button>
              </template>
            </div>
          </div>
          <div class="muted" style="font-size: 11.5px; margin-left: 76px">
            两份勾选各记各的（{{ exportSource === 'second' ? '一采' : '二采' }}已勾
            {{ exportOtherCount }} 段，不受这里影响）
            <InfoTip
              size="sm"
              :width="340"
              :text="
                exportSource === 'second'
                  ? '二采不在这次生成的规程里，可能来自另一轮任务或另一台机器 —— 切到二采时会现检一次。'
                  : '一采直接用本地已探测的结果，不重复请求节点。'
              "
            />
          </div>
          <n-alert
            v-if="secondError && exportSource === 'second'"
            type="error"
            :show-icon="false"
            style="font-size: 12px; margin-top: 8px"
          >
            {{ secondError }}（下面的状态不可信，可点「重新检测」再试）
          </n-alert>
          <n-alert
            v-else-if="!secondDetecting && !pickedClipCount"
            type="warning"
            :show-icon="false"
            style="font-size: 12px; margin-top: 8px"
          >
            勾中的段在「{{ exportSource === 'second' ? '二采' : '一采' }}」下都没有成片，导出来会是空的。
            <template v-if="exportSource === 'second'">
              这次检测到 {{ secondClipCount }} 段有二采成片：点「只选有成片的」，或先把这些段跑二采。
            </template>
            <template v-else>换来源、点「只选有成片的」，或先把这些段跑出来。</template>
          </n-alert>
          <n-alert v-else type="info" :show-icon="false" style="font-size: 12px; margin-top: 8px">
            导出只是把缓存里的成片写到
            <span class="mono">output/minimax_segment_export/&lt;节点&gt;</span>，不会重新渲染
            <InfoTip
              :width="300"
              text="不占队列；只有 latent 的段会先解码再编码，可能慢一点。"
            />
          </n-alert>
        </div>

        <div v-else class="ex-section">
          <div class="dl-mini">
            导演包 zip 给 MiniMax H3 Director 的「导入导演包」用
            <InfoTip :width="280" text="下面的 JSON 只是给人看的自检文本。" />
            <span v-if="enReadyCount < views.length" style="color: var(--warn-ink)">
              · {{ views.length - enReadyCount }} 段还没英文终稿，包里会是中文
            </span>
          </div>
          <div class="row" style="gap: 10px; margin-bottom: 10px; flex-wrap: wrap; align-items: center">
            <span class="muted" style="font-size: 12.5px">输出分辨率（{{ CANVAS_MULTIPLE }} 的倍数）</span>
            <n-input-number
              v-model:value="packWidth"
              size="small"
              :min="CANVAS_MULTIPLE"
              :step="CANVAS_MULTIPLE"
              style="width: 120px"
            />
            <span class="muted">×</span>
            <n-input-number
              v-model:value="packHeight"
              size="small"
              :min="CANVAS_MULTIPLE"
              :step="CANVAS_MULTIPLE"
              style="width: 120px"
            />
          </div>
          <n-alert
            v-if="packWarnings.length"
            type="warning"
            :bordered="false"
            style="margin-bottom: 10px"
          >
            <div v-for="(w, i) in packWarnings" :key="i" style="margin-bottom: 2px">· {{ w }}</div>
          </n-alert>
          <div class="row-between" style="margin-bottom: 8px">
            <span class="muted" style="font-size: 12px">
              JSON 自检
              <InfoTip size="sm" :width="260" text="含每段帧数、连续性参数、接缝判定、字段全文。" />
            </span>
            <div class="row" style="gap: 8px">
              <n-button size="small" @click="copyText(exportJson())">复制 JSON</n-button>
              <n-button size="small" :disabled="!views.length" @click="download">下载 JSON</n-button>
            </div>
          </div>
          <textarea
            readonly
            :value="exportJsonText"
            class="ex-json"
          />
        </div>

        <!-- ④ 结果 -->
        <div v-if="exportKind === 'clips' && segExportResult" class="exp-result">
          <div class="row" style="justify-content: space-between; gap: 8px; flex-wrap: wrap">
            <span style="font-size: 12.5px">
              已导出 {{ segExportResult.files.length }} 个 ·
              跳过 {{ segExportResult.skipped.length }} 段
            </span>
            <n-button size="tiny" quaternary @click="copyExportDir">复制目录</n-button>
          </div>
          <div class="muted mono" style="font-size: 11px; overflow-wrap: anywhere">
            {{ segExportResult.exportDir }}
          </div>
          <div v-for="(f, k) in segExportResult.files" :key="k" class="exp-file">
            <video
              v-if="exportUrl(f)"
              :src="poster(exportUrl(f))"
              controls
              playsinline
              preload="metadata"
            />
            <div class="film-name">
              <span :title="f.path">{{ f.filename }}</span>
              <a v-if="exportUrl(f)" :href="exportUrl(f)" target="_blank" rel="noreferrer">打开</a>
            </div>
          </div>
          <div v-for="(sk, k) in segExportResult.skipped" :key="`s${k}`" class="exp-skip">
            第 {{ sk.index + 1 }} 段未导出：{{ sk.reason }}
          </div>
        </div>
        <n-alert
          v-if="exportKind === 'clips' && segExportError"
          type="error"
          :show-icon="false"
          style="font-size: 12px"
        >
          {{ segExportError }}
        </n-alert>
      </div>

      <template #footer>
        <div class="row" style="justify-content: space-between; gap: 8px; flex-wrap: wrap">
          <span class="muted" style="font-size: 11.5px">
            {{
              exportKind === 'clips'
                ? `${exportSource === 'second' ? '二采' : '一采'} · 选中 ${exportPicked.length} 段 · ${exportPickedFrames}f · ${exportPickedSeconds.toFixed(1)}s`
                : `${views.length} 段 · 约 ${packTotalSec.toFixed(1)}s`
            }}
          </span>
          <div class="row" style="gap: 8px">
            <n-button size="small" quaternary @click="showSegExport = false">关闭</n-button>
            <n-button
              v-if="exportKind === 'clips'"
              size="small"
              type="primary"
              :loading="segExporting || (exportSource === 'second' && secondDetecting)"
              :disabled="!exportPicked.length || (exportSource === 'second' && secondDetecting)"
              @click="doSegExport"
            >
              {{
                exportSource === 'second' && secondDetecting
                  ? '检测二采…'
                  : segExporting
                    ? '正在导出…'
                    : `导出${exportSource === 'second' ? '二采' : '选中'} ${exportPicked.length} 段`
              }}
            </n-button>
            <n-button
              v-else
              size="small"
              type="primary"
              :loading="packBusy"
              :disabled="!views.length"
              @click="exportPack"
            >
              下载导演包 zip
            </n-button>
          </div>
        </div>
      </template>
    </n-modal>

    <!-- 整片成片：不属于任何一段，所以放在这里，从头部进 -->
    <n-modal v-model:show="showFilm" preset="card" title="整片成片" style="max-width: 980px">
      <div class="row" style="gap: 10px; margin-bottom: 10px; flex-wrap: wrap">
        <span class="muted" style="font-size: 12.5px">最近 3 次运行</span>
        <n-button
          size="tiny"
          :loading="redoing"
          :disabled="!lastJob || latestBusy"
          title="沿用上次的配方重跑全段：段与采样都命中缓存，只重做解码与合成"
          @click="redoFilm"
        >
          重出整片
        </n-button>
        <n-button size="tiny" quaternary @click="router.push('/studio?view=comfy')">去运行台</n-button>
      </div>
      <div v-if="!films.length" class="muted" style="font-size: 12.5px">
        还没有跑出过整片。去「运行」提交一次，或先在这里勾段「批量进流水线」。
      </div>
      <div v-for="f in films" :key="f.id" class="film-row">
        <div class="film-meta">
          <span class="mono">{{ f.promptId.slice(0, 8) }}</span>
          <span class="muted">{{ at(f.at) }}</span>
          <span class="muted">{{ f.configName }}</span>
        </div>
        <div class="film-outs">
          <div v-for="(o, k) in f.outputs" :key="k" class="film-out">
            <video :src="poster(o.url)" controls playsinline preload="metadata" />
            <div class="film-name">
              <span :title="o.filename">{{ o.filename }}</span>
              <a :href="o.url" target="_blank" rel="noreferrer">打开</a>
              <button
                type="button"
                class="film-keep"
                title="把这一条整片复制到剧本台本机（清对面缓存、换机器都还在）"
                @click="keepFilm(o)"
              >
                留一份
              </button>
            </div>
          </div>
        </div>
      </div>
    </n-modal>

    <!--
      成片留档：剧本台本地那一份。
      这里不做"浏览 ComfyUI 上的片"那种事 —— 那是「整片成片」和段详情的活。
      这一屏只回答一个问题：这一集的成片，在剧本台自己身上有没有一份。
    -->
    <n-modal v-model:show="showClips" preset="card" title="成片留档" style="max-width: 980px">
      <div class="clips-head">
        <span class="muted clips-note">
          存在剧本台本机（项目的 assets 目录，打包项目会一起带走）。
          同一段再留一次会覆盖旧的那份，不会越导越多。
        </span>
        <span class="tag-chip">{{ clipSize(clips.totalBytes) }}</span>
        <n-button size="tiny" quaternary :loading="clips.loading" @click="openClips">刷新</n-button>
      </div>

      <div v-if="clips.error" class="clips-err">
        留档清单没读出来：{{ clips.error }}
      </div>
      <div v-else-if="!clips.ordered.length" class="clips-empty">
        <div>还没有留档。</div>
        <div class="muted">
          在「导出」里导一次成片就会自动收进来（分段 + 整片）；
          只想留整片的话，去「整片成片」点那一条上的「留一份」。
        </div>
      </div>

      <div v-else class="clips-grid">
        <div v-for="c in clips.ordered" :key="c.key" class="clip-card" :class="`is-${c.kind}`">
          <video :src="clips.urlOf(c.key)" controls playsinline preload="metadata" />
          <div class="clip-info">
            <div class="clip-name">
              <b>{{ c.label || c.key }}</b>
              <span v-if="c.kind === 'full'" class="clip-kind">整片</span>
              <span v-else class="clip-kind">分段</span>
            </div>
            <div class="clip-meta">
              <span class="mono">{{ clipSize(c.bytes) }}</span>
              <span class="muted">{{ at(c.at) }}</span>
            </div>
            <div class="clip-actions">
              <a :href="clips.urlOf(c.key)" target="_blank" rel="noreferrer" :download="c.filename">
                另存
              </a>
              <button type="button" class="clip-del" @click="removeClip(c.key, c.label || c.key)">
                删掉
              </button>
            </div>
          </div>
        </div>
      </div>

      <div v-if="clips.lastFailed.length" class="clips-failed">
        <b>上一条没留住的：</b>
        <span v-for="(f, i) in clips.lastFailed" :key="i">{{ f.key }} — {{ f.reason }}</span>
      </div>
    </n-modal>

    <n-modal v-model:show="showSaveTemplate" preset="card" title="另存为模板" style="max-width: 440px">
      <p class="muted" style="margin: 0 0 10px; font-size: 12.5px; line-height: 1.6">
        把当前这一集的节点参数（模型 / LoRA / 加速 / 通用节点）和统一运行参数一起存成一份新模板。
        模板全局共享，其它集也能直接选用。
      </p>
      <n-input v-model:value="saveTemplateName" placeholder="模板名称" @keyup.enter="commitSaveTemplate" />
      <template #footer>
        <div style="display: flex; justify-content: flex-end; gap: 8px">
          <n-button size="small" @click="showSaveTemplate = false">取消</n-button>
          <n-button size="small" type="primary" @click="commitSaveTemplate">保存</n-button>
        </div>
      </template>
    </n-modal>

    <NodeDialog
      v-model:show="showNodeDialog"
      :node="dialogNode"
      :values="boundTemplate?.values ?? {}"
      @change="setNodeParam"
      @reset="resetNodeParams"
    />

    <FixIssuesDialog
      v-model:show="showFix"
      :view="active"
      :segment-index="activeSegment"
      :segment-total="views.length"
      :schema="schema"
      :settings="settings"
      :entities="registry.entities"
      :global-issues="globalIssues"
      @apply="applyPatches"
    />

    <!-- 字段里的 <Picture N> 缩略图 / 说话人头像：点了在这里看大图 -->
    <AssetPreview
      v-model:show="previewOpen"
      :asset="previewAsset"
      :hint="previewHint"
      :prompt="previewAsset?.genPrompt ?? ''"
    />
  </div>
</template>

<style scoped>
/*
 * 顶部操作条：窄窗口（≤1100px）时右侧按钮组必须能换行。
 * 原来这一行是 nowrap，按钮多了以后「导出」会被挤出视口右侧 —— 既看不见也点不到，
 * document.scrollWidth 还等于视口宽，连横向滚动都滚不过去。
 */
.dl-head {
  flex-wrap: wrap;
  row-gap: 6px;
  /* 交付页的门楣：琥珀底色带 + 左侧 4px 实条，和页内其他卡片一眼分开 */
  background: linear-gradient(90deg, var(--stage-soft, var(--panel-2)) 0%, var(--panel-2) 42%);
  box-shadow: inset 4px 0 0 var(--stage, var(--accent));
}
.dl-head::before {
  display: none; /* 用上面那条 4px 替换通用 panel-head 的 3px 着色条 */
}
.dl-head .dl-title {
  font-size: 14.5px;
  font-weight: 700;
  letter-spacing: 0.5px;
  color: var(--stage-ink, var(--text));
}
.dl-head .tag-chip {
  font-size: 10.5px;
  padding: 0 6px;
  line-height: 16px;
}

/* 交付页里的"块"统一间距：概览 / 产物 / 字段模块 / 检查 之间不再各写一个 margin */
.dl-block {
  margin-bottom: 8px;
}

/*
 * 页内状态条（错误计数 / 产物告警）。
 * 原来是两个 n-alert：自带的图标列 + 16px 内距 + 1.65 行高，一条提示就是 95px，
 * 而它传达的信息只有"有几个错 / 出片失败了"。这里按状态条的规格重画：
 * 彩底 + 一行文字 + 28px 高，视觉上仍比正文醒目，但不占版面。
 */
.dl-errbar {
  display: flex;
  align-items: center;
  gap: 5px;
  min-height: 26px;
  margin-bottom: 6px;
  padding: 2px 6px 2px 9px;
  border: 1px solid var(--err-line);
  border-radius: 6px;
  background: var(--err-soft);
  color: var(--err-ink);
  font-size: 11.5px;
  line-height: 1.45;
}
.dl-errbar-n {
  font-size: 13px;
  font-weight: 700;
  line-height: 1;
}
.dl-errbar-sub {
  opacity: 0.78;
}
.dl-warnbar {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  margin-bottom: 6px;
  padding: 4px 9px;
  border: 1px solid var(--warn-line);
  border-radius: 6px;
  background: var(--warn-soft);
  color: var(--warn-ink);
  font-size: 11.5px;
  line-height: 1.5;
}
/* 需要立刻处理的（孤立片段 / 绑定缺失）：和产物告警同一个壳，只换色 */
.dl-warnbar.is-err {
  border-color: var(--err-line);
  background: var(--err-soft);
  color: var(--err-ink);
}
.dl-block > .panel-head {
  padding: 6px 10px;
}
.dl-block > .panel-body {
  padding: 8px 10px 10px;
}
/* 段号是这一页的锚点：放到 14px + 本页身份色，滚到哪儿都能一眼找回"这是第几段" */
.dl-seg-no {
  font-size: 14px;
  font-weight: 700;
  letter-spacing: -0.4px;
  color: var(--stage-ink, var(--text));
}

/* ------------------------------------------------------------------ *
 * 字段模块
 *
 * 一格 = 一组语义相关的字段（主体 / 叙事 / 画面 / 声音）。
 * 每个模块一个颜色身份：卡头左侧 3px 竖条 + 同色标题短横，
 * 和「统一运行参数」那边的 mod-head 是同一套语言，不另起一套。
 * ------------------------------------------------------------------ */
.dl-mod {
  --mod: var(--m-blue);
  --mod-soft: var(--m-blue-soft);
  --mod-line: var(--m-blue-line);
  --mod-ink: var(--m-blue-ink);

  margin-bottom: 5px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  /*
   * 交付页不用悬浮卡片（其它页是 --shadow-1 的白卡）。
   * 这里一组字段就是账本上的一条：靠卡头的模块色带 + 一条细边分层，
   * 不再给阴影 —— 四组叠起来不给"四张卡片"，而是一张连续的落版单。
   */
  box-shadow: none;
  overflow: hidden;
}
.dl-mod.tone-violet {
  --mod: var(--m-violet);
  --mod-soft: var(--m-violet-soft);
  --mod-line: var(--m-violet-line);
  --mod-ink: var(--m-violet-ink);
}
.dl-mod.tone-teal {
  --mod: var(--m-teal);
  --mod-soft: var(--m-teal-soft);
  --mod-line: var(--m-teal-line);
  --mod-ink: var(--m-teal-ink);
}
.dl-mod.tone-amber {
  --mod: var(--m-amber);
  --mod-soft: var(--m-amber-soft);
  --mod-line: var(--m-amber-line);
  --mod-ink: var(--m-amber-ink);
}
.dl-mod.tone-slate {
  --mod: var(--m-slate);
  --mod-soft: var(--m-slate-soft);
  --mod-line: var(--m-slate-line);
  --mod-ink: var(--m-slate-ink);
}

.dl-mod-head {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  /* 卡头只做"这是哪一组"的锚点，不是内容：一行 22px 就够，别按标题栏的规格给 */
  min-height: 22px;
  padding: 2px 10px 2px 11px;
  /* 卡头直接用模块色：四组字段各有各的颜色身份，扫一眼就知道读到哪一组 */
  background: var(--mod-soft);
  border-bottom: 1px solid var(--mod-line);
}
/* 竖条用绝对定位贴边，卡头就不用为了它多留内距 */
.dl-mod-bar {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
  background: var(--mod);
  opacity: 0.9;
}
.dl-mod-title {
  font-size: var(--fs-md);
  font-weight: 600;
  color: var(--mod-ink);
  min-width: 0;
}
.dl-mod-hint {
  font-size: 10.5px;
  color: var(--muted);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dl-mod-body {
  padding: 4px 9px 5px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
/* 字段条内距收一行：徽章列和正文条是同一行文字，上下各留 4px 已经够呼吸 */
#dl-fields :deep(.frow-body) {
  padding: 3px 9px 4px;
}

/* 模块里的字段：和其他页同一个写法 —— 名字徽章 + 正文条。
   条内第一行是给导出对的 key、来源、状态，下面是可编辑的 textarea。 */
/* 模块里的字段：名字徽章 + 双栏正文（左中文工作稿 / 右英文终稿） */
.dl-field-spacer {
  flex: 1;
}
.dl-field {
  position: relative;
}

/*
 * 双栏：中文工作稿 | 英文终稿。
 *
 * 两栏等宽、顶部各一行 14px 的侧标。不做折叠、不做切换 ——
 * 本地化之后「这句话原来是什么意思」只有中文稿能回答，
 * 而「跑片真正提交的是什么」只有英文稿能回答，谁都不该被藏起来。
 */
.dl-dual {
  display: flex;
  align-items: stretch;
  gap: 10px;
  min-width: 0;
}
.dl-side {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
/* 英文侧是交付口径：一条竖线把它和中文件分开，扫一眼知道读到哪边 */
.dl-side.is-en {
  padding-left: 10px;
  border-left: 1px solid var(--line);
}
.dl-side-head {
  display: flex;
  align-items: center;
  gap: 5px;
  min-height: 13px;
  margin-bottom: 0;
}
.dl-side-tag {
  flex: none;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--panel-3);
  color: var(--muted);
  font-size: 9.5px;
  font-weight: 700;
  line-height: 14px;
  letter-spacing: 0.2px;
}
.dl-side-tag.is-en {
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.dl-side-flag {
  flex: none;
  font-size: 10px;
  line-height: 1;
}
.dl-side-flag.err {
  color: var(--err-ink);
}
.dl-side-flag.warn {
  color: var(--warn-ink);
}
.dl-side-flag.info {
  color: var(--accent-ink);
}
.dl-side-flag.mute {
  color: var(--muted);
}
.dl-side-src {
  flex: none;
  font-size: 9.5px;
  white-space: nowrap;
  opacity: 0.85;
}
.dl-side-src.info {
  color: var(--accent-ink);
}
.dl-side-src.ok {
  color: var(--ok-ink);
}
.dl-side-src.mute {
  color: var(--muted);
}
/* 侧头里的动作都是"偶尔点一次"，压到 14px 高，别把字段撑起来 */
.dl-side-head .dl-mini {
  height: 14px;
  padding: 0 2px;
  font-size: 10px;
  line-height: 1;
}
.dl-side-head :deep(.aiw.is-chip) {
  height: 15px;
  padding: 0 4px;
  border-radius: 4px;
}
.dl-side-head :deep(.aiw.is-chip .aiw-lb) {
  font-size: 9.5px;
  line-height: 1;
}
.dl-mini {
  padding: 0 2px;
  border: 0;
  background: none;
  font: inherit;
  font-size: 11px;
  color: var(--accent);
  cursor: pointer;
}
.dl-mini:hover {
  text-decoration: underline;
}
.dl-field-input {
  display: block;
  width: 100%;
  border: 0;
  outline: none;
  /* 高度由 autosize 按 scrollHeight 给，手动拖拽会被下一次量高覆盖，索性关掉 */
  resize: none;
  overflow: hidden;
  background: transparent;
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.55;
  color: var(--text);
}

/* ------------------------------------------------------------------ *
 * 检查模块
 *
 * 原来「本段检查 / 全片检查」是两个裸标题 + 一串 issue 行，和上面的模块卡
 * 不是一套东西。这里给它们同样的卡壳，计数放在卡头 —— 不翻到底就知道有几条。
 * ------------------------------------------------------------------ */
.dl-check {
  margin-top: 8px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  box-shadow: none;
  overflow: hidden;
}
.dl-check-head {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 4px 10px 4px 11px;
  background: var(--panel-2);
  border-bottom: 1px solid var(--line);
}
.dl-check-bar {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
  background: var(--m-slate);
  opacity: 0.9;
}
.dl-check-bar.warn {
  background: var(--warn);
}
.dl-check-title {
  font-size: var(--fs-md);
  font-weight: 600;
  color: var(--text);
}
.dl-check-body {
  padding: 6px 10px 8px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

/*
 * 页内提示条收紧。
 * 交付页的报错常带两条 ComfyUI 地址，naive-ui 默认 14px 一铺就是三行、
 * 吃掉小半屏；11.5px 仍是可读的正文尺寸，但一条提示回到两行以内。
 */
#dl-fields :deep(.n-alert-body) {
  font-size: 11.5px;
  line-height: 1.65;
}
/* 段列表：列表自己滚，批量条钉在底部（宽度固定，别被内容撑开）
   224px：每段要常驻两个带文字的勾选框，比原来的单行清单多留一点余量 */
.seg-rail {
  width: 224px;
  flex: 0 0 224px;
  min-height: 0;
  border-right: 1px solid var(--line);
  background: var(--panel);
  display: flex;
  flex-direction: column;
}
.seg-rail-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 5px 9px;
  border-bottom: 1px solid var(--line);
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--label);
  white-space: nowrap;
}
.seg-rail-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 6px;
}
/*
 * 每段两行：上行是紧凑清单，下行是这一段的两个连接选项。
 * 所有段都常驻展示，不随「当前激活段」切换 —— 连接关系要能一眼扫全。
 */
.seg-item {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 3px;
  min-width: 0;
  padding: 5px 7px;
  margin-bottom: 3px;
  border-radius: 6px;
  box-shadow: none;
  cursor: pointer;
  overflow: hidden;
}
/* 上行仍坚守一行：折行会让"紧凑"直接失效 */
.seg-main {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex-wrap: nowrap;
  overflow: hidden;
}
.seg-item:hover {
  border-color: var(--line-strong);
}
/* 正在编辑的段：用本页的身份色（琥珀）标一条左边线 */
.seg-item.on {
  border-color: var(--stage, var(--accent));
  background: var(--stage-soft, var(--accent-soft));
  box-shadow: inset 2px 0 0 var(--stage, var(--accent));
}
/* 勾选是"这次要跑/要导出"的标记，和"正在编辑"要能一眼分开：给蓝条 */
.seg-item.picked {
  box-shadow: inset 3px 0 0 var(--accent);
  border-color: var(--accent);
}
.seg-item.on.picked {
  box-shadow: inset 3px 0 0 var(--accent);
}
.seg-cb {
  flex: 0 0 auto;
}
.seg-no {
  flex: 0 0 auto;
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: -0.2px;
  color: var(--text);
}
.seg-frames {
  flex: 0 0 auto;
  margin-left: auto;
  font-size: 10.5px;
  color: var(--muted-2);
  white-space: nowrap;
}
/* 万一帧长不在本段家族的网格上：紧跟帧数标出对齐目标值，完整说明挂 title */
.seg-frames-shift {
  margin-left: 2px;
  color: var(--warn-ink);
  font-size: 10px;
}
/* 状态胶囊一行排开，不折行；挤不下时先截断最右边的（段号/帧数永远看得见） */
.seg-tags {
  display: flex;
  align-items: center;
  gap: 3px;
  flex: 1 1 auto;
  flex-wrap: nowrap;
  min-width: 0;
  overflow: hidden;
}
/* 清单里的胶囊比正文小一档：一行要同时装下「超限 / 错 / 未渲染」 */
.seg-item .tag-chip {
  flex: 0 0 auto;
  padding: 0 4px;
  font-size: 10px;
  line-height: 15px;
}
.seg-errc {
  background: var(--err-soft);
  color: var(--err-ink);
}
.seg-prod.success {
  background: var(--ok-soft);
  color: var(--ok-ink);
}
.seg-prod.warning {
  background: var(--warn-soft);
  color: var(--warn-ink);
}
.seg-prod.default {
  background: var(--panel-3);
  color: var(--label);
}
/* 引用上段：段名旁边一个箭头，说清"这一段要吃上一段的末帧"（完整解释挂 title） */
.seg-ref {
  flex: 0 0 auto;
  padding: 1px 3px;
  border-radius: 999px;
  background: var(--warn-soft);
  color: var(--warn-ink);
  font-size: 10.5px;
  line-height: 1;
  white-space: nowrap;
}
/* 对齐下段：与 ↳ 并列，冷色区分「焊接下一段」而不是「引用上一段」 */
.seg-align {
  flex: 0 0 auto;
  padding: 1px 3px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-size: 10.5px;
  line-height: 1;
  white-space: nowrap;
}

/* 下行：两个连接选项竖排、各占一行并靠右；家族 chip 留在左侧空位 */
.seg-opts {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
  flex-wrap: nowrap;
  padding-left: 1px;
}
/* 竖排两行：align-items:flex-end 让 checkbox 右缘对齐，文字长短不一也不参差 */
.seg-opt-stack {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
  margin-left: auto;
}
.seg-opt-stack :deep(.n-checkbox) {
  margin-right: 0;
  height: 18px;
}
.seg-opt-lb {
  font-size: 10.5px;
  color: var(--text);
  white-space: nowrap;
}
.seg-opt-fam {
  flex: 0 0 auto;
  font-size: 10px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--panel);
  border: 1px solid var(--line);
  color: var(--label);
  white-space: nowrap;
}
.seg-opt-fam.is-ref {
  background: var(--warn-soft);
  border-color: var(--warn-line);
  color: var(--warn-ink);
}
.seg-opt-warn {
  font-size: 10px;
  line-height: 1.45;
  color: var(--err-ink);
  background: var(--err-soft);
  border-radius: 4px;
  padding: 2px 5px;
}

/* 链：同一条引用链的段，勾选是联动的 */
.seg-chain {
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.seg-chain-hint {
  font-size: 11px;
  line-height: 1.5;
  color: var(--accent-ink);
}
/* 过期提示：段号可以直接点，点了切到那一段 —— 只报个总数等于叫人自己去翻 */
.stale-box {
  border: 1px solid var(--warn-line);
  background: var(--warn-soft);
  border-radius: 8px;
  padding: 7px 10px;
  margin-bottom: 8px;
}
.stale-line {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--warn-ink);
}
.stale-chips {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  margin-top: 7px;
}
.stale-chip {
  border: 1px solid var(--warn-line);
  cursor: pointer;
  font-family: var(--mono);
  font-size: 11px;
  background: var(--panel);
  color: var(--warn-ink);
}
.stale-chip:hover {
  border-color: var(--warn);
  background: var(--panel-3);
}
.bulk-bar {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  /* 钉在列表上方：分隔线画在底下，和列头/列表各自分开 */
  border-bottom: 1px solid var(--line);
  padding: 8px 10px;
  background: var(--panel);
}

/*
 * 区间选段：轨道只有 224px，"从 [ ] 到 [ ] 选这段"必须挤在一行里。
 * 两个输入框固定窄宽（段号最多四位数），按钮吃掉剩下的空间。
 */
.seg-range {
  display: flex;
  align-items: center;
  gap: 4px;
}
.seg-range-k {
  font-size: 11px;
  color: var(--label);
  flex: 0 0 auto;
}
.seg-range :deep(.n-input-number) {
  flex: 0 0 auto;
}
/* 只有轨道里的那颗按钮要吃掉剩下一行（宽度只有 224px）；弹窗里它该保持原宽 */
.bulk-bar .seg-range :deep(.n-button) {
  flex: 1 1 auto;
  min-width: 0;
}

/* 弹窗 */
.dlg {
  display: grid;
  gap: 8px;
}
.kv {
  display: grid;
  grid-template-columns: 76px minmax(0, 1fr);
  gap: 8px;
  align-items: center;
  font-size: 12.5px;
}
.kv > span:first-child {
  color: var(--muted);
  font-size: 12px;
}
.kv.wide {
  grid-template-columns: minmax(0, 1fr) auto;
}
.kv.wide > span:first-child {
  display: flex;
  gap: 6px;
  align-items: baseline;
  flex-wrap: wrap;
  color: var(--text);
  font-size: 12.5px;
}

/* ---------------- 导出弹窗 ---------------- */
/* 内容会随类型变长（导演包带 460px 的 JSON），整块自己滚，footer 始终露在下面 */
.ex-dlg {
  max-height: calc(100vh - 220px);
  overflow-y: auto;
  gap: 12px;
  padding-right: 4px;
}
.ex-kinds {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
@media (max-width: 720px) {
  .ex-kinds {
    grid-template-columns: 1fr;
  }
}
/* 两张卡片本身就是选择器：选中态用主色边框 + 浅底，别用 radio 再套一层 */
.ex-kind {
  display: grid;
  gap: 6px;
  text-align: left;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
  color: var(--text);
  cursor: pointer;
  font: inherit;
  transition: border-color 0.15s, background 0.15s;
}
.ex-kind:hover {
  border-color: var(--accent-line);
}
.ex-kind.on {
  border-color: var(--accent-hover);
  background: var(--accent-soft);
  box-shadow: inset 0 0 0 1px var(--accent-hover);
}
.ex-kind-top {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ex-kind-name {
  font-size: 13.5px;
  font-weight: 600;
}
.ex-kind-hint {
  font-size: 11.5px;
  color: var(--muted);
  line-height: 1.55;
}
.ex-section {
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 10px 12px;
  display: grid;
  gap: 8px;
}
.ex-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.ex-sec-title {
  font-size: 12.5px;
  font-weight: 600;
}
/* 段选择网格：一段一个 chip，状态色点直接说明"在当前来源下能不能出片" */
.ex-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(132px, 1fr));
  gap: 6px;
  max-height: 196px;
  overflow-y: auto;
}
.ex-seg {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 6px 8px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  color: var(--text);
  cursor: pointer;
  font: inherit;
  font-size: 11.5px;
  white-space: nowrap;
  overflow: hidden;
  transition: border-color 0.12s, background 0.12s;
}
.ex-seg:hover {
  border-color: var(--accent-line);
}
.ex-seg.on {
  border-color: var(--accent-hover);
  background: var(--accent-soft);
}
/* 不可勾的段（二采没有一采 latent）：虚线 + 变淡，但仍是可点的 ——
   点了要给出"为什么勾不上"的提示，直接 disabled 会连提示都没有 */
.ex-seg.off {
  opacity: 0.45;
  border-style: dashed;
  cursor: not-allowed;
}
.ex-seg.off:hover {
  border-color: var(--line);
}
.ex-grid.locked .ex-seg {
  cursor: default;
  opacity: 0.72;
}
.ex-grid.locked .ex-seg:hover {
  border-color: var(--line);
}
.ex-seg-no {
  font-weight: 600;
  font-size: 11.5px;
}
.ex-seg-ref {
  color: var(--accent-hover);
  font-size: 11px;
}
.ex-seg-frames {
  color: var(--muted);
  font-size: 10.5px;
  margin-left: auto;
}
.ex-seg-state {
  font-size: 10.5px;
  padding: 0 5px;
  border-radius: 999px;
  white-space: nowrap;
}
.ex-seg-state.s-success {
  background: var(--ok-soft);
  color: var(--ok-ink);
}
.ex-seg-state.s-warning {
  background: var(--warn-soft);
  color: var(--warn-ink);
}
.ex-seg-state.s-default {
  background: var(--panel-3);
  color: var(--muted);
}
.ex-json {
  width: 100%;
  height: 320px;
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 12px;
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.6;
  resize: vertical;
}

/* 缓存绑定的 chip：绑到能预览的目录才变绿，别让"绑了个空目录"也看着成功 */
.bind-chip {
  background: var(--panel-3);
  color: var(--label);
}
.bind-chip.ok {
  background: var(--ok-soft);
  color: var(--ok-ink);
}
/* 改绑区默认收起：绑定是自动的，正常路径下没人需要展开它 */
.bind-more > summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--muted, var(--muted));
  padding: 4px 0;
  user-select: none;
}
.bind-more[open] > summary {
  color: var(--text);
}
.bind-scan {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
}
.cand-list {
  display: grid;
  gap: 6px;
  max-height: 40vh;
  overflow-y: auto;
}
.cand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
}
.cand-main {
  flex: 1 1 auto;
  min-width: 0;
}

/* 运行参数：两列小表单，不把弹窗撑成一面墙 */
.param-head {
  margin-top: 4px;
  font-size: 12.5px;
  font-weight: 600;
}
/* ------------------------------------------------------------------ *
 * 统一运行参数：三张模块卡（一采 / 二采 / 选卡）
 *
 * 每个模块一套色，只改 --mod 系列变量就能换肤；模块内部再切成
 * fieldset 小段（fieldset-head 前面那道短色条就是分段标记）。
 * 加新参数时只往对应的 fieldset 里塞 .param，别往一条通铺网格里堆。
 * ------------------------------------------------------------------ */
.pipe-bar {
  flex: 0 0 auto;
  padding: 8px 12px 10px;
  border-bottom: 1px solid var(--line);
  background: var(--panel-2, var(--panel-2));
}
.pipe-bar > summary {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  list-style: none;
  cursor: pointer;
  padding: 2px 0;
  font-size: 12px;
  color: var(--text);
}
.pipe-bar > summary::-webkit-details-marker {
  display: none;
}
.pipe-bar > summary:hover .pipe-title {
  color: var(--accent);
}
.pipe-title {
  font-weight: 700;
  font-size: 12.5px;
  letter-spacing: 0.2px;
}
.pipe-hint {
  font-size: 11px;
}
/* 模板下拉放在折叠头里：不展开也能整套切换配置。
   和全站一样靠左起排，最右只留「展开 / 收起」指示器。 */
.pipe-tpl {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding-right: 4px;
}
.pipe-toggle {
  margin-left: auto;
  font-size: 11px;
  color: var(--accent);
  padding: 0 8px;
  border: 1px solid currentColor;
  border-radius: 999px;
  line-height: 16px;
  opacity: 0.8;
}
.pipe-toggle::after {
  content: '展开';
}
.pipe-bar[open] .pipe-toggle::after {
  content: '收起';
}
.pipe-bar[open] .pipe-toggle {
  color: var(--muted);
}
.pipe-bar[open] .pipe-hint,
.pipe-bar[open] .pipe-chip {
  display: none;
}
.pipe-chip {
  background: var(--panel-3);
  color: var(--label);
}
.pipe-chip.ok {
  background: var(--accent-soft);
  color: var(--accent-hover);
}

/* 版面：左一采（跨两行）/ 右上二采 / 右下选卡 */
.pipe-groups {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  /* 右边两块叠起来不必和一采等高，别撑出半空盒子 */
  align-items: start;
  gap: 12px 14px;
  margin-top: 10px;
}
@media (max-width: 1080px) {
  .pipe-groups {
    grid-template-columns: minmax(0, 1fr);
  }
  /* 单列时没有"右列"可言，按源码顺序往下堆 */
  .mod-tall,
  .mod-right2 {
    grid-row: auto;
    grid-column: auto;
  }
}
.mod-tall {
  grid-row: 1 / span 2;
  /* 右列两块叠起来比一采高，撑到同一条底边，别在左下留个豁口 */
  align-self: stretch;
}
.mod-right2 {
  grid-column: 2;
  grid-row: 2;
}

/* ---- 模块卡 + 色系 ---- */
.mod {
  --mod: var(--accent);
  --mod-soft: var(--accent-soft);
  --mod-line: var(--accent-line);
  --mod-ink: var(--accent-ink);
  min-width: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--mod-line);
  border-radius: 10px;
  background: var(--panel, #fff);
  overflow: hidden;
  box-shadow: 0 1px 2px rgba(16, 24, 40, 0.04);
}
.mod-second {
  --mod: var(--m-violet);
  --mod-soft: var(--m-violet-soft);
  --mod-line: var(--m-violet-line);
  --mod-ink: var(--m-violet-ink);
}
.mod-cards {
  --mod: var(--m-teal);
  --mod-soft: var(--m-teal-soft);
  --mod-line: var(--ok-line);
  --mod-ink: var(--m-teal-ink);
}
/* 模型配置横跨两列：三条支路并排，方便按列对比 */
.mod-model {
  --mod: var(--m-amber);
  --mod-soft: var(--m-amber-soft);
  --mod-line: var(--m-amber-line);
  --mod-ink: var(--m-amber-ink);
  grid-column: 1 / -1;
}
/* 通用节点用中性灰，和上面四块彩色模块分开；卡片密度对齐交付页 */
.mod-shared {
  --mod: var(--muted);
  --mod-soft: var(--panel-2);
  --mod-line: var(--line);
  --mod-ink: var(--text);
  grid-column: 1 / -1;
}
.shared-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 8px;
}
.shared-card {
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  padding: 8px 10px;
  cursor: pointer;
  transition: border-color 0.12s, box-shadow 0.12s;
}
.shared-card:hover {
  border-color: var(--line-strong);
  box-shadow: 0 1px 3px rgba(16, 24, 40, 0.08);
}
.sc-title {
  font-size: 12.5px;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sc-type {
  font-size: 10.5px;
  color: var(--muted);
  margin-top: 3px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sc-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: 8px;
  font-size: 11px;
  color: var(--muted);
}
.sc-edit {
  color: var(--accent);
}
.sc-changed {
  color: var(--warn);
}
.model-matrix {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.mm-row {
  display: grid;
  grid-template-columns: 76px repeat(3, minmax(0, 1fr));
  gap: 8px;
  align-items: center;
}
.mm-head .mm-col {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--mod-ink);
}
.mm-label {
  font-size: 11.5px;
  color: var(--muted);
}
.mm-live {
  padding: 0 5px;
  border-radius: 999px;
  background: var(--mod-soft);
  border: 1px solid var(--mod-line);
  color: var(--mod-ink);
  font-size: 10px;
  line-height: 15px;
  font-weight: 600;
}
@media (max-width: 900px) {
  .mm-row {
    grid-template-columns: minmax(0, 1fr);
  }
  .mm-head {
    display: none;
  }
}
.mod-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px 6px 12px;
  background: var(--mod-soft);
  border-bottom: 1px solid var(--mod-line);
  /* 左侧那道 3px 色条：扫一眼就知道这是哪个模块 */
  box-shadow: inset 3px 0 0 var(--mod);
}
.mod-tag {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  border-radius: 5px;
  background: var(--mod);
  color: #fff;
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.mod-title {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--mod-ink);
  letter-spacing: 0.2px;
  white-space: nowrap;
}
.mod-meta {
  margin-left: auto;
  flex: 0 0 auto;
  padding: 0 7px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.75);
  border: 1px solid var(--mod-line);
  color: var(--mod-ink);
  font-size: 11px;
  line-height: 17px;
  white-space: nowrap;
}
.mod-body {
  /* 撑满卡身：一采被拉伸时，多出来的高度才有地方摊（见 .mod-tall） */
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 8px 10px 10px;
}

/* 一采撑到与右列同高后，多出来的高度摊到三段之间 —— 堆在卡底会像没写完 */
.mod-tall .mod-body {
  justify-content: space-between;
}

/* ---- 模块内部的小分段 ---- */
.fieldset {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.fieldset + .fieldset {
  border-top: 1px dashed var(--line);
  padding-top: 8px;
}
.fieldset-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.5px;
  color: var(--mod-ink);
  opacity: 0.85;
}
.fieldset-head::before {
  content: '';
  width: 14px;
  height: 3px;
  border-radius: 2px;
  background: var(--mod);
  opacity: 0.8;
}
/* 说明文字：贴模块色的细线，不再当成第 N 个字段混在网格里 */
.mod-note {
  margin: 0;
  padding-left: 8px;
  border-left: 2px solid var(--mod-line);
  font-size: 10.8px;
  line-height: 1.6;
  color: var(--muted);
}

/* ---- 字段网格 ---- */
.pipe-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 7px 10px;
}
.param {
  display: grid;
  grid-template-columns: 68px minmax(0, 1fr);
  gap: 8px;
  align-items: center;
  min-width: 0;
  font-size: 12.5px;
}
.param > span {
  color: var(--label);
  font-size: 11.5px;
  line-height: 1.25;
}
/* 跨满整行：下拉 / 长输入 / 画布行，挤在半列里会截断 */
.param-wide {
  grid-column: 1 / -1;
}
/* 只读值（二采步数 / 当前选卡）：给个浅底胶囊，和可编辑框区分开 */
.readout {
  justify-self: start;
  display: inline-flex;
  align-items: center;
  min-width: 0;
  padding: 0 8px;
  border-radius: 6px;
  background: var(--mod-soft);
  border: 1px solid var(--mod-line);
  color: var(--mod-ink);
  font-size: 11.5px;
  line-height: 20px;
}
/* sigmas 生效时的提示条 */
.param-hint {
  grid-column: 1 / -1;
  padding: 3px 8px;
  border-radius: 6px;
  background: var(--mod-soft);
  font-size: 11px;
  line-height: 1.5;
  color: var(--muted);
}
.param-hint b {
  color: var(--mod-ink);
}

/* ---- 画布行：密度 → 分辨率（比例） ---- */
.canvas-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}
.canvas-mp {
  width: 92px;
  flex: 0 0 auto;
}
.canvas-unit,
.canvas-arrow,
.canvas-times {
  color: var(--muted);
  font-size: 11.5px;
}
.canvas-out {
  padding: 0 8px;
  border-radius: 6px;
  background: var(--mod-soft);
  border: 1px solid var(--mod-line);
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
  color: var(--mod-ink);
  letter-spacing: 0.2px;
  white-space: nowrap;
}
.canvas-ratio {
  width: 132px;
  flex: 0 0 auto;
  /* 紧跟在分辨率后面：这一行读起来是「密度 → 分辨率（比例）」一件事 */
  margin-left: 4px;
}

/* ---- 选卡 ---- */
.card-picks {
  display: flex;
  align-items: center;
  gap: 6px 12px;
  flex-wrap: wrap;
  min-height: 24px;
}
.card-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
}
.card-empty {
  font-size: 11.5px;
  color: var(--muted);
}
/* 勾了 ComfyUI 看不见的卡：节点会直接报错，先在列表里标出来 */
.card-unseen {
  margin-left: 3px;
  padding: 0 4px;
  border-radius: 4px;
  background: var(--err-soft);
  color: var(--err, var(--err-ink));
  font-size: 10.5px;
  line-height: 15px;
}

/* ---- 底部说明 ---- */
.pipe-foot {
  margin-top: 10px;
  padding: 8px 10px;
  border: 1px dashed var(--line);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.6);
  font-size: 11px;
  color: var(--muted);
  line-height: 1.6;
}
.exp-result {
  margin-top: 4px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  display: grid;
  gap: 6px;
  max-height: 46vh;
  overflow-y: auto;
}
.exp-file video {
  display: block;
  width: auto;
  max-width: 100%;
  max-height: 220px;
  margin: 0 auto;
  object-fit: contain;
  background: #000;
  border: 1px solid var(--line);
  border-radius: 6px;
}
.exp-skip {
  font-size: 11.5px;
  color: var(--warn);
}
.film-row {
  border-top: 1px solid var(--line);
  padding-top: 8px;
  margin-top: 8px;
}
.film-meta {
  display: flex;
  gap: 10px;
  font-size: 11.5px;
  color: var(--muted);
  margin-bottom: 6px;
  flex-wrap: wrap;
}
.film-outs {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 10px;
}
.film-out video {
  display: block;
  width: auto;
  max-width: 100%;
  max-height: 320px;
  margin: 0 auto;
  object-fit: contain;
  background: #000;
  border: 1px solid var(--line);
  border-radius: 6px;
}
.film-name {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
  font-size: 11px;
  color: var(--muted);
}
.film-name span {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.film-name a {
  color: var(--accent);
  text-decoration: none;
}
/* 「留一份」：和「打开」同权重的小动作，不用主按钮抢戏 */
.film-keep {
  flex: none;
  border: 1px solid var(--line-strong);
  background: transparent;
  color: var(--muted-2, var(--muted));
  border-radius: 4px;
  padding: 1px 7px;
  font-size: 11px;
  cursor: pointer;
}
.film-keep:hover {
  color: var(--accent);
  border-color: var(--accent);
}

/* ---------------------------- 成片留档 ---------------------------- */

.clips-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.clips-note {
  flex: 1 1 320px;
  min-width: 0;
  font-size: 11.5px;
  line-height: 1.55;
}
.clips-err {
  font-size: 12px;
  color: var(--err-ink, var(--warn));
  border: 1px solid var(--err-line, var(--line-strong));
  background: var(--err-soft, transparent);
  border-radius: 6px;
  padding: 6px 9px;
}
.clips-empty {
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--muted-2, var(--muted));
  border: 1px dashed var(--line-strong);
  border-radius: 8px;
  padding: 14px 16px;
}
.clips-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(258px, 1fr));
  gap: 10px;
}
.clip-card {
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
  background: var(--panel-2);
  display: flex;
  flex-direction: column;
}
/* 整片是这一屏的主角：左边一条实色，扫一眼就知道最后交付的是哪一份 */
.clip-card.is-full {
  border-color: color-mix(in srgb, var(--accent) 45%, var(--line));
  box-shadow: inset 3px 0 0 var(--accent);
}
.clip-card video {
  display: block;
  width: 100%;
  max-height: 190px;
  object-fit: contain;
  background: #000;
}
.clip-info {
  padding: 6px 8px 7px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.clip-name {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  min-width: 0;
}
.clip-name b {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.clip-kind {
  flex: none;
  font-size: 10px;
  line-height: 1.6;
  padding: 0 5px;
  border-radius: 3px;
  border: 1px solid var(--line-strong);
  color: var(--muted-2, var(--muted));
}
.clip-card.is-full .clip-kind {
  border-color: color-mix(in srgb, var(--accent) 50%, var(--line));
  color: var(--accent);
}
.clip-meta {
  display: flex;
  gap: 8px;
  font-size: 11px;
}
.clip-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 11px;
  margin-top: 1px;
}
.clip-actions a {
  color: var(--accent);
  text-decoration: none;
}
.clip-del {
  border: none;
  background: transparent;
  color: var(--muted-3, var(--muted));
  font-size: 11px;
  cursor: pointer;
  padding: 0;
}
.clip-del:hover {
  color: var(--err-ink, var(--warn));
}
.clips-failed {
  margin-top: 10px;
  font-size: 11.5px;
  line-height: 1.6;
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  color: var(--warn);
}

/* 原来是一条两行的大 alert。规则要留，占位不该占 —— 收成一行，解释挂问号 */
.dl-mini {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-bottom: 6px;
  padding: 4px 9px;
  border-radius: 6px;
  background: var(--panel-2);
  border: 1px solid var(--line);
  font-size: 11.5px;
  color: var(--muted);
  line-height: 1.5;
}
.dl-mini.is-err {
  border-color: var(--err-soft);
  color: var(--err-ink);
  background: var(--err-soft);
}
</style>
