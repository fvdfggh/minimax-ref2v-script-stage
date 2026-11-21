<script setup lang="ts">
/**
 * 服务编队：这一台剧本台手上能用哪几台 ComfyUI，各自什么状态。
 *
 * 为什么要单独立一块：几台机器并行的时候，用户真正想知道的是
 * 「哪台空着、哪台在跑我这一集、哪台连不上了」，而这三件事以前在界面上
 * 根本无处可看 —— 只有当前运行配置里那一行地址。
 *
 * 数据分两层，故意不混：
 *   · `剧本台的任务` —— 我们自己提交的，按 baseUrl 分堆（`run.serverQueues`）；
 *   · `ComfyUI 的队列` —— 那台机器上所有人排的队（`/queue`），手点一张图也算。
 * 前者回答「我的活儿在哪」，后者回答「这台还有没有余量」。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  NButton,
  NInput,
  NModal,
  NTag,
  NTooltip,
  useMessage
} from 'naive-ui'
import { useRunStore } from '@/stores/run'
import { vramUsage, type ComfyServer } from '@/domain/comfyServer'

const run = useRunStore()
const message = useMessage()

/** 这页现在是不是站在屏幕上（StudioView 用 v-show 保活两张列表） */
const props = defineProps<{ active?: boolean }>()
const shown = computed(() => props.active ?? true)

/** 新增/编辑共用一份草稿，省一套表单 */
const editing = ref<{ id: string; name: string; baseUrl: string; note: string } | null>(null)
const busy = ref('')

const rows = computed(() =>
  run.servers.map((s) => ({
    server: s,
    live: run.liveOf(s.baseUrl),
    ours: run.queueOf(s.baseUrl),
    vram: vramUsage(run.liveOf(s.baseUrl))
  }))
)

function ago(at: number): string {
  if (!at) return '还没探'
  const s = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (s < 60) return `${s}s 前`
  return `${Math.floor(s / 60)}m 前`
}

function stateOf(server: ComfyServer): { text: string; tone: 'ok' | 'bad' | 'idle' } {
  if (!server.enabled) return { text: '已停用', tone: 'idle' }
  const live = run.liveOf(server.baseUrl)
  if (!live.at) return { text: '未探测', tone: 'idle' }
  return live.ok ? { text: '在线', tone: 'ok' } : { text: '连不上', tone: 'bad' }
}

async function probeOne(server: ComfyServer) {
  busy.value = server.id
  try {
    const snap = await run.probeServer(server.baseUrl)
    if (snap.ok) message.success(`${server.name} 在线`)
    else message.error(`${server.name}：${snap.detail || '连不上'}`, { duration: 8000 })
  } finally {
    busy.value = ''
  }
}

async function probeAll() {
  busy.value = '__all'
  try {
    await run.probeAll()
  } finally {
    busy.value = ''
  }
}

function useIt(server: ComfyServer) {
  run.selectTarget(server.id)
}

function startEdit(server: ComfyServer) {
  editing.value = {
    id: server.id,
    name: server.name,
    baseUrl: server.baseUrl,
    note: server.note
  }
}

function startAdd() {
  editing.value = { id: '', name: '', baseUrl: '', note: '' }
}

function saveEdit() {
  const d = editing.value
  if (!d) return
  const url = d.baseUrl.trim()
  if (!url) {
    message.warning('地址不能为空')
    return
  }
  if (d.id) {
    const before = run.servers.find((s) => s.id === d.id)?.baseUrl ?? ''
    run.patchServer(d.id, { name: d.name.trim(), baseUrl: url, note: d.note })
    // 地址换了就是另一台机器，旧快照已经作废：顺手探一次，别让卡片停在「未探测」
    if (before !== url.trim()) void run.probeServer(url)
    message.success('已更新')
  } else {
    const s = run.addServer(url, { name: d.name.trim(), note: d.note })
    run.selectTarget(s.id)
    void run.probeServer(s.baseUrl)
    message.success('已加入服务清单')
  }
  editing.value = null
}

function drop(server: ComfyServer) {
  const busyCount = run.removeServer(server.id)
  // 任务表是后端在维护，删服务不会让那几条消失 —— 但要让用户知道它还在跑
  if (busyCount > 0) {
    message.warning(`已移出清单；这台还有 ${busyCount} 条任务在跑，进度照常显示`)
  } else {
    message.success('已移出清单')
  }
}

/**
 * 进页面探一次。
 *
 * 不能只在 onMounted 里探：这一页挂载的时候 `run.load()` 可能还没回来，
 * 那时服务清单是空的，探了个寂寞。所以盯一眼清单长度 —— 到位了就探，
 * 而且只探一次。30 秒内有快照的不重复探：切 tab 回来很频繁，每次两三个
 * 请求打三台机器没有意义。
 */
let autoProbed = false
function autoProbeIfStale() {
  if (autoProbed || !run.servers.length) return
  autoProbed = true
  const stale = run.servers.some((s) => Date.now() - run.liveOf(s.baseUrl).at > 30_000)
  if (stale) void probeAll()
}
onMounted(autoProbeIfStale)
watch(() => run.servers.length, autoProbeIfStale)

/**
 * 30 秒刷一次「谁空着」。
 *
 * 只在页面可见时刷：切到别的标签页去改稿，还在这儿每半分钟打三台机器一次，
 * 纯属浪费。这里刷的是负载判断依据，不是任务进度（那由后端看守负责）。
 */
let tick: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  tick = setInterval(() => {
    if (!shown.value) return
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    if (run.probingAll || !run.servers.length) return
    void run.probeAll()
  }, 30_000)
})
onUnmounted(() => {
  if (tick) clearInterval(tick)
  tick = null
})
</script>

<template>
  <section class="fleet">
    <div class="fleet-head">
      <span class="fleet-title">ComfyUI 服务</span>
      <span class="muted fleet-note">
        每台各自排队 · 提交时选一台 · 产物缓存几台共享（同一个 output 目录）
      </span>
      <n-button size="tiny" quaternary :loading="busy === '__all'" @click="probeAll">
        全部探活
      </n-button>
      <n-button size="tiny" quaternary @click="startAdd">+ 加入一台</n-button>
    </div>

    <div class="fleet-cards">
      <div
        v-for="row in rows"
        :key="row.server.id"
        class="fleet-card"
        :class="{
          on: row.server.id === run.targetServerId,
          off: !row.server.enabled
        }"
      >
        <div class="fc-top">
          <span class="fc-dot" :data-tone="stateOf(row.server).tone" />
          <span class="fc-name" :title="row.server.name">{{ row.server.name }}</span>
          <n-tag
            v-if="row.server.id === run.targetServerId"
            size="tiny"
            type="primary"
            :bordered="false"
          >
            出片
          </n-tag>
          <span class="fc-state" :data-tone="stateOf(row.server).tone">
            {{ stateOf(row.server).text }}
          </span>
        </div>

        <div class="fc-host mono" :title="row.server.baseUrl">{{ row.server.baseUrl }}</div>

        <div class="fc-metrics">
          <n-tooltip>
            <template #trigger>
              <span class="fc-metric">
                剧本台 <b>{{ row.ours?.active ?? 0 }}</b>
                <template v-if="row.ours?.running.length">
                  · 跑 {{ row.ours.running.length }}
                </template>
              </span>
            </template>
            这一台上属于剧本台的任务（跑 / 排）
          </n-tooltip>
          <n-tooltip>
            <template #trigger>
              <span class="fc-metric" :class="{ dim: !row.live.at }">
                队列 <b>{{ row.live.queuePending }}</b>
                <template v-if="row.live.queueRunning"> · 正在跑</template>
              </span>
            </template>
            那台 ComfyUI 自己的队列长度，含在 ComfyUI 界面手点的任务
          </n-tooltip>
          <span class="fc-metric dim">{{ ago(row.live.at) }}</span>
        </div>

        <div v-if="row.vram !== null" class="fc-vram" :title="`显存占用 ${Math.round(row.vram * 100)}%`">
          <span :style="{ width: `${Math.round(row.vram * 100)}%` }" />
        </div>
        <div v-else class="fc-vram-empty muted">
          {{ row.live.at && !row.live.ok ? row.live.detail || '连不上' : '显存未知' }}
        </div>

        <div class="fc-acts">
          <n-button
            size="tiny"
            :disabled="row.server.id === run.targetServerId || !row.server.enabled"
            @click="useIt(row.server)"
          >
            用它出片
          </n-button>
          <n-button size="tiny" quaternary :loading="busy === row.server.id" @click="probeOne(row.server)">
            探活
          </n-button>
          <n-button size="tiny" quaternary @click="startEdit(row.server)">编辑</n-button>
          <n-button
            size="tiny"
            quaternary
            @click="run.patchServer(row.server.id, { enabled: !row.server.enabled })"
          >
            {{ row.server.enabled ? '停用' : '启用' }}
          </n-button>
          <n-button size="tiny" quaternary type="error" @click="drop(row.server)">移出</n-button>
        </div>
      </div>

      <button class="fleet-add" type="button" @click="startAdd">
        <span>+</span>
        <span class="muted">再加一台 ComfyUI</span>
      </button>
    </div>

    <n-modal
      :show="!!editing"
      preset="card"
      style="width: 460px"
      :title="editing?.id ? '编辑服务' : '加入一台 ComfyUI'"
      @update:show="(v: boolean) => !v && (editing = null)"
    >
      <div v-if="editing" class="fe">
        <label class="f">
          <span class="f-label">叫什么</span>
          <n-input v-model:value="editing.name" size="small" placeholder="例：4090 单卡" />
        </label>
        <label class="f">
          <span class="f-label">地址</span>
          <n-input
            v-model:value="editing.baseUrl"
            size="small"
            placeholder="http://10.0.0.3:8188"
          />
        </label>
        <label class="f">
          <span class="f-label">备注（可选）</span>
          <n-input v-model:value="editing.note" size="small" placeholder="这台留给谁跑" />
        </label>
        <div class="muted fe-hint">
          地址只决定「用哪台算」。产物缓存在各台 ComfyUI 的 output 目录里，
          只要几台挂的是同一个目录，任意一台都能读、都能导出。
        </div>
        <div class="row" style="gap: 8px; justify-content: flex-end">
          <n-button size="small" quaternary @click="editing = null">取消</n-button>
          <n-button size="small" type="primary" @click="saveEdit">保存</n-button>
        </div>
      </div>
    </n-modal>
  </section>
</template>

<style scoped>
.fleet {
  flex: 0 0 auto;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
  padding: 8px 16px 10px 18px;
}
.fleet-head {
  display: flex;
  align-items: center;
  gap: 10px;
}
.fleet-title {
  font-size: 12.5px;
  font-weight: 600;
}
.fleet-note {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--fs-base);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fleet-cards {
  display: flex;
  gap: 8px;
  overflow-x: auto;
  padding: 8px 0 2px;
}
.fleet-card {
  flex: 0 0 250px;
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 8px 10px 9px;
  background: var(--panel-2);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.fleet-card.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}
.fleet-card.off {
  opacity: 0.62;
}
.fc-top {
  display: flex;
  align-items: center;
  gap: 6px;
}
.fc-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--muted-3);
  flex: 0 0 auto;
}
.fc-dot[data-tone='ok'] {
  background: var(--ok);
}
.fc-dot[data-tone='bad'] {
  background: var(--warn);
}
.fc-name {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fc-state {
  font-size: var(--fs-base);
  color: var(--muted);
  flex: 0 0 auto;
}
.fc-state[data-tone='ok'] {
  color: var(--ok-ink);
}
.fc-state[data-tone='bad'] {
  color: var(--warn-ink);
}
.fc-host {
  font-size: var(--fs-base);
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fc-metrics {
  display: flex;
  gap: 10px;
  font-size: var(--fs-base);
  color: var(--muted);
}
.fc-metric b {
  color: var(--ink, #1f2430);
  font-weight: 600;
}
.fc-metric.dim {
  color: var(--muted-3);
}
.fc-vram {
  height: 3px;
  border-radius: 2px;
  background: var(--hover);
  overflow: hidden;
}
.fc-vram span {
  display: block;
  height: 100%;
  background: var(--accent);
}
.fc-vram-empty {
  font-size: var(--fs-sm);
  height: 14px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fc-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
  margin-top: 1px;
}
.fleet-add {
  flex: 0 0 150px;
  border: 1px dashed var(--click-line);
  border-radius: 10px;
  background: var(--click-bg);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  cursor: pointer;
  font-size: var(--fs-base);
  font-weight: 500;
  color: var(--click-ink);
}
.fleet-add:hover {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.fleet-add span:first-child {
  font-size: 17px;
  line-height: 1;
  color: inherit;
}
.fe {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.f-label {
  display: block;
  font-size: var(--fs-base);
  color: var(--muted);
  margin-bottom: 4px;
}
.fe-hint {
  font-size: var(--fs-base);
  line-height: 1.7;
}
</style>
