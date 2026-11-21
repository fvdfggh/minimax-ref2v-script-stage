<script setup lang="ts">
/**
 * 试次列表 —— 一条模板跑过的每一次，连判定一起看。
 *
 * 卡片上放的是 **gif 预览**，不是播放器：
 *   已收（`video`）→ 封面就是一小张会动的图，点一下在卡里放大成动图；
 *   未收（`clip`）→ 只有出处（ComfyUI 缓存坐标），封面就是「收」；
 *   只有 cover   → 只是一张首帧/抽帧图，没有片子可放。
 *
 * 为什么不挂 `<video>`：判定看的是「动没动、往哪动、有没有崩」，三秒的循环
 * 就够；带控制条的播放器会撑高每一条、一次挂十几个还会把列表拖住，而且
 * 用户要的是「别在卡上给我一条完整视频」。要看全片留了一个 `原片 ↗` 出口。
 *
 * 判定与归因写回试次本身（模板状态由试次汇总），所以这里只 emit，不自己改数据 ——
 * 同一份试次在试拍台和批次看板里都要能判，落库的地方只能有一处。
 */
import { ref } from 'vue'
import { NButton, NPopover } from 'naive-ui'
import { CAST_LABEL, TRIAL_FAULTS, type TemplateTrial } from '@/domain/shotTemplate'
import {
  backendTemplateAssetGifUrl,
  backendTemplateClipUrl,
  backendTemplateGifUrl
} from '@/core/backend'

const props = defineProps<{
  trials: TemplateTrial[]
  /** 收产物进行中：按钮转圈，避免一次点出十几个请求 */
  busy?: boolean
  /** 收失败的原因，按试次 id 挂 */
  errors?: Record<string, string>
  /** 空列表时的一句实话 */
  empty?: string
  /** 正在 AI 判片的试次 id：那一行转圈，其余行禁用 */
  judging?: string
  /** AI 判片跑不了的原因（没配模型）；空串表示能用 */
  judgeOff?: string
}>()

const emit = defineEmits<{
  verdict: [trial: TemplateTrial, value: TemplateTrial['verdict']]
  fault: [trial: TemplateTrial, fault: string]
  archive: [trial: TemplateTrial]
  judge: [trial: TemplateTrial]
}>()

const FAULTS = TRIAL_FAULTS
const VERDICTS: Array<{ label: string; value: TemplateTrial['verdict'] }> = [
  { label: '未判', value: 'unknown' },
  { label: '过', value: 'pass' },
  { label: '可用', value: 'usable' },
  { label: '挂', value: 'fail' }
]

/** 一次只在卡里展开一张动图：列表里同时动十几张图，滚动会发涩 */
const openId = ref('')
/**
 * 预览压不出来：可能是本机没 ffmpeg，也可能是那份 mp4 被删了。
 * 两种都退回首帧静图 —— 不假装能动，也不因此把「已收进剧本台」标成没跑过。
 */
const noPreview = ref<Record<string, true>>({})

function clipUrl(trial: TemplateTrial): string {
  return trial.video ? backendTemplateClipUrl(trial.video) : ''
}

/** 封面：有留档就用 gif 预览，压不出来时退回首帧静图 */
function coverSrc(trial: TemplateTrial): string {
  if (!trial.video || noPreview.value[trial.id]) return trial.cover ?? ''
  return backendTemplateGifUrl(trial.video)
}

/** 白模预演录像同样压成 gif：与 AI 成片在列表里长得一样，都是「一张会动的图」 */
function whiteCoverSrc(trial: TemplateTrial): string {
  if (!trial.whiteClip || noPreview.value[trial.id]) return ''
  return backendTemplateAssetGifUrl(trial.whiteClip)
}

function toggleClip(trial: TemplateTrial): void {
  openId.value = openId.value === trial.id ? '' : trial.id
}

function onPreviewError(trial: TemplateTrial): void {
  // 一张图加载失败只会失败一次（不会自己重试），标一下就不再请求
  noPreview.value[trial.id] = true
}

function retryArchive(trial: TemplateTrial): void {
  delete noPreview.value[trial.id]
  emit('archive', trial)
}

function trialTime(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function verdictLabel(trial: TemplateTrial): string {
  return VERDICTS.find((v) => v.value === trial.verdict)?.label ?? '未判'
}

function shortSetup(trial: TemplateTrial): string {
  // setup 是长指纹，列表里只要「这一跑跟上一跑是不是同一条件」
  return trial.setup.length > 18 ? `${trial.setup.slice(0, 18)}…` : trial.setup
}

/**
 * 能不能 AI 判：只要这一条有可读的画面（留档片子 / 白模录像 / 抽帧 / 封面）。
 * 只有 ComfyUI 缓存坐标的（`clip` 还没收）不行 —— 那还不是本机能读的文件。
 */
function canJudge(trial: TemplateTrial): boolean {
  return !!(trial.video || trial.whiteClip || trial.frames?.length || trial.cover)
}
</script>

<template>
  <div class="tl">
    <p v-if="!props.trials.length" class="tl-empty">{{ props.empty || '还没跑过 —— 跑一次才有结论。' }}</p>

    <article
      v-for="trial in props.trials"
      :key="trial.id"
      class="trow"
      :class="{ 'is-open': openId === trial.id, 'v-fail': trial.verdict === 'fail' }"
    >
      <div class="tr-top">
        <!-- 白模预演录像：封面也是会动的 gif；压不出来才退回录像首帧 -->
        <button
          v-if="trial.whiteClip"
          class="tr-cover is-clip"
          :title="openId === trial.id ? '收起' : '白模预演录像：点开看整镜（灰模，无场景）'"
          @click="toggleClip(trial)"
        >
          <img
            v-if="whiteCoverSrc(trial)"
            :src="whiteCoverSrc(trial)"
            alt=""
            @error="onPreviewError(trial)"
          />
          <video v-else :src="trial.whiteClip" muted playsinline preload="metadata" />
          <span v-if="openId === trial.id" class="tr-play">×</span>
        </button>
        <!-- 已收进剧本台：封面这一小张自己会动，点一下在卡里放大 -->
        <button
          v-else-if="trial.video"
          class="tr-cover is-clip"
          :class="{ bare: !coverSrc(trial) }"
          :title="openId === trial.id ? '收起' : '放大看这一条（前 2.5 秒循环）'"
          @click="toggleClip(trial)"
        >
          <img v-if="coverSrc(trial)" :src="coverSrc(trial)" alt="" @error="onPreviewError(trial)" />
          <span v-if="openId === trial.id" class="tr-play">×</span>
        </button>
        <!-- 有出处还没收：按钮就是「收」，没有本地文件时播不了 -->
        <button
          v-else-if="trial.clip"
          class="tr-cover is-clip bare is-todo"
          :disabled="props.busy"
          :title="props.errors?.[trial.id] || '收进剧本台：跑完点一下，片子就存到本机'"
          @click="emit('archive', trial)"
        >
          <span class="tr-play">{{ props.busy ? '…' : '收' }}</span>
        </button>
        <img v-else-if="trial.cover" class="tr-cover" :src="trial.cover" alt="" />
        <span v-else class="tr-cover bare" />

        <div class="tr-main">
          <div class="tr-note">{{ trial.note || '试拍' }}</div>
          <div class="tr-meta">
            <b v-if="trial.batch" class="tr-batch">批量</b>
            <span>{{ CAST_LABEL[String(trial.cast)] }}</span>
            <span>{{ trialTime(trial.at) }}</span>
            <span class="tr-setup" :title="trial.setup">{{ shortSetup(trial) }}</span>
          </div>
        </div>

        <n-popover trigger="click" placement="bottom-end" :show-arrow="false">
          <template #trigger>
            <n-button size="tiny" quaternary :class="`vd-${trial.verdict}`">{{ verdictLabel(trial) }}</n-button>
          </template>
          <div class="verdicts">
            <button
              v-for="v in VERDICTS"
              :key="v.value"
              class="verdict"
              :class="{ on: trial.verdict === v.value, fail: v.value === 'fail' }"
              @click="emit('verdict', trial, v.value)"
            >
              {{ v.label }}
            </button>
          </div>
        </n-popover>

        <!--
          AI 判片：只是先填一版判档与故障点，人还能改。
          没有可读画面时不出现 —— 判不出来的东西不给按钮。
        -->
        <n-button
          v-if="canJudge(trial)"
          size="tiny"
          quaternary
          class="tr-judge"
          :loading="props.judging === trial.id"
          :disabled="props.busy || !!props.judgeOff || (!!props.judging && props.judging !== trial.id)"
          :title="props.judgeOff || '按抽帧让模型粗判一次，写入判档与故障点（可再手改）'"
          @click="emit('judge', trial)"
        >
          AI 判
        </n-button>
      </div>

      <div v-if="!trial.video || openId === trial.id" class="faults">
        <button
          v-for="f in FAULTS"
          :key="f"
          class="fault"
          :class="{ on: trial.faults.includes(f) }"
          @click="emit('fault', trial, f)"
        >
          {{ f }}
        </button>
      </div>

      <div v-if="trial.frames?.length" class="thumbs">
        <img v-for="url in trial.frames" :key="url" :src="url" alt="" />
      </div>

      <!-- 预演录像点开就是播放器：它本来就短（3–6 秒），没什么好压动图的 -->
      <div v-if="trial.whiteClip && openId === trial.id" class="tr-loop">
        <video :src="trial.whiteClip" controls autoplay loop muted playsinline />
        <div class="tr-loop-foot">
          <span>白模预演 · 整镜（灰模，无场景）</span>
          <a :href="trial.whiteClip" target="_blank" rel="noreferrer">原片 ↗</a>
        </div>
      </div>

      <!-- 放大：还是一张动图，不是播放器。看全片走底下的 `原片 ↗`。 -->
      <div v-if="trial.video && openId === trial.id && !noPreview[trial.id]" class="tr-loop">
        <img :src="backendTemplateGifUrl(trial.video)" alt="" @error="onPreviewError(trial)" />
        <div class="tr-loop-foot">
          <span>前 2.5 秒循环 · 不是全片</span>
          <a :href="clipUrl(trial)" target="_blank" rel="noreferrer">原片 ↗</a>
        </div>
      </div>
      <p v-if="trial.video && openId === trial.id && noPreview[trial.id]" class="tr-note-warn">
        预览压不出来 —— 本机可能没有 ffmpeg，或者那份 mp4 已经被删了。
        <span class="tr-acts">
          <button v-if="trial.clip" class="tr-inline" :disabled="props.busy" @click="retryArchive(trial)">
            重收一份
          </button>
          <a :href="clipUrl(trial)" target="_blank" rel="noreferrer" class="tr-inline">看原片 ↗</a>
        </span>
      </p>
      <p v-else-if="trial.clip && !trial.video" class="tr-note-warn">
        {{ props.errors?.[trial.id] || '还没收进剧本台：点左边「收」，片子存到本机，之后不用再等 ComfyUI。' }}
      </p>
      <p v-else-if="!trial.clip && trial.runId" class="tr-note-dim">
        没认出导演节点，这一条取不到产物 —— 换一个带导演节点的工作流再跑。
      </p>

      <!--
        运行台没有「按 id 定位某一条」的入口，别造一个假锚点（以前那个 `#runId`
        既不是 hash 路由的一部分，也没人读）。链接只负责把人送到任务列表，
        id 留在这里给人对照/复制。
      -->
      <a
        v-if="trial.runId"
        class="tr-run"
        href="#/studio?view=comfy"
        target="_blank"
        rel="noreferrer"
        :title="`去运行台的任务列表找这一条：${trial.runId}`"
      >
        任务 {{ trial.runId.slice(0, 8) }}… ↗
      </a>
    </article>
  </div>
</template>

<style scoped>
.tl {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tl-empty {
  margin: 0;
  font-size: var(--fs-sm);
  line-height: 1.65;
  color: var(--muted-2);
}
.trow {
  border: 1px solid var(--line-soft);
  border-radius: 8px;
  background: var(--panel);
  padding: 7px 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.trow.is-open {
  border-color: var(--accent-line);
}
.trow.v-fail {
  border-left: 2px solid var(--err);
}
.tr-top {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}
/* 封面就是一张会动的图：给足 80×45 才看得出动没动，太小的缩略图上动作全糊成一片 */
.tr-cover {
  flex: 0 0 auto;
  position: relative;
  width: 80px;
  height: 45px;
  border-radius: 5px;
  border: 1px solid var(--line);
  background: var(--panel-2);
  overflow: hidden;
  padding: 0;
  cursor: default;
  display: block;
}
.tr-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.tr-cover video {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.tr-cover.is-clip {
  cursor: pointer;
}
.tr-cover.is-todo {
  border-style: dashed;
  border-color: var(--accent-line);
  background: var(--accent-soft);
}
.tr-play {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: var(--fs-md);
  font-weight: 600;
  color: #fff;
  background: rgba(0, 0, 0, 0.32);
}
.tr-cover.bare .tr-play {
  background: transparent;
  color: var(--accent-ink);
}
.tr-cover.is-todo .tr-play {
  font-size: var(--fs-lg);
}
.tr-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.tr-note {
  font-size: var(--fs-base);
  font-weight: 500;
  color: var(--text-2);
  line-height: 1.45;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.tr-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-xs);
  color: var(--label);
  white-space: nowrap;
  overflow: hidden;
}
.tr-batch {
  font-weight: 600;
  color: var(--accent-ink);
}
.tr-setup {
  font-family: var(--mono);
  overflow: hidden;
  text-overflow: ellipsis;
}
.vd-pass :deep(.n-button__content),
.vd-usable :deep(.n-button__content) {
  color: var(--ok-ink);
}
.vd-fail :deep(.n-button__content) {
  color: var(--err);
}
/* AI 判：常驻但低一档 —— 它是辅助，不是判定本身 */
.tr-judge :deep(.n-button__content) {
  color: var(--accent-ink);
  font-weight: 600;
}
.tr-judge:hover :deep(.n-button__content) {
  color: var(--accent);
}
.verdicts {
  display: flex;
  gap: 2px;
}
.verdict {
  border: 1px solid transparent;
  background: transparent;
  color: var(--label);
  font-size: var(--fs-md);
  font-weight: 500;
  padding: 4px 10px;
  border-radius: 6px;
  cursor: pointer;
}
.verdict:hover {
  background: var(--click-bg);
  color: var(--click-ink);
}
.verdict.on {
  background: var(--accent-soft);
  border-color: var(--accent-line);
  color: var(--accent-ink);
  font-weight: 600;
}
.verdict.on.fail {
  color: var(--err);
  background: var(--err-soft);
  border-color: var(--err-line);
}
/* 归因 chips：只在没有片子可放、或正在看这一条时出现，不抢列表版面 */
.faults {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.fault {
  border: 1px solid var(--line);
  background: var(--panel);
  color: var(--label);
  font-size: var(--fs-xs);
  font-weight: 500;
  padding: 1px 8px;
  line-height: 19px;
  border-radius: 999px;
  cursor: pointer;
}
.fault:hover {
  color: var(--click-ink);
  border-color: var(--click-line);
  background: var(--click-bg);
}
.fault.on {
  background: var(--warn-soft);
  border-color: var(--warn-line);
  color: var(--warn-ink);
  font-weight: 600;
}
.thumbs {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
}
.thumbs img {
  width: 100%;
  border-radius: 4px;
  border: 1px solid var(--line);
  display: block;
}
/* 放大后的动图：铺满一条卡片的宽度，不截断、不加控制条 */
.tr-loop {
  border: 1px solid var(--line);
  border-radius: 6px;
  overflow: hidden;
  background: #000;
}
.tr-loop img {
  width: 100%;
  display: block;
}
.tr-loop video {
  width: 100%;
  display: block;
  background: #000;
}
.tr-loop-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 3px 7px;
  font-size: var(--fs-xs);
  color: var(--muted-2);
  background: var(--panel-2);
}
.tr-loop-foot a {
  color: var(--accent);
  font-weight: 600;
  text-decoration: none;
  flex: 0 0 auto;
}
.tr-loop-foot a:hover {
  color: var(--accent-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.tr-note-warn,
.tr-note-dim {
  margin: 0;
  font-size: var(--fs-sm);
  line-height: 1.6;
}
.tr-note-warn {
  color: var(--warn-ink);
}
/* 夹在提示句里的动作：看着是链接，其实是按钮（重收要带出处去请求） */
.tr-acts {
  display: inline-flex;
  align-items: baseline;
  gap: 10px;
  margin-left: 4px;
}
.tr-inline {
  border: none;
  background: transparent;
  padding: 0;
  font: inherit;
  font-weight: 600;
  color: var(--accent-ink);
  text-decoration: none;
  cursor: pointer;
}
.tr-inline:hover {
  text-decoration: underline;
  text-underline-offset: 2px;
}
.tr-note-dim {
  color: var(--muted-2);
}
.tr-run {
  font-size: var(--fs-xs);
  font-weight: 500;
  color: var(--label);
  font-family: var(--mono);
  text-decoration: none;
}
.tr-run:hover {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}
</style>
