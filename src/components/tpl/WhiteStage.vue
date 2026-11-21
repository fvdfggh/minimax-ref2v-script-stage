<script setup lang="ts">
/**
 * 模板试拍台的白模舞台。
 *
 * 与「白模预演」页共用同一个 DirectorEngine，但输入不是分镜，而是一条模板
 * （`templateProject` 生成只含一镜的工程）。这里是模板页唯一加载 three.js 的地方，
 * 外面用 defineAsyncComponent 包一层，主包不背 600KB。
 *
 * 主画面是自由视角（看得见站位与机位白模），右下角小窗是这一镜的成片视角 ——
 * 改站位时看大图，判断构图时看小窗，不用来回切。
 */
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { DirectorEngine } from '@/previs/core/engine'
import { evaluateDirectorFrame } from '@/previs/core/playback'
import { cameraTemplate } from '@/previs/core/cameraTemplates'
import { templateProject, type ShotTemplate } from '@/domain/shotTemplate'
import type { TemplateCastMember } from '@/domain/templateCast'
import type { OpenDirectorProject } from '@/previs/core/project'

const props = defineProps<{ template: ShotTemplate; cast?: TemplateCastMember[] }>()

const stageEl = ref<HTMLDivElement | null>(null)
const monitorEl = ref<HTMLDivElement | null>(null)
const timeSec = ref(0)
const playing = ref(false)

let engine: DirectorEngine | null = null
let project: OpenDirectorProject | null = null
let observer: ResizeObserver | null = null
let raf = 0
let rebuildTimer: ReturnType<typeof setTimeout> | null = null

const duration = computed(() => Math.max(0.5, props.template.stage.durationSec))
const moveLabel = computed(() => cameraTemplate(props.template.camera.move).label)
const progress = computed(() => `${(timeSec.value / duration.value) * 100}%`)

function applyAt(t: number): void {
  if (!engine || !project) return
  const plan = project.plans[0]
  const frame = evaluateDirectorFrame(plan, project.elements, t)
  if (!frame) return
  engine.syncElements(frame.elements)
  engine.applyCameraPose(frame.camera)
}

function build(): void {
  project = templateProject(props.template, props.cast)
  if (!engine) return
  const shot = project.plans[0].shots[0]
  engine.syncElements(project.elements)
  engine.setCameraPath(
    (shot.cameraKeyframes ?? []).map((keyframe) => ({
      position: { ...keyframe.position },
      target: { ...keyframe.target },
      fov: keyframe.fov,
      rollDeg: keyframe.rollDeg
    }))
  )
  /*
   * 自由视角站在机位斜后方：人和机位白模同时进画面。
   * 距离跟着人群宽度走 —— 固定 4.3 米在多人档里只看得见三五个人。
   */
  const xs = project.elements.map((element) => element.position.x)
  const width = Math.max(1.4, Math.max(...xs) - Math.min(...xs))
  const back = 4.0 + width * 0.8
  engine.applyShot({
    id: shot.id,
    name: shot.name,
    position: { x: shot.target.x + back * 0.4, y: 2.5 + width * 0.2, z: shot.target.z + back },
    target: { ...shot.target },
    fov: 45,
    aspect: shot.aspect,
    createdAt: shot.createdAt
  })
  applyAt(Math.min(timeSec.value, duration.value))
}

function scheduleRebuild(): void {
  if (rebuildTimer) clearTimeout(rebuildTimer)
  rebuildTimer = setTimeout(() => {
    rebuildTimer = null
    build()
  }, 90)
}

async function init(): Promise<void> {
  if (engine) return
  await nextTick()
  if (!stageEl.value) return
  engine = new DirectorEngine(stageEl.value)
  engine.setTransformControlsVisible(false)
  engine.setCameraHelpersVisible(true)
  // 机位白模与轨迹留着，视锥线不要：镜头页的运镜大多贴着人群，几十条黄线会糊满画面
  engine.setFrustumVisible(false)
  engine.setShotTargetVisible(false)
  if (monitorEl.value) engine.attachMonitor(monitorEl.value)
  observer = new ResizeObserver(() => engine?.resize())
  observer.observe(stageEl.value)
  build()
  engine.resize()
}

function teardown(): void {
  stop()
  observer?.disconnect()
  observer = null
  engine?.dispose()
  engine = null
  project = null
}

function stop(): void {
  playing.value = false
  if (raf) cancelAnimationFrame(raf)
  raf = 0
}

function play(): void {
  if (!engine || playing.value) return
  if (timeSec.value >= duration.value - 0.01) timeSec.value = 0
  playing.value = true
  const from = timeSec.value
  const start = performance.now()
  const tick = (now: number) => {
    if (!playing.value) return
    const next = from + (now - start) / 1000
    timeSec.value = next >= duration.value ? 0 : next
    applyAt(timeSec.value)
    raf = requestAnimationFrame(tick)
  }
  raf = requestAnimationFrame(tick)
}

function toggle(): void {
  if (playing.value) stop()
  else play()
}

function seek(event: Event): void {
  stop()
  const value = Number((event.target as HTMLInputElement).value)
  timeSec.value = Math.max(0, Math.min(duration.value, value))
  applyAt(timeSec.value)
}

/** 卡片封面用：俯视截图（站位 + 机位轨迹），不需要任何素材 */
function captureTop(): string {
  return engine?.captureTopView(props.template.stage.ratio, 640, true) ?? ''
}

function captureShot(): string {
  return engine?.captureShot(props.template.stage.ratio, 960) ?? ''
}

/**
 * 按时间点连抽几张（生成模块的「白模抽帧」用）。
 *
 * 抽完把播放头放回原处：用户是站在某个时间点上看构图的，抽帧不该顺手
 * 把他正在看的那一帧挪走。
 */
function captureAt(times: number[], width = 960): string[] {
  const keep = timeSec.value
  const out = times.map((t) => {
    applyAt(Math.max(0, Math.min(duration.value, t)))
    return engine?.captureShot(props.template.stage.ratio, width) ?? ''
  })
  applyAt(keep)
  return out.filter(Boolean)
}

/**
 * 录一段白模预演（整镜，实时录制，耗时 ≈ 时长）。
 *
 * 与「抽 3 帧」是一对：静帧判站位与景别，录像判节奏 —— 「先推到中景再右摇」
 * 在三张帧里是三个位置，看不出中间怎么走。录完也只有灰模，仍然不花额度。
 *
 * 录之前先停播放：一边播一边录，等于把时间轴推两遍，录出来会跳。
 */
async function record(options: {
  width?: number
  fps?: number
  onProgress?: (sec: number) => void
} = {}): Promise<{ blob: Blob; ext: 'mp4' | 'webm' } | null> {
  if (!engine) return null
  stop()
  const keep = timeSec.value
  try {
    return await engine.recordShotClip({
      aspect: props.template.stage.ratio,
      width: options.width ?? 960,
      fps: options.fps ?? 24,
      seconds: duration.value,
      apply: (t) => {
        timeSec.value = t
        applyAt(t)
      },
      onProgress: options.onProgress
    })
  } finally {
    // 播完把播放头放回用户原来站的位置：录像是为了拿产物，不是把视图挪走
    timeSec.value = keep
    applyAt(keep)
  }
}

defineExpose({ captureTop, captureShot, captureAt, record })


watch(
  () => [
    props.template.stage.ratio,
    props.template.stage.durationSec,
    props.template.camera.move,
    props.template.camera.fov,
    JSON.stringify(props.template.stage.slots),
    JSON.stringify(props.template.stage.group),
    JSON.stringify((props.cast ?? []).map((m) => [m.id, m.name, m.heightM, m.color]))
  ],
  () => {
    if (timeSec.value > duration.value) timeSec.value = duration.value
    scheduleRebuild()
  }
)

onMounted(() => {
  void init()
})
onActivated(() => {
  if (!engine) void init()
})
onDeactivated(teardown)
onBeforeUnmount(teardown)
</script>

<template>
  <div class="ws">
    <div class="ws-canvas">
      <div ref="stageEl" class="ws-stage" />
      <div ref="monitorEl" class="ws-monitor" />
      <div class="ws-badge">成片视角</div>
      <div class="ws-cam">{{ moveLabel }} · {{ Math.round(template.camera.fov) }}°</div>
    </div>

    <div class="ws-bar">
      <button class="ws-play" :title="playing ? '暂停' : '播放'" @click="toggle">
        <svg v-if="!playing" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path d="M4 2.5L13 8L4 13.5Z" fill="currentColor" />
        </svg>
        <svg v-else viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <rect x="3.5" y="2.5" width="3" height="11" fill="currentColor" />
          <rect x="9.5" y="2.5" width="3" height="11" fill="currentColor" />
        </svg>
      </button>
      <span class="ws-time">{{ timeSec.toFixed(1) }}s / {{ duration.toFixed(1) }}s</span>
      <input
        class="ws-range"
        type="range"
        min="0"
        :max="duration"
        step="0.02"
        :value="timeSec"
        :style="{ '--p': progress }"
        @input="seek"
      />
    </div>
  </div>
</template>

<style scoped>
.ws {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
}
.ws-canvas {
  position: relative;
  width: 100%;
  aspect-ratio: 16 / 9;
  border-radius: 10px;
  overflow: hidden;
  background: #16181c;
  border: 1px solid var(--line);
}
.ws-stage {
  position: absolute;
  inset: 0;
}
.ws-stage :deep(canvas) {
  display: block;
}
.ws-monitor {
  position: absolute;
  right: 10px;
  bottom: 10px;
  width: 30%;
  aspect-ratio: 16 / 9;
  border: 1px solid rgba(255, 255, 255, 0.28);
  border-radius: 6px;
  overflow: hidden;
  background: #0f1114;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
}
.ws-badge {
  position: absolute;
  right: 10px;
  bottom: calc(10px + 30% * 0.5625 + 6px);
  padding: 1px 6px;
  border-radius: 999px;
  font-size: var(--fs-sm);
  color: rgba(255, 255, 255, 0.82);
  background: rgba(0, 0, 0, 0.42);
  pointer-events: none;
}
.ws-cam {
  position: absolute;
  left: 10px;
  top: 10px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: var(--fs-base);
  color: rgba(255, 255, 255, 0.86);
  background: rgba(0, 0, 0, 0.38);
  pointer-events: none;
}
.ws-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 2px;
}
.ws-play {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 7px;
  border: 1px solid var(--click-line);
  background: var(--click-bg);
  color: var(--click-ink);
  cursor: pointer;
  flex: 0 0 auto;
}
.ws-play:hover {
  background: var(--click-bg-hover);
}
.ws-time {
  font-size: var(--fs-base);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  flex: 0 0 auto;
}
.ws-range {
  flex: 1 1 auto;
  appearance: none;
  height: 4px;
  border-radius: 999px;
  background: linear-gradient(to right, var(--accent) var(--p), var(--panel-3) var(--p));
  outline: none;
  cursor: pointer;
}
.ws-range::-webkit-slider-thumb {
  appearance: none;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--accent);
  border: 2px solid #fff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
}
</style>
