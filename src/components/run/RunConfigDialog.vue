<script setup lang="ts">
/**
 * 运行参数弹窗 —— 全局唯一模板的参数面板。
 *
 * 顶部：换模板 / 新建 / 复制 / 删除 / 模板名 / 服务指向 / 地址 / 探活；
 * 主体：`UnifiedRunParams`（① 一采 ② 二采 ③ 选卡 ④ 模型配置 ⑤ 通用节点），
 *       和交付页是同一个组件、同一份数据，弹窗里不另做一套。
 *
 * ★ 单级模型：在某一集里改的参数先落本集草稿，点「保存模板」才写回全局；
 *   不在集里（模板库语境）改的就是全局模板本身。
 */
import { computed, ref, watch } from 'vue'
import { NButton, NInput, NModal, NPopconfirm, NSelect, useMessage } from 'naive-ui'
import { useRunStore } from '@/stores/run'
import { useWorkflowStore } from '@/stores/workflow'
import { useProjectStore } from '@/stores/project'
import UnifiedRunParams from '@/components/run/UnifiedRunParams.vue'
import { resolveConfigBase } from '@/domain/comfyServer'
import { useEffectiveRun } from '@/composables/useEffectiveRun'

const props = defineProps<{
  show: boolean
  /** ④⑤ 模型配置 / 通用节点写进哪份工作流模板；不给就用全局 active */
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
const emit = defineEmits<{
  'update:show': [boolean]
  close: []
  'update:templateId': [string | null]
}>()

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

/** 当前这一集（模板库语境下面板没有集，走模板本身） */
const episodeId = computed(() => project.currentId ?? null)

/** 弹窗内选中的模板：弹窗内选过的优先，其次显式传入，最后全局 active */
const selTplId = ref<string | null>(null)
const activeTplId = computed(
  () => selTplId.value ?? props.templateId ?? workflow.active?.id ?? null
)

/**
 * 这一集实际生效的模板 + 完整运行参数。
 * 改动按集落草稿：不点「保存模板」不会动全局模板。
 */
const eff = useEffectiveRun(() => episodeId.value, () => activeTplId.value)
const template = eff.template
const cfg = eff.config
const isDirty = eff.isDirty
/** 有集才走草稿；模板库里没有集，改的就是全局模板本身 */
const hasEpisode = computed(() => !!episodeId.value)

const templateOptions = computed(() =>
  workflow.templates.map((t) => ({ label: t.name, value: t.id }))
)

/**
 * 换模板。
 *
 * 交付页语境（没显式传 template-id）：换模板即切换全局 active，并清掉本集草稿，
 * 让这一集重新按新模板起步。TemplatesView 语境（显式传了 template-id）：只把选择
 * 抛回给页面（v-model），不擅自改全局 active。
 */
function onPickTemplate(id: string | null): void {
  if (!id) return
  selTplId.value = id
  emit('update:templateId', id)
  if (props.templateId !== undefined) return
  workflow.select(id)
  if (episodeId.value) workflow.resetDraft(episodeId.value)
}

/**
 * 新建 / 复制 / 删除模板。
 *
 * 新建沿用当前这份模板的工作流（api），参数回到该工作流的默认值 —— 没有 api
 * 的模板只能改二采放大，等于建了个空壳；要从当前参数起步就用「复制」。
 */
function createTemplate(): void {
  const t = workflow.create('未命名模板', template.value?.api ?? null)
  onPickTemplate(t.id)
  message.success(`已新建「${t.name}」，改个名字再配参数`)
}

function copyTemplate(): void {
  const id = activeTplId.value
  if (!id) return
  const t = workflow.duplicate(id)
  if (!t) return
  onPickTemplate(t.id)
  message.success(`已复制为「${t.name}」`)
}

/** 删除后跟随仓库里剩下的第一份；页面顶部的下拉由 update:templateId 同步 */
function removeTemplate(): void {
  const id = activeTplId.value
  if (!id) return
  const name = template.value?.name ?? ''
  workflow.remove(id)
  const next = workflow.templates[0]?.id ?? null
  selTplId.value = next
  emit('update:templateId', next)
  message.success(`已删除「${name}」`)
}

/**
 * 主体延后一帧挂载。
 *
 * 五段参数一次性要铺七百多个节点（实测一次挂载 ≈ 200ms 的主线程阻塞）。
 * 放在点击的同一帧里，就是「点了参数 → 页面先僵一下」——机器慢、底下页面
 * 还挂着试拍台的时候，这一下能长到让人以为死了。现在先画弹窗空壳，下一帧
 * 再挂主体：点击这一刻只花一两毫秒。
 */
const bodyReady = ref(false)

watch(
  () => props.show,
  (show) => {
    if (!show) {
      bodyReady.value = false
      return
    }
    // 每次打开都按当前上下文重新解析一次，避免停在上次关掉时的那份模板上
    selTplId.value = props.templateId ?? workflow.active?.id ?? null
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (props.show) bodyReady.value = true
      })
    )
  }
)

// 宿主（TemplatesView 顶部下拉）改模板时跟着走；交付页没传这个 prop，不会触发
watch(
  () => props.templateId,
  (id) => {
    if (id) selTplId.value = id
  }
)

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
    if (snap.ok) {
      const names = snap.devices.map((d) => `卡${d.index} ${d.name}`).join('、')
      message.success(`在线 · 暴露 ${snap.devices.length} 张${names ? `：${names}` : ''}`, {
        duration: 6000
      })
    } else {
      message.warning(snap.detail || '连不上这台 h3svc', { duration: 8000 })
    }
  } finally {
    serverBusy.value = false
  }
}

const serverValue = computed<string | null>(() => {
  const id = run.targetServerId
  return id && run.servers.some((s) => s.id === id) ? id : null
})

/** 「打到哪台」是全局落点（服务清单里选），不随模板复制 */
function onPickServer(id: string | null): void {
  run.selectTarget(id)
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
  nameDraft.value = template.value?.name ?? ''
  baseDraft.value = effectiveBase.value ?? ''
}

// 换模板、换机器（下拉选了一台）都要把草稿对齐到真实值
watch(() => `${template.value?.id ?? ''}|${effectiveBase.value ?? ''}`, syncDrafts, { immediate: true })

/** 模板名是全局元数据，改名直接改模板本身 */
function commitName(): void {
  const t = template.value
  if (!t) return
  const next = nameDraft.value.trim()
  if (!next) {
    nameDraft.value = t.name
    return
  }
  if (next !== t.name) workflow.rename(t.id, next)
}

/** 手填地址 = 脱离清单：清掉落点选择，改用这份地址 */
function commitBase(): void {
  const next = baseDraft.value.trim()
  if (next === (effectiveBase.value ?? '').trim()) return
  eff.patchConfig({ baseUrl: next, serverId: undefined })
  run.selectTarget(null)
}

/* ------------------------------ 保存 ------------------------------ */

/**
 * 保存模板：把这一集当前生效的整份参数写回全局模板。
 * 没点这个之前，本集改动不影响别的集，模板本体也不动。
 */
async function save(): Promise<void> {
  commitName()
  commitBase()
  if (!eff.saveTemplate()) {
    message.warning('没有可保存的改动')
    return
  }
  await workflow.flush()
  message.success(`已写入模板「${template.value?.name ?? ''}」`)
}
</script>

<template>
  <n-modal
    v-model:show="showProxy"
    preset="card"
    title="模板参数"
    style="width: 1080px; max-width: calc(100vw - 32px)"
    :auto-focus="false"
    mask-closable
    close-on-esc
    @close="closeSelf"
  >
    <template #header-extra>
      <span class="rcd-sub">一采 · 二采 · 选卡 · 模型配置 · 通用节点</span>
    </template>

    <!-- 模板：④ 模型配置 / ⑤ 通用节点与统一运行参数都写进这一份；全局唯一 -->
    <div class="rcd-tpl">
      <span class="rcd-label">模板</span>
      <n-select
        class="rcd-tpl-sel"
        size="small"
        :value="activeTplId"
        :options="templateOptions"
        placeholder="选择模板"
        @update:value="onPickTemplate"
      />
      <div class="rcd-tpl-btns">
        <n-button size="tiny" @click="createTemplate">＋ 新建</n-button>
        <n-button size="tiny" :disabled="!activeTplId" @click="copyTemplate">复制</n-button>
        <n-popconfirm v-if="activeTplId" @positive-click="removeTemplate">
          <template #trigger>
            <n-button size="tiny" type="error" ghost>删除</n-button>
          </template>
          删除「{{ template?.name }}」？这份模板的参数会一并删除，已在跑的任务不受影响。
        </n-popconfirm>
      </div>
      <span class="rcd-tpl-hint">
        {{ hasEpisode ? '改动先留本集，点「保存模板」才写回全局模板' : '当前不在某一集里，改动直接写入全局模板' }}
      </span>
    </div>

    <template v-if="cfg">
      <!-- 身份：名字 + 服务指向 + 地址 -->
      <div class="rcd-identity">
        <label class="rcd-f">
          <span class="rcd-label">模板名</span>
          <n-input
            size="small"
            :value="nameDraft"
            placeholder="给这份模板起个名"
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
          在线 · 队列 {{ selLive.queuePending }} 待跑
          <template v-if="selLive.queueRunning"> · 正在跑 {{ selLive.queueRunning }}</template>
          <template v-if="selLive.cards != null"> · 可见 {{ selLive.cards }} 卡</template>
        </template>
        <template v-else>连不上（{{ selLive.detail || '没有响应' }}）—— 提交会失败，换一台或先探活</template>
      </div>

      <!-- 五段：与交付页「统一运行参数」同一份组件；延后一帧挂，打开不卡 -->
      <div class="rcd-body">
        <UnifiedRunParams
          v-if="bodyReady"
          :config="cfg"
          :template="template"
          :episode-id="episodeId"
          :template-id="activeTplId"
        />
        <div v-else class="rcd-wait">
          <span class="rcd-wait-line" v-for="i in 4" :key="i" />
        </div>
      </div>
    </template>
    <p v-else class="rcd-empty">还没有模板 —— 先在模板库导入或新建一份。</p>

    <template #footer>
      <div class="rcd-foot">
        <span class="rcd-save-state" :class="{ busy: workflow.saving }">
          {{
            workflow.saving
              ? '正在写盘…'
              : hasEpisode
                ? '改动已实时保留在本集，点「保存模板」才写回全局模板'
                : '改动直接写入全局模板'
          }}
        </span>
        <n-button size="small" @click="closeSelf">关闭</n-button>
        <n-button
          v-if="hasEpisode"
          size="small"
          type="primary"
          :disabled="!cfg || !isDirty"
          :loading="workflow.saving"
          @click="save"
        >
          保存模板
        </n-button>
      </div>
    </template>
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
.rcd-tpl {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}
.rcd-tpl-sel {
  width: 280px;
  flex: 0 0 auto;
}
.rcd-tpl-btns {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}
.rcd-tpl-hint {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-sm);
  color: var(--muted);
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
