<script setup lang="ts">
/**
 * 统一运行参数 —— 和交付页「统一运行参数」同构的一份组件。
 *
 * 五段：① 一采参数 ② 二采参数 ③ 选卡 ④ 模型配置 ⑤ 通用节点。
 * 交付页、镜头模板顶部运行栏、批次看板共用它，改一处三处同步。
 *
 * 数据：1-3 读写 `RunConfig`（run.patch，同一个真相源）；
 *       4-5 读写传入的工作流模板（workflow.setParamOn）。
 *
 * 这里刻意不做「本地草稿」：参数是这一套配置的属性，改完立刻写回。
 */
import { computed, ref } from 'vue'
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
import { useWorkflowStore } from '@/stores/workflow'
import { useLocalStore } from '@/stores/local'
import { useSchemaStore } from '@/stores/schema'
import InfoTip from '@/components/common/InfoTip.vue'
import NodeDialog from '@/components/workflow/NodeDialog.vue'
import { resolveConfigBase } from '@/domain/comfyServer'
import {
  CARD_OFF,
  RUN_MODEL_CHOICES,
  SAMPLERS,
  SCHEDULERS,
  directorNodeId,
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
  secondTargetSize,
  sigmasStepCount,
  wiredSigmasText
} from '@/domain/secondPass'
import {
  STAR7_ATTENTION_BACKENDS,
  groupNodesByBranch,
  modelBranchesOf,
  parseApiWorkflow,
  type ModelBranch,
  type NodeSpec,
  type ParamValue,
  type WorkflowTemplate
} from '@/domain/workflow'
import { refineParamsWithSchema } from '@/domain/schema'

const props = defineProps<{
  config: RunConfig | null
  /** 4-5 模型配置 / 通用节点写进这份工作流模板；不给就只读展示 */
  template?: WorkflowTemplate | null
}>()

const run = useRunStore()
const workflow = useWorkflowStore()
const local = useLocalStore()
const schema = useSchemaStore()
const message = useMessage()

const cfg = computed(() => props.config)
const api = computed(() => props.template?.api ?? null)

const pipe = computed<PipelineParams>(() => pipelineParamsFromConfig(cfg.value))

/** 任何一处改动都落到运行配置（run.patch 内部防抖持久化） */
function setPipe(patch: Partial<PipelineParams>): void {
  const c = cfg.value
  if (!c) return
  const mapped = pipelineParamsPatch(patch)
  if (!Object.keys(mapped).length) return
  run.patch(c.id, mapped)
}

/* ------------------------------ 候选 ------------------------------ */

const runModelOptions = RUN_MODEL_CHOICES
const samplerOptions = SAMPLERS
const schedulerOptions = SCHEDULERS
const secondSamplerOptions = [
  { label: SECOND_SAMPLER_FOLLOW, value: '' },
  ...SAMPLERS.map((s) => ({ label: s, value: s }))
]

const taskTypeOptions = computed(() => {
  const a = api.value
  const id = directorNodeId(a)
  const raw = id ? a?.[id]?.inputs?.task_type : undefined
  if (Array.isArray(raw) && raw.length) return raw.map((v) => ({ label: String(v), value: String(v) }))
  const cur = pipe.value.taskType
  return cur ? [{ label: cur, value: cur }] : []
})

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

const secondSigmasWired = computed(() => wiredSigmasText(api.value, directorNodeId(api.value), 'second_sigmas'))

const secondSteps = computed(() => {
  const own = pipe.value.secondSigmas.trim()
  if (own) return sigmasStepCount(own)
  const wired = sigmasStepCount(secondSigmasWired.value)
  return wired > 0 ? wired : 3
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
const visibleCardCount = computed(() => run.visibleCards ?? 0)
const cardsUnknown = computed(() => (run.visibleCards ?? 0) <= 0)

/**
 * 卡号勾选框最多铺几只。
 *
 * 一台 8 卡机勾 8 个框，真用不到几十行；但配置里要是留着一串历史卡号
 * （或者手填写了个大数），这里会被撑成几千个复选框 —— 那不是参数面板该干的事。
 * 超出的部分由下面的输入框接管。
 */
const CARD_PICK_LIMIT = 64

const cardList = computed(() => {
  const visible = run.visibleCards ?? 0
  const picked = cardPicked.value
  // 不用 Math.max(...picked)：卡号一多（或数据脏）展开参数会直接爆栈
  const maxPicked = picked.reduce((m, v) => (v > m ? v : m), -1)
  const top = Math.max(visible, maxPicked + 1)
  return Array.from({ length: Math.min(top, CARD_PICK_LIMIT) }, (_, i) => i)
})

/** 勾选框没铺全时告诉用户一声，别让人以为「只能选到 64」 */
const cardListTruncated = computed(() => {
  const picked = cardPicked.value
  const maxPicked = picked.reduce((m, v) => (v > m ? v : m), -1)
  return Math.max(run.visibleCards ?? 0, maxPicked + 1) > CARD_PICK_LIMIT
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
function onCardsText(v: string): void {
  setPipe({ cards: v })
}

/** 重新读一次 ComfyUI 的可见卡 */
const cardsReading = ref(false)
async function refreshCards(): Promise<void> {
  const url = resolveConfigBase(cfg.value, run.servers)
  if (!url) {
    message.warning('还没配 ComfyUI 地址')
    return
  }
  cardsReading.value = true
  try {
    const ok = await run.probe(url)
    if (!ok) message.warning(`没连上 ComfyUI：${run.onlineDetail || '无响应'}，可以手填卡号`)
    else if ((run.visibleCards ?? 0) > 0) message.success(`读到 ${run.visibleCards} 张可见卡`)
    else message.warning('连上了，但 system_stats 没报设备：手填卡号即可')
  } finally {
    cardsReading.value = false
  }
}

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

const modelRows = computed(() =>
  modelBranches.value.map((b) => ({
    ...b,
    unet: templateValue(b.loaderKey, 'unet_name'),
    lora: templateValue(b.loraKey, 'lora_name'),
    accel: templateValue(b.chunkKey, 'attention_backend'),
    present: !!b.loaderKey
  }))
)

function modelPortOf(choice: string): string {
  if (choice.includes('(model_b)')) return 'model_b'
  if (choice.includes('(model_c)')) return 'model_c'
  return 'model'
}
const activeModelPort = computed(() => modelPortOf(cfg.value?.runModel ?? ''))

const unetCandidates = computed(() => local.candidatesFor('unet_name'))
const loraCandidates = computed(() => local.candidatesFor('lora_name'))
const accelCandidates = computed(() => {
  const fromSchema = schema.nodeOf('MiniMaxH3ActivationChunkStar7')
    ?.params.find((p) => p.key === 'attention_backend')?.options
  return fromSchema?.length ? fromSchema : STAR7_ATTENTION_BACKENDS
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

function setModelKnob(port: string, field: 'unet' | 'lora' | 'accel', value: string): void {
  const tpl = props.template
  const row = modelRows.value.find((r) => r.port === port)
  const key = field === 'unet' ? row?.loaderKey : field === 'lora' ? row?.loraKey : row?.chunkKey
  const param = field === 'unet' ? 'unet_name' : field === 'lora' ? 'lora_name' : 'attention_backend'
  if (!tpl || !key) return
  workflow.setParamOn(tpl.id, key, param, value)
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
  const tpl = props.template
  if (tpl) workflow.setParamOn(tpl.id, nodeKey, param, value)
}

function onNodeReset(nodeKey: string): void {
  const tpl = props.template
  const node = sharedNodes.value.find((n) => n.key === nodeKey)
  if (!tpl || !node) return
  for (const spec of node.params) workflow.setParamOn(tpl.id, nodeKey, spec.key, spec.default)
}
</script>

<template>
  <div class="urp">
    <p v-if="!cfg" class="urp-empty">还没有运行配置 —— 先在上面选一套或新建一套。</p>

    <div v-else class="pipe-groups">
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
                text="宽高由「密度 ÷ 比例」反解并按 32 取整；改比例保持密度不变。"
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
                <span>模型口</span>
                <n-select
                  size="small"
                  :value="pipe.secondRunModel"
                  :options="runModelOptions.map((s) => ({ label: s, value: s }))"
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
                  placeholder="留空 = 用图上现有接线；例：0.85, 0.5（1 步）"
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
          <InfoTip size="sm" :width="380" text="复制型：每张卡装一份完整模型。勾几张就走几张，按段轮流落卡。" />
          <span class="mod-meta mono">{{ cardPicked.length ? `${cardPicked.length} 张` : '单卡' }}</span>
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
                <span v-if="visibleCardCount > 0 && c >= visibleCardCount" class="card-unseen">不可见</span>
              </n-checkbox>
              <n-input
                v-if="!cardList.length"
                size="small"
                style="width: 140px"
                :value="pipe.cards"
                placeholder="0,1,2 或 关闭"
                @update:value="onCardsText"
              />
              <span v-if="!cardList.length" class="card-empty">
                {{ cardsReading ? '正在读可见卡…' : '没读到可见卡：点「重新读取」，或直接手填' }}
              </span>
              <span class="card-actions">
                <n-button size="tiny" quaternary :loading="cardsReading" @click="refreshCards">重新读取</n-button>
                <n-button size="tiny" quaternary :disabled="!cardPicked.length" @click="clearCards">全不选（单卡）</n-button>
              </span>
              <span v-if="cardListTruncated" class="card-empty">
                卡太多，勾选框只铺前 {{ CARD_PICK_LIMIT }} 只 —— 更大的卡号请在下面「当前」右侧手填
              </span>
            </div>
          </div>

          <div class="fieldset">
            <div class="pipe-grid">
              <label class="param">
                <span>当前</span>
                <span class="readout mono">{{ cardPicked.length ? '卡 ' + cardPicked.join(',') : '关闭（单卡原样）' }}</span>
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
            :width="460"
            text="三条支路按导演节点的 model / model_b / model_c 连线反查。改的值写进当前绑定的工作流模板。"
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
            当前模板还没有 API 工作流基线。补齐后这里会按三条模型口自动列出主模型 / 模型 B / 模型 C。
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
