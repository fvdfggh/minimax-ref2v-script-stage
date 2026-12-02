<script setup lang="ts">
/**
 * 运行台（任务工作面）。
 *
 * ★ 2026-11-06 改造：
 *   - 「工作流控制台」整块撤掉 —— 模板与参数统一由剧本台的交付 tab 管理。
 *     ConsoleView / RunView 那一批 ComfyUI 时代的页面已随之删除（无路由、
 *     无引用），导入 API 基线、本机扫描、全部参数浏览器都不再存在。
 *   - 「运行状态」整块撤掉 —— 它原来把 ComfyUI 和聚合模型两条队列混在一屏里。
 *     现在改成两个并列 pill，各自一张任务列表，点条目看单条详情。
 *   - 运行配置 / 提交也退出运行台（交付 tab 已经有「开始生成 N 段」），
 *     这一页只读任务表，是纯「列表 + 详情」。
 *
 * ★ 两条队列互不影响：runwatch.py(/api/run/*) 与 hubwatch.py(/api/hub/*)
 *   是后端两条独立线程、两张任务表。前端两个视图各自 load / 轮询 / 筛选 /
 *   刷新 / 报错，互不引用对方 store；其中一个读不到，另一个照常显示。
 *
 * ★ 为什么用 query 而不是子路由：两块是同一个工作面里的视图；旧路径
 *   /console /run /status 全部重定向到 comfy，历史跳转不会断。
 *
 * ★ 两张列表 v-show 常驻（不销毁内容）：切 pill 不重建实例，各自的筛选、
 *   选中详情、滚动位置都留着。active 决定谁读队列、谁跑秒表 —— 一次只有
 *   一张在轮询；整页被 KeepAlive 缓存失活时两张一起停，切回来只刷自己那条。
 */
import { ref, watch, computed, onActivated } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NRadioButton, NRadioGroup } from 'naive-ui'
import TopTabs from '@/components/TopTabs.vue'
import ComfyRunsView from '@/views/ComfyRunsView.vue'
import HubRunsView from '@/views/HubRunsView.vue'
import { useRunStore } from '@/stores/run'
import { useHubStore } from '@/stores/hub'
import { useViewActive } from '@/composables/keepAliveView'

const route = useRoute()
const router = useRouter()
const run = useRunStore()
const hub = useHubStore()

/** 只认 comfy / hub，其余（含旧路径带过来的杂 query）一律落到 ComfyUI 列表 */
function readView(): string {
  return route.query.view === 'hub' ? 'hub' : 'comfy'
}

const view = ref<string>(readView())
/** 整页实例保活：失活时不响应地址栏，也不往地址栏写 */
const activated = useViewActive()

// 浏览器前进/后退、或者别处 router.push('/run') 被重定向过来时，跟着 query 走。
// 失活实例的 route 仍是全局响应式对象，不挡住会把「上次停在哪个列表」冲掉。
watch(
  () => route.query.view,
  () => {
    if (!activated.value || route.name !== 'studio') return
    const v = readView()
    if (view.value !== v) view.value = v
  }
)
// 点 pill 时把当前块写回地址栏：刷新还在这一块，也能直接把链接发给人。
watch(view, (v) => {
  if (!activated.value || route.name !== 'studio') return
  if (route.query.view === v) return
  void router.replace({ name: 'studio', query: { view: v } })
})
// 从别处显式带 ?view= 跳进来时跟着走；光秃秃的 /studio = 回到上次那一块。
// 失活期间 query 变过、watch 不会补触发，所以激活时自己对齐一次。
onActivated(() => {
  const q = route.query.view
  if ((q === 'comfy' || q === 'hub') && view.value !== q) view.value = q
})

/** 两个队列的活跃数分开算、分开显示，不合成一个「在跑 N」 */
const comfyRunning = computed(() => run.running.length)
const hubRunning = computed(() => hub.active.length)
</script>

<template>
  <div class="studio">
    <header class="page-head">
      <!--
        一级导航和两个列表 pill 排在同一条左侧链上：品牌 → 工作面 → 队列。
        以前这两个 pill 挂在 page-head-right（右上角），和下面的左列表首尾不接。
        竖线只分层级，不分左右。
      -->
      <div class="page-head-left">
        <span class="page-brand">运行台</span>
        <TopTabs />
        <span class="page-head-sep" />
        <n-radio-group v-model:value="view" size="small">
          <n-radio-button value="comfy">
            出片运行<template v-if="comfyRunning">（{{ comfyRunning }}）</template>
          </n-radio-button>
          <n-radio-button value="hub">
            聚合模型运行<template v-if="hubRunning">（{{ hubRunning }}）</template>
          </n-radio-button>
        </n-radio-group>
      </div>
    </header>

    <div class="studio-body">
      <ComfyRunsView v-show="view === 'comfy'" :active="activated && view === 'comfy'" />
      <HubRunsView v-show="view === 'hub'" :active="activated && view === 'hub'" />
    </div>
  </div>
</template>

<style scoped>
.studio {
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
/* 一级导航和队列 pill 的分层线：只说明「这是下一级」，不把 pill 推到右边 */
.page-head-sep {
  width: 1px;
  height: 20px;
  margin: 0 6px 0 2px;
  background: var(--line);
  flex: 0 0 auto;
}
.studio-body {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: stretch;
  overflow: hidden;
}
/* 两个子视图的根容器都自带 height:100%；这里补一个 flex 宽度，避免窄窗口挤压 */
.studio-body > * {
  flex: 1 1 auto;
  min-width: 0;
}
</style>
