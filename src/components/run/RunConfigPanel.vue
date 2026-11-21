<script setup lang="ts">
/**
 * 运行配置页。
 *
 * 这里管的全是**导演节点**上的运行旋钮 —— 正是控制台刻意不显示的那部分
 * （一个导演节点就是一个工作台，塞进参数卡片只会变成一堆没上下文的滑杆）。
 * 换 seed、降步数、只用 1 张卡试跑、把缓存指到另一块盘，都在这里。
 *
 * 表单项多，但都是同一个 `patch(key, value)`：配置项是扁平的，逐个写方法不现实。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { NAlert, NButton, NInput, NModal, NSelect, useMessage } from 'naive-ui'
import { useRunStore } from '@/stores/run'
import { useWorkflowStore } from '@/stores/workflow'
import InfoTip from '@/components/common/InfoTip.vue'
import RunParamForm from '@/components/run/RunParamForm.vue'
import { runGpus, type RunGpuInfo, type RunGpuSnapshot } from '@/core/backend'
import {
  CARD_OFF,
  applyRunConfigToApi,
  defaultRunConfig,
  formatCardList,
  parseCardList,
  validateRunConfig,
  type RunConfig
} from '@/domain/run'
import { resolveConfigBase } from '@/domain/comfyServer'

const run = useRunStore()
const workflow = useWorkflowStore()
const message = useMessage()

const showRenaming = ref(false)
const renameTo = ref('')

/**
 * 采样 / 画布 / 二采三块拆去了 `RunParamForm`（模板试拍台也用它，改一处两边都变）。
 */
/** 左栏搜索 —— 十几条同名配置时唯一的定位手段 */
const cfgKeyword = ref('')

const filteredConfigs = computed(() => {
  const q = cfgKeyword.value.trim().toLowerCase()
  if (!q) return run.configs
  return run.configs.filter((c) => c.name.toLowerCase().includes(q))
})

/** 有几组重名 —— 历史数据里攒下来的，新建去重管不到它们 */
const dupGroups = computed(() => {
  const m = new Map<string, number>()
  for (const c of run.configs) m.set(c.name, (m.get(c.name) ?? 0) + 1)
  return [...m.values()].filter((n) => n > 1).length
})

function tidy() {
  const n = run.tidyNames()
  if (n) message.success(`已给 ${n} 个重名加序号`)
}

const cfg = computed(() => run.active)

/** 模板里导入的 API 基线：任务类型选项和自检都依赖它 */
const api = computed(() => workflow.active?.api ?? null)

/* 任务类型的候选与二采档位都在 `RunParamForm` 里算 */

function set(key: keyof RunConfig, value: unknown) {
  if (!cfg.value) return
  run.patch(cfg.value.id, { [key]: value } as Partial<RunConfig>)
}

/** 这条配置实际会打到哪台：清单优先，老配置按自己的 baseUrl */
const effectiveBase = computed(() => resolveConfigBase(cfg.value, run.servers))

/* ------------------------------ 探活 ------------------------------ */

// 「测试连接」按钮搬到了设置抽屉（SettingsDrawer）；这里只负责进页面时探一次，
// 顶栏那个状态灯读的就是这次的结果。

onMounted(() => {
  if (cfg.value) void run.probe(effectiveBase.value)
  void loadGpus()
})

watch(
  () => cfg.value?.id,
  () => {
    if (cfg.value) void run.probe(effectiveBase.value)
  }
)

watch(
  () => effectiveBase.value,
  () => {
    void loadGpus()
  }
)

/* ------------------------------ 配置 CRUD ------------------------------ */

function createConfig() {
  run.create('新运行配置', api.value)
  message.success('已创建')
}

function copyConfig() {
  if (!cfg.value) return
  run.duplicate(cfg.value.id)
  message.success('已复制')
}

function removeConfig() {
  if (!cfg.value) return
  run.remove(cfg.value.id)
  message.success('已删除')
}

function openRename() {
  renameTo.value = cfg.value?.name ?? ''
  showRenaming.value = true
}

function commitRename() {
  if (!cfg.value) return
  run.rename(cfg.value.id, renameTo.value.trim())
  showRenaming.value = false
}

/** 用工作流里的真实值覆盖配置（换过工作流后用它对齐） */
function syncFromWorkflow() {
  if (!cfg.value) return
  if (!api.value) {
    message.warning('当前模板还没有导入 API 工作流')
    return
  }
  run.syncFromApi(cfg.value.id, api.value)
  message.success('已按工作流里的当前值刷新')
}

function resetConfig() {
  if (!cfg.value) return
  const id = cfg.value.id
  const name = cfg.value.name
  run.patch(id, { ...defaultRunConfig(), id, name })
  message.success('已恢复默认')
}

/* ------------------------------ 自检 ------------------------------ */

const problems = computed(() => {
  if (!cfg.value || !api.value) return []
  /*
   * 原生链路自检：h3svc 没有 ComfyUI 的 API 工作流 / 导演节点 / 放大节点，
   * 拿那三样拦会每跑必拦。选卡 / 步数 / 画布这些真参数照样校验。
   */
  return validateRunConfig(cfg.value, {
    native: true,
    hasApi: false,
    hasDirector: false,
    hasUpscaleNode: false,
    visibleCards: h3Visible.value ?? undefined
  })
})

/** 试算：套一次看命中多少参数（换过工作流后这是唯一的提前预警） */
const dry = ref<{ applied: number; skipped: string[] } | null>(null)

function runDry() {
  if (!cfg.value || !api.value) {
    message.warning('先导入 API 工作流才能试算')
    return
  }
  const res = applyRunConfigToApi(api.value, cfg.value, {
    episodeName: '第 01 集 · 夜班',
    timelineFrames: 0
  })
  dry.value = { applied: res.applied, skipped: res.skipped }
}

/* ------------------------------ 显卡 ------------------------------ */

/**
 * 选卡的真相有三个来源，优先级从高到低：
 *   1. h3svc 的 /v1/health —— 服务此刻真看得见几张（`--cuda-device` 的副本数）
 *   2. 本机 nvidia-smi —— 服务没起时至少知道机器上插了几张
 *   3. 硬编码兜底
 * 关键是**不能写死 0,1**：服务可以按任意子集起副本，前端把选项钉死成几个
 * 预设等于把用户能选的卡数锁死。
 */
const gpuSnap = ref<RunGpuSnapshot | null>(null)
const gpuLoading = ref(false)
const gpuError = ref('')

async function loadGpus() {
  gpuLoading.value = true
  gpuError.value = ''
  try {
    gpuSnap.value = await runGpus(effectiveBase.value)
  } catch (err) {
    gpuError.value = err instanceof Error ? err.message : String(err)
  } finally {
    gpuLoading.value = false
  }
}

/** 本机插着的物理卡（名称/显存） */
const machineGpus = computed<RunGpuInfo[]>(() => gpuSnap.value?.gpus ?? [])

/** h3svc 能看见几张卡；连不上时为 null（此时不校验，别误报） */
const h3Visible = computed<number | null>(() => {
  const v = gpuSnap.value?.h3
  if (!v?.online || !v.visible) return null
  return v.visible
})

/** 当前勾选的卡（'关闭' → 空数组） */
const selectedCards = computed<number[]>(() => parseCardList(cfg.value?.cards ?? ''))

/** 物理上存在、但 h3svc 这会儿看不见的卡 → 勾不了，并说明为什么 */
const cardDisabled = computed<Set<number>>(() => {
  const vis = h3Visible.value
  const set = new Set<number>()
  if (vis == null) return set
  for (const g of machineGpus.value) if (g.index >= vis) set.add(g.index)
  return set
})

/** 复选框的行：本机卡为准；本机读不到就用 h3svc 报的设备补位 */
const cardRows = computed<RunGpuInfo[]>(() => {
  if (machineGpus.value.length) return machineGpus.value
  return (gpuSnap.value?.h3?.devices ?? []).map((d) => ({
    index: d.index,
    name: d.name,
    memoryTotal: Math.round((d.vramTotal ?? 0) / 1024 ** 2),
    memoryUsed: 0,
    util: 0
  }))
})

function toggleCard(index: number, on: boolean) {
  const next = new Set(selectedCards.value)
  if (on) next.add(index)
  else next.delete(index)
  set('cards', formatCardList([...next]))
}

function pickOnly(index: number) {
  set('cards', formatCardList([index]))
}

function pickAllVisible() {
  const n = h3Visible.value ?? machineGpus.value.length
  set('cards', formatCardList(Array.from({ length: n }, (_, i) => i)))
}

/**
 * 选卡选择器（可搜索、可手填）。
 *
 * 芯片适合「看一眼这台机器有几张卡、顺手点两下」，但候选一多、或者配置里
 * 要写本机此刻读不到的卡号，就得有个能搜、能直接敲卡号的选择器。
 * ★ 它不是第二份状态：value 从 `cfg.cards` 读、写回也只写 `cfg.cards`，
 *   和上面的芯片/快捷按钮同一个真相源，所以不会出现两套 UI 互相覆盖。
 */
const cardSelectValue = computed<string[]>(() => selectedCards.value.map(String))
const cardSelectOptions = computed(() => {
  const rows = new Map<number, { label: string; value: string; disabled: boolean }>()
  for (const g of cardRows.value) {
    const bits = [`卡 ${g.index}`, g.name || 'GPU']
    if (g.memoryTotal) bits.push(`${(g.memoryTotal / 1024).toFixed(0)}G`)
    if (g.util != null) bits.push(`${g.util}%`)
    rows.set(g.index, {
      label: bits.join(' · '),
      value: String(g.index),
      disabled: cardDisabled.value.has(g.index)
    })
  }
  // 历史配置里选过的卡，本机这会儿读不到也要留在框里，否则一聚焦就被悄悄丢掉
  for (const n of selectedCards.value) {
    if (!rows.has(n)) {
      rows.set(n, { label: `卡 ${n}（本机未读到）`, value: String(n), disabled: false })
    }
  }
  return [...rows.values()].sort((a, b) => Number(a.value) - Number(b.value))
})

/** n-select multiple + tag：手填的也是字符串，统一走 parseCardList 提数字 */
function onCardSelect(vals: string[] | null) {
  set('cards', formatCardList(parseCardList(vals ?? [])))
}

/** 照抄到剪贴板的重启命令 —— 选卡要生效必须让 h3svc 看见这些卡 */
const restartCommand = computed(() => {
  const n = Math.max(...selectedCards.value, machineGpus.value.length - 1) + 1
  const all = n > 0 ? Array.from({ length: n }, (_, i) => i).join(',') : '0'
  return `--cuda-device ${all}`
})

async function copyRestart() {
  try {
    await navigator.clipboard.writeText(restartCommand.value)
    message.success('已复制启动参数')
  } catch {
    message.warning('剪贴板不可用，请手动复制')
  }
}

/**
 * 选卡的完整说明。以前这三段话常驻在选卡下面，占掉四行高度；
 * 但它们是"读一次就够"的原理说明，不是每次选卡都要看的信息。
 */
const cardHint = [
  '任意张数都可选：1 张 = 单卡原样不切分；2 张及以上 = 按块静态切分 + 段间波前（2×T10 实测约 1.6×）。',
  '候选是从节点当前枚举实时取的，不是写死的几个预设。',
  '必须让 h3svc 用上面的参数启动，卡才对它可见；否则选了不可见的卡会直接报错（不会悄悄降级）。',
  '切分覆盖留 auto 即可。'
].join('\n\n')

</script>

<template>
  <div class="cfg">
    <aside class="side-col" style="width: 250px">
      <div class="side-head">
        <span>
          运行配置
          <span class="muted" style="font-weight: 400">
            {{ filteredConfigs.length }}/{{ run.configs.length }}
          </span>
        </span>
        <n-button size="tiny" tertiary @click="createConfig">新建</n-button>
      </div>
      <div class="side-search">
        <n-input v-model:value="cfgKeyword" size="small" placeholder="搜配置名" clearable />
      </div>
      <div v-if="dupGroups" class="dup-tip">
        <span>{{ dupGroups }} 组重名</span>
        <n-button size="tiny" text type="primary" @click="tidy">加序号</n-button>
      </div>
      <div class="side-list">
        <div
          v-for="c in filteredConfigs"
          :key="c.id"
          class="side-item"
          :class="{ on: c.id === run.activeId }"
          @click="run.select(c.id)"
        >
          <div class="side-name"><span>{{ c.name }}</span></div>
          <div class="side-meta">
            <span>{{ c.steps }} 步</span>
            <span class="dot-sep">{{ c.cards === '关闭' ? '单卡' : `${c.cards.split(',').length} 卡` }}</span>
            <span class="dot-sep">{{ c.width }}×{{ c.height }}</span>
          </div>
        </div>
        <div v-if="!filteredConfigs.length" class="side-empty">
          {{ run.configs.length ? '没有匹配的配置' : '还没有配置，点「新建」' }}
        </div>
      </div>
      <div class="cfg-foot">
        这里管这一跑怎么发
        <InfoTip
          size="sm"
          :width="300"
          text="模板管节点参数（模型 / LoRA / 加速 / 输出）；这里管种子 / 步数 / 选卡。"
        />
      </div>
    </aside>

    <main class="cfg-main">
      <div v-if="!cfg" class="empty">没有运行配置</div>

      <template v-else>
        <!--
          采样 / 画布 / 二采：跟模板试拍台共用同一个组件（`RunParamForm`）。
          这三块原来是这里手写的，模板页想调参数只能切回运行台 ——
          抽成组件后两处改的是同一份配置，不会各存一套。

          「h3svc 连接」「缓存分集」在顶栏的设置抽屉（SettingsDrawer）：
          配一次就不动的东西摆第一屏只会把常用项挤下去。
        -->
        <RunParamForm :config="cfg" :api="api" :sections="['sample', 'canvas', 'second']" />

        <!-- 多卡 -->
        <section class="panel">
          <div class="panel-head">
            <span>多卡流水线</span>
            <span class="muted" style="font-size: var(--fs-base)">pipeline_cards / pipeline_split</span>
          </div>
          <div class="panel-body form">
            <!-- 选卡：任意张数、任意组合 —— 可见范围以 h3svc 的副本为准 -->
            <div class="f">
              <div class="row-between" style="margin-bottom: 6px">
                <span class="f-label">选卡（想选几张选几张）</span>
                <span class="muted" style="font-size: var(--fs-base)">
                  <template v-if="gpuLoading">读取中…</template>
                  <template v-else-if="h3Visible != null">
                    h3svc 可见 {{ h3Visible }} 张 · 本机 {{ machineGpus.length }} 张
                  </template>
                  <template v-else-if="machineGpus.length">本机 {{ machineGpus.length }} 张（h3svc 未连上）</template>
                  <template v-else>读不到显卡</template>
                </span>
              </div>

              <div v-if="cardRows.length" class="card-grid">
                <n-button
                  v-for="g in cardRows"
                  :key="g.index"
                  size="tiny"
                  class="card-chip"
                  :type="selectedCards.includes(g.index) ? 'primary' : 'default'"
                  :secondary="!selectedCards.includes(g.index)"
                  :disabled="cardDisabled.has(g.index)"
                  :title="
                    cardDisabled.has(g.index)
                      ? `卡 ${g.index} 对 h3svc 不可见 —— 启动时加 ${restartCommand} 才能选`
                      : `点选卡 ${g.index}；双击=只用这一张`
                  "
                  @click="toggleCard(g.index, !selectedCards.includes(g.index))"
                  @dblclick="pickOnly(g.index)"
                >
                  <span class="card-chip-idx">{{ g.index }}</span>
                  <span class="card-chip-name">{{ g.name || 'GPU' }}</span>
                  <span class="card-chip-meta">
                    {{ (g.memoryTotal / 1024).toFixed(0) }}G<template v-if="g.util != null">
                      · {{ g.util }}%</template
                    >
                  </span>
                </n-button>
              </div>
              <n-alert v-else-if="gpuError" type="warning" :show-icon="false" style="margin-bottom: 8px">
                显卡读取失败：{{ gpuError }}
              </n-alert>

              <div class="row" style="gap: 6px; margin: 6px 0 8px; flex-wrap: wrap">
                <n-button size="tiny" tertiary @click="set('cards', CARD_OFF)">关闭</n-button>
                <n-button size="tiny" tertiary @click="pickAllVisible()">
                  全选可见卡{{ h3Visible != null ? `（${h3Visible} 张）` : '' }}
                </n-button>
                <n-button size="tiny" quaternary @click="loadGpus()">重新读取</n-button>
              </div>

              <!--
                第三套选卡 UI：可搜索、可手填的选择器。以前因为"和芯片各存一份值"
                打架被删过；现在它和芯片共用 cfg.cards 这一个真相源，只是同一份
                值的另一种入口 —— 选项类控件该是选择器，芯片留下当快捷方式。
              -->
              <label class="f">
                <span class="f-label">选卡（可搜索 / 手填卡号）</span>
                <n-select
                  :value="cardSelectValue"
                  :options="cardSelectOptions"
                  multiple
                  filterable
                  tag
                  clearable
                  size="small"
                  placeholder="选卡：可搜索，也可直接敲卡号"
                  @update:value="onCardSelect"
                />
              </label>
            </div>
            <label class="f">
              <span class="f-label">切分覆盖</span>
              <n-input
                :value="cfg.split"
                size="small"
                placeholder="auto"
                @update:value="(v: string) => set('split', v)"
              />
            </label>
            <div class="f-hint" style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap">
              <span class="mono cmd">{{ restartCommand }}</span>
              <n-button size="tiny" quaternary @click="copyRestart()">复制启动参数</n-button>
              <InfoTip
                :width="400"
                :text="
                  '改完用新参数重启 h3svc，再点「重新读取」—— 卡不可见时选了会直接报错，不降级。\n\n' + cardHint
                "
              />
            </div>
          </div>
        </section>


        <!-- 自检 -->
        <n-alert
          v-if="problems.length"
          type="warning"
          :show-icon="false"
          style="margin-bottom: 14px"
        >
          <div style="font-size: 13px; font-weight: 500; margin-bottom: 4px">提交前要处理</div>
          <ul style="margin: 0; padding-left: 18px; font-size: 12.5px; line-height: 1.8">
            <li v-for="(p, i) in problems" :key="i">{{ p }}</li>
          </ul>
        </n-alert>

        <n-alert
          v-if="dry"
          :type="dry.skipped.length ? 'warning' : 'success'"
          :show-icon="false"
          closable
          style="margin-bottom: 14px"
          @close="dry = null"
        >
          <div style="font-size: 13px">
            命中 <b>{{ dry.applied }}</b> 个运行参数<template v-if="dry.skipped.length">
              ，{{ dry.skipped.length }} 个在当前工作流里找不到落点</template
            >。
          </div>
          <div v-if="dry.skipped.length" class="muted mono" style="font-size: var(--fs-base); margin-top: 4px">
            {{ dry.skipped.join('、') }}
          </div>
        </n-alert>

        <!-- 底部常驻：这几个动作以前在内容最后，参数一长就得滚到底才点得到 -->
        <div class="cfg-actions">
          <n-button size="small" quaternary @click="runDry">试算命中</n-button>
          <n-button size="small" quaternary @click="syncFromWorkflow">按工作流刷新</n-button>
          <n-button size="small" quaternary @click="openRename">重命名</n-button>
          <n-button size="small" quaternary @click="copyConfig">复制</n-button>
          <n-button size="small" quaternary @click="resetConfig">恢复默认</n-button>
          <n-button size="small" quaternary type="error" @click="removeConfig">删除</n-button>
        </div>
      </template>
    </main>

    <n-modal v-model:show="showRenaming" preset="card" title="重命名运行配置" style="max-width: 420px">
      <n-input v-model:value="renameTo" placeholder="名称" @keyup.enter="commitRename" />
      <div class="row" style="justify-content: flex-end; margin-top: 14px">
        <n-button type="primary" @click="commitRename">确定</n-button>
      </div>
    </n-modal>
  </div>
</template>

<style scoped>
.cfg {
  display: flex;
  height: 100%;
  min-height: 0;
}
/* 高级区标题上的小标签 */
.adv-tag {
  flex: 0 0 auto;
  padding: 0 6px;
  border-radius: 999px;
  font-size: var(--fs-sm);
  line-height: 16px;
  color: var(--muted);
  background: var(--hover);
}
/* 折叠头现在是全局 .fold-head（有底色 + 徽标 + 展开/收起提示），
   这里不再覆盖边线 —— 收起态也要有下边线，否则那条栏浮在卡片上没着落。 */
.cfg-foot {
  flex: 0 0 auto;
  padding: 10px 12px;
  border-top: 1px solid var(--line);
  font-size: var(--fs-base);
  color: var(--muted);
  line-height: 1.6;
}
.cfg-main {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 20px 0;
}
/* 贴底操作条：滚动区里 position:sticky，负左右 margin 抵消父级内距 */
.cfg-actions {
  position: sticky;
  bottom: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin: 16px -20px 0;
  padding: 10px 20px;
  background: var(--bg);
  border-top: 1px solid var(--line);
}
.form {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
  gap: 10px 14px;
  padding: 12px 14px;
}
.f {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
/* 选卡：几张卡就几个开关，不预设"只能选两张" */
.card-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.card-chip {
  height: auto;
  padding: 6px 10px;
  line-height: 1.35;
}
.card-chip-idx {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-weight: 700;
}
.card-chip-name {
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.card-chip-meta {
  opacity: 0.65;
  font-size: var(--fs-base);
}
.cmd {
  background: rgba(127, 127, 127, 0.14);
  border-radius: 4px;
  padding: 2px 6px;
  font-size: var(--fs-base);
  overflow-wrap: anywhere;
}
.f-switch {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 6px 10px;
}
.f-label {
  font-size: var(--fs-base);
  color: var(--muted);
}
.f-hint {
  grid-column: 1 / -1;
  font-size: var(--fs-base);
  color: var(--muted);
  line-height: 1.7;
}
.f-hint.warn {
  color: var(--warn);
}
.empty {
  padding: 60px 0;
  text-align: center;
  color: var(--muted);
  font-size: 13px;
}
</style>
