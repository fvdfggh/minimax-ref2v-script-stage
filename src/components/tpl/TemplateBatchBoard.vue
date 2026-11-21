<script setup lang="ts">
/**
 * 批次看板 —— 一批模板跑出去之后，逐条看片、逐条判。
 *
 * 为什么要有这一屏：批量不是"点一下等结果"，是 N 条各自成片、各自记试次。
 * 判的时候人需要的是「这一批的 N 条并排」，而不是在库和试拍台之间来回跳 ——
 * 跳一次就丢一次上下文，二十条能判半小时。
 *
 * 三条硬约束在界面顶部写死：每条各自一包、只有一段、不引用上段不参考下段
 * （见 domain/templateRun#buildTemplatePack）。批量里任何一条挂掉都不牵连别的。
 *
 * 产物必须自己收（`templates/clips/`）：ComfyUI 那套缓存不归剧本台管，
 * 过几天再回来能收的已经 404 了。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { NButton, NSelect, useMessage } from 'naive-ui'
import {
  CAST_LABEL,
  CAST_ORDER,
  TEMPLATE_KINDS,
  defaultSlots,
  type ShotTemplate,
  type TemplateCastKind,
  type TemplateTrial
} from '@/domain/shotTemplate'
import { backendTemplateClipUrl, backendTemplateGifUrl } from '@/core/backend'
import { CAST_SEED } from '@/domain/templateCast'
import { useShotTemplateStore } from '@/stores/shotTemplates'
import { useTemplateCastStore } from '@/stores/templateCast'
import { useRunStore } from '@/stores/run'
import { useWorkflowStore } from '@/stores/workflow'
import { useTemplateBatch, type BatchStatus } from '@/composables/useTemplateBatch'
import { useTemplatePromptEn } from '@/composables/useTemplatePromptEn'

const props = defineProps<{
  ids: string[]
  /** 「谁来跑」由页面顶部运行栏统一提供；这里只读 */
  wfId?: string | null
  cfgId?: string | null
}>()
const emit = defineEmits<{
  /** 回库再加几条 */
  back: []
  /** 某一条要单独看：切到试拍台 */
  open: [id: string]
}>()

const templates = useShotTemplateStore()
const castStore = useTemplateCastStore()
const run = useRunStore()
const workflow = useWorkflowStore()
const message = useMessage()

const {
  rows,
  running,
  batchId,
  activeIndex,
  queued,
  failed,
  prepare,
  start,
  stop,
  restore,
  archiveBatch
} = useTemplateBatch()

/* ── 这一批跑什么 ─────────────────────────────────────────────────── */

/** 模板 id → 这一次用的人数档（只影响本次，不改库） */
const picked = ref<Record<string, TemplateCastKind>>({})

/**
 * 从库里补齐这一批。
 *
 * 库现在是异步读的：setup 那一刻大概率还没到，不能像以前那样在初始化
 * 表达式里就 `templates.get` —— 那样整批会变成空的。
 */
function seedPicked(): void {
  const next: Record<string, TemplateCastKind> = {}
  for (const id of props.ids) {
    const t = templates.get(id)
    const row = rows.value.find((r) => r.tplId === id)
    if (t) next[id] = row?.cast ?? t.cast
  }
  picked.value = next
}

watch(
  () => [templates.loaded, props.ids.join(',')] as const,
  () => {
    if (templates.loaded) seedPicked()
  },
  { immediate: true }
)

onMounted(async () => {
  await templates.load()
  seedPicked()
  // 上次这一批还在：把行与批次号捡回来，别当成「还没提交」
  if (await restore(props.ids)) seedPicked()
})

const list = computed(() =>
  Object.entries(picked.value)
    .map(([id, cast]) => {
      const tpl = templates.get(id)
      return tpl ? { tpl, cast } : null
    })
    .filter((x): x is { tpl: ShotTemplate; cast: TemplateCastKind } => !!x)
)

const totalSeconds = computed(() => list.value.reduce((sum, x) => sum + x.tpl.stage.durationSec, 0))

function setCast(id: string, cast: TemplateCastKind): void {
  picked.value = { ...picked.value, [id]: cast }
}

function drop(id: string): void {
  const next = { ...picked.value }
  delete next[id]
  picked.value = next
}

function rowOf(tplId: string, cast: TemplateCastKind) {
  return rows.value.find((r) => r.tplId === tplId && r.cast === cast)
}

const BATCH_LABEL: Record<BatchStatus, string> = {
  idle: '待提交',
  packing: '打包中',
  submitting: '提交中',
  queued: '已排队',
  fail: '失败'
}

/* ── 提交通道 ─────────────────────────────────────────────────────── */

/* 工作流 + 运行配置由页面顶部运行栏统一提供（这里只读，不再各挂一套） */
const wf = computed(() => workflow.templates.find((w) => w.id === props.wfId) ?? null)
const cfg = computed(() => run.configs.find((c) => c.id === props.cfgId) ?? null)

/* 直链打开这一屏（?r=）时，浮窗可能还没醒：自己读一次，不能让下拉空着等 */
onMounted(() => {
  void workflow.load().catch(() => undefined)
  void run.load().catch(() => undefined)
})

const blockers = computed(() => {
  const out: string[] = []
  if (!wf.value?.api) out.push('没有可用的工作流')
  if (!cfg.value) out.push('没有运行配置')
  if (!list.value.length) out.push('这一批是空的')
  return out
})

const canRun = computed(() => blockers.value.length === 0 && !running.value)

async function submit(): Promise<void> {
  const w = wf.value
  const c = cfg.value
  if (!w?.api || !c || !list.value.length) return
  if (
    list.value.length > 12 &&
    !window.confirm(`这批有 ${list.value.length} 条，会往 ComfyUI 队列排同样数量的任务。继续？`)
  )
    return
  prepare(list.value)
  await start({ wf: w, cfg: c })
  const ok = queued.value
  const bad = failed.value
  if (bad) message.warning(`已交 ${ok} 条，${bad} 条失败 —— 原因在行尾`, { duration: 10000 })
  else message.success(`${ok} 条已进队列，各写一条试次；跑完点「收本批产物」`, { duration: 8000 })
}

/* ── 收产物 ───────────────────────────────────────────────────────── */

const archiving = ref(false)
const clipNote = ref('')

async function collect(): Promise<void> {
  if (archiving.value) return
  archiving.value = true
  clipNote.value = ''
  try {
    const res = await archiveBatch()
    const bits: string[] = []
    if (res.saved) bits.push(`已收 ${res.saved} 条`)
    if (res.failed.length) bits.push(`${res.failed.length} 条还没出片`)
    clipNote.value = bits.join(' · ') || '这一批还没有可收的产物'
  } catch (e) {
    clipNote.value = `收不下来：${e instanceof Error ? e.message : String(e)}`
  } finally {
    archiving.value = false
  }
}

/* ── 逐条看片与判定 ───────────────────────────────────────────────── */

/** 这一条这次跑的试次（按批次号认，别拿到上一批的那条） */
function trialOf(tplId: string): TemplateTrial | null {
  const tpl = templates.get(tplId)
  if (!tpl) return null
  return tpl.trials.find((t) => t.batch === batchId.value) ?? null
}

const openId = ref('')
const broken = ref<Record<string, true>>({})

function clipUrl(trial: TemplateTrial): string {
  return trial.video ? backendTemplateClipUrl(trial.video) : ''
}

/** 缩略图：有留档就是会动的 gif，压不出来时退回首帧静图 */
function coverSrc(trial: TemplateTrial): string {
  if (!trial.video || broken.value[trial.id]) return trial.cover ?? ''
  return backendTemplateGifUrl(trial.video)
}

function togglePlay(trial: TemplateTrial): void {
  openId.value = openId.value === trial.id ? '' : trial.id
}

const VERDICTS: Array<{ label: string; value: TemplateTrial['verdict'] }> = [
  { label: '过', value: 'pass' },
  { label: '可用', value: 'usable' },
  { label: '挂', value: 'fail' }
]

function judge(tpl: ShotTemplate, trial: TemplateTrial, verdict: TemplateTrial['verdict']): void {
  // 判定不是内容编辑：不刷 updatedAt，卡片不会在库里跳位置
  templates.setTrialVerdict(tpl.id, trial.id, { verdict })
}

/** 本批判完多少：判过的不再算待办 */
const judged = computed(() => {
  let n = 0
  for (const { tpl } of list.value) {
    const trial = trialOf(tpl.id)
    if (trial && trial.verdict !== 'unknown') n += 1
  }
  return n
})

/*
 * 交的是英文终稿（中文只在界面上看）。这一批里还有几条没有可用英文：
 * 提交那一刻会先译，译不出来那一条就挂 —— 提前说清楚有几条要花这一次，
 * 而不是等它跑完才发现整批都在翻译上失败。
 */
const pe = useTemplatePromptEn()
const toTranslate = computed(() => list.value.filter(({ tpl }) => pe.stateOf(tpl) !== 'ok').length)

function refsOf(tpl: ShotTemplate, cast: TemplateCastKind): string {
  // 按**这一行**的人数档取站位：提示词模板换档后主体槽位跟着换，用库里那份会数错人
  const slots = tpl.kind === 'prompt' ? defaultSlots(cast) : tpl.stage.slots
  const ids = [...new Set(slots.filter((s) => s.role !== 'extra').map((s) => s.profileId))]
  const members = castStore.items.length ? castStore.items : CAST_SEED
  const hit = ids.filter((id) => members.find((m) => m.id === id)?.refs.length).length
  return `${hit}/${ids.length}`
}
</script>

<template>
  <div class="board">
    <header class="bd-head">
      <div class="bd-title">
        <b>{{ list.length }} 条</b>
        <span class="bd-meta">一条一包 · 只有一段 · 不引用上段 · 不参考下段 · 合计 {{ totalSeconds.toFixed(0) }}s</span>
      </div>
      <div class="bd-space" />
      <n-button size="small" :disabled="!list.length" @click="emit('back')">回库加选</n-button>
      <n-button v-if="running" size="small" quaternary @click="stop">停止（当前条交完为止）</n-button>
      <n-button v-else size="small" type="primary" :disabled="!canRun" :loading="running" @click="submit">
        提交 {{ list.length }} 条
      </n-button>
      <n-button size="small" :loading="archiving" :disabled="!rows.length" @click="collect">收本批产物</n-button>
    </header>

    <!-- 谁来跑已上提到页面顶部运行栏（工作流 + 运行配置 + 参数） -->

    <div class="bd-stat">
      <span v-if="!rows.length" class="bd-hint">还没提交。顶上有工作流和运行配置就能开跑。</span>
      <template v-else>
        <span class="bd-hint">批次 <span class="mono">{{ batchId }}</span></span>
        <span class="bd-num">已交 {{ queued }}/{{ rows.length }}</span>
        <span v-if="failed" class="bd-num err">失败 {{ failed }}</span>
        <span class="bd-num ok">已判 {{ judged }}/{{ list.length }}</span>
        <span class="bd-hint">{{ clipNote || '跑完点「收本批产物」：每条的片子都存进剧本台' }}</span>
      </template>
      <!--
        提交交的是英文终稿。这一批里还有几条没英文，提交前就得说清楚：
        提交那一刻会现译，译不出来那一条就挂 —— 别等跑完才发现整批卡在翻译上。
        放在 template 外面：提交前（rows 还是空的）正是最该看见它的时候。
      -->
      <span
        v-if="toTranslate"
        class="bd-num warn"
        title="这些条目还没有英文终稿：提交时会先译一次（译不出来那一条就挂，不会拿中文顶）"
      >
        待译英文 {{ toTranslate }}
      </span>
      <ul v-if="blockers.length" class="bd-blockers">
        <li v-for="b in blockers" :key="b">{{ b }}</li>
      </ul>
    </div>

    <div class="bd-list">
      <p v-if="!list.length" class="bd-empty">这一批是空的 —— 回库里勾几条再进来。</p>

      <article v-for="(row, i) in list" :key="row.tpl.id" class="brow" :class="{ live: activeIndex === i }">
        <span class="br-no">{{ i + 1 }}</span>
        <!-- 一批里可能混着两类：行首那一个字和左栏同一套标识，不用点进去猜 -->
        <span class="br-kind" :class="`k-${row.tpl.kind}`" :title="TEMPLATE_KINDS[row.tpl.kind].label">
          {{ TEMPLATE_KINDS[row.tpl.kind].mark }}
        </span>
        <button class="br-name" :title="`打开试拍台：${row.tpl.name}`" @click="emit('open', row.tpl.id)">
          {{ row.tpl.name }}
        </button>
        <n-select
          v-if="row.tpl.kind === 'prompt'"
          size="tiny"
          class="br-cast"
          :value="row.cast"
          :options="CAST_ORDER.map((c) => ({ label: CAST_LABEL[String(c)], value: c }))"
          :disabled="running || !!rows.length"
          :consistent-menu-width="false"
          @update:value="(v: TemplateCastKind) => setCast(row.tpl.id, v)"
        />
        <span v-else class="br-cast lock">{{ CAST_LABEL[String(row.cast)] }}</span>
        <span class="br-meta">{{ row.tpl.stage.durationSec.toFixed(1) }}s</span>
        <span class="br-meta" :class="{ warn: refsOf(row.tpl, row.cast).startsWith('0/') }">{{ refsOf(row.tpl, row.cast) }} 图</span>
        <span
          v-if="row.cast !== row.tpl.cast || pe.stateOf(row.tpl) !== 'ok'"
          class="br-en"
          title="交的是英文终稿：没译会在提交前现译一次；换了人数档的按这一档重译（不写回库里那条）"
        >
          {{ row.cast !== row.tpl.cast ? '按档现译' : '待译' }}
        </span>
        <span class="br-state" :class="rowOf(row.tpl.id, row.cast)?.status ?? 'idle'">
          {{ rowOf(row.tpl.id, row.cast) ? BATCH_LABEL[rowOf(row.tpl.id, row.cast)!.status] : '待提交' }}
        </span>

        <!-- 产物与判定：跑完之后每条都要能就地看、就地判 -->
        <template v-if="trialOf(row.tpl.id)">
          <template v-for="trial in [trialOf(row.tpl.id)!]" :key="trial.id">
            <button
              v-if="trial.video"
              class="br-clip"
              :class="{ 'is-open': openId === trial.id }"
              :title="broken[trial.id] ? '留档打不开，去试拍台重收' : openId === trial.id ? '收起' : '放大看这一条（前 2.5 秒循环）'"
              @click="togglePlay(trial)"
            >
              <img v-if="coverSrc(trial)" :src="coverSrc(trial)" alt="" @error="broken[trial.id] = true" />
              <span class="br-play">{{ openId === trial.id ? '×' : '▶' }}</span>
            </button>
            <button
              v-else-if="trial.clip"
              class="br-clip waiting"
              :disabled="archiving"
              title="还没收进剧本台：点右上「收本批产物」"
            >
              <span class="br-play">待收</span>
            </button>
            <span v-else class="br-clip bare">无</span>

            <span class="br-note" :title="trial.note">{{ trial.note }}</span>

            <div class="br-judge">
              <button
                v-for="v in VERDICTS"
                :key="v.value"
                class="judge"
                :class="{ on: trial.verdict === v.value, fail: v.value === 'fail' }"
                @click="judge(row.tpl, trial, v.value)"
              >
                {{ v.label }}
              </button>
            </div>
          </template>
        </template>
        <span v-else class="br-note dim">提交后这里出片，跑完先「收」，再判</span>

        <span v-if="rowOf(row.tpl.id, row.cast)?.error" class="br-err" :title="rowOf(row.tpl.id, row.cast)!.error">
          {{ rowOf(row.tpl.id, row.cast)!.error }}
        </span>
        <button v-if="!rows.length" class="br-drop" title="从这一批拿掉" @click="drop(row.tpl.id)">×</button>

        <!-- 放大：还是一张动图，不是播放器 —— 判定只要看前几秒怎么动 -->
        <div
          v-if="trialOf(row.tpl.id)?.video && openId === trialOf(row.tpl.id)!.id && !broken[trialOf(row.tpl.id)!.id]"
          class="br-loop"
        >
          <img
            :src="backendTemplateGifUrl(trialOf(row.tpl.id)!.video!)"
            alt=""
            @error="broken[trialOf(row.tpl.id)!.id] = true"
          />
          <div class="br-loop-foot">
            <span>前 2.5 秒循环 · 不是全片</span>
            <a :href="clipUrl(trialOf(row.tpl.id)!)" target="_blank" rel="noreferrer">原片 ↗</a>
          </div>
        </div>
      </article>
    </div>

    <!-- 运行配置弹窗已上提到模板页顶部运行栏（与交付页同一份） -->
  </div>
</template>

<style scoped>
.board {
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-height: 0;
  height: 100%;
  padding-left: 12px;
}
.bd-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}
.bd-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.bd-title b {
  font-size: var(--fs-xl);
  font-weight: 600;
  color: var(--text);
}
.bd-meta {
  font-size: var(--fs-xs);
  color: var(--muted-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bd-space {
  flex: 1 1 auto;
}
/* 「谁来跑」独立成一行：工作流 + 运行配置 + 参数，靠左排，不再被标题行的操作按钮挤到右侧 */
.bd-cfg {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
}
.bd-cfg-label {
  flex: 0 0 auto;
  font-size: var(--fs-sm);
  color: var(--muted-2);
}
.bd-sel {
  width: 150px;
}
/* 运行配置的名字带 baseUrl，给宽一点；工作流名一般短。220px 时「三卡 · 0+1+2 · http://127.0.0.1:8188」
   会被截在端口前面 —— 那正是最该看见的一段（提交到哪台机器）。 */
.bd-sel.wide {
  width: 300px;
}
/* 「参数」入口：和两个下拉等高，视觉上属于同一排控件 */
.bd-more {
  flex: 0 0 auto;
  height: 28px;
  padding: 0 8px;
  border-radius: 5px;
  border: 1px solid var(--click-line);
  background: var(--click-bg);
  font-size: var(--fs-base);
  font-weight: 500;
  color: var(--click-ink);
  cursor: pointer;
}
.bd-more:hover:not(:disabled) {
  color: var(--accent-ink);
  border-color: var(--accent-line);
  background: var(--accent-soft);
}
.bd-more:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.bd-stat {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: var(--fs-sm);
  color: var(--text-2);
  padding: 6px 9px;
  border-radius: 7px;
  background: var(--panel-2);
}
.bd-hint {
  color: var(--text-2);
}
.bd-num {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  color: var(--text);
}
.bd-num.ok {
  color: var(--ok-ink);
}
.bd-num.err {
  color: var(--err);
}
.bd-num.warn {
  color: var(--warn-ink);
}
.bd-blockers {
  margin: 0;
  padding-left: 14px;
  color: var(--warn-ink);
}
.mono {
  font-family: var(--mono);
}
.bd-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-right: 2px;
  padding-bottom: 10px;
}
.bd-empty {
  margin: 12px 2px;
  font-size: var(--fs-base);
  color: var(--muted-2);
}
/* 一条一行：名字、档位、时长、状态、产物、判定全在一行，判的时候不用上下找 */
.brow {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  padding: 5px 9px;
  min-height: 42px;
}
.brow.live {
  border-color: var(--accent-line);
  background: var(--accent-soft);
}
.br-no {
  width: 18px;
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--label);
  font-variant-numeric: tabular-nums;
  flex: 0 0 auto;
}
/* 与左栏、试拍台同一个类型标识：白模暖、提示词蓝 */
.br-kind {
  flex: 0 0 auto;
  width: 19px;
  height: 19px;
  line-height: 19px;
  text-align: center;
  border-radius: 5px;
  font-size: var(--fs-xs);
  font-weight: 600;
  background: var(--panel-3);
  color: var(--label);
}
.br-kind.k-white {
  background: var(--warn-soft);
  color: var(--warn-ink);
}
.br-kind.k-prompt {
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.br-name {
  border: none;
  background: transparent;
  padding: 0;
  font-size: var(--fs-lg);
  font-weight: 600;
  color: var(--text);
  cursor: pointer;
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 300px;
  flex: 0 1 auto;
}
.br-name:hover {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.br-cast {
  width: 86px;
  flex: 0 0 auto;
}
.br-cast.lock {
  font-size: var(--fs-sm);
  font-weight: 500;
  color: var(--label);
  width: auto;
}
.br-meta {
  font-size: var(--fs-xs);
  color: var(--label);
  font-variant-numeric: tabular-nums;
  flex: 0 0 auto;
}
.br-meta.warn {
  color: var(--warn-ink);
  font-weight: 600;
}
/* 「这一条还没英文终稿」：不是错误，是提醒提交时会多一步 */
.br-en {
  font-size: var(--fs-xs);
  font-weight: 600;
  line-height: 17px;
  padding: 0 6px;
  border-radius: 999px;
  border: 1px dashed var(--warn-ink);
  color: var(--warn-ink);
  flex: 0 0 auto;
}
.br-state {
  font-size: var(--fs-xs);
  font-weight: 600;
  padding: 0 7px;
  line-height: 19px;
  border-radius: 999px;
  background: var(--panel-3);
  color: var(--label);
  flex: 0 0 auto;
}
.br-state.queued {
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.br-state.fail {
  background: var(--warn-soft);
  color: var(--warn-ink);
}
.br-state.packing,
.br-state.submitting {
  background: var(--warn-soft);
  color: var(--warn-ink);
}
.br-err {
  font-size: var(--fs-xs);
  font-weight: 500;
  color: var(--err-ink);
  max-width: 200px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.br-drop {
  border: 1px solid transparent;
  background: transparent;
  color: var(--label);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
  padding: 0 4px;
  border-radius: 5px;
  flex: 0 0 auto;
}
.br-drop:hover {
  color: var(--err-ink);
  background: var(--err-soft);
  border-color: var(--err-line);
}
.br-clip {
  position: relative;
  flex: 0 0 auto;
  width: 64px;
  height: 36px;
  border-radius: 5px;
  border: 1px solid var(--line);
  background: var(--panel-2);
  overflow: hidden;
  padding: 0;
  cursor: pointer;
}
.br-clip img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.br-clip.waiting {
  border-style: dashed;
  border-color: var(--accent-line);
  background: var(--accent-soft);
  cursor: default;
}
.br-clip.bare {
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: var(--fs-xs);
  color: var(--muted-2);
  cursor: default;
}
.br-clip:hover {
  border-color: var(--accent-line);
}
/* 缩略图自己在动，所以播放键只在鼠标指过来时浮一下 —— 常驻会把动作盖住 */
.br-play {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: var(--fs-md);
  font-weight: 600;
  color: #fff;
  background: rgba(0, 0, 0, 0.32);
  opacity: 0;
  transition: opacity 0.12s;
}
.br-clip:hover .br-play,
.br-clip.is-open .br-play {
  opacity: 1;
}
/* 没有画面的那两种（待收 / 无）本来就没东西可看，一直显示 */
.br-clip.waiting .br-play,
.br-clip.bare .br-play {
  opacity: 1;
  background: transparent;
}
.br-clip.waiting .br-play {
  color: var(--accent-ink);
}
.br-note {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--fs-xs);
  color: var(--muted-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.br-note.dim {
  color: var(--muted-2);
}
.br-judge {
  flex: 0 0 auto;
  display: flex;
  gap: 3px;
}
.judge {
  border: 1px solid var(--line);
  background: var(--panel);
  color: var(--label);
  font-size: var(--fs-sm);
  font-weight: 500;
  padding: 1px 9px;
  line-height: 20px;
  border-radius: 999px;
  cursor: pointer;
}
.judge:hover {
  border-color: var(--click-line);
  background: var(--click-bg);
  color: var(--click-ink);
}
.judge.on {
  background: var(--ok-soft);
  border-color: var(--ok-line);
  color: var(--ok-ink);
  font-weight: 600;
}
.judge.on.fail {
  background: var(--warn-soft);
  border-color: var(--warn-line);
  color: var(--warn-ink);
}
/* 放大后的动图：铺在这一行下面，不截断、不加控制条 */
.br-loop {
  width: calc(100% - 26px);
  margin-left: 26px;
  margin-top: 3px;
  border: 1px solid var(--line);
  border-radius: 6px;
  overflow: hidden;
  background: #000;
}
.br-loop img {
  width: 100%;
  display: block;
}
.br-loop-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 3px 7px;
  font-size: var(--fs-xs);
  color: var(--muted-2);
  background: var(--panel-2);
}
.br-loop-foot a {
  color: var(--accent);
  font-weight: 600;
  text-decoration: none;
}
.br-loop-foot a:hover {
  color: var(--accent-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
}
</style>
