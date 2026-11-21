<script setup lang="ts">
/**
 * 运行状态控制台（全局菜单里那一页）。
 *
 * 为什么单独一页：视频生成一跑几十分钟，而「这一跑现在到底怎么样」原来是
 * 分散在三处的 —— 运行页的任务卡（要先选集才能看见）、右下角浮窗（只有两行）、
 * 首页状态卡（只给在跑的）。等片的人真正想问的是另外几个问题：
 *
 *   后端连上了哪几台 ComfyUI？进度通道还活着吗？
 *   上一次错误是什么？（连不上时用户只会看到"运行中 0%"，不知道是没人上报）
 *   跨集的所有任务，谁在跑、谁跑完了、谁失败了？
 *
 * 这些数据现在全在后端（`server/runwatch.py`）那份任务表里 —— 下单、连 /ws、
 * 收产物都是它的事，所以这一页读的是 `GET /api/run/jobs` + `/api/run/watch`，
 * 和集、和页面都无关。浏览器关掉它照样跑，这一页只是把那台"永不下班的人"
 * 的工作摊开给人看。
 *
 * ★ 样式契约：一级导航（剧本台 / 运行台）与三块切换由 StudioView 的页头负责；
 *   这一块自己的任务筛选才是页内子视图，用 pill。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { NAlert, NButton, NEmpty, NRadioButton, NRadioGroup, NSpin, useMessage } from 'naive-ui'
import RunJobRow from '@/components/run/RunJobRow.vue'
import HubJobRow from '@/components/run/HubJobRow.vue'
import { useRunStore } from '@/stores/run'
import { useHubStore } from '@/stores/hub'
import { useStorageStore } from '@/stores/storage'
import { aggregate, isActiveStatus, sinceLabel, statusOf } from '@/domain/runStatus'
import { hubIsActive } from '@/domain/hubStatus'
import { needsApply, type HubJob } from '@/domain/hubJob'
import type { RunJob } from '@/domain/runJob'

type Filter = 'all' | 'active' | 'finished'

const router = useRouter()
const run = useRunStore()
const hub = useHubStore()
const storage = useStorageStore()
const message = useMessage()

const filter = ref<Filter>('all')
const hubFilter = ref<Filter>('all')
/** 当前时刻：耗时和「N 秒前」要自己动，读数本身由 store 的轮询推 */
const now = ref(Date.now())
let tickTimer: ReturnType<typeof setInterval> | null = null

const agg = computed(() => aggregate(run.jobs))
const activeJobs = computed(() => run.jobs.filter((j) => isActiveStatus(j.status)))
const shownJobs = computed(() => {
  if (filter.value === 'active') return activeJobs.value
  if (filter.value === 'finished') return run.jobs.filter((j) => !isActiveStatus(j.status))
  return run.jobs
})

const hubActive = computed(() => hub.jobs.filter((j) => hubIsActive(j)))
/**
 * 队列自述那一行小字。
 *
 * 「一次只让一条占卡」要写出来：这是单卡的正确用法，不是偷懒 ——
 * 看到"排着 3 条却没并行"的人会以为队列坏了，所以这一行提前解释掉。
 */
const watch2Note = computed(() => {
  const w = hub.watch
  if (!w) return hub.readError ? '读不到' : '正在读…'
  return w.running
    ? `正在跑「${w.runningLabel || w.runningKind}」· 后面排 ${w.pending} 条 · 一次只占一张卡`
    : `空闲 · 一次只占一张卡（装一次模型，剩下的共用）`
})
const shownHubJobs = computed(() => {
  if (hubFilter.value === 'active') return hubActive.value
  if (hubFilter.value === 'finished') return hub.jobs.filter((j) => !hubIsActive(j))
  return hub.jobs
})

/* ------------------------------ 看守那一盏灯 ------------------------------ */

const watch = computed(() => run.watch)

/**
 * 每台 ComfyUI 一行：连着 / 断了 / 还没连过。
 *
 * 「还没连过」是常态而不是异常 —— 看守只在有活跃任务时才去连进度通道，
 * 空闲时连上 60 秒就断开。所以这里不能把"没连"写成故障。
 */
const conns = computed(() => {
  const w = watch.value
  if (!w) return []
  const bases = new Set([...w.connected, ...Object.keys(w.connections ?? {})])
  return [...bases].map((base) => {
    const c = w.connections?.[base]
    const live = w.connected.includes(base)
    return {
      base,
      live,
      label: live ? '连着' : c?.closed ? '已断开' : '空闲（没活就不连）',
      detail: live ? '' : c?.detail || ''
    }
  })
})

/** 顶部一句话：先看有没有活，再看百分比可不可信 */
const summary = computed(() => {
  const w = watch.value
  if (!storage.ready) return '连不上剧本台后端，读不到运行状态'
  const parts: string[] = []
  if (hubActive.value.length) {
    const r = hub.running
    parts.push(
      r
        ? `聚合队列 ${hubActive.value.length} 条 · 正在跑「${r.label || r.kind}」`
        : `聚合队列排着 ${hubActive.value.length} 条`
    )
  }
  if (w && !w.ok) parts.push('后端看守没起来')
  else if (agg.value.count)
    parts.push(
      agg.value.known
        ? `${agg.value.count} 个视频在跑 · 合计 ${agg.value.percent}%`
        : `${agg.value.count} 个视频在跑 · 等第一条进度`
    )
  if (parts.length) return parts.join(' ｜ ')
  if (run.watchError) return '读不到后端任务表'
  if (!w) return '正在读后端…'
  return `空闲 · 视频留档 ${w.total} 条 · 聚合留档 ${hub.jobs.length} 条`
})

function openEpisode(job: RunJob) {
  if (job.episodeId) void router.push(`/p/${job.episodeId}`)
  else void router.push('/studio?view=comfy')
}

async function stop(job: RunJob) {
  await run.interrupt(job.id)
  message.success('已让后端中断这一跑')
}

async function refresh() {
  await run.pollJobs()
  await hub.poll()
}

function openHubEpisode(job: HubJob) {
  if (job.episodeId) void router.push(`/p/${job.episodeId}`)
}

async function cancelHub(job: HubJob) {
  try {
    await hub.cancel(job.id)
    message.success('已让队列取消这一跑（正在跑的那次请求返回后就停，产物不会入库）')
  } catch (e) {
    message.error(e instanceof Error ? e.message : '取消失败')
  }
}

async function applyHub(job: HubJob) {
  await hub.retryApply(job.id)
  const after = hub.byId(job.id) ?? job
  if (hub.applyErrors[job.id]) message.error(hub.applyErrors[job.id])
  else if (needsApply(after)) message.warning('还有产物没入库，稍后会自动重试')
  else message.success('已重新登记进素材库')
}

onMounted(async () => {
  await storage.init()
  if (!storage.ready) return
  await Promise.all([run.load(), hub.load()])
  tickTimer = setInterval(() => {
    now.value = Date.now()
  }, 1000)
})

onUnmounted(() => {
  if (tickTimer) clearInterval(tickTimer)
})
</script>

<template>
  <div class="status-view">
    <!-- 一级 page-head 由 StudioView 提供；这里留一句话概括 + 本块操作 -->
    <div class="view-toolbar">
      <div class="page-head-right">
        <span class="rs-summary">{{ summary }}</span>
        <n-button size="small" @click="router.push('/studio?view=comfy')">发起新的一跑</n-button>
        <n-button size="small" @click="refresh">立刻读一次</n-button>
      </div>
    </div>

    <div class="rs-body">
      <div v-if="!storage.ready" class="rs-block">
        连不上 Python 后端。在项目目录运行
        <code>python server/app.py</code>（地址 <span class="mono">{{ storage.baseUrl }}</span>）后重试。
      </div>

      <template v-else>
        <!-- 看守：谁在维持这条连接 -->
        <section class="panel">
          <div class="panel-head">
            <span>后端看守</span>
            <span class="muted" style="font-size: var(--fs-base)">下单与进度通道都在这一条线程里</span>
          </div>
          <div class="panel-body rs-watch">
            <n-alert v-if="run.watchError" type="error" :bordered="false" size="small">
              读不到后端任务表：{{ run.watchError }}。
              这一跑的数据全在剧本台后端里（<span class="mono">server/runwatch.py</span>），
              后端重启到当前版本才有 —— 先
              <code>python server/app.py</code> 起来，再点上面的「立刻读一次」。
            </n-alert>
            <div v-if="!watch" class="row" style="gap: 8px; align-items: center">
              <n-spin :size="14" />
              <span class="muted">正在读后端…</span>
            </div>
            <template v-else>
              <dl class="rs-kv">
                <div>
                  <dt>进度通道 client_id</dt>
                  <dd class="mono">{{ watch.clientId || '—' }}</dd>
                </div>
                <div>
                  <dt>活跃 / 留档</dt>
                  <dd>{{ watch.active }} / {{ watch.total }}</dd>
                </div>
                <div>
                  <dt>正在盯的地址</dt>
                  <dd>
                    <template v-if="watch.waitingFor?.length">
                      <span v-for="b in watch.waitingFor" :key="b" class="mono rs-base">{{ b }}</span>
                    </template>
                    <span v-else class="muted">没有活跃任务，空闲时不连</span>
                  </dd>
                </div>
              </dl>
              <div v-if="conns.length" class="rs-conns">
                <div v-for="c in conns" :key="c.base" class="rs-conn">
                  <span class="rs-conn-dot" :class="{ live: c.live }" />
                  <span class="mono rs-base">{{ c.base }}</span>
                  <span class="muted">{{ c.label }}</span>
                  <span v-if="c.detail" class="rs-conn-detail">{{ c.detail }}</span>
                </div>
              </div>
              <n-alert v-if="watch.lastError" type="warning" :bordered="false" size="small">
                最后一次连接错误：{{ watch.lastError }}
              </n-alert>
            </template>
          </div>
        </section>

        <!-- 聚合模型队列：图 / 语音 / 提示词都从这一条串行通道过 -->
        <section class="panel" style="margin-top: 14px">
          <div class="panel-head">
            <span>聚合模型队列</span>
            <span class="muted" style="font-size: var(--fs-base)">
              {{ watch2Note }}
            </span>
            <n-radio-group v-model:value="hubFilter" size="small">
              <n-radio-button value="all">全部（{{ hub.jobs.length }}）</n-radio-button>
              <n-radio-button value="active">在排（{{ hubActive.length }}）</n-radio-button>
              <n-radio-button value="finished">已结束</n-radio-button>
            </n-radio-group>
          </div>
          <div class="panel-body rs-list">
            <n-alert v-if="hub.readError" type="error" :bordered="false" size="small">
              读不到聚合队列：{{ hub.readError }}。
              出图 / 语音 / 写提示词这些活现在退回浏览器直连（切页面会断），
              把后端升到当前版本（<span class="mono">server/hubwatch.py</span>）再点「立刻读一次」。
            </n-alert>
            <n-empty
              v-if="!shownHubJobs.length"
              :description="hub.readError ? '还没读到队列内容' : '这一档里没有模型调用'"
              style="padding: 28px 0"
            />
            <div v-for="job in shownHubJobs" :key="job.id" class="rs-item">
              <hub-job-row
                :job="job"
                :now="now"
                :apply-error="hub.applyErrors[job.id] || ''"
                @open="openHubEpisode"
                @stop="cancelHub"
                @apply="applyHub"
                @forget="hub.forget(job.id)"
              />
              <div class="rs-item-meta">
                <span class="muted mono">{{ job.hubBase }}{{ job.path }}</span>
                <span v-if="job.ms" class="muted">请求本身 {{ (job.ms / 1000).toFixed(1) }}s</span>
                <span v-if="job.timeoutSec" class="muted">超过 {{ job.timeoutSec }} 秒算失败</span>
                <span class="rs-spacer" />
                <n-button size="tiny" quaternary type="error" @click="hub.forget(job.id)">
                  从列表去掉
                </n-button>
              </div>
              <div v-if="job.logs?.length" class="rs-logs">
                <div v-for="(l, i) in job.logs.slice(-3)" :key="i" class="rs-log" :data-level="l.level">
                  <span class="muted mono">{{ new Date(l.t).toLocaleTimeString() }}</span>
                  <span>{{ l.text }}</span>
                </div>
              </div>
            </div>
            <div v-if="hub.jobs.length" class="row rs-foot">
              <n-button size="tiny" quaternary @click="hub.clearFinished()">清掉已结束的</n-button>
              <span class="muted" style="font-size: var(--fs-base)">
                「从列表去掉」只删队列里的记录；已经落盘的图还在项目素材目录里。
              </span>
            </div>
          </div>
        </section>

        <!-- 任务列表：跨集 -->
        <section class="panel" style="margin-top: 14px">
          <div class="panel-head">
            <span>运行任务</span>
            <n-radio-group v-model:value="filter" size="small">
              <n-radio-button value="all">全部（{{ run.jobs.length }}）</n-radio-button>
              <n-radio-button value="active">在跑（{{ activeJobs.length }}）</n-radio-button>
              <n-radio-button value="finished">已结束</n-radio-button>
            </n-radio-group>
          </div>
          <div class="panel-body rs-list">
            <n-empty v-if="!shownJobs.length" description="这一档里没有任务" style="padding: 28px 0" />
            <div v-for="job in shownJobs" :key="job.id" class="rs-item">
              <run-job-row :job="job" :now="now" @open="openEpisode" @stop="stop" />
              <div class="rs-item-meta">
                <span class="muted">{{ statusOf(job).text }}</span>
                <span class="muted mono">{{ job.promptId.slice(0, 8) }}</span>
                <span v-if="job.configName" class="muted">{{ job.configName }}</span>
                <span class="muted mono">{{ job.baseUrl }}</span>
                <span v-if="isActiveStatus(job.status)" class="muted">
                  {{ sinceLabel(job.progress.updatedAt, now) }}
                </span>
                <span v-else-if="job.outputs.length" class="muted">
                  {{ job.outputs.length }} 个产物
                </span>
                <span class="rs-spacer" />
                <n-button
                  v-if="job.status === 'done' || job.status === 'error' || job.status === 'interrupted'"
                  size="tiny"
                  quaternary
                  @click="run.refresh(job.id)"
                >
                  重取产物
                </n-button>
                <n-button size="tiny" quaternary type="error" @click="run.forget(job.id)">
                  从列表去掉
                </n-button>
              </div>
            </div>
            <div v-if="run.jobs.length" class="row rs-foot">
              <n-button size="tiny" quaternary @click="run.clearFinished()">清掉已结束的</n-button>
              <span class="muted" style="font-size: var(--fs-base)">
                「从列表去掉」只删剧本台的记录，ComfyUI 队列里该跑的还在跑。
              </span>
            </div>
          </div>
        </section>
      </template>
    </div>
  </div>
</template>

<style scoped>
.status-view {
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.rs-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 18px 48px;
}
.rs-summary {
  font-size: var(--fs-base);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.rs-block {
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
.rs-watch {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.rs-kv {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 8px 18px;
  margin: 0;
}
.rs-kv dt {
  font-size: var(--fs-base);
  color: var(--muted-3);
}
.rs-kv dd {
  margin: 1px 0 0;
  font-size: 12.5px;
  color: var(--text);
  word-break: break-all;
}
.rs-base {
  font-size: var(--fs-base);
}
.rs-conns {
  display: flex;
  flex-direction: column;
  gap: 4px;
  border-top: 1px dashed var(--line);
  padding-top: 8px;
}
.rs-conn {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-base);
}
.rs-conn-dot {
  flex: 0 0 auto;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--muted-3);
}
.rs-conn-dot.live {
  background: var(--ok);
}
.rs-conn-detail {
  color: var(--err);
  font-size: var(--fs-base);
}
.rs-list {
  padding: 4px 12px 10px;
}
.rs-item {
  border-bottom: 1px solid var(--line);
}
.rs-item:last-of-type {
  border-bottom: 0;
}
.rs-item-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 0 4px 8px 19px;
  font-size: var(--fs-base);
}
.rs-spacer {
  flex: 1 1 auto;
}
.rs-logs {
  padding: 0 4px 8px 19px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.rs-log {
  display: flex;
  gap: 8px;
  font-size: var(--fs-base);
  line-height: 1.5;
  color: var(--muted);
}
.rs-log[data-level='error'] {
  color: var(--err);
}
.rs-log[data-level='warn'] {
  color: var(--warn);
}
.rs-foot {
  gap: 10px;
  padding: 10px 4px 2px;
  border-top: 1px dashed var(--line);
  margin-top: 4px;
}
</style>
