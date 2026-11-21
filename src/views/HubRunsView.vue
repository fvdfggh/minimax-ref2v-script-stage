<script setup lang="ts">
/**
 * 聚合模型服务任务列表 + 单条运行详情。
 *
 * ★ 这一页只碰 `stores/hub.ts`（→ /api/hub/* → server/hubwatch.py）。
 *   ComfyUI 是另一条队列、另一个列表页（ComfyRunsView.vue），两边不共享
 *   store、筛选、刷新、计时器和错误态：一条队列一次只占一张卡，是它自己的事，
 *   不该把视频任务的列表也拖住。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useViewClock } from '@/composables/keepAliveView'
import { NButton, NEmpty, NRadioButton, NRadioGroup, useMessage } from 'naive-ui'
import { useRouter } from 'vue-router'
import { useHubStore } from '@/stores/hub'
import { useStorageStore } from '@/stores/storage'
import RunOutputs from '@/components/run/RunOutputs.vue'
import { voiceWavUrl, type VoiceCandidate, type VoicePackMeta } from '@/core/voice'
import {
  HUB_KIND_LABEL,
  hubDetailOf,
  hubDurationLabel,
  hubIsActive,
  hubProductLabel,
  hubStatusOf
} from '@/domain/hubStatus'
import { needsApply, type HubJob } from '@/domain/hubJob'

const hub = useHubStore()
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

const activeJobs = computed(() => hub.jobs.filter((j) => hubIsActive(j)))
const shown = computed(() => {
  if (filter.value === 'active') return activeJobs.value
  if (filter.value === 'finished') return hub.jobs.filter((j) => !hubIsActive(j))
  return hub.jobs
})
const selected = computed(() => hub.jobs.find((j) => j.id === selectedId.value) ?? null)

/** 产物交给 RunOutputs 画：批量回带的 key 当标签，字节数留在名字后面 */
const selOutputs = computed(() =>
  (selected.value?.outputs ?? []).map((o) => ({
    kind: o.kind,
    filename: o.filename,
    url: o.url,
    bytes: o.bytes,
    tag: o.key || ''
  }))
)

/**
 * 音色那两种任务的结果**不是文件**，是那份元数据；wav 在后端音色目录里，
 * 按候选名 / 音色包样例名拼出试听地址。以前这一块完全没有出口，
 * 设计跑了两分钟，回来只看得到一行「候选好了」。
 */
const voiceResult = computed(() => {
  const job = selected.value
  if (!job?.result || job.status !== 'done') return null
  if (job.kind === 'voice-design') {
    const c = job.result as VoiceCandidate
    return {
      name: c.name,
      url: voiceWavUrl(c.name),
      hint: `${c.seconds ? `${c.seconds.toFixed(1)}s · ` : ''}seed ${c.seed}${c.cached ? ' · 复用已有文件' : ''}`,
      desc: c.desc,
      title: '候选音色'
    }
  }
  if (job.kind === 'voice-fix') {
    const p = job.result as VoicePackMeta
    return {
      name: p.id,
      url: voiceWavUrl(p.sample),
      hint: `seed ${p.seed} · ${(p.bytes / 1024).toFixed(0)} KB`,
      desc: p.desc,
      title: '音色包'
    }
  }
  return null
})

const voiceOutputs = computed(() =>
  voiceResult.value
    ? [
        {
          kind: 'audio',
          filename: voiceResult.value.name,
          url: voiceResult.value.url,
          hint: voiceResult.value.hint
        }
      ]
    : []
)

const watchNote = computed(() => {
  if (!storage.ready) return '连不上剧本台后端'
  if (hub.readError) return `读不到聚合队列：${hub.readError}`
  const w = hub.watch
  if (!w) return '正在读队列…'
  return w.running
    ? `正在跑「${w.runningLabel || w.runningKind}」· 后面排 ${w.pending} 条 · 一次只占一张卡`
    : '空闲 · 一次只占一张卡（装一次模型，剩下的共用）'
})

/** 第一次站到屏幕上才读队列；之后再激活只刷一次，筛选和选中详情原样保留 */
async function ensureLoaded(): Promise<void> {
  if (!active.value) return
  if (loaded) {
    await hub.poll()
    return
  }
  loaded = true
  await storage.init()
  if (storage.ready) await hub.load()
}
onMounted(() => void ensureLoaded())
watch(active, (on) => {
  if (on) void ensureLoaded()
})

function ts(v: number | null): string {
  return v ? new Date(v).toLocaleString() : '—'
}

async function refresh() {
  await hub.poll()
}

async function cancel(job: HubJob) {
  try {
    await hub.cancel(job.id)
    message.success('已让队列取消这一跑（产物不会入库）')
  } catch (e) {
    message.error(e instanceof Error ? e.message : '取消失败')
  }
}

async function apply(job: HubJob) {
  await hub.retryApply(job.id)
  const after = hub.byId(job.id) ?? job
  if (hub.applyErrors[job.id]) message.error(hub.applyErrors[job.id])
  else if (needsApply(after)) message.warning('还有产物没入库，稍后会自动重试')
  else message.success('已重新登记进素材库')
}

function openEpisode(job: HubJob) {
  if (job.episodeId) void router.push(`/p/${job.episodeId}`)
}
</script>

<template>
  <div class="jobs-view">
    <!-- 筛选是这一页的视图切换，靠左起排；状态说明占中间，刷新是动作放最右 -->
    <div class="jv-toolbar">
      <n-radio-group v-model:value="filter" size="small">
        <n-radio-button value="all">全部（{{ hub.jobs.length }}）</n-radio-button>
        <n-radio-button value="active">在排（{{ activeJobs.length }}）</n-radio-button>
        <n-radio-button value="finished">已结束</n-radio-button>
      </n-radio-group>
      <span class="muted jv-note">{{ watchNote }}</span>
      <n-button size="small" @click="refresh">立刻读一次</n-button>
    </div>

    <div v-if="!storage.ready" class="jv-block">
      连不上 Python 后端。在项目目录运行 <code>python server/app.py</code> 后重试。
    </div>

    <div v-else class="jv-body">
      <div class="jv-list">
        <n-empty v-if="!shown.length" description="这一档里没有模型调用" style="padding: 28px 0" />
        <div
          v-for="job in shown"
          :key="job.id"
          class="jv-row"
          :class="{ on: job.id === selectedId }"
          @click="selectedId = job.id"
        >
          <div class="jv-row-l1">
            <span class="jv-dot" :class="{ pulse: job.status === 'running' }" />
            <span class="jv-name" :title="job.label || job.episodeName">{{
              job.label || job.episodeName || '未命名的一跑'
            }}</span>
            <span class="jv-state mono">{{ hubStatusOf(job).text }}</span>
          </div>
          <div class="jv-row-l2">
            <span class="muted">{{ HUB_KIND_LABEL[job.kind] || job.kind }}</span>
            <span class="muted">{{ hubDetailOf(job, hub.applyErrors[job.id] || '') }}</span>
            <span class="mono muted">{{ hubDurationLabel(job, now) }}</span>
          </div>
        </div>
        <div v-if="hub.jobs.length" class="jv-list-foot">
          <n-button size="tiny" quaternary @click="hub.clearFinished()">清掉已结束的</n-button>
          <span class="muted">只删队列记录，已经落盘的产物还在项目素材目录里</span>
        </div>
      </div>

      <div class="jv-detail">
        <template v-if="selected">
          <div class="jv-detail-head">
            <div>
              <div class="jv-detail-title">{{ selected.label || selected.episodeName || '未命名的一跑' }}</div>
              <div class="muted mono">{{ selected.id }}</div>
            </div>
            <span class="tag-chip">{{ hubStatusOf(selected).text }}</span>
          </div>

          <div class="jv-kv">
            <div><span>类型</span><b>{{ HUB_KIND_LABEL[selected.kind] || selected.kind }}</b></div>
            <div><span>状态</span><b>{{ hubStatusOf(selected).text }}</b></div>
            <div><span>队列位置</span><b class="mono">{{ selected.queuePosition === 0 ? '正在跑' : `第 ${selected.queuePosition} 个` }}</b></div>
            <div><span>当前阶段</span><b>{{ selected.progress?.phaseLabel || '—' }}</b></div>
            <div><span>耗时</span><b class="mono">{{ hubDurationLabel(selected, now) }}</b></div>
            <div><span>提交时间</span><b class="mono">{{ ts(selected.submittedAt) }}</b></div>
            <div><span>开始 / 结束</span><b class="mono">{{ ts(selected.startedAt) }} → {{ ts(selected.endedAt) }}</b></div>
            <div><span>服务地址</span><b class="mono">{{ selected.hubBase }}{{ selected.path }}</b></div>
            <div><span>参考图</span><b class="mono">{{ selected.refCount }} 张</b></div>
            <div><span>请求耗时</span><b class="mono">{{ selected.ms ? `${(selected.ms / 1000).toFixed(1)}s` : '—' }}</b></div>
            <div><span>超时</span><b class="mono">{{ selected.timeoutSec ? `${selected.timeoutSec}s` : '—' }}</b></div>
            <div><span>产物入库</span><b>{{ selected.applied ? `已登记 ${ts(selected.appliedAt)}` : '未登记' }}</b></div>
          </div>

          <div v-if="hub.applyErrors[selected.id]" class="jv-sec jv-error">
            <h4>入库失败</h4>
            <div class="mono">{{ hub.applyErrors[selected.id] }}</div>
          </div>

          <div v-if="selected.error" class="jv-sec jv-error">
            <h4>错误</h4>
            <div class="mono">{{ selected.error }}</div>
          </div>

          <div v-if="selected.text" class="jv-sec">
            <h4>文本结果</h4>
            <div class="jv-text">{{ selected.text }}</div>
          </div>

          <div v-if="voiceResult" class="jv-sec">
            <h4>{{ voiceResult.title }}</h4>
            <RunOutputs :items="voiceOutputs" />
            <div v-if="voiceResult.desc" class="muted jv-voice-desc">{{ voiceResult.desc }}</div>
          </div>

          <!-- 音色 / 文本的结果已经在上一块显示过，这时再摆一个空的「产物（0）」只会占地 -->
          <div v-if="selected.outputs?.length || (!voiceResult && !selected.text)" class="jv-sec">
            <h4>产物（{{ selected.outputs?.length ?? 0 }}）</h4>
            <!-- 图和音频都能就地看 / 听：以前这里只是一串文件名链接 -->
            <RunOutputs :items="selOutputs" :empty="hubProductLabel(selected)" />
          </div>

          <div v-if="selected.bind" class="jv-sec">
            <h4>落库意图</h4>
            <div class="muted mono jv-skip">{{ JSON.stringify(selected.bind) }}</div>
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
            <n-button v-if="hubIsActive(selected)" size="small" type="error" @click="cancel(selected)">取消</n-button>
            <n-button
              v-if="needsApply(selected) || hub.applyErrors[selected.id]"
              size="small"
              @click="apply(selected)"
            >重新入库</n-button>
            <n-button size="small" quaternary type="error" @click="hub.forget(selected.id); selectedId = null">从列表去掉</n-button>
          </div>
        </template>
        <div v-else class="jv-placeholder">
          左边点一条调用，这里显示它的队列位置、产物、日志和入库情况。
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
.jv-skip,
.jv-text {
  font-size: var(--fs-base);
  line-height: 1.7;
  word-break: break-all;
  white-space: pre-wrap;
}
.jv-log {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 4px 0;
  font-size: var(--fs-base);
  word-break: break-all;
}
.jv-voice-desc {
  margin-top: 6px;
  font-size: var(--fs-base);
  line-height: 1.7;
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
