<script setup lang="ts">
/**
 * 角色预演台的 3D 舞台。
 *
 * 与模板试拍台的 `WhiteStage` 共用同一个 `DirectorEngine`，区别只在输入：
 * 这里吃的是 `characterStageProject` 装配的工程 —— **只有角色，没有场景**。
 * 台上不会出现墙、货架、道具，抽帧画面是干净的人 + 灰底。
 *
 * 主画面是自由视角（看得见站位、朝向与机位白模），右下角小窗是这一镜的
 * 成片视角。改站位时看大图，判构图时看小窗。
 *
 * three.js 600KB：这一页同样用 defineAsyncComponent 包一层，别让主包背它。
 */
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { DirectorEngine } from '@/previs/core/engine'
import { evaluateDirectorFrame } from '@/previs/core/playback'
import type { OpenDirectorProject } from '@/previs/core/project'
import type { Vec3 } from '@/previs/core/types'

const props = defineProps<{
  project: OpenDirectorProject | null
  durationSec: number
  /**
   * 台上要不要显示机位白模。默认关：这一页要"只有角色"，那块灰盒子
   * 站在机位上、又常被人挡住半个身子，第一眼像台上摆了件道具。
   * 需要判机位从哪边拍时再打开（成片小窗始终显示机位视角）。
   */
  showCamera?: boolean
}>()

const emit = defineEmits<{
  /** 在台上拖动角色：把米制坐标交回页面，由页面负责落盘 */
  move: [id: string, position: { x: number; z: number }]
  /** 点选角色（点空白处传 null） */
  pick: [id: string | null]
}>()

const stageEl = ref<HTMLDivElement | null>(null)
const monitorEl = ref<HTMLDivElement | null>(null)
const timeSec = ref(0)
const playing = ref(false)

let engine: DirectorEngine | null = null
let observer: ResizeObserver | null = null
let raf = 0
let rebuildTimer: ReturnType<typeof setTimeout> | null = null

const duration = computed(() => Math.max(0.5, props.durationSec))
const progress = computed(() => `${(timeSec.value / duration.value) * 100}%`)
const shotOf = computed(() => props.project?.plans[0]?.shots[0] ?? null)

/** 成片小窗按项目画幅显示：竖屏项目不能塞进 16:9 的框里，人会被压扁 */
const monitorAspect = computed(() => {
  const [w, h] = String(shotOf.value?.aspect ?? '16:9').split(':').map(Number)
  return h ? `${w} / ${h}` : '16 / 9'
})

/** 竖屏的小窗又高又窄，宽度要跟着收，否则一块黑影盖住半个人 */
const monitorWidth = computed(() => {
  const aspect = String(shotOf.value?.aspect ?? '16:9')
  if (aspect === '9:16') return '15%'
  if (aspect === '1:1') return '21%'
  return '30%'
})

function applyAt(t: number): void {
  if (!engine || !props.project) return
  const plan = props.project.plans[0]
  const frame = evaluateDirectorFrame(plan, props.project.elements, t)
  if (!frame) return
  engine.syncElements(frame.elements)
  engine.applyCameraPose(frame.camera)
}

function build(): void {
  if (!engine || !props.project) return
  const shot = shotOf.value
  if (!shot) return
  engine.syncElements(props.project.elements)
  engine.setCameraPath(
    (shot.cameraKeyframes ?? []).map((keyframe) => ({
      position: { ...keyframe.position },
      target: { ...keyframe.target },
      fov: keyframe.fov,
      rollDeg: keyframe.rollDeg
    }))
  )
  /*
   * 自由视角站在人群斜后方：人和机位白模同时进画面。距离跟着人群宽度走，
   * 六个人时固定 4.3 米只看得见中间两个。
   */
  const xs = props.project.elements.map((element) => element.position.x)
  const width = xs.length ? Math.max(1.4, Math.max(...xs) - Math.min(...xs)) : 1.4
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

async function init(): Promise<void> {
  if (engine) return
  await nextTick()
  if (!stageEl.value) return
  engine = new DirectorEngine(stageEl.value)
  // 台上允许直接拖人：站位是这一页唯一要反复调的东西
  engine.setTransformControlsVisible(true)
  engine.setCameraHelpersVisible(props.showCamera === true)
  engine.setFrustumVisible(false)
  engine.setShotTargetVisible(false)
  engine.onTransformCommit = (id, transform) => {
    emit('move', id, { x: transform.position.x, z: transform.position.z })
  }
  engine.onPick = (id) => emit('pick', id)
  if (monitorEl.value) engine.attachMonitor(monitorEl.value)
  observer = new ResizeObserver(() => engine?.resize())
  observer.observe(stageEl.value)
  build()
  engine.resize()
}

function teardown(): void {
  stop()
  if (rebuildTimer) {
    clearTimeout(rebuildTimer)
    rebuildTimer = null
  }
  observer?.disconnect()
  observer = null
  engine?.dispose()
  engine = null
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

/**
 * 按时间点连抽几张（抽 3 帧 / 导出用）。
 *
 * 抽完把播放头放回原处：用户正站在某一帧上判断构图，抽帧不该顺手把他
 * 正在看的那一帧挪走。
 */
function captureAt(times: number[], width = 960, transparent = false): string[] {
  if (!engine) return []
  const keep = timeSec.value
  const out = times.map((t) => {
    applyAt(Math.max(0, Math.min(duration.value, t)))
    return transparent
      ? engine?.captureTransparent(shotOf.value?.aspect ?? '16:9', width) ?? ''
      : engine?.captureShot(shotOf.value?.aspect ?? '16:9', width) ?? ''
  })
  applyAt(keep)
  return out.filter(Boolean)
}

/** 俯视图：站位 + 机位关系，一张图能看懂"谁站在哪、机位从哪边拍" */
function captureTop(width = 720): string {
  return engine?.captureTopView(shotOf.value?.aspect ?? '16:9', width, true) ?? ''
}

function syncNow(): void {
  if (timeSec.value > duration.value) timeSec.value = duration.value
  build()
}

defineExpose({ captureAt, captureTop, syncNow })

/**
 * 页面每次改站位 / 机位都会生成一份新工程，这里按 90ms 合并重建。
 *
 * 拖动时 `onTransformCommit` 只在松手那一刻触发一次，但右侧滑块是连续值 ——
 * 不合并的话推一次滑块要重建几十次，画面会一顿一顿。重建而不是增量同步，
 * 是因为 `evaluateDirectorFrame` 读的是 elementStates 里的**起始**位置：
 * 只 syncElements 而不重建，下一帧动画又会把人拉回旧位置。
 */
watch(
  () => props.showCamera,
  (on) => engine?.setCameraHelpersVisible(on === true)
)

/** 画幅换了，小窗尺寸也换了：渲染器要跟着改一次尺寸，不然画面糊 */
watch(monitorAspect, () => {
  void nextTick(() => engine?.resize())
})

watch(
  () => props.project,
  () => {
    if (timeSec.value > duration.value) timeSec.value = duration.value
    if (rebuildTimer) clearTimeout(rebuildTimer)
    rebuildTimer = setTimeout(() => {
      rebuildTimer = null
      build()
    }, 90)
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
  <div class="cs">
    <div class="cs-canvas">
      <div ref="stageEl" class="cs-stage" />
      <div
        ref="monitorEl"
        class="cs-monitor"
        :style="{ aspectRatio: monitorAspect, width: monitorWidth }"
      />
      <!-- 灰块是机位白模，不是道具：不说明的话，第一眼会以为台上摆了个箱子 -->
      <div class="cs-hint">
        只有角色 · 无场景 · 右下角是成片视角<template v-if="showCamera"> · 灰块是机位</template>
      </div>
    </div>

    <div class="cs-bar">
      <button class="cs-play" :title="playing ? '暂停' : '播放'" @click="toggle">
        <svg v-if="!playing" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path d="M4 2.5L13 8L4 13.5Z" fill="currentColor" />
        </svg>
        <svg v-else viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <rect x="3.5" y="2.5" width="3" height="11" fill="currentColor" />
          <rect x="9.5" y="2.5" width="3" height="11" fill="currentColor" />
        </svg>
      </button>
      <span class="cs-time">{{ timeSec.toFixed(1) }}s / {{ duration.toFixed(1) }}s</span>
      <input
        class="cs-range"
        type="range"
        min="0"
        :max="duration"
        step="0.02"
        :value="timeSec"
        :style="{ '--p': progress }"
        @input="seek"
      />
      <span class="cs-ops">拖人调站位 · 滚轮缩放 · 右键平移</span>
    </div>
  </div>
</template>

<style scoped>
.cs {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
}
.cs-canvas {
  position: relative;
  width: 100%;
  aspect-ratio: 16 / 9;
  border-radius: 10px;
  overflow: hidden;
  background: #16181c;
  border: 1px solid var(--line);
}
.cs-stage {
  position: absolute;
  inset: 0;
}
.cs-stage :deep(canvas) {
  display: block;
}
.cs-monitor {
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
.cs-hint {
  position: absolute;
  left: 10px;
  top: 10px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  color: rgba(255, 255, 255, 0.86);
  background: rgba(0, 0, 0, 0.38);
  pointer-events: none;
}
.cs-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 2px;
}
.cs-play {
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
.cs-play:hover {
  background: var(--click-bg-hover);
}
.cs-time {
  font-size: 11.5px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  flex: 0 0 auto;
}
.cs-range {
  flex: 1 1 auto;
  appearance: none;
  height: 4px;
  border-radius: 999px;
  background: linear-gradient(to right, var(--accent) var(--p), var(--panel-3) var(--p));
  outline: none;
  cursor: pointer;
}
.cs-range::-webkit-slider-thumb {
  appearance: none;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--accent);
  border: 2px solid #fff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
}
.cs-ops {
  flex: 0 0 auto;
  font-size: 10.5px;
  color: var(--muted-3);
  white-space: nowrap;
}
</style>
