<script setup lang="ts">
/**
 * 运行页。
 *
 * 左侧常驻参数（RunConfigPanel 自带"配置列表 + 参数"），右侧是运行台。
 * 以前还挂过一个「导演台」侧栏 —— 那是 ComfyUI 导演节点的原生动作面板
 * （读规格 / 段片段），剧本台已经改走 h3svc，不再有那条连路。
 *
 * 「h3svc 连接 / 缓存分集」搬到顶栏的设置抽屉：那是配一次就不动的
 * 东西，占着第一屏只会把常用项挤下去。顶栏留一个状态灯就够。
 */
import { computed, onMounted, ref } from 'vue'
import { NButton, NDrawer, NDrawerContent, useMessage } from 'naive-ui'
import RunConfigPanel from '@/components/run/RunConfigPanel.vue'
import RunJobsPanel from '@/components/run/RunJobsPanel.vue'
import SettingsDrawer from '@/components/run/SettingsDrawer.vue'
import { useRunStore } from '@/stores/run'
import { useWorkflowStore } from '@/stores/workflow'
import { useStorageStore } from '@/stores/storage'

const run = useRunStore()
const workflow = useWorkflowStore()
const storage = useStorageStore()
const message = useMessage()

const showSettings = ref(false)

const statusKind = computed(() => {
  if (run.online === true) return 'ok'
  if (run.online === false) return 'bad'
  return ''
})

const statusText = computed(() => {
  if (run.online === true) return 'h3svc 已连上'
  if (run.online === false) return 'h3svc 未连上'
  return '未探测'
})

function openSettings() {
  showSettings.value = true
}

onMounted(async () => {
  await storage.init()
  if (!storage.ready) {
    message.warning('连不上 Python 后端，运行页不可用')
    return
  }
  await workflow.load()
  await run.load()
})
</script>

<template>
  <div class="runview">
    <!-- 一级 page-head 由 StudioView 提供；这里只留连接灯与本块设置入口 -->
    <div class="view-toolbar">
      <div class="page-head-right">
        <span
          class="status-dot"
          :class="statusKind"
          :title="`${run.active?.baseUrl ?? ''}　点开可改地址`"
          style="cursor: pointer"
          @click="openSettings"
        >
          {{ statusText }}
        </span>
        <span
          v-if="run.running.length"
          class="tag-chip"
          style="background: var(--accent-soft); color: var(--accent)"
        >
          {{ run.running.length }} 个在跑
        </span>
        <n-button size="small" @click="openSettings">设置</n-button>
      </div>
    </div>

    <div class="rv-body">
      <div v-if="!storage.ready" class="rv-block">
        连不上 Python 后端。在项目目录运行
        <code>python server/app.py</code>（地址 <span class="mono">{{ storage.baseUrl }}</span>）后重试。
      </div>

      <template v-else>
        <RunConfigPanel class="rv-cfg" />

        <aside class="rv-side">
          <div class="rv-side-body">
            <RunJobsPanel compact />
          </div>
        </aside>
      </template>
    </div>

    <n-drawer v-model:show="showSettings" :width="520" placement="right">
      <n-drawer-content title="运行设置" :native-scrollbar="false">
        <SettingsDrawer />
      </n-drawer-content>
    </n-drawer>
  </div>
</template>

<style scoped>
.runview {
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.rv-body {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: stretch;
}
.rv-cfg {
  flex: 1 1 auto;
  min-width: 0;
}
.rv-side {
  flex: 0 0 auto;
  width: 420px;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-left: 1px solid var(--line);
  background: var(--panel-2);
}
.rv-side-head {
  flex: 0 0 auto;
  padding: 9px 12px;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}
.rv-side-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
}
.rv-block {
  padding: 40px 20px;
  font-size: 13px;
  color: var(--muted);
  line-height: 1.8;
}
code {
  font-family: var(--mono);
  font-size: var(--fs-base);
  background: var(--hover);
  padding: 0 4px;
  border-radius: 4px;
}
</style>
