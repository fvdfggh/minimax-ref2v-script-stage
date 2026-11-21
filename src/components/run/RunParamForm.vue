<script setup lang="ts">
/**
 * 运行参数表单 —— 一套 `RunConfig` 上「这一跑怎么发」的那些旋钮。
 *
 * 为什么要有这个组件：这些字段只有一份定义，但有两个地方要改它们 ——
 * 运行台的配置页（宽，两列）和模板试拍台 / 批次看板（窄，一行一个）。
 * 以前只有运行台能改，模板页只能「选一套已经配好的」，试拍时想降步数、
 * 换种子、只挂一张卡就得切回运行台，改完再切回来，还看不见改了什么。
 *
 * ★ 它**只管字段**，不管「哪一套配置」（由父传 `config`）、不管配置的
 *   列表/新建/删除/重命名（那是运行台配置页的事）。写回统一走
 *   `run.patch(config.id, …)` —— 两处改的必须是同一份数据：模板里把步数
 *   从 25 改成 12，运行台那套配置同步变成 12，反过来也一样，不存在第二份。
 */
import { computed, onMounted, ref } from 'vue'
import { NButton, NInput, NInputNumber, NSelect, NSwitch } from 'naive-ui'
import { useRunStore } from '@/stores/run'
import { runGpus, type RunGpuSnapshot } from '@/core/backend'
import { resolveConfigBase } from '@/domain/comfyServer'
import {
  CARD_OFF,
  RUN_MODEL_CHOICES,
  SAMPLERS,
  SCHEDULERS,
  SECOND_SAMPLER_FOLLOW,
  SECOND_SEED_FIXED,
  SECOND_STAGE_OPTIONS,
  directorNodeId,
  formatCardList,
  parseCardList,
  secondStageOf,
  type RunConfig,
  type SecondStage
} from '@/domain/run'
import type { ApiWorkflow } from '@/domain/workflow'
import InfoTip from '@/components/common/InfoTip.vue'

const props = defineProps<{
  /** 要编辑的那一套配置；null 时只给一句空态，不假装有参数 */
  config: RunConfig | null
  /** 这次要跑的工作流 API：任务类型的候选、有没有放大节点都从它推 */
  api?: ApiWorkflow | null
  /** 窄栏（模板右栏 / 浮层）：字段单列、标签压在控件上方 */
  compact?: boolean
  /** 只显示哪几组，顺序即渲染顺序 */
  sections?: Array<'sample' | 'canvas' | 'second' | 'cards'>
}>()

const run = useRunStore()

/** 一个字段的描述。做成数据而不是 40 个 <label>，加参数时只改这里 */
interface Field {
  k: keyof RunConfig
  label: string
  kind: 'number' | 'select' | 'switch' | 'text'
  min?: number
  max?: number
  step?: number
  /** 输入被清空时回到哪个值（每个字段的含义不同，不能统一成 0） */
  def?: number
  options?: Array<{ label: string; value: string }>
  filterable?: boolean
  placeholder?: string
  /** 独占一整行（多行文本 / 长提示） */
  wide?: boolean
  disabled?: boolean
}

interface Group {
  key: 'sample' | 'canvas' | 'second' | 'cards'
  title: string
  tail?: string
  fields: Field[]
  hint?: string
  /** 折叠头右侧那句话（折叠着也能看出关键状态） */
  summary?: string
  foldable?: boolean
}

const cfg = computed(() => props.config)

/** 任务类型：优先用工作流里的真实枚举，没有就用当前值单选 */
const taskTypeOptions = computed(() => {
  const api = props.api ?? null
  const id = directorNodeId(api)
  const raw = id ? api?.[id]?.inputs?.task_type : undefined
  if (Array.isArray(raw) && raw.length) {
    return raw.map((v) => ({ label: String(v), value: String(v) }))
  }
  const cur = cfg.value?.taskType ?? ''
  return cur ? [{ label: cur, value: cur }] : []
})

const hasUpscale = computed(() =>
  Object.values(props.api ?? {}).some((n) => n?.class_type === 'MiniMaxH3LatentUpscaleModelOpt')
)

const groups = computed<Group[]>(() => {
  const c = cfg.value
  if (!c) return []
  const all: Group[] = [
    {
      key: 'sample',
      title: '采样（一采）',
      tail: 'Director 节点',
      fields: [
        { kind: 'select', k: 'taskType', label: '任务类型', options: taskTypeOptions.value },
        { kind: 'number', k: 'cfg', label: 'CFG', min: 0, max: 30, step: 0.05, def: 1 },
        { kind: 'number', k: 'steps', label: '步数', min: 1, max: 200, step: 1, def: 25 },
        {
          kind: 'select',
          k: 'sampler',
          label: '采样器',
          filterable: true,
          options: SAMPLERS.map((s) => ({ label: s, value: s }))
        },
        {
          kind: 'select',
          k: 'scheduler',
          label: '调度器',
          filterable: true,
          options: SCHEDULERS.map((s) => ({ label: s, value: s }))
        },
        { kind: 'number', k: 'seed', label: '种子', min: 0, step: 1, def: 0, disabled: c.randomSeed },
        { kind: 'switch', k: 'randomSeed', label: '每次随机种子' },
        { kind: 'number', k: 'shiftVideo', label: 'shift (video)', min: 0.01, max: 100, step: 0.5, def: 12 },
        { kind: 'number', k: 'shiftAudio', label: 'shift (audio)', min: 0.01, max: 100, step: 0.5, def: 3 },
        { kind: 'switch', k: 'useSigmas', label: '用 sigmas' },
        {
          kind: 'select',
          k: 'runModel',
          label: '模型口',
          options: RUN_MODEL_CHOICES.map((s) => ({ label: s, value: s }))
        }
      ]
    },
    {
      key: 'canvas',
      title: '画布与时长',
      fields: [
        { kind: 'number', k: 'width', label: '宽', min: 32, max: 8192, step: 32, def: 864 },
        { kind: 'number', k: 'height', label: '高', min: 32, max: 8192, step: 32, def: 480 },
        { kind: 'number', k: 'refMaxSize', label: '参考图上限', min: 32, max: 8192, step: 32, def: 1024 },
        { kind: 'number', k: 'frameRate', label: '帧率', min: 1, max: 240, step: 1, def: 24 },
        { kind: 'number', k: 'totalFrames', label: '总帧数', min: 0, step: 1, def: 0 }
      ],
      hint: '宽高必须是 32 的倍数（r2v 后端强校验）；总帧数填 0 = 跟随时间线的实际帧数。'
    },
    {
      key: 'second',
      title: '二级采样',
      tail: '高级',
      foldable: true,
      summary: hasUpscale.value ? '图中已接放大节点' : '图中没有放大节点',
      fields: [
        {
          kind: 'select',
          k: 'secondStage',
          label: '跑到哪一档',
          options: SECOND_STAGE_OPTIONS.map((o) => ({ label: o.label, value: o.value }))
        },
        {
          kind: 'select',
          k: 'secondRunModel',
          label: '二采模型口',
          options: RUN_MODEL_CHOICES.map((s) => ({ label: s, value: s }))
        },
        { kind: 'number', k: 'secondSeed', label: '二采种子', min: 0, step: 1, def: SECOND_SEED_FIXED },
        {
          kind: 'select',
          k: 'secondSampler',
          label: '二采采样器',
          options: [
            { label: SECOND_SAMPLER_FOLLOW, value: '' },
            ...SAMPLERS.map((s) => ({ label: s, value: s }))
          ]
        },
        {
          kind: 'text',
          k: 'secondSigmas',
          label: '二采 sigmas',
          wide: true,
          placeholder: '留空 = 用图上接线；例：0.85, 0.5'
        }
      ],
      hint: '三档 = 节点上三条不同的路径：仅一采不碰二采；一采+二采串在同一次里；仅二采放大磁盘上已有的一采 latent。'
    },
    {
      key: 'cards',
      title: '多卡流水线',
      tail: 'pipeline_cards',
      fields: []
    }
  ]
  const want = props.sections
  return want?.length ? all.filter((g) => want.includes(g.key)) : all
})

/* ── 折叠：窄栏里默认收起二采，宽栏里默认展开（原面板的取舍） ── */

const closed = ref<Record<string, boolean>>({ second: !!props.compact })

function toggle(key: string): void {
  closed.value[key] = !closed.value[key]
}

/* ── 读写 ───────────────────────────────────────────────────────── */

function set(key: keyof RunConfig, value: unknown): void {
  const c = cfg.value
  if (!c) return
  run.patch(c.id, { [key]: value } as Partial<RunConfig>)
}

/**
 * 二采是合成三态：档位变化要把两个老布尔一起写一致。
 * 老配置里可能只有 `secondEnabled` / `secondOnly`，只改一个会互相打架。
 */
function patchStage(stage: SecondStage): void {
  set('secondStage', stage)
  set('secondEnabled', stage !== 'off')
  set('secondOnly', stage === 'pair')
}

function valueOf(f: Field): unknown {
  const c = cfg.value
  if (!c) return ''
  // `secondStage` 在 store 里可能还没写，靠两个老布尔推 —— 不能直接读字段
  if (f.k === 'secondStage') return secondStageOf(c)
  return c[f.k]
}

function onNumber(f: Field, v: number | null): void {
  set(f.k, v ?? f.def ?? 0)
}

function onSelect(f: Field, v: string | null): void {
  if (f.k === 'secondStage') {
    patchStage((v ?? 'off') as SecondStage)
    return
  }
  const value = v ?? ''
  set(f.k, value)
}

/* ── 选卡 ───────────────────────────────────────────────────────── */

/**
 * 候选来自本机 nvidia-smi（物理卡）+ h3svc 的 /v1/health（它看得见几张）；
 * 读不到就只留手填 —— 选卡框本来就是 tag 输入，手敲也能落值。
 */
const gpuSnap = ref<RunGpuSnapshot | null>(null)
const gpuError = ref('')

const base = computed(() => resolveConfigBase(cfg.value, run.servers))
const machineGpus = computed(() => gpuSnap.value?.gpus ?? [])
const h3Visible = computed<number | null>(() => {
  const v = gpuSnap.value?.h3
  if (!v?.online || !v.visible) return null
  return v.visible
})

const cardValues = computed<string[]>(() => parseCardList(cfg.value?.cards ?? '').map(String))

const cardOptions = computed(() => {
  const rows = new Map<string, { label: string; value: string }>()
  for (const g of machineGpus.value) {
    const bits = [`卡 ${g.index}`, g.name || 'GPU']
    if (g.memoryTotal) bits.push(`${(g.memoryTotal / 1024).toFixed(0)}G`)
    rows.set(String(g.index), { label: bits.join(' · '), value: String(g.index) })
  }
  // 配置里选过、本机这会儿读不到的卡也要留在框里，否则一聚焦就被悄悄丢掉
  for (const n of cardValues.value) {
    if (!rows.has(n)) rows.set(n, { label: `卡 ${n}（本机未读到）`, value: n })
  }
  return [...rows.values()].sort((a, b) => Number(a.value) - Number(b.value))
})

function onCards(vals: string[] | null): void {
  set('cards', formatCardList(parseCardList(vals ?? [])))
}

onMounted(async () => {
  if (!base.value) return
  try {
    gpuSnap.value = await runGpus(base.value)
  } catch (err) {
    gpuError.value = err instanceof Error ? err.message : String(err)
  }
})
</script>

<template>
  <div class="pf" :class="{ compact }">
    <p v-if="!cfg" class="pf-empty">
      还没有运行配置 —— 参数没处落。先去运行台「配置」里新建一套（地址 + 显卡），模板这边就能调。
    </p>

    <template v-else>
      <section v-for="g in groups" :key="g.key" class="panel pf-sec" :class="{ fold: !!(g.foldable && closed[g.key]) }">
        <!-- 折叠头只在可折叠的组上用；其余组就是普通的小标题 -->
        <div v-if="g.foldable" class="panel-head pf-head foldable" @click="toggle(g.key)">
          <span class="pf-title">
            <span class="pf-caret" :class="{ open: !closed[g.key] }">▶</span>
            {{ g.title }}
            <span v-if="g.tail" class="pf-tag">{{ g.tail }}</span>
          </span>
          <span class="pf-tail">{{ g.summary }}</span>
        </div>
        <div v-else class="panel-head pf-head">
          <span class="pf-title">{{ g.title }}</span>
          <span v-if="g.tail" class="pf-tail">{{ g.tail }}</span>
        </div>

        <!-- 选卡：没有字段表，单独一块（芯片 + 可搜索选择器在运行台，这里只留能落的那个） -->
        <div v-if="g.key === 'cards' && !closed[g.key]" class="panel-body pf-body">
          <n-select
            :value="cardValues"
            :options="cardOptions"
            multiple
            filterable
            tag
            clearable
            size="small"
            placeholder="空 = 单卡；选几张就切几份，也可直接敲卡号"
            @update:value="onCards"
          />
          <div class="pf-card-foot">
            <span v-if="gpuError" class="pf-warn">显卡读取失败，只能手填卡号</span>
            <span v-else-if="h3Visible != null">
              h3svc 可见 {{ h3Visible }} 张 · 本机 {{ machineGpus.length }} 张
            </span>
            <span v-else-if="machineGpus.length">本机 {{ machineGpus.length }} 张（h3svc 未连上）</span>
            <span v-else>卡号可手填</span>
            <n-button size="tiny" quaternary @click="set('cards', CARD_OFF)">关闭多卡</n-button>
          </div>
        </div>

        <!-- 字段 -->
        <div v-else-if="g.fields.length && !closed[g.key]" class="panel-body pf-body">
          <label v-for="f in g.fields" :key="f.k" class="pf-f" :class="{ wide: f.wide, sw: f.kind === 'switch' }">
            <span class="pf-label">{{ f.label }}</span>

            <n-input-number
              v-if="f.kind === 'number'"
              :value="Number(valueOf(f) ?? f.def ?? 0)"
              size="small"
              :min="f.min"
              :max="f.max"
              :step="f.step"
              :disabled="f.disabled"
              @update:value="(v: number | null) => onNumber(f, v)"
            />

            <n-select
              v-else-if="f.kind === 'select'"
              :value="String(valueOf(f) ?? '')"
              :options="f.options"
              size="small"
              :filterable="f.filterable"
              :consistent-menu-width="false"
              @update:value="(v: string | null) => onSelect(f, v)"
            />

            <n-switch
              v-else-if="f.kind === 'switch'"
              :value="!!valueOf(f)"
              @update:value="(v: boolean) => set(f.k, v)"
            />

            <n-input
              v-else
              :value="String(valueOf(f) ?? '')"
              size="small"
              :placeholder="f.placeholder"
              @update:value="(v: string) => set(f.k, v)"
            />
          </label>

          <p v-if="g.hint" class="pf-hint">
            {{ g.hint }}
            <InfoTip
              v-if="g.key === 'second'"
              size="sm"
              :width="400"
              text="「仅一采」不碰二采；「一采+二采」一采只采样不解码、二采拿它的 latent 出片；「仅二采」跳过一采，直接对磁盘上已有的一采缓存 latent 放大重采样。二采的分辨率在交付页那一组里改。"
            />
          </p>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.pf {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.compact.pf {
  gap: 12px;
}
.pf-empty {
  margin: 0;
  font-size: var(--fs-base);
  line-height: 1.7;
  color: var(--muted);
}
.pf-sec {
  overflow: hidden;
}
.pf-head {
  font-size: var(--fs-base);
  font-weight: 600;
}
.pf-head.foldable {
  cursor: pointer;
  user-select: none;
}
.pf-head.foldable:hover .pf-title,
.pf-head.foldable:hover .pf-caret {
  color: var(--accent-ink);
}
.pf-title {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.pf-caret {
  font-size: var(--fs-xs);
  color: var(--muted-3);
  transition: transform 0.12s;
}
.pf-caret.open {
  transform: rotate(90deg);
}
.pf-tag {
  padding: 0 6px;
  border-radius: 999px;
  font-size: var(--fs-sm);
  line-height: 15px;
  font-weight: 400;
  color: var(--muted);
  background: var(--hover);
}
.pf-tail {
  font-size: var(--fs-sm);
  font-weight: 400;
  color: var(--muted-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pf-body {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 8px 12px;
  padding: 10px 12px;
}
/* 窄栏：一行一个，标签在上；控件撑满 —— 200px 的最小宽度在 372px 里会掉成一列半 */
.compact .pf-body {
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  padding: 8px 0 2px;
}
/*
 * 紧凑模式下不再画卡片：浮层本身已经有边框和阴影，里面再套四张白卡
 * 就是「盒子里的盒子」，既占高度又把一屏能看的字段数压到 6 个以内。
 * 这里只留分组标题 + 一条细线，读起来是一张表单。
 */
.compact .pf-sec {
  border: none;
  border-radius: 0;
  box-shadow: none;
  background: transparent;
}
.compact .panel-head {
  padding: 0 0 4px;
  background: transparent;
  border-bottom: 1px solid var(--line);
}
.compact .panel-head::before {
  display: none;
}
.compact .pf-head {
  font-size: var(--fs-base);
}
.pf-f {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.pf-f.wide {
  grid-column: 1 / -1;
}
/* 开关：一行放得下，不必要两行高度 */
.pf-f.sw {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  border: 1px solid var(--line);
  border-radius: 7px;
  padding: 4px 8px;
}
.pf-label {
  font-size: var(--fs-sm);
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.compact .pf-label {
  font-size: var(--fs-sm);
  color: var(--muted-3);
}
.pf-hint {
  grid-column: 1 / -1;
  margin: 0;
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: var(--muted-3);
}
.pf-card-foot {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-sm);
  color: var(--muted-3);
}
.pf-card-foot .n-button {
  margin-left: auto;
}
.pf-warn {
  color: var(--warn-ink);
}
</style>
