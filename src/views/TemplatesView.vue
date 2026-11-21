<script setup lang="ts">
/**
 * 镜头模板（一级工作面）。
 *
 * 结构：**左筛 + 中卡 + 右台**三栏。
 *   左 —— 区（模板/验证中）+ 搜索 + 表达 + 人数，只负责「看哪些」；
 *   中 —— 卡片墙，筛选出的模板铺成网格，有 gif 就放 gif，点一张选中；
 *   右 —— 选中那一条的试拍台：看画面、定条件、三条通道、试次与判定，一屏到底。
 *          取证不再单独占一列，折在详情底部一条带子上。
 *
 * 为什么不再用「左列表 + 右详情」两栏：库里有 299 条，一列清单扫起来是目录，
 * 但用户要的是「看到成片长什么样」—— 卡片带 gif 才能一眼分出这条值不值得点。
 * 选中后右侧出试拍台，左侧筛选和中间卡墙都留着，切一条不用回退。
 *
 * 地址栏是唯一状态源：`?t=` 一条模板，`?r=` 一批（逗号分隔），`?m=cast` 打开主体抽屉。
 * KeepAlive 只按路由名缓存，换 query 不重建实例，白模引擎与播放头都留着。
 */
import { computed, onActivated, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NButton, NDrawer, NDrawerContent, NSelect } from 'naive-ui'
import TopTabs from '@/components/TopTabs.vue'
import TemplateBatchBoard from '@/components/tpl/TemplateBatchBoard.vue'
import TemplateCards from '@/components/tpl/TemplateCards.vue'
import TemplateCast from '@/components/tpl/TemplateCast.vue'
import TemplateDesk from '@/components/tpl/TemplateDesk.vue'
import TemplateFilter from '@/components/tpl/TemplateFilter.vue'
import RunConfigDialog from '@/components/run/RunConfigDialog.vue'
import { useShotTemplateStore } from '@/stores/shotTemplates'
import { useTemplateCastStore } from '@/stores/templateCast'
import { useRunStore } from '@/stores/run'
import { useWorkflowStore } from '@/stores/workflow'
import { useViewActive } from '@/composables/keepAliveView'
import { backendListTemplateAssets } from '@/core/backend'
import { resolveConfigBase } from '@/domain/comfyServer'
import type { ShotTemplate, TemplateCastKind, TemplateKind } from '@/domain/shotTemplate'

const route = useRoute()
const router = useRouter()
const store = useShotTemplateStore()
const cast = useTemplateCastStore()
const run = useRunStore()
const workflow = useWorkflowStore()
const activated = useViewActive()

/**
 * 补录：assets 里有白模录像、库里却没试次。
 *
 * 早期构建只上传录像、不写试次，卡片拿不到 `whiteClip`，有白模也只能显示
 * 占位。读一次文件清单交给 store 补——幂等，已经在试次里的不会再补。
 * 失败不打扰用户：卡面退回占位，下次进页面再试。
 */
async function adoptRecordings(): Promise<void> {
  try {
    store.adoptRecordedClips(await backendListTemplateAssets())
  } catch {
    /* 后端暂时连不上，等下次载入 */
  }
}

void store.load().then(adoptRecordings)
void cast.load()

/** 读库失败时的手动重试（后端刚起来、网络刚恢复都走这里） */
function reloadLibrary(): void {
  void store.load(true).then(adoptRecordings)
}

/* ── 运行：工作流 + 运行配置，整页唯一一份 ───────────────────────── *
 *
 * 以前试拍台、批次看板各挂一套下拉，同一页里两份状态还可能不一致。
 * 现在提到页面顶部一条运行栏，两边都只读它 —— 换一套配置，所有视图同步。
 */
const runWfId = ref<string | null>(null)
const runCfgId = ref<string | null>(null)
const showRunConfig = ref(false)

const wfOptions = computed(() =>
  workflow.templates.filter((w) => !!w.api).map((w) => ({ label: w.name, value: w.id }))
)
const cfgOptions = computed(() => run.configs.map((c) => ({ label: c.name, value: c.id })))
const runWf = computed(() => workflow.templates.find((w) => w.id === runWfId.value) ?? null)
const runCfg = computed(() => run.configs.find((c) => c.id === runCfgId.value) ?? null)

/*
 * 两个 store 常常在进这一页之前就读完了（全局浮窗登录后开始读），
 * 所以只判一次 setup 会漏，要 watch length 再兜一次；只在「还没选」时兜底。
 */
function pickRunWf(): void {
  if (!runWfId.value) runWfId.value = workflow.templates.find((w) => !!w.api)?.id ?? null
}
function pickRunCfg(): void {
  if (!runCfgId.value) runCfgId.value = run.active?.id ?? run.configs[0]?.id ?? null
}
pickRunWf()
pickRunCfg()
watch(() => workflow.templates.length, pickRunWf)
watch(() => run.configs.length, pickRunCfg)

onMounted(() => {
  void workflow.load().catch(() => undefined)
  void run.load().catch(() => undefined)
})

/*
 * 目标机通不通 —— 进页就说清楚，而不是等提交失败才知道。
 *
 * 「没连上」以前是隐形的：页面照常显示，点提交才弹一句 502。现在运行栏右侧
 * 有一盏灯，进页探一次（一台机器就两条请求，探活的并发已经去重、失败会熔断
 * 10 秒，不会拖累别的接口）。灯坏了不影响改参数、看模板 —— 只是"现在打不了"。
 */
const runBase = computed(() => resolveConfigBase(runCfg.value, run.servers))
const runLive = computed(() => (runBase.value ? run.liveOf(runBase.value) : null))
const probingRun = ref(false)

async function probeRun(): Promise<void> {
  const url = runBase.value
  if (!url || probingRun.value) return
  probingRun.value = true
  try {
    await run.probeServer(url)
  } finally {
    probingRun.value = false
  }
}

/*
 * 换一台运行配置就重新探一次：以前只探开机后的第一台，切到另一台机器时
 * 灯还挂着上一台的结论 —— 明明连不上，灯却是绿的。`probeServer` 自己
 * 有并发去重与失败熔断，连点也不会打爆。
 */
watch(runBase, () => void probeRun(), { immediate: true })

/* ── 地址栏 ───────────────────────────────────────────────────────── */

const openId = ref(String(route.query.t ?? ''))
const seedIds = ref<string[]>(String(route.query.r ?? '').split(',').filter(Boolean))
const castOpen = ref(String(route.query.m ?? '') === 'cast')

/**
 * 地址栏写入只走这一处。
 *
 * 分别挂 watch、各自 `{...route.query}` 再 replace，同一 tick 改两个值时会互相覆盖：
 * 后执行的那个拿着还没更新的 query，字段就丢了（比如"打开这一条 + 退出批量"）。
 */
function writeQuery(): void {
  if (!activated.value) return
  const next: Record<string, string> = {}
  if (openId.value) next.t = openId.value
  if (seedIds.value.length) next.r = seedIds.value.join(',')
  if (castOpen.value) next.m = 'cast'
  void router.replace({ query: next })
}

watch([openId, seedIds, castOpen], writeQuery)

/** 地址栏也是入口：粘贴一条带参数的链接、浏览器后退，界面都要跟着变 */
watch(
  () => `${String(route.query.t ?? '')}|${String(route.query.r ?? '')}|${String(route.query.m ?? '')}`,
  () => {
    if (!activated.value) return
    openId.value = String(route.query.t ?? '')
    seedIds.value = String(route.query.r ?? '').split(',').filter(Boolean)
    castOpen.value = String(route.query.m ?? '') === 'cast'
  }
)

onActivated(() => {
  void store.load().then(adoptRecordings)
  void cast.load()
  openId.value = String(route.query.t ?? '')
  seedIds.value = String(route.query.r ?? '').split(',').filter(Boolean)
  castOpen.value = String(route.query.m ?? '') === 'cast'
})

/* ── 三栏的状态 ───────────────────────────────────────────────────── */

/** 批量模式优先：`?r=` 有值就是"这一批"，右栏换成批次看板 */
const batchMode = computed(() => seedIds.value.length > 0)
const selected = computed(() => (openId.value ? store.get(openId.value) : null))

/** 左栏筛选出的清单，喂给中间卡墙 */
const shown = ref<ShotTemplate[]>([])
function onShown(list: ShotTemplate[]): void {
  shown.value = list
}

/** 卡片多选：勾了哪些进批量。和「打开单条」(openId) 互不影响 ——
    可以勾着几条、同时点开其中一条看试拍台；点「开始批量」才把它们变成一批 */
const selectedIds = ref<string[]>([])

function toggleSelect(id: string): void {
  const i = selectedIds.value.indexOf(id)
  if (i >= 0) selectedIds.value.splice(i, 1)
  else selectedIds.value.push(id)
}

function clearSelection(): void {
  selectedIds.value = []
}

function open(id: string): void {
  // 打开单条 = 离开这一批：两件事不能同时成立
  seedIds.value = []
  openId.value = id
}

function startBatch(ids: string[]): void {
  openId.value = ''
  seedIds.value = ids
  // 进了批次看板，卡片上的勾选归位（看板自己管这一批）
  selectedIds.value = []
}

function backToLibrary(): void {
  seedIds.value = []
  openId.value = ''
}

function createTemplate(kind: TemplateKind, castKind: TemplateCastKind): void {
  const tpl = store.create(kind, castKind)
  open(tpl.id)
}
</script>

<template>
  <div class="tpl">
    <header class="tpl-head">
      <TopTabs />
      <span class="tpl-note">
        <template v-if="!store.loaded">
          {{ store.loading ? '模板库载入中…' : `模板库没载入：${store.error || '未知原因'}` }}
        </template>
        <template v-else>白模 {{ store.counts.white }} · 提示词 {{ store.counts.prompt }} · 试次 {{ store.counts.trials }}</template>
      </span>
      <n-button v-if="!store.loaded && !store.loading" size="tiny" @click="reloadLibrary">重试</n-button>
      <span v-else-if="store.error" class="tpl-note err" :title="store.error">后台存储异常</span>
    </header>

    <!-- 运行：工作流 + 运行配置 + 参数，独立一条横栏放在三栏之上，整页共用 -->
    <div class="tpl-run">
      <span class="tpl-run-label">运行</span>
      <n-select
        v-model:value="runWfId"
        size="small"
        class="tpl-run-sel"
        :options="wfOptions"
        placeholder="工作流"
        :consistent-menu-width="false"
      />
      <n-select
        v-model:value="runCfgId"
        size="small"
        class="tpl-run-sel wide"
        :options="cfgOptions"
        placeholder="运行配置"
        :consistent-menu-width="false"
      />
      <n-button size="small" :disabled="!runCfg" @click="showRunConfig = true">参数</n-button>
      <span v-if="runCfg" class="tpl-run-to">
        提交到 <span class="mono">{{ runCfg.baseUrl }}</span>
      </span>
      <!--
        目标机状态灯：常显，三种结论（没探过 / 在线 / 连不上）都能点。
        以前「没探过」整颗灯不渲染，用户看不出是没探还是坏了；现在
        没探过就明说「未探测 · 点一下」，连不上也能原地重试。
      -->
      <button
        v-if="runBase"
        class="tpl-run-live"
        :class="!runLive?.at ? '' : runLive.ok ? 'ok' : 'bad'"
        :title="
          !runLive?.at
            ? '还没探过这台机器，点一下探活'
            : runLive.ok
              ? '点一下重新探活'
              : `${runLive.detail || '没有响应'}（点一下重试）`
        "
        :disabled="probingRun"
        @click="probeRun"
      >
        <span class="dot" />
        {{
          probingRun
            ? '探测中…'
            : !runLive?.at
              ? '未探测 · 点一下'
              : runLive.ok
                ? `在线 · 队列 ${runLive.queuePending}`
                : '连不上 · 重试'
        }}
      </button>
    </div>

    <div class="tpl-body">
      <TemplateFilter :items="store.items" @shown="onShown" @create="createTemplate" />

      <TemplateCards
        :items="shown"
        :active-id="openId"
        :selected-ids="selectedIds"
        :selectable="!batchMode"
        @open="open"
        @toggle-select="toggleSelect"
        @start-batch="() => startBatch(selectedIds)"
        @clear-selection="clearSelection"
      />

      <TemplateBatchBoard
        v-if="batchMode"
        class="tpl-right"
        :ids="seedIds"
        :wf-id="runWfId"
        :cfg-id="runCfgId"
        @back="backToLibrary"
        @open="open"
      />

      <TemplateDesk
        v-else-if="selected"
        class="tpl-right"
        :key="selected.id"
        :template="selected"
        :wf-id="runWfId"
        :cfg-id="runCfgId"
        @open="open"
        @manage-cast="castOpen = true"
      />

      <div v-else class="tpl-right blank">
        <!-- 地址栏带着 ?t= 却找不到：多半是这条已经删了，或换了数据目录。别只给一片空白 -->
        <template v-if="store.loaded && openId">
          <div class="blank-title">这条模板不在了</div>
          <p class="blank-body">
            地址里的 id（<span class="mono">{{ openId }}</span>）在库里找不到 —— 可能已被删除，
            或者现在连的是另一份数据目录。
          </p>
          <n-button size="small" @click="backToLibrary">回到库首页</n-button>
        </template>
        <template v-else>
        <div class="blank-title">选一张卡片，右侧进试拍台</div>
        <p class="blank-body">
          两类模板走同一副骨架：画面 → 节奏 → 提示词正文；取证（条件、三条通道、试次）折在底部一条带子上。
          区别只在「画面」这一栏怎么表达 —— 白模摆出来，提示词写出来。
        </p>
        <p class="blank-body">
          卡片上的动图是这条模板最近一次收进剧本台的片子（前 2.5 秒循环），点开看全片；
          白模模板录过整镜预演的，卡上直接播那段录像。
        </p>
        <div class="blank-legend">
          <span class="lg"><b>模</b>白模模板 · 摆出来：站位、动作、机位可拖可看</span>
          <span class="lg"><b>词</b>提示词模板 · 写出来：一句话交给模型</span>
          <span class="lg"><b>验收</b>勾满才算验过，收录由人决定</span>
        </div>
        </template>
      </div>
    </div>

    <!-- 运行配置弹窗：选一套 / 改参数 / 保存，和交付页同一份组件 -->
    <RunConfigDialog
      v-model:show="showRunConfig"
      :default-id="runCfgId"
      :template-id="runWfId"
    />

    <!-- 主体：测试班子是跨模板的条件，不该占一个一级 tab -->
    <n-drawer v-model:show="castOpen" :width="'min(1180px, 94vw)'" placement="right">
      <n-drawer-content :native-scrollbar="false" body-content-style="padding:0 14px 14px">
        <TemplateCast />
      </n-drawer-content>
    </n-drawer>
  </div>
</template>

<style scoped>
.tpl {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding: 0 14px 12px;
  box-sizing: border-box;
}
.tpl-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 10px;
  height: 40px;
  border-bottom: 1px solid var(--line);
}
.tpl-note {
  margin-left: auto;
  font-size: var(--fs-sm);
  font-weight: 500;
  color: var(--label);
  white-space: nowrap;
}
/* 后台存储异常（写不进去）：只提示、不挡编辑，下一次改动会自动重试 */
.tpl-note.err {
  color: var(--warn-ink);
}
/* 运行横栏：三栏之上单独一条，工作流 / 运行配置 / 参数 / 提交目标 */
.tpl-run {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  margin-top: 8px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--panel);
}
.tpl-run-label {
  flex: 0 0 auto;
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--label);
}
.tpl-run-sel {
  width: 190px;
}
.tpl-run-sel.wide {
  width: 280px;
}
.tpl-run-to {
  margin-left: auto;
  font-size: var(--fs-xs);
  color: var(--muted-2);
  white-space: nowrap;
}
/* 状态灯：在线绿、连不上暖红；整块可点 = 重探一次 */
.tpl-run-live {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid var(--click-line);
  background: var(--panel-2);
  color: var(--click-ink);
  font-size: var(--fs-xs);
  font-weight: 600;
  line-height: 18px;
  cursor: pointer;
  white-space: nowrap;
}
.tpl-run-live:hover {
  border-color: var(--accent);
  background: var(--click-bg);
}
.tpl-run-live.ok {
  background: var(--ok-soft);
  border-color: var(--ok-line);
  color: var(--ok-ink);
}
.tpl-run-live.bad {
  background: var(--warn-soft);
  border-color: var(--warn-line, var(--line));
  color: var(--warn-ink);
}
.tpl-run-live .dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
  flex: 0 0 auto;
}
.tpl-body {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  /* 详情里那列取证已折进正文底部，右边不再需要 372px 的固定列 */
  grid-template-columns: 208px minmax(360px, 1.15fr) minmax(0, 1fr);
  gap: 14px;
  padding-top: 10px;
}
.tpl-right {
  min-width: 0;
  min-height: 0;
}
.blank {
  padding: 12px 4px 0 8px;
  max-width: 620px;
}
.blank-title {
  font-size: var(--fs-xl);
  font-weight: 600;
  color: var(--text);
  margin-bottom: 8px;
}
.blank-body {
  margin: 0 0 8px;
  font-size: var(--fs-base);
  line-height: 1.8;
  color: var(--text-2);
}
.blank-legend {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
  font-size: var(--fs-sm);
  color: var(--text-2);
}
.blank-legend b {
  display: inline-block;
  min-width: 34px;
  font-weight: 600;
  color: var(--text);
}
@media (max-width: 1280px) {
  .tpl-body {
    grid-template-columns: 190px minmax(320px, 1.1fr) minmax(0, 1fr);
  }
}
</style>
