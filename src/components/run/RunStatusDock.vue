<script setup lang="ts">
/**
 * 全局运行状态浮窗。
 *
 * 为什么要有它：运行是一跑几十分钟的事，人不可能一直守在「运行台」 —
 * 实际动线是提交完就回剧本台改下一集。以前回去之后**状态就彻底消失了**，
 * 想知道跑完没有只能反复切页面。这个浮窗把同一份 `run.jobs` 挂在右下角，
 * 在任何页面都能看到「第几段 / 多少 % / 跑了多久」。
 *
 * 几条刻意的克制：
 *   - 只在有活时出现。空闲、或者结束超过 2 分钟，就整块消失 ——
 *     常驻一个"上次运行 3 天前"的角标，很快就会被当成噪音忽略。
 *   - 运行台整页不出现（2026-11-05 三页合一后是同一个 `studio` 路由）：
 *     那一页的页头和「运行状态」块就是进度台，右下角再挂一个小的纯属重复。
 *   - 不自己起轮询。数据来自 run store 读的那份**后端任务表**（store 里按
 *     有没有活跃任务自适应 2s / 20s）；这里只负责显示，不新增一条会和它抢状态的数据源。
 *   - 未登录不读任务表。登录页也会挂载 App，这时候去读任务是必然 401 的。
 *
 * 只有"当前时刻"是这里自己的：每秒 +1，让耗时和「N 秒前」会自己动。
 */
import { computed, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NButton } from 'naive-ui'
import { useRunStore, type RunJob } from '@/stores/run'
import { useHubStore } from '@/stores/hub'
import { useAuthStore } from '@/stores/auth'
import { aggregate, isActiveStatus, phaseText, recentFinish } from '@/domain/runStatus'
import { hubIsActive } from '@/domain/hubStatus'
import type { HubJob } from '@/domain/hubJob'
import { serverByUrl, shortHost } from '@/domain/comfyServer'
import RunJobRow from './RunJobRow.vue'
import HubJobRow from './HubJobRow.vue'

const route = useRoute()
const router = useRouter()
const run = useRunStore()
const hub = useHubStore()
const auth = useAuthStore()

/** 展开 / 收起。默认收起 —— 它是个角标，不是面板 */
const open = ref(false)
/** 每秒推一格：耗时、合进度、"N 秒前"都靠它自己走 */
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null

const visible = computed(() => route.name !== 'login' && route.name !== 'studio')
const agg = computed(() => aggregate(run.jobs))
const activeJobs = computed(() => run.jobs.filter((j) => isActiveStatus(j.status)))
const justDone = computed(() => (agg.value.count ? null : recentFinish(run.jobs, now.value)))
/**
 * 聚合队列里在排/在跑的那几条。
 *
 * 出图、写提示词也挂进这个角标：它们的活儿同样是"后端在干、浏览器只是看一眼"，
 * 用户提交完就会回剧本台改下一集 —— 这时候右下角那句话是唯一还能看见的痕迹。
 * 只列在排的，不列留档：几十张图的批量跑完后留一堆绿勾反而盖掉真正在跑的。
 */
const activeHub = computed(() => hub.jobs.filter(hubIsActive))
const headHub = computed(() => activeHub.value[0] ?? null)

/** 收起时只报最要紧的那一条：谁在跑 / 到哪了 */
const head = computed(() => (activeJobs.value[0] as RunJob | undefined) ?? null)
/** 多台机器时，收起态也要说清「哪台在跑」 */
const headServerName = computed(() =>
  head.value && run.servers.length > 1
    ? serverByUrl(run.servers, head.value.baseUrl)?.name || shortHost(head.value.baseUrl)
    : ''
)

/** 展开时列哪些：优先在跑的，没有就列刚结束的那一条 */
const listJobs = computed<RunJob[]>(() => {
  if (activeJobs.value.length) return activeJobs.value
  return justDone.value ? [justDone.value] : []
})

/**
 * 按机器分组。
 *
 * 几台 h3svc 并行的时候，「3 个任务在跑」这种汇总没有意义 —— 用户要知道的是
 * 「4090 上跑了两个、A100 空着」。只有一台机器时不出组标题，免得给常规场景
 * 平白加一行噪音。
 */
const jobGroups = computed(() => {
  const map = new Map<string, { key: string; name: string; jobs: RunJob[] }>()
  for (const job of listJobs.value) {
    const key = job.baseUrl || ''
    let g = map.get(key)
    if (!g) {
      const server = serverByUrl(run.servers, key)
      g = { key, name: server?.name || shortHost(key) || '未知服务', jobs: [] }
      map.set(key, g)
    }
    g.jobs.push(job)
  }
  return [...map.values()]
})
const multiServer = computed(() => jobGroups.value.length > 1)

/** 有活、或刚结束（2 分钟内），才露头 */
const show = computed(
  () => visible.value && (agg.value.count > 0 || !!justDone.value || activeHub.value.length > 0)
)

function startTimer() {
  if (timer) return
  timer = setInterval(() => {
    now.value = Date.now()
  }, 1000)
}
function stopTimer() {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

function openRun(episodeId?: string) {
  if (episodeId) router.push(`/p/${episodeId}`)
  else router.push('/studio?view=comfy')
}
/** 展开态底部那个入口：去运行台的出片任务列表（跨集，含看守状态） */
function toStatusPage() {
  void router.push('/studio?view=comfy')
}

/**
 * 挂载即读一次任务表：只有登录之后才读（未登录必然 401）。
 * 路由守卫会在首屏导航时刷新登录态，所以这里 watch 而不是 onMounted 里读一次 ——
 * 首次挂载时 isLoggedIn 往往还是 false。
 *
 * `run.load()` 顺手把轮询起起来了：有活跃任务 2 秒读一次，全静了 20 秒。
 * 刷新页面不再有"运行中 0%"的假象 —— 任务表在后端，读回来就是真实状态。
 */
watch(
  () => auth.isLoggedIn,
  async (yes) => {
    if (!yes) return
    await run.load()
    startTimer()
  },
  { immediate: true }
)

/**
 * 有任务刚变成「出错」时自动展开一次。
 *
 * 这是唯一值得打断用户的时刻：他在别的页面改稿，任务静默失败了，
 * 不展开的话要等他自己想起来去看。只展开、不弹窗，不挡手。
 */
const seen = new Map<string, string>()
watch(
  () => run.jobs.map((j) => `${j.id}:${j.status}`),
  (list) => {
    let fresh = false
    for (const key of list) {
      const [id, status] = key.split(':')
      if (status === 'error' && seen.has(id) && seen.get(id) !== 'error') fresh = true
      seen.set(id, status)
    }
    if (fresh) open.value = true
  }
)

/** 标题栏跟着进度走：切到别的标签页时也能一眼看到跑完没有 */
const BASE_TITLE = '剧本台'
/** index.html 里的原标题：空闲时要原样还回去，不能把人家改成光秃秃四个字 */
const originalTitle = typeof document === 'undefined' ? BASE_TITLE : document.title

watch(
  [() => agg.value.percent, () => agg.value.count, () => activeHub.value.length, show],
  () => {
    if (typeof document === 'undefined') return
    if (show.value && agg.value.count) {
      document.title = agg.value.known
        ? `[${agg.value.percent}%] 运行中 · ${BASE_TITLE}`
        : `[排队] 运行中 · ${BASE_TITLE}`
    } else if (show.value && activeHub.value.length) {
      document.title = `[队列 ${activeHub.value.length}] ${headHub.value?.label || '模型调用'} · ${BASE_TITLE}`
    } else if (show.value && justDone.value) {
      document.title = `[完成] ${BASE_TITLE}`
    } else {
      document.title = originalTitle
    }
  },
  { immediate: true }
)

async function stop(job: RunJob) {
  await run.interrupt(job.id)
}

async function cancelHub(job: HubJob) {
  try {
    await hub.cancel(job.id)
  } catch {
    /* 取消失败由控制台页说，角标不弹窗 */
  }
}

onUnmounted(() => {
  stopTimer()
  if (typeof document !== 'undefined') document.title = originalTitle
})
</script>

<template>
  <div v-if="show" class="dock" :class="{ open }">
    <!-- 收起态：一条任务的一句话 -->
    <button v-if="!open" type="button" class="dock-pill" title="点开看运行详情" @click="open = true">
      <span
        class="dock-dot"
        :class="{ pulse: agg.running || activeHub.length, done: !agg.count && !activeHub.length }"
      />
      <span class="dock-body">
        <span class="dock-line1">
          <template v-if="agg.count">
            <b>{{ agg.running ? '运行中' : '排队中' }}</b>
            <span class="muted"> · {{ head?.episodeName || head?.episodeId || '任务' }}</span>
            <span v-if="headServerName" class="muted"> · {{ headServerName }}</span>
          </template>
          <template v-else-if="activeHub.length">
            <b>{{ headHub?.status === 'running' ? '正在出图' : '排队出图' }}</b>
            <span class="muted"> · {{ headHub?.label || '模型调用' }}</span>
          </template>
          <template v-else>
            <b>刚刚{{ justDone?.status === 'error' ? '出错' : '完成' }}</b>
          </template>
        </span>
        <span class="dock-line2">
          <template v-if="agg.count">
            <template v-if="agg.known">{{ agg.percent }}%</template>
            <template v-else>{{ agg.count }} 个待开跑</template>
            <template v-if="head && phaseText(head)"> · {{ phaseText(head) }}</template>
            <template v-if="agg.count > 1"> · {{ agg.count }} 个任务</template>
          </template>
          <template v-else-if="activeHub.length">
            <template v-if="headHub?.status === 'queued'">排第 {{ headHub.queuePosition || 1 }} 位</template>
            <template v-else>{{ headHub?.progress?.phaseLabel || '正在跑' }}</template>
            · 共 {{ activeHub.length }} 条 · 关掉页面也照跑
          </template>
          <template v-else>{{ justDone?.outputs?.length ?? 0 }} 个产物 · 点开看</template>
        </span>
      </span>
      <span class="dock-chev">‹</span>
      <span v-if="agg.count" class="dock-progress" :style="{ width: `${agg.percent}%` }" />
    </button>

    <!-- 展开态：逐条任务 -->
    <div v-else class="dock-card">
      <header class="dock-head">
        <span class="dock-title">
          {{ agg.count ? `运行中 · ${agg.count} 个任务` : activeHub.length ? `聚合队列 · ${activeHub.length} 条` : '最近一次运行' }}
        </span>
        <button type="button" class="dock-x" title="收起" @click="open = false">×</button>
      </header>
      <div class="dock-list">
        <HubJobRow
          v-for="job in activeHub"
          :key="job.id"
          :job="job"
          :now="now"
          compact
          @open="openRun(job.episodeId)"
          @stop="cancelHub(job)"
          @apply="hub.retryApply(job.id)"
          @forget="hub.forget(job.id)"
        />
        <template v-for="g in jobGroups" :key="g.key">
          <div v-if="multiServer" class="dock-group">
            <span class="dock-group-name">{{ g.name }}</span>
            <span class="muted">{{ g.jobs.length }} 条</span>
          </div>
          <RunJobRow
            v-for="job in g.jobs"
            :key="job.id"
            :job="job"
            :now="now"
            compact
            @open="openRun(job.episodeId)"
            @stop="stop(job)"
          />
        </template>
      </div>
      <footer class="dock-foot">
        <n-button size="tiny" quaternary @click="toStatusPage">任务列表</n-button>
        <span class="muted dock-src">后端在盯 · 关掉页面也照跑</span>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.dock {
  position: fixed;
  right: 18px;
  bottom: 18px;
  /* 低于 naive-ui 的 modal / drawer（2000+），弹窗打开时它会乖乖待在下面 */
  z-index: 900;
}

/* ------------------------------- 收起态 ------------------------------- */
.dock-pill {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 208px;
  max-width: 300px;
  padding: 9px 12px 11px;
  overflow: hidden;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 10px;
  box-shadow: var(--shadow);
  cursor: pointer;
  text-align: left;
  font: inherit;
  color: var(--text);
}
.dock-pill:hover {
  border-color: var(--click-line);
  background: var(--click-bg);
}
.dock-dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
}
.dock-dot.pulse {
  animation: dock-pulse 1.6s ease-in-out infinite;
}
.dock-dot.done {
  background: var(--ok);
}
@keyframes dock-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 rgba(59, 110, 245, 0.35);
  }
  50% {
    box-shadow: 0 0 0 5px rgba(59, 110, 245, 0);
  }
}
.dock-body {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  flex: 1 1 auto;
}
.dock-line1 {
  font-size: var(--fs-base);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dock-line1 b {
  font-weight: 600;
}
.dock-line2 {
  font-size: var(--fs-base);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.dock-chev {
  flex: 0 0 auto;
  color: var(--muted);
  font-size: 14px;
  line-height: 1;
  transform: rotate(180deg);
}
/* 底边那一条细进度：不占高度，扫一眼就知道大概到哪 */
.dock-progress {
  position: absolute;
  left: 0;
  bottom: 0;
  height: 2px;
  background: var(--accent);
  transition: width 0.4s ease;
}

/* ------------------------------- 展开态 ------------------------------- */
.dock-card {
  width: 320px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 10px;
  box-shadow: var(--shadow);
  overflow: hidden;
}
.dock-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 9px 12px;
  border-bottom: 1px solid var(--line);
}
.dock-title {
  font-size: 12.5px;
  font-weight: 600;
}
.dock-x {
  border: 1px solid var(--click-line);
  border-radius: 4px;
  background: var(--click-bg);
  color: var(--click-ink);
  font-size: var(--fs-base);
  font-weight: 600;
  line-height: 16px;
  cursor: pointer;
  padding: 0 5px;
}
.dock-x:hover {
  color: var(--err-ink);
  border-color: var(--err-line);
  background: var(--err-soft);
}
.dock-list {
  padding: 4px 8px;
  max-height: 260px;
  overflow-y: auto;
}
/* 多台机器时的分组小标题：只在该分组不是唯一一组时出现 */
.dock-group {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 4px 2px;
  font-size: var(--fs-base);
  color: var(--muted);
}
.dock-group-name {
  font-weight: 600;
  color: var(--text);
}
.dock-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-top: 1px solid var(--line);
  background: var(--panel-2);
}
.dock-src {
  font-size: var(--fs-sm);
  white-space: nowrap;
}
</style>
