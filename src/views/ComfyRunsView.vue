<script setup lang="ts">
/**
 * 出片任务列表（h3svc）+ 单条运行详情。
 *
 * ★ 这一页只碰 `stores/run.ts`（→ /api/run/* → server/runwatch.py）。
 *   聚合模型服务是另一条队列、另一个列表页（HubRunsView.vue），两边不共享
 *   store、筛选、刷新、计时器和错误态：一个读不到，另一个照常显示。
 *
 * 原来的「运行状态」页把两条队列混在一屏里，还顺带塞了后端看守的连接信息；
 * 现在看守状态收进这一页顶部那行状态灯，跨集任务就是左边这张列表。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useViewClock } from '@/composables/keepAliveView'
import { NButton, NEmpty, NRadioButton, NRadioGroup, useMessage } from 'naive-ui'
import { useRouter } from 'vue-router'
import { useRunStore } from '@/stores/run'
import { useStorageStore } from '@/stores/storage'
import RunOutputs from '@/components/run/RunOutputs.vue'
import ServerFleet from '@/components/run/ServerFleet.vue'
import {
  countsText,
  detailText,
  durationLabel,
  isActiveStatus,
  percentOf,
  stageText,
  statusOf
} from '@/domain/runStatus'
import { isTemplateJob, type RunJob } from '@/domain/runJob'

const run = useRunStore()
const storage = useStorageStore()
const router = useRouter()
const message = useMessage()

/** StudioView 用 v-show 保活两张列表：只有自己可见时才读队列、才跑时钟 */
const props = defineProps<{ active?: boolean }>()
const active = computed(() => props.active ?? true)

type Filter = 'all' | 'active' | 'finished'
const filter = ref<Filter>('all')
const selectedId = ref<string | null>(null)
const now = useViewClock(active)
let loaded = false

const activeJobs = computed(() => run.jobs.filter((j) => isActiveStatus(j.status)))
const shown = computed(() => {
  if (filter.value === 'active') return activeJobs.value
  if (filter.value === 'finished') return run.jobs.filter((j) => !isActiveStatus(j.status))
  return run.jobs
})
const selected = computed(() => run.jobs.find((j) => j.id === selectedId.value) ?? null)

/** 产物交给 RunOutputs 画：h3svc 这边多出来的是 subfolder，挂到文件名下面当备注 */
const selOutputs = computed(() =>
  (selected.value?.outputs ?? []).map((o) => ({
    kind: o.kind,
    filename: o.filename,
    url: o.url,
    hint: o.subfolder
  }))
)

const watchNote = computed(() => {
  if (!storage.ready) return '连不上剧本台后端'
  if (run.watchError) return `读不到后端任务表：${run.watchError}`
  const w = run.watch
  if (!w) return '正在读后端…'
  return w.ok
    ? `看守在线 · 进度通道 ${w.connected.length} 条连接 · 留档 ${w.total} 条`
    : '后端看守没起来'
})

/** 第一次站到屏幕上才读队列；之后再激活只刷一次，筛选和选中详情原样保留 */
async function ensureLoaded(): Promise<void> {
  if (!active.value) return
  if (loaded) {
    await run.pollJobs()
    return
  }
  loaded = true
  await storage.init()
  if (storage.ready) await run.load()
}
onMounted(() => void ensureLoaded())
watch(active, (on) => {
  if (on) void ensureLoaded()
})

function ts(v: number | null): string {
  return v ? new Date(v).toLocaleString() : '—'
}

async function refresh() {
  await run.pollJobs()
}

async function stop(job: RunJob) {
  await run.interrupt(job.id)
  message.success('已让后端中断这一跑')
}

function openEpisode(job: RunJob) {
  if (job.episodeId) void router.push(`/p/${job.episodeId}`)
}
</script>

<template>
  <div class="jobs-view">
    <!-- 筛选是这一页的视图切换，靠左起排；状态说明占中间，刷新是动作放最右 -->
    <div class="jv-toolbar">
      <n-radio-group v-model:value="filter" size="small">
        <n-radio-button value="all">全部（{{ run.jobs.length }}）</n-radio-button>
        <n-radio-button value="active">在跑（{{ activeJobs.length }}）</n-radio-button>
        <n-radio-button value="finished">已结束</n-radio-button>
      </n-radio-group>
      <span class="muted jv-note">{{ watchNote }}</span>
      <n-button size="small" @click="refresh">立刻读一次</n-button>
    </div>

    <!-- 几台 h3svc 各自的状态与队列：多机并行时，先看这里再决定打哪台 -->
    <ServerFleet v-if="storage.ready" :active="active" />

    <div v-if="!storage.ready" class="jv-block">
      连不上 Python 后端。在项目目录运行 <code>python server/app.py</code> 后重试。
    </div>

    <div v-else class="jv-body">
      <div class="jv-list">
        <n-empty v-if="!shown.length" description="这一档里没有任务" style="padding: 28px 0" />
        <div
          v-for="job in shown"
          :key="job.id"
          class="jv-row"
          :class="{ on: job.id === selectedId }"
          @click="selectedId = job.id"
        >
          <div class="jv-row-l1">
            <span class="jv-dot" :class="{ pulse: job.status === 'running' }" />
            <span class="jv-name" :title="job.episodeName || job.episodeId">{{
              job.episodeName || job.episodeId || '未命名'
            }}</span>
            <span v-if="isTemplateJob(job)" class="jv-tpl" title="镜头模板试拍 / 批量生成的任务，不绑任何一集的缓存">
              模板
            </span>
            <span class="jv-state mono">{{ statusOf(job).text }}</span>
          </div>
          <div class="jv-row-l2">
            <span class="muted">{{ detailText(job) || job.progress.phaseLabel || '准备中' }}</span>
            <span class="mono muted">{{ durationLabel(job, now) }}</span>
          </div>
          <div v-if="isActiveStatus(job.status)" class="jv-bar">
            <span :style="{ width: `${percentOf(job)}%` }"></span>
          </div>
        </div>
        <div v-if="run.jobs.length" class="jv-list-foot">
          <n-button size="tiny" quaternary @click="run.clearFinished()">清掉已结束的</n-button>
          <span class="muted">只删剧本台的记录，h3svc 队列里该跑的还在跑</span>
        </div>
      </div>

      <div class="jv-detail">
        <template v-if="selected">
          <div class="jv-detail-head">
            <div>
              <div class="jv-detail-title">
                {{ selected.episodeName || selected.episodeId || '未命名' }}
                <span v-if="isTemplateJob(selected)" class="jv-tpl" title="镜头模板试拍 / 批量生成的任务，不绑任何一集的缓存">
                  模板
                </span>
              </div>
              <div class="muted mono">{{ selected.id }}</div>
            </div>
            <span class="tag-chip">{{ statusOf(selected).text }}</span>
          </div>

          <div class="jv-kv">
            <div><span>状态</span><b>{{ statusOf(selected).text }}</b></div>
            <div><span>总进度</span><b class="mono">{{ percentOf(selected) }}%</b></div>
            <div><span>当前阶段</span><b>{{ stageText(selected) || '—' }}</b></div>
            <div><span>个数</span><b class="mono">{{ countsText(selected) || '—' }}</b></div>
            <div v-if="selected.progress.message">
              <span>阶段说明</span><b>{{ selected.progress.message }}</b>
            </div>
            <div><span>耗时</span><b class="mono">{{ durationLabel(selected, now) }}</b></div>
            <div><span>提交时间</span><b class="mono">{{ ts(selected.submittedAt) }}</b></div>
            <div><span>开始 / 结束</span><b class="mono">{{ ts(selected.startedAt) }} → {{ ts(selected.endedAt) }}</b></div>
            <div><span>模板 / 配置</span><b>{{ selected.templateName || '—' }} / {{ selected.configName || '—' }}</b></div>
            <div><span>h3svc 地址</span><b class="mono">{{ selected.baseUrl || '—' }}</b></div>
            <div><span>缓存分集</span><b class="mono">{{ selected.workflowName || '—' }}</b></div>
            <div><span>参数命中</span><b class="mono">{{ selected.applied }} 项</b></div>
            <div><span>prompt id</span><b class="mono">{{ selected.promptId || '—' }}</b></div>
          </div>

          <div v-if="selected.skipped?.length" class="jv-sec">
            <h4>未命中的参数（{{ selected.skipped.length }}）</h4>
            <div class="muted mono jv-skip">{{ selected.skipped.join('、') }}</div>
          </div>

          <div v-if="selected.error" class="jv-sec jv-error">
            <h4>错误</h4>
            <div class="mono">{{ selected.error }}</div>
          </div>

          <div class="jv-sec">
            <h4>产物（{{ selected.outputs?.length ?? 0 }}）</h4>
            <!-- 片子直接给播放器，图点开看大图：不再只列一串文件名等人去点新标签 -->
            <RunOutputs :items="selOutputs" empty="还没有产物" />
          </div>

          <div class="jv-sec">
            <h4>日志（最后 20 条）</h4>
            <div v-if="!selected.logs?.length" class="muted">还没有日志</div>
            <div v-for="(l, i) in selected.logs.slice(-20)" :key="i" class="jv-log" :data-level="l.level">
              <span class="muted mono">{{ ts(l.t) }}</span>
              <span>{{ l.text }}</span>
            </div>
          </div>

          <div class="jv-acts">
            <n-button v-if="selected.episodeId" size="small" @click="openEpisode(selected)">打开这一集</n-button>
            <n-button v-if="isActiveStatus(selected.status)" size="small" type="error" @click="stop(selected)">中断</n-button>
            <n-button v-else size="small" @click="run.refresh(selected.id)">重取产物</n-button>
            <n-button size="small" quaternary type="error" @click="run.forget(selected.id); selectedId = null">从列表去掉</n-button>
          </div>
        </template>
        <div v-else class="jv-placeholder">
          左边点一条任务，这里显示这一跑的进度、参数、产物和日志。
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.jobs-view {
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.jv-toolbar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 10px;
  /* 左内距 18px：和一级导航、阶段 tab 同一条左边缘 */
  padding: 9px 16px 9px 18px;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}
.jv-note {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--fs-base);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.jv-body {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
}
.jv-list {
  flex: 0 0 360px;
  min-height: 0;
  overflow-y: auto;
  border-right: 1px solid var(--line);
  background: var(--panel-2);
  padding: 8px;
}
.jv-detail {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 20px 40px;
}
.jv-row {
  padding: 9px 10px;
  border: 1px solid transparent;
  border-radius: 9px;
  cursor: pointer;
  margin-bottom: 4px;
  background: var(--panel);
  transition: border-color 0.12s, background 0.12s;
}
.jv-row:hover {
  border-color: var(--click-line);
  background: var(--click-bg);
}
.jv-row.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  box-shadow: inset 3px 0 0 var(--accent);
}
.jv-row-l1,
.jv-row-l2 {
  display: flex;
  align-items: center;
  gap: 7px;
}
.jv-row-l2 {
  margin-top: 4px;
  font-size: var(--fs-base);
  justify-content: space-between;
}
.jv-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--muted-2);
  flex: 0 0 auto;
}
.jv-dot.pulse {
  background: var(--accent);
}
.jv-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}
.jv-state {
  font-size: var(--fs-base);
  color: var(--muted);
  flex: 0 0 auto;
}
/* 「模板」徽标：镜头模板试拍 / 批量生成的任务，和正片分堆认。
   用暖色软底，不抢状态灯（运行中/完成）的注意力，但一眼能扫到。 */
.jv-tpl {
  flex: 0 0 auto;
  padding: 0 6px;
  line-height: 16px;
  border-radius: 999px;
  font-size: var(--fs-sm);
  background: var(--warn-soft);
  color: var(--warn-ink);
}
.jv-bar {
  height: 3px;
  margin-top: 7px;
  border-radius: 2px;
  background: var(--hover);
  overflow: hidden;
}
.jv-bar span {
  display: block;
  height: 100%;
  background: var(--accent);
}
.jv-list-foot {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 4px;
  font-size: var(--fs-base);
}
.jv-detail-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--line);
}
.jv-detail-title {
  font-size: 16px;
  font-weight: 600;
}
.jv-detail-head .mono {
  font-size: var(--fs-base);
  margin-top: 3px;
}
.jv-kv {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 8px 18px;
  padding: 14px 0;
}
.jv-kv > div {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: var(--fs-base);
  min-width: 0;
}
.jv-kv span {
  color: var(--muted);
  font-size: var(--fs-base);
}
.jv-kv b {
  font-weight: 500;
  word-break: break-all;
}
.jv-sec {
  margin-top: 16px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
}
.jv-sec h4 {
  margin: 0 0 8px;
  font-size: 12.5px;
  font-weight: 600;
}
.jv-error {
  color: var(--warn);
}
.jv-skip {
  font-size: var(--fs-base);
  line-height: 1.7;
  word-break: break-all;
}
.jv-log {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 4px 0;
  font-size: var(--fs-base);
  word-break: break-all;
}
.jv-log[data-level='error'] {
  color: var(--warn);
}
.jv-log .mono {
  font-size: var(--fs-base);
  flex: 0 0 auto;
}
.jv-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 20px;
}
.jv-placeholder,
.jv-block {
  padding: 40px 20px;
  font-size: 13px;
  color: var(--muted);
  line-height: 1.8;
}
code {
  font-family: var(--mono);
  background: var(--hover);
  padding: 0 4px;
  border-radius: 4px;
}
</style>
