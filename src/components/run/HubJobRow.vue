<script setup lang="ts">
/**
 * 聚合队列里的一条任务。
 *
 * 和 `RunJobRow`（视频运行）长得很像但不是一回事：那一条有百分比、这一条没有。
 * 一次模型调用的进度只能到"正在装模型 / 正在采样"这一层，聚合服务不会告诉
 * 你采到第几步 —— 硬摆一根 0% 的进度条只会让人以为服务挂了。
 * 所以这一行的重点是**排在第几**（单卡队列只有这一个可信的进度概念）、
 * 现在在做什么、以及产物最后有没有真的进素材库。
 */
import { computed } from 'vue'
import { NButton } from 'naive-ui'
import {
  HUB_KIND_LABEL,
  hubDetailOf,
  hubDetailTone,
  hubDurationLabel,
  hubIsActive,
  hubProductLabel,
  hubStatusOf
} from '@/domain/hubStatus'
import { needsApply } from '@/domain/hubJob'
import type { HubJob } from '@/domain/hubJob'

const props = defineProps<{
  job: HubJob
  /** 当前时刻：由外层统一给，避免每行自己起一个定时器 */
  now: number
  /** 入库失败的原因（store 里按 jobId 记着，后端不知道这件事） */
  applyError?: string
  compact?: boolean
}>()

const emit = defineEmits<{
  (e: 'open', job: HubJob): void
  (e: 'stop', job: HubJob): void
  (e: 'apply', job: HubJob): void
  (e: 'forget', job: HubJob): void
}>()

const status = computed(() => hubStatusOf(props.job))
const detail = computed(() => hubDetailOf(props.job, props.applyError))
const tone = computed(() => hubDetailTone(props.job, props.applyError))
const active = computed(() => hubIsActive(props.job))
const elapsed = computed(() => hubDurationLabel(props.job, props.now))
/** 跑完但字节还没变成素材：这是唯一需要用户再点一次的状态 */
const needsApplyNow = computed(() => needsApply(props.job))
const refNote = computed(() => (props.job.refCount ? `带 ${props.job.refCount} 张参考图` : ''))
const waitNote = computed(() => {
  const m = props.job.hubMeta?.loadMs
  return m && m > 30000 ? `装模型就花了 ${Math.round(m / 1000)} 秒` : ''
})
</script>

<template>
  <div class="hjr" :data-tone="tone" @click="emit('open', job)">
    <span class="hjr-dot" :class="{ pulse: job.status === 'running' }" />
    <div class="hjr-main">
      <div class="hjr-l1">
        <span class="hjr-name" :title="job.label || job.episodeName">
          {{ job.label || job.episodeName || '未命名的一跑' }}
        </span>
        <span class="hjr-kind">{{ HUB_KIND_LABEL[job.kind] || job.kind }}</span>
        <span class="hjr-state">{{ status.text }}</span>
      </div>
      <div class="hjr-l2">
        <span class="hjr-phase" :title="detail">{{ detail }}</span>
        <span v-if="!compact && refNote" class="muted">{{ refNote }}</span>
        <span v-if="!compact && waitNote" class="hjr-slow">{{ waitNote }}</span>
        <span class="hjr-dur mono">{{ elapsed }}</span>
      </div>
      <div v-if="!compact && job.status === 'done'" class="hjr-l3 muted">
        {{ hubProductLabel(job) }}
        <template v-if="job.outputs?.length">
          ·
          <a
            v-for="o in job.outputs.slice(0, 3)"
            :key="o.filename"
            class="hjr-out mono"
            :href="o.url"
            target="_blank"
            rel="noopener"
            @click.stop
            >{{ o.key || o.filename }}</a
          >
          <span v-if="job.outputs.length > 3"> 等 {{ job.outputs.length }} 个</span>
        </template>
      </div>
    </div>
    <div class="hjr-acts" @click.stop>
      <n-button v-if="active" size="tiny" quaternary type="error" @click="emit('stop', job)">取消</n-button>
      <n-button v-if="needsApplyNow || applyError" size="tiny" quaternary type="warning" @click="emit('apply', job)">
        重新入库
      </n-button>
      <n-button v-if="!active" size="tiny" quaternary type="error" @click="emit('forget', job)">
        去掉
      </n-button>
    </div>
  </div>
</template>

<style scoped>
.hjr {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 4px;
  border-radius: 8px;
  cursor: pointer;
  transition: background 0.12s, box-shadow 0.12s;
}
.hjr:hover {
  background: var(--click-bg);
  box-shadow: inset 3px 0 0 var(--click-line);
}
.hjr-dot {
  flex: 0 0 auto;
  width: 7px;
  height: 7px;
  margin-top: 5px;
  border-radius: 50%;
  background: var(--muted);
}
.hjr[data-tone='info'] .hjr-dot {
  background: var(--accent);
}
.hjr[data-tone='ok'] .hjr-dot {
  background: var(--ok);
}
.hjr[data-tone='warn'] .hjr-dot {
  background: var(--warn);
}
.hjr[data-tone='err'] .hjr-dot {
  background: var(--err);
}
.hjr-dot.pulse {
  animation: hjr-pulse 1.6s ease-in-out infinite;
}
@keyframes hjr-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 rgba(59, 110, 245, 0.35);
  }
  50% {
    box-shadow: 0 0 0 4px rgba(59, 110, 245, 0);
  }
}
.hjr-main {
  flex: 1 1 auto;
  min-width: 0;
}
.hjr-l1 {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.hjr-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-md);
  font-weight: 600;
  color: var(--text);
}
.hjr-kind {
  flex: 0 0 auto;
  font-size: var(--fs-base);
  color: var(--muted-3);
  border: 1px solid var(--line);
  border-radius: 5px;
  padding: 0 5px;
}
.hjr-state {
  flex: 0 0 auto;
  font-size: var(--fs-base);
  color: var(--muted);
}
.hjr[data-tone='err'] .hjr-state {
  color: var(--err);
}
.hjr-l2 {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-top: 1px;
  font-size: var(--fs-base);
  color: var(--muted);
}
.hjr-phase {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hjr-slow {
  flex: 0 0 auto;
  color: var(--warn);
  font-size: var(--fs-base);
}
.hjr-dur {
  flex: 1 0 auto;
  text-align: right;
}
.hjr-l3 {
  margin-top: 2px;
  font-size: var(--fs-base);
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.hjr-out {
  color: var(--accent);
  text-decoration: none;
  font-size: var(--fs-base);
}
.hjr-out:hover {
  text-decoration: underline;
}
.hjr-acts {
  flex: 0 0 auto;
  margin-top: 1px;
  display: flex;
  gap: 4px;
}
</style>
