<script setup lang="ts">
/**
 * 运行配置弹窗 —— 和交付页「统一运行参数」同构。
 *
 * 顶部：选一套 / 新建 / 复制 / 删除 + 配置名 / 服务指向 / 地址 / 探活；
 * 主体：`UnifiedRunParams`（① 一采 ② 二采 ③ 选卡 ④ 模型配置 ⑤ 通用节点），
 *       和交付页是同一个组件、同一份数据，弹窗里不另做一套。
 *
 * ★ 数据不复制：改完即时写回 run store；点保存才把这一套设为当前配置。
 */
import { computed, ref, watch } from 'vue'
import { NButton, NInput, NModal, NPopconfirm, NSelect, useMessage } from 'naive-ui'
import { useRunStore } from '@/stores/run'
import { useWorkflowStore } from '@/stores/workflow'
import { useProjectStore } from '@/stores/project'
import UnifiedRunParams from '@/components/run/UnifiedRunParams.vue'
import { resolveConfigBase } from '@/domain/comfyServer'

const props = defineProps<{
  show: boolean
  /** 打开时默认选中哪一套；不给就用当前激活的 */
  defaultId?: string | null
  /** ④⑤ 模型配置 / 通用节点写进哪份工作流模板；不给就按这一集绑定的模板 */
  templateId?: string | null
}>()
/**
 * 两个事件都要发。
 *
 * 父组件一律写的是 `v-model:show`，也就是在听 `update:show`；
 * 原来这里只 emit 了 `close`，于是点 ×、点遮罩、按 ESC、点「关闭」
 * 全都传不出去 —— 遮罩留在屏幕上挡住整页，看着就是"卡死了"。
 * `close` 保留给老调用方（脚本台那边的语义是"关掉这一层"）。
 */
const emit = defineEmits<{ 'update:show': [boolean]; close: [] }>()

function closeSelf(): void {
  emit('update:show', false)
  emit('close')
}

/**
 * 给 naive 的 `v-model:show` 用。
 *
 * 光在 `@close` 上转一道不够：点遮罩、按 ESC 走的是 naive 自己的
 * `update:show`，`close` 只有 ✕ 才发。挂上这个代理，四条退出路径
 * （✕ / 遮罩 / ESC / 底部按钮）才都落在同一个 `closeSelf` 上。
 */
const showProxy = computed({
  get: () => props.show,
  set: (v: boolean) => {
    if (v) emit('update:show', true)
    else closeSelf()
  }
})

const run = useRunStore()
const workflow = useWorkflowStore()
const project = useProjectStore()
const message = useMessage()

/** 弹窗内选中的那套 —— 本地状态，关掉不写回全局激活 */
const selId = ref<string | null>(null)
const cfg = computed(() => run.configs.find((c) => c.id === selId.value) ?? null)

/** 4-5 写进哪份工作流模板：显式传入优先，否则这一集绑定的，再否则 active */
const template = computed(() => {
  if (props.templateId) {
    const hit = workflow.templates.find((w) => w.id === props.templateId)
    if (hit) return hit
  }
  const epId = project.currentId
  if (epId) {
    const bound = workflow.templateForEpisode(epId)
    if (bound) return bound
  }
  return workflow.active
})

/**
 * 主体延后一帧挂载。
 *
 * 五段参数一次性要铺七百多个节点（实测一次挂载 ≈ 200ms 的主线程阻塞）。
 * 放在点击的同一帧里，就是「点了参数 → 页面先僵一下」——机器慢、底下页面
 * 还挂着试拍台的时候，这一下能长到让人以为死了。现在先画弹窗空壳，下一帧
 * 再挂主体：点击这一刻只花一两毫秒。
 */
const bodyReady = ref(false)

function openWith(id: string | null | undefined): void {
  selId.value =
    id && run.configs.some((c) => c.id === id)
      ? id
      : (run.active?.id ?? run.configs[0]?.id ?? null)
}

watch(
  () => props.show,
  (show) => {
    if (!show) {
      bodyReady.value = false
      return
    }
    openWith(props.defaultId)
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (props.show) bodyReady.value = true
      })
    )
  }
)

/* ------------------------------ 配置选择 ------------------------------ */

const configOptions = computed(() => run.configs.map((c) => ({ label: c.name, value: c.id })))

function onPick(id: string | null): void {
  if (id) selId.value = id
}

/* ------------------------------ 新建 / 复制 / 删除 ------------------------------ */

const showCreate = ref(false)
const newName = ref('')

function openCreate(): void {
  newName.value = ''
  showCreate.value = true
}

function commitCreate(): void {
  const c = run.create(newName.value.trim(), workflow.active?.api ?? null)
  selId.value = c.id
  showCreate.value = false
  message.success(`已新建「${c.name}」`)
}

function copyCurrent(): void {
  if (!cfg.value) return
  const c = run.duplicate(cfg.value.id)
  if (c) {
    selId.value = c.id
    message.success(`已复制为「${c.name}」`)
  }
}

function removeCurrent(): void {
  if (!cfg.value) return
  const id = cfg.value.id
  run.remove(id)
  selId.value = run.active?.id ?? run.configs[0]?.id ?? null
  message.success('已删除')
}

/* ------------------------------ 服务指向 ------------------------------ */

const effectiveBase = computed(() => resolveConfigBase(cfg.value, run.servers))

const serverOptions = computed(() =>
  run.servers.map((s) => {
    const live = run.liveOf(s.baseUrl)
    const bits = [s.enabled ? s.name : `${s.name}（已停用）`]
    if (live.at) bits.push(live.ok ? `在线 · 队列 ${live.queuePending}` : '连不上')
    return { label: bits.join(' · '), value: s.id }
  })
)

const selLive = computed(() => {
  const base = effectiveBase.value
  if (!base) return null
  return run.liveOf(base)
})

const serverBusy = ref(false)
async function probeCurrent(): Promise<void> {
  // 刚手填完地址就点探活：草稿要先落库，否则探的还是旧地址
  commitBase()
  const base = resolveConfigBase(cfg.value, run.servers)
  if (!base) return
  serverBusy.value = true
  try {
    const snap = await run.probeServer(base)
    // 连不上是"状态"不是"成功"：别用绿条报失败，用户会以为通了
    if (snap.ok) message.success(`在线 · ${snap.cards ?? 0} 张可见卡`, { duration: 4000 })
    else message.warning(snap.detail || '连不上这台 ComfyUI', { duration: 8000 })
  } finally {
    serverBusy.value = false
  }
}

const serverValue = computed<string | null>(() => {
  const c = cfg.value
  if (!c) return null
  if (c.serverId && run.servers.some((s) => s.id === c.serverId)) return c.serverId
  const hit = run.servers.find((s) => s.baseUrl === effectiveBase.value)
  return hit?.id ?? null
})

function onPickServer(id: string | null): void {
  if (!cfg.value) return
  const s = run.servers.find((x) => x.id === id)
  if (s) {
    run.patch(cfg.value.id, { serverId: s.id, baseUrl: s.baseUrl })
  } else {
    run.patch(cfg.value.id, { serverId: undefined })
  }
}

/*
 * 名字和地址都先写在本地草稿里，失焦（或回车）才落库。
 *
 * 原来 `@update:value` 直接穿透到 store：每打一个字都要改一次配置对象，
 * 弹窗整棵树（五千多个节点）跟着重渲染一次 —— 实测每键 30ms，打进地址栏
 * 就是肉眼可见的顿。草稿只让「这一格输入框」重绘，代价接近零。
 */
const nameDraft = ref('')
const baseDraft = ref('')

function syncDrafts(): void {
  nameDraft.value = cfg.value?.name ?? ''
  baseDraft.value = effectiveBase.value ?? ''
}

// 换配置、换机器（下拉选了一台）都要把草稿对齐到真实值
watch(() => `${cfg.value?.id ?? ''}|${effectiveBase.value ?? ''}`, syncDrafts, { immediate: true })

function commitName(): void {
  const c = cfg.value
  if (!c) return
  const next = nameDraft.value.trim()
  if (!next) {
    nameDraft.value = c.name
    return
  }
  if (next !== c.name) run.rename(c.id, next)
}

function commitBase(): void {
  const c = cfg.value
  if (!c) return
  const next = baseDraft.value.trim()
  if (next === (c.baseUrl ?? '').trim()) return
  run.patch(c.id, { baseUrl: next, serverId: undefined })
}

/* ------------------------------ 保存 ------------------------------ */

async function save(): Promise<void> {
  // 草稿当场收尾，否则「敲完地址直接点保存」会存成上一次的值
  commitName()
  commitBase()
  if (cfg.value) run.select(cfg.value.id)
  await run.flush()
  message.success('已保存')
}
</script>

<template>
  <n-modal
    v-model:show="showProxy"
    preset="card"
    title="运行配置"
    style="width: 1080px; max-width: calc(100vw - 32px)"
    :auto-focus="false"
    mask-closable
    close-on-esc
    @close="closeSelf"
  >
    <template #header-extra>
      <span class="rcd-sub">一采 · 二采 · 选卡 · 模型配置 · 通用节点</span>
    </template>

    <!-- 配置选择：下拉 + 新建 / 复制 / 删除 -->
    <div class="rcd-bar">
      <n-select
        class="rcd-pick"
        size="small"
        :value="selId"
        :options="configOptions"
        placeholder="选择运行配置"
        @update:value="onPick"
      />
      <n-button size="small" @click="openCreate">＋ 新建</n-button>
      <n-button size="small" :disabled="!cfg" @click="copyCurrent">复制一套</n-button>
      <n-popconfirm
        v-if="cfg"
        positive-text="删除"
        negative-text="取消"
        :title="`删除「${cfg.name}」？这集如果绑的是它，会回落到第一套。`"
        @positive="removeCurrent"
      >
        <template #trigger>
          <n-button size="small" type="error" ghost>删除</n-button>
        </template>
      </n-popconfirm>
    </div>

    <template v-if="cfg">
      <!-- 身份：名字 + 服务指向 + 地址 -->
      <div class="rcd-identity">
        <label class="rcd-f">
          <span class="rcd-label">配置名</span>
          <n-input
            size="small"
            :value="nameDraft"
            placeholder="给这套配置起个名"
            @update:value="(v: string) => (nameDraft = v)"
            @blur="commitName"
            @keyup.enter="commitName"
          />
        </label>
        <label class="rcd-f">
          <span class="rcd-label">打到哪台</span>
          <div class="rcd-server">
            <n-select
              size="small"
              :value="serverValue"
              :options="serverOptions"
              clearable
              filterable
              placeholder="从服务清单选一台"
              @update:value="onPickServer"
            />
            <n-button
              size="tiny"
              quaternary
              :loading="serverBusy"
              :disabled="!effectiveBase"
              title="探一下这台现在通不通、队列多长"
              @click="probeCurrent"
            >
              探活
            </n-button>
          </div>
        </label>
        <label class="rcd-f rcd-f-base">
          <span class="rcd-label">地址</span>
          <n-input
            size="small"
            :value="baseDraft"
            placeholder="http://host:port"
            @update:value="(v: string) => (baseDraft = v)"
            @blur="commitBase"
            @keyup.enter="commitBase"
          />
        </label>
      </div>

      <!-- 选中那台的实时状态 -->
      <div v-if="selLive?.at" class="rcd-server-note" :class="{ bad: !selLive.ok }">
        <span class="rcd-server-dot" :class="selLive.ok ? 'ok' : 'bad'" />
        <template v-if="selLive.ok">
          在线 · ComfyUI 队列 {{ selLive.queuePending }} 待跑
          <template v-if="selLive.queueRunning"> · 正在跑 {{ selLive.queueRunning }}</template>
          <template v-if="selLive.cards != null"> · 可见 {{ selLive.cards }} 卡</template>
        </template>
        <template v-else>连不上（{{ selLive.detail || '没有响应' }}）—— 提交会失败，换一台或先探活</template>
      </div>

      <!-- 五段：与交付页「统一运行参数」同一份组件；延后一帧挂，打开不卡 -->
      <div class="rcd-body">
        <UnifiedRunParams v-if="bodyReady" :config="cfg" :template="template" />
        <div v-else class="rcd-wait">
          <span class="rcd-wait-line" v-for="i in 4" :key="i" />
        </div>
      </div>
    </template>
    <p v-else class="rcd-empty">还没有运行配置 —— 点上面「＋ 新建」建一套。</p>

    <template #footer>
      <div class="rcd-foot">
        <span class="rcd-save-state" :class="{ busy: run.saving }">
          {{ run.saving ? '正在写盘…' : '改动已实时写回，点保存收尾并设为当前配置' }}
        </span>
        <n-button size="small" @click="closeSelf">关闭</n-button>
        <n-button size="small" type="primary" :disabled="!cfg" :loading="run.saving" @click="save">
          保存
        </n-button>
      </div>
    </template>

    <!-- 新建弹窗 -->
    <n-modal
      v-model:show="showCreate"
      preset="card"
      title="新建运行配置"
      style="width: 380px"
      :auto-focus="false"
      mask-closable
      close-on-esc
    >
      <n-input
        v-model:value="newName"
        size="small"
        placeholder="名字，例如：12步 · 双卡"
        @keyup.enter="commitCreate"
      />
      <template #footer>
        <div class="rcd-foot">
          <n-button size="small" @click="showCreate = false">取消</n-button>
          <n-button size="small" type="primary" @click="commitCreate">创建</n-button>
        </div>
      </template>
    </n-modal>
  </n-modal>
</template>

<style scoped>
.rcd-sub {
  font-size: var(--fs-base);
  color: var(--muted-3);
  font-weight: 400;
}
.rcd-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}
.rcd-pick {
  flex: 1;
  min-width: 0;
}
.rcd-identity {
  display: grid;
  grid-template-columns: 1fr 1fr 1.4fr;
  gap: 10px;
  margin-bottom: 12px;
}
.rcd-f {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.rcd-label {
  font-size: var(--fs-sm);
  color: var(--muted);
}
.rcd-server {
  display: flex;
  align-items: center;
  gap: 6px;
}
.rcd-server :deep(.n-select) {
  flex: 1 1 auto;
  min-width: 0;
}
.rcd-server-note {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: -4px;
  margin-bottom: 12px;
  padding: 5px 9px;
  border-radius: 6px;
  font-size: var(--fs-sm);
  background: var(--ok-soft);
  color: var(--ok-ink);
}
.rcd-server-note.bad {
  background: var(--warn-soft);
  color: var(--warn-ink);
}
.rcd-server-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: 0 0 auto;
}
.rcd-server-dot.ok {
  background: var(--ok);
}
.rcd-server-dot.bad {
  background: var(--warn);
}
.rcd-body {
  max-height: min(62vh, 640px);
  overflow-y: auto;
  padding-right: 4px;
  margin-bottom: 12px;
}
/* 挂载前那一帧的空壳：高度和五段差不多，避免弹窗先缩一下再撑开 */
.rcd-wait {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: min(52vh, 520px);
}
.rcd-wait-line {
  height: 46px;
  border-radius: 10px;
  background: linear-gradient(90deg, var(--panel-2), var(--panel-3, var(--panel-2)), var(--panel-2));
  background-size: 200% 100%;
  animation: rcd-shimmer 1.1s linear infinite;
}
.rcd-wait-line:first-child {
  height: 140px;
}
@keyframes rcd-shimmer {
  from {
    background-position: 120% 0;
  }
  to {
    background-position: -120% 0;
  }
}
.rcd-empty {
  margin: 8px 0;
  font-size: var(--fs-base);
  color: var(--muted);
}
.rcd-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}
.rcd-save-state {
  flex: 1;
  font-size: var(--fs-base);
  color: var(--muted-3);
}
.rcd-save-state.busy {
  color: var(--accent);
}
</style>
