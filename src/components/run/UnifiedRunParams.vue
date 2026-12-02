<script setup lang="ts">
/**
 * 统一运行参数 —— 和交付页「统一运行参数」同构的一份组件。
 *
 * 五段：① 一采参数 ② 二采参数 ③ 选卡 ④ 模型配置 ⑤ 通用节点。
 * 交付页、镜头模板顶部运行栏、批次看板共用它，改一处三处同步。
 *
 * 数据：1-3 是统一运行参数、4-5 是模板节点参数，都落在「这一集的有效模板」上
 *       （useEffectiveRun）：不点保存模板，改动只留本集。
 *
 * 这里刻意不做「本地草稿」：参数是这一套配置的属性，改完立刻写回。
 */
import { computed, onMounted, ref, watch } from 'vue'
import {
  NButton,
  NCheckbox,
  NInput,
  NInputNumber,
  NSelect,
  NSwitch,
  useMessage
} from 'naive-ui'
import { useRunStore } from '@/stores/run'
import { useLocalStore } from '@/stores/local'
import { useSchemaStore } from '@/stores/schema'
import { useServiceModelsStore } from '@/stores/serviceModels'
import InfoTip from '@/components/common/InfoTip.vue'
import NodeDialog from '@/components/workflow/NodeDialog.vue'
import { resolveConfigBase } from '@/domain/comfyServer'
import {
  CARD_OFF,
  SAMPLERS,
  SCHEDULERS,
  formatCardList,
  parseCardList,
  type RunConfig
} from '@/domain/run'
import {
  CANVAS_MEGAPIXEL_PIXELS,
  CANVAS_RATIOS,
  canvasFromMegapixels,
  canvasMegapixels,
  canvasRatio,
  pipelineParamsFromConfig,
  pipelineParamsPatch,
  type PipelineParams
} from '@/domain/pipelineParams'
import {
  SECOND_SAMPLER_FOLLOW,
  SECOND_SEED_FIXED,
  SECOND_SIGMAS_DEFAULT,
  secondTargetSize,
  sigmasStepCount
} from '@/domain/secondPass'
import {
  STAR7_ATTENTION_BACKENDS,
  groupNodesByBranch,
  modelBranchesOf,
  parseApiWorkflow,
  supportedAttentionBackends,
  type ModelBranch,
  type NodeSpec,
  type ParamValue,
  type WorkflowTemplate
} from '@/domain/workflow'
import { refineParamsWithSchema } from '@/domain/schema'
import { useEffectiveRun } from '@/composables/useEffectiveRun'
import {
  NO_LORA_VALUE,
  nativeModelRows,
  nativeTeBackend,
  patchNativeModelKnob,
  patchTeBackend,
  type ModelConfigRow
} from '@/domain/modelConfig'

const props = defineProps<{
  config: RunConfig | null
  /** 4-5 模型配置 / 通用节点写进这份工作流模板；不给就只读展示 */
  template?: WorkflowTemplate | null
  /** 正在编辑的集：改动落到这一集的草稿，不点保存模板不写回全局模板 */
  episodeId?: string | null
  /** 显式模板 id（模板库页用）；不给用全局 active */
  templateId?: string | null
}>()

const run = useRunStore()
const local = useLocalStore()
const schema = useSchemaStore()
const service = useServiceModelsStore()
const message = useMessage()

/** 写入落点：按集落草稿 / 无集写全局模板，保存模板才写回 */
const eff = useEffectiveRun(() => props.episodeId, () => props.templateId)

const cfg = computed(() => props.config)
const api = computed(() => props.template?.api ?? null)

/** 这一套配置打在哪台 h3svc 上 —— 模型 / LoRA / 参数枚举都向**这台**要 */
const serviceBase = computed(() => resolveConfigBase(cfg.value, run.servers))

const pipe = computed<PipelineParams>(() => pipelineParamsFromConfig(cfg.value))

/** 任何一处改动都落到这一集的有效运行参数（按集落草稿） */
function setPipe(patch: Partial<PipelineParams>): void {
  const c = cfg.value
  if (!c) return
  const mapped = pipelineParamsPatch(patch)
  if (!Object.keys(mapped).length) return
  eff.patchConfig(mapped as Partial<RunConfig>)
}

/* ------------------------------ 候选 ------------------------------ */

/*
 * 采样器 / 调度器候选来自**当前这台服务**：不同 h3svc 版本支持的集合可能不同，
 * 面板不该比服务多给也就能少给。服务没到货时退回本地常量，别让下拉空掉。
 */
const samplerOptions = computed(() => {
  const fromService = service.samplersOf(serviceBase.value)
  return fromService.length ? fromService : SAMPLERS
})
const schedulerOptions = computed(() => {
  const fromService = service.schedulersOf(serviceBase.value)
  return fromService.length ? fromService : SCHEDULERS
})
const secondSamplerOptions = computed(() => [
  { label: SECOND_SAMPLER_FOLLOW, value: '' },
  ...samplerOptions.value.map((s) => ({ label: s, value: s }))
])

/* ------------------------------ 画布：密度 ↔ 宽高 ------------------------------ */

const mpValue = computed(() => Math.round(canvasMegapixels(pipe.value.width, pipe.value.height) * 1000) / 1000)
const pipeRatio = computed(() => canvasRatio(pipe.value.width, pipe.value.height))

const ratioValue = computed(() => {
  const hit = CANVAS_RATIOS.find((r) => Math.abs(r.value - pipeRatio.value) < 0.02)
  return hit ? String(hit.value) : 'custom'
})
const ratioOptions = computed(() => [
  ...CANVAS_RATIOS.map((r) => ({ label: r.label, value: String(r.value) })),
  { label: `自定义 ${pipeRatio.value.toFixed(3)}`, value: 'custom' }
])

function setPipeMegapixels(mp: number | null): void {
  if (!mp || mp <= 0) return
  const { width, height } = canvasFromMegapixels(mp, pipeRatio.value)
  setPipe({ width, height })
}
function setPipeRatio(ratio: number): void {
  if (!ratio || ratio <= 0) return
  const { width, height } = canvasFromMegapixels(
    canvasMegapixels(pipe.value.width, pipe.value.height),
    ratio
  )
  setPipe({ width, height })
}
function applyRatio(v: string): void {
  if (v === 'custom') return
  setPipeRatio(Number(v))
}

/* ------------------------------ 二采 ------------------------------ */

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

const secondSteps = computed(() => {
  const own = pipe.value.secondSigmas.trim()
  return sigmasStepCount(own || SECOND_SIGMAS_DEFAULT)
})

const secondMegapixelsShown = computed(() => {
  if (pipe.value.secondUpscaleMode === 'megapixels') return pipe.value.secondMegapixels
  const { width, height } = secondSize.value
  return Math.round(((width * height) / CANVAS_MEGAPIXEL_PIXELS) * 100) / 100
})

function setSecondMegapixels(mp: number | null): void {
  if (!mp || mp <= 0) return
  setPipe({ secondUpscaleMode: 'megapixels', secondMegapixels: Math.round(mp * 100) / 100 })
}

/* ------------------------------ 选卡 ------------------------------ */

const cardPicked = computed(() => parseCardList(pipe.value.cards))

/** 选卡的卡数**只能来自目标机的 h3svc**：本机 nvidia-smi 是另一台机器的情况很常见 */
const cardBase = computed(() => resolveConfigBase(cfg.value, run.servers))
const cardLive = computed(() => run.liveOf(cardBase.value))
const cardCards = computed(() => cardLive.value.devices)
const cardCount = computed(() => cardCards.value.length)

/**
 * 勾选框只铺服务真实暴露的副本（卡 0..N-1）—— 有几张显示几张。
 *
 * 不再按历史勾选补齐：换到一台少卡的机器后，补齐会把「卡 1/2/3 不可见」的
 * 假选项一直摆在那里。超出范围的旧勾选单独列出并一键清掉。
 */
const staleCards = computed(() =>
  cardCount.value > 0 ? cardPicked.value.filter((c) => c >= cardCount.value) : []
)

/** 目标机有、但没被服务用上的物理卡 */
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

function toggleCardPipe(card: number): void {
  const next = new Set(cardPicked.value)
  if (next.has(card)) next.delete(card)
  else next.add(card)
  setPipe({ cards: formatCardList([...next]) })
}
function clearCards(): void {
  setPipe({ cards: CARD_OFF })
}
function clearStaleCards(): void {
  setPipe({ cards: formatCardList(cardPicked.value.filter((c) => c < cardCount.value)) })
}
function onCardsText(v: string): void {
  setPipe({ cards: v })
}

/** 重新读一次目标 h3svc 的副本（= 可选的卡） */
const cardsReading = ref(false)
async function refreshCards(): Promise<void> {
  const url = cardBase.value
  if (!url) {
    message.warning('还没配 h3svc 地址')
    return
  }
  cardsReading.value = true
  try {
    const ok = await run.probe(url)
    const live = run.liveOf(url)
    if (!ok) {
      message.warning(`没连上 h3svc：${run.onlineDetail || '无响应'}，可以手填副本号`)
    } else if (live.devices.length) {
      const names = live.devices.map((d) => `卡${d.index} ${d.name}`).join('、')
      message.success(`h3svc 暴露 ${live.devices.length} 张：${names}`)
      if (unexposedCards.value.length) {
        message.warning(
          `这台机器还有 ${unexposedCards.value.length} 张卡没被服务用上，重启 h3svc 时加 ${restartDevicesHint.value}`
        )
      }
    } else {
      message.warning('连上了，但服务没报副本：手填副本号即可')
    }
  } finally {
    cardsReading.value = false
  }
}

/**
 * 打开面板就静默探一次目标 h3svc —— 选卡要「一进页面就有」。
 *
 * 不能只靠手动点「重新读取」：默认快照是空的，用户看到的就是一排旧勾选，
 * 看上去像没识别到。已有 30 秒内的快照不重复探；服务清单是异步载入的，
 * 所以要盯着 base 变化再试一次（这里不弹 toast）。
 */
let autoProbed = false
function autoProbeCards(): void {
  const url = cardBase.value
  if (autoProbed || !url) return
  autoProbed = true
  if (Date.now() - run.liveOf(url).at > 30_000) void run.probeServer(url).catch(() => null)
}
onMounted(() => {
  autoProbeCards()
  if (serviceBase.value) void service.ensure(serviceBase.value)
})
watch(serviceBase, (url) => {
  if (!url) return
  void service.ensure(url)
})
watch(cardBase, (url) => {
  if (!url) return
  autoProbed = false
  autoProbeCards()
})

/* ------------------------------ ④ 模型配置 ------------------------------ */

const modelBranches = computed<ModelBranch[]>(() =>
  api.value ? modelBranchesOf(api.value) : []
)

function templateValue(key: string | null, param: string): string {
  const tpl = props.template
  if (!tpl || !key) return ''
  const v = tpl.values[`${key}.${param}`]
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''
}

/**
 * 两个模型配置挂在导演节点的这两条模型口上：model = 一采，model_b = 二采。
 * 二采那一路没接线时，提交用一采的配置（跟随）。
 */
const PASS_MODEL_LABELS: Record<string, string> = {
  model: '一采模型配置',
  model_b: '二采模型配置'
}

const modelRows = computed<ModelConfigRow[]>(() => {
  const rows = modelBranches.value
    .filter((b) => b.port === 'model' || b.port === 'model_b')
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
  // 没有 ComfyUI 的模型口：直接在 extras 上配，候选来自服务（不再等模板）
  return nativeModelRows(cfg.value?.extras)
})

const secondModelWired = computed(
  () => modelRows.value.find((r) => r.port === 'model_b')?.present === true
)

/*
 * 候选全部来自**当前这台 h3svc**：它装了哪些 checkpoint、哪些 LoRA、能跑哪几种
 * Star7 加速，由服务自报（`/v1/models`）。服务没连上 / 还没到货时退回本机扫描与
 * schema，保证下拉不是空的 —— 一旦服务回了清单，就以服务为准。
 */
const unetCandidates = computed(() => {
  // 模型文件下拉 = **这台服务**上的 unet 文件名（每台装的可能不同，换服务就换表）。
  // 服务没连上才退回本机扫描（同样是文件名），不回种类。
  const fromService = service.modelFilesOf(serviceBase.value)
  return fromService.length ? fromService : local.candidatesFor('unet_name')
})
const loraCandidates = computed(() => {
  const fromService = service.lorasOf(serviceBase.value)
  return fromService.length ? fromService : local.candidatesFor('lora_name')
})
const accelCandidates = computed(() => {
  const fromService = service.backendsOf(serviceBase.value)
  if (fromService.length) return fromService
  const fromSchema = schema.nodeOf('MiniMaxH3ActivationChunkStar7')
    ?.params.find((p) => p.key === 'attention_backend')?.options
  const trimmed = supportedAttentionBackends(fromSchema ?? [])
  return trimmed.length ? trimmed : STAR7_ATTENTION_BACKENDS
})

/**
 * 下拉候选上限。
 *
 * 模型目录里放着几千个文件时，三路模型 × 三个下拉一次要算九份长列表；
 * naive 的下拉虽然是虚拟滚动，但每次渲染重建这么多 option 仍然要命。
 * 300 条已经够翻，真找不到还能直接输入（下拉是 filterable 的）。
 */
const CANDIDATE_LIMIT = 300

function withCurrent(cur: string, list: string[]): { label: string; value: string }[] {
  const out: string[] = []
  if (cur) out.push(cur)
  for (const v of list) {
    if (out.length >= CANDIDATE_LIMIT) break
    if (!out.includes(v)) out.push(v)
  }
  return out.map((v) => ({ label: v, value: v }))
}

/** LoRA 下拉：永远带一项「不加 LoRA」，显式空靠哨兵值表达 */
const NO_LORA_OPTION = { label: '不加 LoRA（显式空）', value: NO_LORA_VALUE }

function loraOptions(row: ModelConfigRow): { label: string; value: string }[] {
  return [NO_LORA_OPTION, ...withCurrent(row.lora, loraCandidates.value)]
}

/** 哨兵 → 空串：setModelKnob 的空值会落成 `loras: []` */
function setLoraKnob(port: string, value: string): void {
  setModelKnob(port, 'lora', value === NO_LORA_VALUE ? '' : value)
}

function setModelKnob(port: string, field: 'unet' | 'lora' | 'accel', value: string): void {
  const row = modelRows.value.find((r) => r.port === port)
  const c = cfg.value
  // 合成行（无模板模型口）：直接写运行参数的 extras
  if (row?.native) {
    if (!c) return
    eff.patchConfig({ extras: patchNativeModelKnob(c.extras, port, field, value) })
    return
  }
  const tpl = props.template
  const key = field === 'unet' ? row?.loaderKey : field === 'lora' ? row?.loraKey : row?.chunkKey
  const param = field === 'unet' ? 'unet_name' : field === 'lora' ? 'lora_name' : 'attention_backend'
  if (!tpl || !key) return
  eff.setValue(key, param, value)
}

/*
 * 文本编码器（整 job 级）：一次 job 一二采共用同一段 prompt 编码，所以它是运行
 * 配置上的一个字段（extras.te_backend），不是一采/二采各一份。空 = 走服务默认
 * （--te-backend）。候选只来自当前这台 h3svc 的 /v1/models capabilities。
 */
const TE_BACKEND_LABELS: Record<string, string> = {
  native: '原生 Qwen3-VL',
  pk: "Qwen3.5 + Plato's Key"
}
function teLabel(b: string): string {
  return TE_BACKEND_LABELS[b] || b
}
const teBackendCandidates = computed(() => service.teBackendsOf(serviceBase.value))
const teBackendDefault = computed(() => service.defaultTeBackendOf(serviceBase.value))
const teBackendValue = computed(() => nativeTeBackend(cfg.value?.extras))
const teBackendOptions = computed(() => {
  const out: { label: string; value: string }[] = [
    {
      label: teBackendDefault.value
        ? `服务默认（${teLabel(teBackendDefault.value)}）`
        : '服务默认',
      value: ''
    }
  ]
  for (const b of teBackendCandidates.value) out.push({ label: teLabel(b), value: b })
  const cur = teBackendValue.value
  if (cur && !teBackendCandidates.value.includes(cur)) {
    out.push({ label: teLabel(cur), value: cur })
  }
  return out
})
function setTeBackend(value: string): void {
  const c = cfg.value
  if (!c) return
  eff.patchConfig({ extras: patchTeBackend(c.extras, value) })
}

/* ------------------------------ ⑤ 通用节点 ------------------------------ */

const sharedNodes = computed<NodeSpec[]>(() => {
  const tpl = props.template
  if (!tpl?.api) return []
  const list = parseApiWorkflow(tpl.api)
    .filter((n) => n.panel !== 'upscale')
    .map((n) => ({ ...n, params: refineParamsWithSchema(n.params, schema.nodeOf(n.type)) }))
  const layout = groupNodesByBranch(tpl.api, list)
  return layout ? layout.shared : list
})

/**
 * 通用节点卡片一次铺多少张。
 *
 * 正常工作流十几到二十几个，全铺无所谓；但有人导入的是拼了大半张图的巨型
 * 基线，这里会一次挂出上百个卡片 + 几百个参数说明 —— 弹窗打开就卡在那儿。
 * 先铺一屏，剩下的点一下再铺。
 */
const SHARED_PAGE = 24
const sharedShown = ref(SHARED_PAGE)
const shownSharedNodes = computed(() => sharedNodes.value.slice(0, sharedShown.value))
const sharedRest = computed(() => Math.max(0, sharedNodes.value.length - shownSharedNodes.value.length))

const showNodeDialog = ref(false)
const dialogNode = ref<NodeSpec | null>(null)

function openSharedNode(n: NodeSpec): void {
  dialogNode.value = n
  showNodeDialog.value = true
}

function changedCount(n: NodeSpec): number {
  const values = props.template?.values
  if (!values) return 0
  return n.params.filter((p) => {
    const v = values[`${n.key}.${p.key}`]
    return v !== undefined && v !== p.default
  }).length
}

function onNodeChange(nodeKey: string, param: string, value: ParamValue): void {
  if (props.template) eff.setValue(nodeKey, param, value)
}

function onNodeReset(nodeKey: string): void {
  if (props.template) eff.resetNode(nodeKey)
}
</script>

<template>
  <div class="urp">
    <div class="pipe-groups">
      <!-- ① 一采 -->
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
                  placeholder="留空 = 按上面的步数 + 调度器；例：0.85, 0.5, 0（2 步）"
                  @update:value="(v: string) => setPipe({ sigmas: v })"
                />
              </label>
              <div v-if="pipe.sigmas.trim()" class="param-hint">
                sigmas 的步数 =
                <b>{{ sigmasStepCount(pipe.sigmas) }}</b> 步（末尾不是 0 会自动补一个 0），
                上面那个「步数」不再参与调度。
              </div>
            </div>
          </div>

          <div class="fieldset">
            <div class="fieldset-head">
              画布
              <InfoTip
                size="sm"
                :width="340"
                text="宽高由「密度 ÷ 比例」反解并按 32 取整；改比例保持密度不变。"
              />
            </div>
            <div class="pipe-grid">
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
                    @update:value="applyRatio"
                  />
                </div>
              </label>
            </div>
          </div>
        </div>
      </section>

      <!-- ② 二采 -->
      <section class="mod mod-second">
        <header class="mod-head">
          <span class="mod-tag">2</span>
          <span class="mod-title">二采参数</span>
          <InfoTip size="sm" :width="400" text="跑不跑由底部的运行按钮决定。二采恒走显式 sigmas，步数 = 条数 − 1。" />
          <span class="mod-meta mono">{{ secondSize.width }} × {{ secondSize.height }}</span>
        </header>
        <div class="mod-body">
          <div class="fieldset">
            <div class="fieldset-head">模型与采样</div>
            <div class="pipe-grid">
              <label class="param">
                <span>种子</span>
                <n-input-number
                  size="small"
                  :min="0"
                  :step="1"
                  :value="pipe.secondSeed"
                  title="二采固定种子（节点内置 20240）"
                  @update:value="(v: number | null) => setPipe({ secondSeed: v ?? SECOND_SEED_FIXED })"
                />
              </label>
              <label class="param">
                <span>采样器</span>
                <n-select
                  size="small"
                  :value="pipe.secondSampler"
                  :options="secondSamplerOptions"
                  @update:value="(v: string) => setPipe({ secondSampler: v })"
                />
              </label>
              <div class="param">
                <span>步数</span>
                <span class="readout mono">{{ secondSteps }} 步</span>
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
                  :placeholder="`留空 = 默认 ${SECOND_SIGMAS_DEFAULT}（${sigmasStepCount(SECOND_SIGMAS_DEFAULT)} 步）；例：0.85, 0.5, 0（2 步）`"
                  @update:value="(v: string) => setPipe({ secondSigmas: v })"
                />
              </label>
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
                  <span class="canvas-out mono">{{ secondSize.width }} × {{ secondSize.height }}</span>
                  <span class="canvas-times">×{{ secondSize.scale }}</span>
                </div>
              </label>
            </div>
          </div>
        </div>
      </section>

      <!-- ③ 选卡 -->
      <section class="mod mod-cards mod-right2">
        <header class="mod-head">
          <span class="mod-tag">3</span>
          <span class="mod-title">选卡</span>
          <InfoTip
            size="sm"
            :width="380"
            text="复制型：每张卡装一份完整模型。\n勾选的是目标 h3svc 暴露的副本号（0 起），名字取那台机器自己的显卡；有几张就显示几张。"
          />
          <span class="mod-meta mono">{{ cardPicked.length ? `${cardPicked.length} 张` : '单卡' }}</span>
        </header>
        <div class="mod-body">
          <div class="fieldset">
            <div class="fieldset-head">用哪几张</div>
            <div class="card-picks">
              <n-checkbox
                v-for="c in cardCards"
                :key="c.replica"
                size="small"
                :checked="cardPicked.includes(c.replica)"
                @update:checked="() => toggleCardPipe(c.replica)"
              >
                <span class="card-id mono">卡 {{ c.index }}</span>
                <span class="card-name">{{ c.name }}</span>
              </n-checkbox>
              <n-input
                v-if="!cardCards.length"
                size="small"
                style="width: 140px"
                :value="pipe.cards"
                placeholder="0,1,2 或 关闭"
                @update:value="onCardsText"
              />
              <span v-if="!cardCards.length" class="card-empty">
                {{ cardsReading ? '正在读 h3svc 副本…' : '没读到 h3svc 的副本：点「重新读取」，或直接手填副本号' }}
              </span>
              <span class="card-actions">
                <n-button size="tiny" quaternary :loading="cardsReading" @click="refreshCards">重新读取</n-button>
                <n-button size="tiny" quaternary :disabled="!cardPicked.length" @click="clearCards">全不选（单卡）</n-button>
              </span>
            </div>
            <span v-if="staleCards.length" class="card-stale">
              配置里还留着卡 {{ staleCards.join(',') }}，但这台服务只暴露了 {{ cardCount }} 张（副本 0–{{ cardCount - 1 }}）：
              提交会被拦。
              <n-button size="tiny" quaternary @click="clearStaleCards">清掉这些号</n-button>
            </span>
            <span v-else-if="unexposedCards.length" class="card-hint">
              这台机器还有 {{ unexposedCards.length }} 张卡没被服务用上（
              {{ unexposedCards.map((p) => `卡${p.index} ${p.name}`).join('、') }}）：
              重启 h3svc 时加 <code class="mono">{{ restartDevicesHint }}</code>
            </span>
          </div>

          <div class="fieldset">
            <div class="pipe-grid">
              <label class="param">
                <span>当前</span>
                <span class="readout mono">{{ cardPicked.length ? '副本 ' + cardPicked.join(',') : '关闭（单卡原样）' }}</span>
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

      <!-- ④ 模型配置 -->
      <section class="mod mod-model">
        <header class="mod-head">
          <span class="mod-tag">4</span>
          <span class="mod-title">模型配置</span>
          <InfoTip
            size="sm"
            :width="470"
            text="两个模型配置：一采 / 二采各一套 checkpoint / LoRA / Star7 加速。候选来自当前所选服务；有工作流模板则写进模板节点，没有模板直接写进运行配置，两者最终都译成 h3svc 的请求字段。二采不改就跟随一采。"
          />
          <span class="mod-meta mono">
            {{ secondModelWired ? '一采 / 二采各自配置' : '二采跟随一采' }}
          </span>
        </header>
        <div class="mod-body">
          <div class="model-matrix">
            <div class="mm-row mm-head">
              <span class="mm-label"></span>
              <span v-for="r in modelRows" :key="r.port" class="mm-col">
                {{ r.label }}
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
                :disabled="!r.canUnet"
                :placeholder="r.canUnet ? '选模型文件' : '这一路没有 loader 节点'"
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
                :value="r.lora || (r.loraExplicitEmpty ? NO_LORA_VALUE : null)"
                :options="loraOptions(r)"
                :disabled="!r.canLora"
                :placeholder="r.canLora ? '选 LoRA（不选 = 服务默认）' : '这一路没接 LoRA'"
                @update:value="(v: string) => setLoraKnob(r.port, v)"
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
                :disabled="!r.canAccel"
                :placeholder="r.canAccel ? '选加速类型' : '这一路没有 Star7 分块节点'"
                @update:value="(v: string) => setModelKnob(r.port, 'accel', v)"
              />
            </div>
          </div>

          <div class="fieldset te-row">
            <div class="fieldset-head">
              文本编码器
              <InfoTip
                size="sm"
                :width="380"
                text="整 job 级，一二采共用一段 prompt 编码。原生 = 服务自带的 Qwen3-VL；PK = Qwen3.5 donor + Plato's Key（需服务上有对应权重）。留空跟随服务 --te-backend。"
              />
            </div>
            <label class="param param-wide">
              <span>后端</span>
              <n-select
                size="small"
                :value="teBackendValue || ''"
                :options="teBackendOptions"
                @update:value="(v: string) => setTeBackend(v ?? '')"
              />
            </label>
          </div>
        </div>
      </section>

      <!-- ⑤ 通用节点 -->
      <section class="mod mod-shared">
        <header class="mod-head">
          <span class="mod-tag">5</span>
          <span class="mod-title">通用节点</span>
          <InfoTip size="sm" :width="430" text="三条模型支路以外的节点（CLIP / VAE、采样、输出、预览等）。点卡片改参数。" />
          <span class="mod-meta mono">{{ sharedNodes.length }} 个节点</span>
        </header>
        <div class="mod-body">
          <div v-if="!sharedNodes.length" class="mod-note">
            当前模板还没有 API 工作流基线。补齐后这里会列出通用节点的参数卡片。
          </div>
          <div v-else class="shared-grid">
            <div v-for="n in shownSharedNodes" :key="n.key" class="shared-card" @click="openSharedNode(n)">
              <div class="sc-title">{{ n.title }}</div>
              <div class="sc-type mono">{{ n.type }}</div>
              <div class="sc-foot">
                <span>{{ n.params.length }} 个参数</span>
                <span v-if="changedCount(n)" class="sc-changed">{{ changedCount(n) }} 项已改</span>
                <span v-else class="sc-edit">点击配置</span>
              </div>
            </div>
          </div>
          <button v-if="sharedRest" class="shared-more" @click="sharedShown += SHARED_PAGE">
            还有 {{ sharedRest }} 个节点 · 继续铺开
          </button>
        </div>
      </section>
    </div>

    <NodeDialog
      v-model:show="showNodeDialog"
      :node="dialogNode"
      :values="template?.values ?? {}"
      :service-base="serviceBase"
      @change="onNodeChange"
      @reset="onNodeReset"
    />
  </div>
</template>

<style scoped>
.urp {
  min-width: 0;
}
.urp-empty {
  margin: 8px 0;
  font-size: var(--fs-base);
  color: var(--muted);
}

/* 版面：左一采（跨两行）/ 右上二采 / 右下选卡，④⑤ 各占整行 */
.pipe-groups {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: start;
  gap: 12px 14px;
}
@media (max-width: 1080px) {
  .pipe-groups {
    grid-template-columns: minmax(0, 1fr);
  }
  .mod-tall,
  .mod-right2 {
    grid-row: auto;
    grid-column: auto;
  }
}
.mod-tall {
  grid-row: 1 / span 2;
  align-self: stretch;
}
.mod-right2 {
  grid-column: 2;
  grid-row: 2;
}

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
.mod-model {
  --mod: var(--m-amber);
  --mod-soft: var(--m-amber-soft);
  --mod-line: var(--m-amber-line);
  --mod-ink: var(--m-amber-ink);
  grid-column: 1 / -1;
}
.mod-shared {
  --mod: var(--muted);
  --mod-soft: var(--panel-2);
  --mod-line: var(--line);
  --mod-ink: var(--text);
  grid-column: 1 / -1;
}
.mod-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px 6px 12px;
  background: var(--mod-soft);
  border-bottom: 1px solid var(--mod-line);
  box-shadow: inset 3px 0 0 var(--mod);
}
.mod-tag {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  border-radius: 5px;
  background: var(--mod);
  color: #fff;
  font-size: var(--fs-sm);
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
  font-size: var(--fs-base);
  line-height: 17px;
  white-space: nowrap;
}
.mod-body {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 8px 10px 10px;
}
.mod-tall .mod-body {
  justify-content: space-between;
}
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
  font-size: var(--fs-sm);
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
.mod-note {
  margin: 0;
  padding-left: 8px;
  border-left: 2px solid var(--mod-line);
  font-size: 10.8px;
  line-height: 1.6;
  color: var(--muted);
}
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
  font-size: var(--fs-base);
  line-height: 1.25;
}
.param-wide {
  grid-column: 1 / -1;
}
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
  font-size: var(--fs-base);
  line-height: 20px;
}
.param-hint {
  grid-column: 1 / -1;
  padding: 3px 8px;
  border-radius: 6px;
  background: var(--mod-soft);
  font-size: var(--fs-base);
  line-height: 1.5;
  color: var(--muted);
}
.param-hint b {
  color: var(--mod-ink);
}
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
  font-size: var(--fs-base);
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
  margin-left: 4px;
}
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
  font-size: var(--fs-base);
  color: var(--muted);
}
.card-id {
  font-weight: 600;
  color: var(--mod-ink);
}
.card-name {
  margin-left: 4px;
  color: var(--muted);
  font-size: var(--fs-xs);
}
.card-stale,
.card-hint {
  display: block;
  margin-top: 6px;
  font-size: var(--fs-base);
  line-height: 1.5;
}
.card-stale {
  color: var(--err);
}
.card-hint {
  color: var(--muted);
}
.card-hint code {
  padding: 0 4px;
  border-radius: 4px;
  background: var(--mod-soft);
  border: 1px solid var(--mod-line);
  color: var(--mod-ink);
  user-select: all;
}
.card-unseen {
  margin-left: 3px;
  padding: 0 4px;
  border-radius: 4px;
  background: var(--err-soft);
  color: var(--err);
  font-size: var(--fs-xs);
}
.shared-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 8px;
}
.shared-more {
  align-self: flex-start;
  margin-top: 2px;
  padding: 2px 10px;
  border: 1px dashed var(--click-line);
  border-radius: 999px;
  background: var(--click-bg);
  color: var(--click-ink);
  font-size: var(--fs-sm);
  font-weight: 500;
  cursor: pointer;
}
.shared-more:hover {
  color: var(--accent-ink);
  border-color: var(--accent);
  background: var(--click-bg-hover);
}
.shared-card {
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  padding: 8px 10px;
  cursor: pointer;
  transition: border-color 0.12s, box-shadow 0.12s, background 0.12s;
}
.shared-card:hover {
  border-color: var(--accent-line);
  background: var(--click-bg);
  box-shadow: 0 1px 3px rgba(16, 24, 40, 0.08);
}
.sc-title {
  font-size: var(--fs-md);
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sc-type {
  font-size: var(--fs-sm);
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
  font-size: var(--fs-base);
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
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--mod-ink);
}
.mm-label {
  font-size: var(--fs-base);
  color: var(--muted);
}
.mm-live {
  padding: 0 5px;
  border-radius: 999px;
  background: var(--mod-soft);
  border: 1px solid var(--mod-line);
  color: var(--mod-ink);
  font-size: var(--fs-sm);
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
</style>
