<script setup lang="ts">
/**
 * 白模预演：把分镜直接搭成三维走位。
 *
 * 这一页不是流水线的一关（没有产出物、不进阶段闸门），它读 ①② 的结果，
 * 给 ③ 组合之前一个"先看看空间关系"的地方。改动默认只落 `previs:<项目id>`
 * 这一份 meta，不回头改分镜；唯一的例外是镜头描述 / 画面描述 —— 它们本来就
 * 属于分镜，改了就写回 beat，预演由旧稿提示引导用户显式重新生成。
 */
import { computed, nextTick, onActivated, onDeactivated, onUnmounted, ref, watch } from 'vue'
import {
  NButton,
  NButtonGroup,
  NCheckbox,
  NInput,
  NInputNumber,
  NModal,
  NSelect,
  NSlider,
  useMessage
} from 'naive-ui'
import { uid } from '@/core/id'
import { backendKv } from '@/core/backend'
import { useBeatStore } from '@/stores/beats'
import { useRegistryStore } from '@/stores/registry'
import { useProjectStore } from '@/stores/project'
import { useProviderStore } from '@/stores/provider'
import { DirectorEngine, type CameraPose } from '@/previs/core/engine'
import { evaluateDirectorFrame } from '@/previs/core/playback'
import { detectClipping, type ClipIssue } from '@/previs/core/clip'
import { normalizeShotTimes, type OpenDirectorProject } from '@/previs/core/project'
import { CAMERA_TEMPLATES, cameraTemplate } from '@/previs/core/cameraTemplates'
import { createMotionKeyframes, motionTemplate, MOTION_TEMPLATES } from '@/previs/core/motionTemplates'
import { findPose, POSE_PRESETS } from '@/previs/core/poses'
import { PREVIS_FOV, applyCameraMove, buildPrevisProject, sourceStamp } from '@/previs/buildProject'
import {
  EXPORT_DEFAULT_INTERVAL,
  EXPORT_DEFAULT_STRENGTH,
  EXPORT_MAX_PER_SHOT,
  occupiedFrameIndexes,
  planShotFrames,
  type KeyframeExportConfig,
  type ShotFramePlan
} from '@/previs/keyframeExport'
import { beatFrames } from '@/domain/timing'
import { STRENGTH_HARD, STRENGTH_REF, strengthHint, strengthLabel } from '@/domain/references'
import { moveFrom, rotateAround, shiftSubjectPlacement, travelDistanceOf, turnSpecOf, turnTo, yawOf } from '@/previs/actionEdit'
import { generatePrevisLayout, sceneLayoutFromLook, sceneModelInputOf, type PrevisLayout, type SceneLayout } from '@/previs/sceneModel'
import { applyPrevisPatches, previsAdviceBrief, previsPatchRows } from '@/previs/advice'
import type { AdvicePrevisPatch } from '@/core/llm/advice'
import StageAdvice from '@/components/StageAdvice.vue'
import { previsSubjectReadiness } from '@/previs/readiness'
import { SUBJECT_REF_LABEL } from '@/domain/subjectRefs'
import type {
  DirectorActionClip,
  DirectorActionId,
  DirectorCameraMove,
  DirectorElement,
  DirectorSequenceShot,
  MannequinElement,
  Vec3
} from '@/previs/core/types'

const props = defineProps<{ projectId: string; active?: boolean }>()
const emit = defineEmits<{ register: []; focusBeat: [beatId: string] }>()

const beats = useBeatStore()
const registry = useRegistryStore()
const projectStore = useProjectStore()
const provider = useProviderStore()
const message = useMessage()

const RECORD_VERSION = 5

interface PrevisRecord {
  version: number
  /** 生成时的来源指纹；和当前对不上就说明分镜/主体改过了 */
  sourceHash: string
  builtAt: number
  /** AI 搭景结果；null = 没接模型，用默认环境 */
  layout?: PrevisLayout | null
  /**
   * 白模抽帧的参与镜头 / 间隔 / 强度。
   *
   * 存在预演记录里而不是 Beat 上：sourceStamp 含 beat.updatedAt，往分镜上写
   * 任何字段都会把这份预演判成旧稿，用户下次打开就被催着重新生成。
   */
  keyframeExport?: KeyframeExportConfig
  project: OpenDirectorProject
}

const loading = ref(false)
const loaded = ref(false)
const project = ref<OpenDirectorProject | null>(null)
const builtLayout = ref<PrevisLayout | null>(null)
const builtStamp = ref('')
const builtAt = ref(0)
const layoutLoading = ref(false)
const selectedId = ref<string | null>(null)
const shotId = ref('')
const timeSec = ref(0)
const playing = ref(false)
const savedAt = ref(0)
const saveError = ref('')

/* 白模 → 关键帧：抽帧配置与执行状态 */
const exportConfig = ref<KeyframeExportConfig | null>(null)
const exportOpen = ref(false)
const exportSelection = ref<string[]>([])
const exportInterval = ref(EXPORT_DEFAULT_INTERVAL)
const exportStrength = ref(EXPORT_DEFAULT_STRENGTH)
const exporting = ref(false)
const exportDone = ref(0)
const exportTotal = ref(0)

const stageEl = ref<HTMLDivElement | null>(null)
const monitorEl = ref<HTMLDivElement | null>(null)

let engine: DirectorEngine | null = null
let observer: ResizeObserver | null = null
let raf = 0
let saveTimer: ReturnType<typeof setTimeout> | null = null
let lastSyncedFrame = -1
let layoutRun = 0

const fps = computed(() => projectStore.settings.fps || 24)
const plan = computed(() => project.value?.plans.find((item) => item.id === project.value?.activePlanId) ?? project.value?.plans[0] ?? null)
const shots = computed(() => plan.value?.shots ?? [])
const activeShot = computed(() => shots.value.find((shot) => shot.id === shotId.value) ?? shots.value[0] ?? null)
/** 当前镜头对应的分镜拍：镜头描述 / 画面描述从这里读写 */
const activeBeat = computed(() => {
  const id = activeShot.value?.beatId
  return id ? beats.beats.find((beat) => beat.id === id) ?? null : null
})
const total = computed(() => shots.value.reduce((max, shot) => Math.max(max, shot.startSec + shot.durationSec), 0))
const actorCount = computed(() => project.value?.elements.filter((element) => element.kind === 'mannequin').length ?? 0)
const frameNo = computed(() => Math.round(timeSec.value * fps.value))

/** 穿模检测：按真实包围盒全片扫一遍，结果只读，不改预演本身 */
const clipIssues = computed(() =>
  project.value && plan.value ? detectClipping(plan.value, project.value.elements) : []
)
const clipErrorCount = computed(() => clipIssues.value.filter((issue) => issue.severity === 'error').length)
const activeClipIssues = computed(() => {
  const id = activeShot.value?.id
  return id ? clipIssues.value.filter((issue) => issue.shotId === id) : []
})
const showAllClips = ref(false)
const shownClipIssues = computed(() => (showAllClips.value ? clipIssues.value : activeClipIssues.value))

function jumpToClip(issue: ClipIssue): void {
  const shot = shots.value.find((item) => item.id === issue.shotId)
  if (!shot) return
  selectShot(shot.id)
  seek(shot.startSec + Math.max(0, Math.min(shot.durationSec, issue.timeSec)))
}

/* ------------------------------------------------------------------ *
 * 白模 → 关键帧
 * ------------------------------------------------------------------ */

/** 抽出来的图只当构图锚点，不用出成片分辨率；960 宽已经够模型读走位 */
const EXPORT_IMAGE_WIDTH = 960

const beatById = computed(() => new Map(beats.beats.map((beat) => [beat.id, beat])))

/**
 * 这一镜按分镜帧数抽。
 *
 * 用户可能只改了预演里的时长（setShotDuration 不写回分镜），那种情况下取
 * 两者较小值：关键帧的 frameIdx 是按分镜帧数夹取的，抽到拍外只会挤在末帧。
 */
function shotFramesOf(shot: DirectorSequenceShot): number {
  const beat = shot.beatId ? beatById.value.get(shot.beatId) : undefined
  const fromShot = Math.max(1, Math.round(shot.durationSec * fps.value))
  return beat ? Math.max(1, Math.min(fromShot, beatFrames(beat, projectStore.settings))) : fromShot
}

/** 这一拍已被别的（非白模导出）关键帧占住的帧位 */
function occupiedFramesFor(beatId: string, frames: number): number[] {
  return occupiedFrameIndexes(
    registry.keyframesFor(beatId).filter((asset) => asset.source !== 'previs'),
    frames
  )
}

interface ExportJob {
  shot: DirectorSequenceShot
  beatId: string
  frames: number
  plan: ShotFramePlan
}

const exportJobs = computed<ExportJob[]>(() => {
  const picked = new Set(exportSelection.value)
  const out: ExportJob[] = []
  for (const shot of shots.value) {
    if (!picked.has(shot.id) || !shot.beatId || !beatById.value.has(shot.beatId)) continue
    const frames = shotFramesOf(shot)
    out.push({
      shot,
      beatId: shot.beatId,
      frames,
      plan: planShotFrames(frames, exportInterval.value, occupiedFramesFor(shot.beatId, frames))
    })
  }
  return out
})
const exportFrameCount = computed(() =>
  exportJobs.value.reduce((n, job) => n + job.plan.frames.length, 0)
)
const exportSkipCount = computed(() =>
  exportJobs.value.reduce((n, job) => n + job.plan.skipped, 0)
)
const exportCappedShots = computed(() => exportJobs.value.filter((job) => job.plan.capped).length)
const exportableShotIds = computed(() =>
  shots.value.filter((shot) => shot.beatId).map((shot) => shot.id)
)
const exportStrengthHint = computed(() => strengthHint(exportStrength.value))

function toggleExportShot(id: string, on: boolean): void {
  const picked = new Set(exportSelection.value)
  if (on) picked.add(id)
  else picked.delete(id)
  exportSelection.value = [...picked]
}

function selectAllExportShots(): void {
  exportSelection.value = [...exportableShotIds.value]
}

function clearExportShots(): void {
  exportSelection.value = []
}

function setExportStrength(value: number | number[]): void {
  const raw = Array.isArray(value) ? value[0] : value
  exportStrength.value = Math.max(0, Math.min(100, Math.round(Number(raw) || 0)))
}

function setExportInterval(value: number | null): void {
  exportInterval.value = Math.max(1, Math.min(240, Math.round(Number(value) || 1)))
}

function jobOf(shotId: string): ExportJob | undefined {
  return exportJobs.value.find((job) => job.shot.id === shotId)
}

/** 打开弹窗时恢复上次的勾选与参数；第一次打开默认全选、每 12 帧一张、强度 60 */
function openKeyframeExport(): void {
  stop()
  const restored = exportConfig.value
  exportSelection.value = restored
    ? restored.shotIds.filter((id) => exportableShotIds.value.includes(id))
    : [...exportableShotIds.value]
  exportInterval.value = Math.max(1, Math.round(restored?.intervalFrames ?? EXPORT_DEFAULT_INTERVAL))
  exportStrength.value = Math.max(
    0,
    Math.min(100, Math.round(restored?.strength ?? EXPORT_DEFAULT_STRENGTH))
  )
  exportOpen.value = true
}

function dataUrlToBlob(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(',')
  const head = dataUrl.slice(0, comma)
  const body = dataUrl.slice(comma + 1)
  const mime = /data:([^;]+)/.exec(head)?.[1] || 'image/png'
  const bin = atob(body)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type: mime })
}

/**
 * 抽帧并落库。
 *
 * 一帧一张图：把播放头挪到那一帧、让引擎按当前镜头渲染、截一张 PNG，再按
 * 「指定帧」写成这一拍的关键帧。先清掉上一批白模图，所以这次没勾的镜头
 * 会一并退出生成 —— 勾选就是唯一的参与名单。
 */
async function runKeyframeExport(): Promise<void> {
  const pid = props.projectId
  if (!engine || !project.value || !plan.value || !pid || exporting.value) return
  const jobs = exportJobs.value.filter((job) => job.plan.frames.length)
  if (!jobs.length) {
    message.warning('没有可写入的帧：先勾选镜头，或把间隔调小一点')
    return
  }
  stop()
  exporting.value = true
  exportDone.value = 0
  exportTotal.value = jobs.reduce((n, job) => n + job.plan.frames.length, 0)
  const prevTime = timeSec.value
  const prevShot = shotId.value
  const captured: Array<{ beatId: string; frame: number; blob: Blob }> = []
  let written = 0
  try {
    // 先全部截完再动库：截图阶段失败（显卡 / 上下文出问题）时，
    // 上一批白模图还在，不会出现"删完旧的、新的没写成"
    for (const job of jobs) {
      for (const frame of job.plan.frames) {
        timeSec.value = job.shot.startSec + frame / fps.value
        lastSyncedFrame = -1
        applyTime(true)
        captured.push({
          beatId: job.beatId,
          frame,
          blob: dataUrlToBlob(engine.captureShot(job.shot.aspect, EXPORT_IMAGE_WIDTH))
        })
        exportDone.value = captured.length
        await nextTick()
      }
    }

    const beatIds = new Set(
      shots.value.map((shot) => shot.beatId).filter((id): id is string => !!id)
    )
    const previous = registry.assets.filter(
      (asset) =>
        asset.kind === 'keyframe' &&
        asset.source === 'previs' &&
        !!asset.refId &&
        beatIds.has(asset.refId)
    )
    for (const asset of previous) await registry.removeAsset(asset.id)

    for (const item of captured) {
      await registry.addGeneratedKeyframe(pid, item.beatId, item.blob, {
        placement: 'at',
        frameIdx: item.frame,
        strength: exportStrength.value,
        label: `白模 · 第 ${item.frame + 1} 帧`,
        source: 'previs'
      })
      written += 1
    }

    exportConfig.value = {
      shotIds: [...exportSelection.value],
      intervalFrames: exportInterval.value,
      strength: exportStrength.value
    }
    await saveNow()
    exportOpen.value = false
    message.success(
      `已写入 ${written} 张白模关键帧（${jobs.length} 个镜头 · 强度 ${exportStrength.value} ${strengthLabel(exportStrength.value)}）`
    )
  } catch (err) {
    message.error(`白模抽帧失败：${(err as Error).message}（已写入 ${written} 张）`)
  } finally {
    exporting.value = false
    timeSec.value = prevTime
    shotId.value = prevShot
    lastSyncedFrame = -1
    applyTime(true)
  }
}

const ENV_LABEL: Record<string, string> = { indoor: '室内', outdoor: '室外', neutral: '通用' }

interface SceneSection {
  key: string
  name: string
  kind: 'indoor' | 'outdoor' | 'neutral'
  shots: DirectorSequenceShot[]
  startSec: number
  durationSec: number
}

/** 连续属于同一场景的镜头并成一段，列表和时间轴都按段显示 */
const sceneSections = computed<SceneSection[]>(() => {
  const out: SceneSection[] = []
  for (const shot of shots.value) {
    const key = shot.sceneId ?? ''
    const last = out[out.length - 1]
    if (last && last.key === key) {
      last.shots.push(shot)
      last.durationSec += shot.durationSec
      continue
    }
    out.push({
      key,
      name: shot.sceneName || '未指定场景',
      kind: shot.sceneKind ?? 'neutral',
      shots: [shot],
      startSec: shot.startSec,
      durationSec: shot.durationSec
    })
  }
  return out
})
const sceneCount = computed(() => sceneSections.value.length)
const shotNumbers = computed(() => new Map(shots.value.map((shot, index) => [shot.id, index + 1])))
const cutShots = computed(() => shots.value.slice(1))

function pct(sec: number): string {
  return `${total.value > 0 ? (sec / total.value) * 100 : 0}%`
}

/** 只在站位组换了的时候标一次，免得每一镜都挂同样的小标签 */
function blockingMark(shot: DirectorSequenceShot): string {
  if (shot.blockingGroup == null) return ''
  const index = shots.value.indexOf(shot)
  const prev = index > 0 ? shots.value[index - 1] : null
  if (prev && prev.blockingGroup === shot.blockingGroup && prev.sceneId === shot.sceneId) return ''
  return `站位 ${shot.blockingGroup}`
}

/** 换场景 / 标了转场的切点画实线，同场景内切镜画虚线 */
function isHardCut(shot: DirectorSequenceShot): boolean {
  if (shot.transitionIn) return true
  const index = shots.value.indexOf(shot)
  const prev = index > 0 ? shots.value[index - 1] : null
  return !prev || prev.sceneId !== shot.sceneId
}

const currentStamp = computed(() =>
  sourceStamp({ beats: beats.beats, entities: registry.entities, settings: projectStore.settings })
)
const stale = computed(() => !!project.value && !!builtStamp.value && builtStamp.value !== currentStamp.value)

/**
 * 白模的入口条件：主体登记过，且分镜绑的主体都还在登记表里。
 *
 * 白模里的人、场景、道具全从登记表取 —— 没登记就只剩一座空台，主体被删了
 * 那几拍还会静默少人。与其搭一个假预览，不如把门挡住并说清缺什么。
 */
const readiness = computed(() => previsSubjectReadiness(beats.beats, registry.entities))
const subjectBlock = computed(() => {
  if (readiness.value.ready) return null
  if (readiness.value.empty) {
    return {
      title: '还没有登记主体',
      detail: '白模里的人、场景、道具都来自「主体登记」。先在那一页登记这一集有谁，这里才有东西可搭。',
      missing: []
    }
  }
  return {
    title: `${readiness.value.missing.length} 个主体已经不在登记表里`,
    detail: '分镜还绑着这些主体，白模会缺人、缺场景。点下面的拍号去「② 细节填充」重新绑定，或回「主体登记」补回同名主体。',
    missing: readiness.value.missing
  }
})

const selected = computed<DirectorElement | null>(
  () => project.value?.elements.find((element) => element.id === selectedId.value) ?? null
)
const selectedActor = computed<MannequinElement | null>(() =>
  selected.value?.kind === 'mannequin' ? selected.value : null
)
const actors = computed(() =>
  (project.value?.elements ?? []).filter((element): element is MannequinElement => element.kind === 'mannequin')
)

/**
 * 预演页的「提意见」：补丁只落在这份预演记录上，不回写分镜。
 * 每条套用后立刻重算当前帧并写盘，和手动编辑走同一套收尾。
 */
const adviceApi = computed(() => {
  const p = project.value
  const pl = plan.value
  if (!p || !pl) return undefined
  return {
    brief: previsAdviceBrief(pl, p.elements),
    explain: (patch: AdvicePrevisPatch) => previsPatchRows(pl, p.elements, patch),
    apply: (patch: AdvicePrevisPatch) => {
      const res = applyPrevisPatches(pl, p.elements, [patch])
      if (res.applied) {
        touch()
        applyTime(true)
        syncPath()
        void saveNow()
      }
      return res
    }
  }
})

/** 朝向按这一镜的站位算：跨镜承接下来的朝向才是台上看到的那个 */
const selectedActorFacing = computed(() => {
  const actor = selectedActor.value
  if (!actor) return 0
  return (activeShot.value?.elementStates[actor.id]?.rotationDeg ?? actor.rotationDeg).y
})

/**
 * 位置也按当前帧算：元素上的 position 只是初始站位，各镜是承接出来的。
 * 读初始坐标会和台上差出好几米，拖手柄时也会误以为人物"跳"了。
 */
const selectedActorPlacement = computed<Vec3 | null>(() => {
  const actor = selectedActor.value
  if (!actor) return null
  const frame = plan.value && shots.value.length && project.value
    ? evaluateDirectorFrame(plan.value, project.value.elements, timeSec.value)
    : null
  return frame?.elements.find((item) => item.id === actor.id)?.position ?? actor.position
})

/** 当前镜头这一段的环境是 AI 按描述搭的，还是没接模型时的默认模板 */
const activeSceneLayout = computed<SceneLayout | null>(() => {
  const key = activeShot.value?.sceneId ?? ''
  return builtLayout.value?.scenes[key] ?? null
})

/**
 * 主体登记里已经搭好的场景模型。
 *
 * 和 buildProject 同一优先级：主体模型 > 本集 AI 搭景 > 默认模板 —— 面板上说的
 * 环境必须就是台上摆的那一套，不能一边用主体模型一边写着「默认模板」。
 */
const activeSubjectLayout = computed<SceneLayout | null>(() => {
  const sceneId = activeShot.value?.sceneId
  if (!sceneId) return null
  const scene = registry.entities.find((entity) => entity.id === sceneId && entity.type === 'scene')
  return scene?.previs?.model?.parts?.length
    ? sceneLayoutFromLook(scene.name, scene.textDesc, scene.previs)
    : null
})
const envSourceLabel = computed(() =>
  activeSubjectLayout.value ? '主体模型' : builtLayout.value ? 'AI 搭景' : '默认环境'
)
const activeSceneSummary = computed(
  () => activeSubjectLayout.value?.summary || activeSceneLayout.value?.summary || ''
)
const scenePartCount = computed(
  () => activeSubjectLayout.value?.parts.length ?? activeSceneLayout.value?.parts.length ?? 0
)
const layoutTitle = computed(() => {
  const model = activeSubjectLayout.value
  if (model) {
    const scene = registry.entities.find((entity) => entity.id === activeShot.value?.sceneId)
    return `环境来自「${scene?.name ?? '场景'}」在主体登记里搭好的模型 · ${model.parts.length} 块${
      model.summary ? ` · ${model.summary}` : ''
    }`
  }
  if (!builtLayout.value) return '没接模型或生成失败：环境按场景名套默认模板'
  const when = new Date(builtLayout.value.generatedAt).toLocaleTimeString('zh-CN', { hour12: false })
  const actionCount = builtLayout.value.actions?.length ?? 0
  const shotCount = builtLayout.value.shots?.length ?? 0
  const stagedCount =
    builtLayout.value.staging?.reduce((sum, entry) => sum + entry.actors.length, 0) ?? 0
  const bits = [
    actionCount ? `编排 ${actionCount} 个动作` : '',
    shotCount ? `${shotCount} 个机位` : '',
    stagedCount ? `${stagedCount} 个站位` : ''
  ].filter(Boolean)
  return `${builtLayout.value.model || '已接入模型'} · ${when} 生成${
    bits.length ? ` · ${bits.join(' · ')}` : ''
  }${activeSceneSummary.value ? ` · ${activeSceneSummary.value}` : ''}`
})

/** 不点舞台也能选人：面板里点名字，和点白模是同一件事 */
function selectActor(id: string): void {
  selectedId.value = id
  engine?.setSelection([id])
}

function setGizmoMode(mode: 'translate' | 'rotate'): void {
  gizmoMode.value = mode
  engine?.setTransformMode(mode)
}

const SCALE_LABEL: Record<string, string> = {
  'extreme-wide': '大远景',
  wide: '远景 / 全景',
  medium: '中景',
  'medium-close': '中近景',
  'close-up': '近景',
  'extreme-close-up': '特写'
}
const scaleLabel = computed(() => (activeShot.value?.shotScale ? SCALE_LABEL[activeShot.value.shotScale] : '—'))
const activeSegmentLabel = computed(() => {
  const shot = activeShot.value
  if (!shot) return ''
  const parts: string[] = []
  if (shot.blockingGroup != null) parts.push(`站位 ${shot.blockingGroup}`)
  if (shot.blockingLabel) parts.push(shot.blockingLabel)
  if (shot.transitionIn) parts.push('转场进入')
  return parts.join(' · ')
})

const moveOptions = CAMERA_TEMPLATES.map((item) => ({
  label: `${item.category} · ${item.label}`,
  value: item.id
}))
const poseOptions = POSE_PRESETS.map((item) => ({ label: item.label, value: item.id }))
const motionOptions = MOTION_TEMPLATES.map((item) => ({ label: `${item.category} · ${item.label}`, value: item.id }))
const newActionId = ref<DirectorActionId>('speak')
const gizmoMode = ref<'translate' | 'rotate'>('translate')
const expandedActionId = ref<string | null>(null)
const turnSideOptions = [
  { label: '右转', value: 'right' },
  { label: '左转', value: 'left' }
]

const saveLabel = computed(() => {
  if (saveError.value) return `未保存：${saveError.value}`
  if (!savedAt.value) return '改动会自动保存'
  return `已保存 ${new Date(savedAt.value).toLocaleTimeString('zh-CN', { hour12: false })}`
})

function recordKey(): string {
  return `previs:${props.projectId}`
}

function formatTime(seconds: number): string {
  const s = Math.max(0, seconds)
  const mm = Math.floor(s / 60)
  const ss = Math.floor(s % 60)
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${Math.floor((s % 1) * 10)}`
}

function elementName(id: string): string {
  return project.value?.elements.find((element) => element.id === id)?.name ?? id
}

function moveLabel(move: DirectorCameraMove): string {
  return cameraTemplate(move).label
}

/* ------------------------------------------------------------------ *
 * 引擎
 * ------------------------------------------------------------------ */

function ensureEngine(): void {
  if (engine || !stageEl.value) return
  engine = new DirectorEngine(stageEl.value)
  engine.setTransformControlsVisible(true)
  engine.setCameraHelpersVisible(true)
  engine.onPick = (id) => {
    selectedId.value = id
    engine?.setSelection(id ? [id] : [])
  }
  engine.onCameraRigPick = () => {
    selectedId.value = null
  }
  engine.onTransformCommit = (id, transform, mode) => commitTransform(id, transform, mode)
  if (monitorEl.value) engine.attachMonitor(monitorEl.value)
  observer = new ResizeObserver(() => engine?.resize())
  observer.observe(stageEl.value)
}

function teardownEngine(): void {
  observer?.disconnect()
  observer = null
  if (engine) {
    engine.dispose()
    engine = null
  }
}

function defaultPose(): CameraPose {
  return { position: { x: 0, y: 1.7, z: 6 }, target: { x: 0, y: 1, z: 0 }, fov: PREVIS_FOV }
}

/** 跟播放头走：镜头相机、人物状态、当前镜头都按同一帧算 */
function applyTime(force = false): void {
  if (!engine || !project.value) return
  const frameIndex = Math.floor(timeSec.value * fps.value)
  if (!force && frameIndex === lastSyncedFrame) return
  lastSyncedFrame = frameIndex
  const frame = plan.value && shots.value.length
    ? evaluateDirectorFrame(plan.value, project.value.elements, timeSec.value)
    : null
  if (frame) {
    engine.syncElements(frame.elements)
    engine.applyCameraPose(frame.camera)
    shotId.value = frame.shot.id
  } else {
    engine.syncElements(project.value.elements)
    engine.applyCameraPose(defaultPose())
  }
}

function syncPath(): void {
  if (!engine) return
  const poses: CameraPose[] = (activeShot.value?.cameraKeyframes ?? []).map((keyframe) => ({
    position: { ...keyframe.position },
    target: { ...keyframe.target },
    fov: keyframe.fov,
    rollDeg: keyframe.rollDeg
  }))
  engine.setCameraPath(poses)
}

/** 自由视角退回机位附近：看得到舞台全貌，也看得到机位白模 */
function focusShot(): void {
  const shot = activeShot.value
  if (!engine || !shot) return
  engine.applyShot({
    id: shot.id,
    name: shot.name,
    position: { x: shot.target.x + 3.4, y: 2.9, z: shot.target.z + 4.4 },
    target: { ...shot.target },
    fov: 45,
    aspect: shot.aspect,
    createdAt: shot.createdAt
  })
  syncPath()
  engine.setSelection(selectedId.value ? [selectedId.value] : [])
}

/* ------------------------------------------------------------------ *
 * 播放
 * ------------------------------------------------------------------ */

function stop(): void {
  playing.value = false
  if (raf) cancelAnimationFrame(raf)
  raf = 0
}

function play(): void {
  if (!shots.value.length) return
  if (timeSec.value >= total.value - 1e-3) timeSec.value = 0
  playing.value = true
  const wallStart = performance.now()
  const from = timeSec.value
  const tick = (now: number) => {
    if (!playing.value) return
    const next = from + (now - wallStart) / 1000
    timeSec.value = total.value > 0 ? next % total.value : 0
    applyTime()
    raf = requestAnimationFrame(tick)
  }
  raf = requestAnimationFrame(tick)
}

function togglePlay(): void {
  if (playing.value) stop()
  else play()
}

function seek(value: number): void {
  stop()
  timeSec.value = Math.max(0, Math.min(total.value, Number(value) || 0))
  lastSyncedFrame = -1
  applyTime(true)
}

function onScrub(event: Event): void {
  seek(Number((event.target as HTMLInputElement).value))
}

function selectShot(id: string): void {
  const shot = shots.value.find((item) => item.id === id)
  if (!shot) return
  stop()
  shotId.value = shot.id
  expandedActionId.value = null
  timeSec.value = shot.startSec + 0.001
  lastSyncedFrame = -1
  applyTime(true)
  focusShot()
}

/* ------------------------------------------------------------------ *
 * 读取 / 生成 / 保存
 * ------------------------------------------------------------------ */

function validRecord(saved: PrevisRecord | undefined): saved is PrevisRecord {
  return !!saved
    && saved.version === RECORD_VERSION
    && saved.project?.version === 1
    && Array.isArray(saved.project.plans)
    && saved.project.plans.length > 0
    && Array.isArray(saved.project.elements)
}

function selectInitial(): void {
  timeSec.value = 0
  lastSyncedFrame = -1
  shotId.value = shots.value[0]?.id ?? ''
  if (shots.value[0]) timeSec.value = shots.value[0].startSec
}

async function ensureLoaded(): Promise<void> {
  if (loaded.value || !props.projectId) return
  // 主体没定义好之前不搭：空台 / 缺人的预演比没有更容易误导
  if (!readiness.value.ready) return
  loaded.value = true
  loading.value = true
  try {
    const saved = await backendKv.get<PrevisRecord>(recordKey())
    if (validRecord(saved)) {
      project.value = saved.project
      builtLayout.value = saved.layout ?? null
      builtStamp.value = saved.sourceHash
      builtAt.value = saved.builtAt
      exportConfig.value = saved.keyframeExport ?? null
      selectInitial()
    } else {
      await regenerate(true)
    }
  } catch (err) {
    message.warning(`读取预演失败：${(err as Error).message}`)
    buildNow(null)
    void saveNow()
  } finally {
    loading.value = false
    await nextTick()
    ensureEngine()
    applyTime(true)
    focusShot()
  }
}

function buildNow(layout: PrevisLayout | null = builtLayout.value): void {
  builtLayout.value = layout
  project.value = buildPrevisProject({
    projectId: props.projectId,
    projectName: projectStore.current?.name ?? '',
    beats: beats.beats,
    entities: registry.entities,
    settings: projectStore.settings,
    layout
  })
  builtStamp.value = currentStamp.value
  builtAt.value = Date.now()
  selectedId.value = null
  selectInitial()
}

/**
 * 让接入的模型按分镜搭景。
 *
 * 没配供应商 / 调用失败都返回 null，由 buildNow 走默认模板 —— 这一页不能
 * 因为模型不可用就一直转圈，也不能把失败伪装成"搭好了"。
 */
async function generateLayout(): Promise<PrevisLayout | null> {
  if (!beats.beats.length) return null
  try {
    if (!provider.providers.length) await provider.load()
    if (!provider.ready) return null
    const input = sceneModelInputOf({
      projectName: projectStore.current?.name ?? '',
      beats: beats.beats,
      entities: registry.entities
    })
    if (!input.scenes.length) return null
    layoutLoading.value = true
    return await generatePrevisLayout(
      input,
      (messages, options) => provider.callJson(messages, options),
      provider.current?.model ?? ''
    )
  } catch (err) {
    message.warning(`AI 搭景失败，环境 / 动作 / 机位先走默认模板：${(err as Error).message}`)
    return null
  } finally {
    layoutLoading.value = false
  }
}

async function regenerate(initial = false): Promise<void> {
  if (!props.projectId || !readiness.value.ready) return
  stop()
  const run = ++layoutRun
  loading.value = true
  try {
    const layout = await generateLayout()
    if (run !== layoutRun) return
    buildNow(layout)
    await nextTick()
    ensureEngine()
    applyTime(true)
    focusShot()
    await saveNow()
    if (!initial) {
      message.success(
        layout ? '已按当前分镜重新生成（AI 搭景 + 动作 / 机位 / 站位）' : '已按当前分镜重新生成（默认模板）'
      )
    }
  } finally {
    if (run === layoutRun) loading.value = false
  }
}

function scheduleSave(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    void saveNow()
  }, 500)
}

async function saveNow(): Promise<void> {
  if (!project.value || !props.projectId) return
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  try {
    await backendKv.set(recordKey(), {
      version: RECORD_VERSION,
      sourceHash: builtStamp.value,
      builtAt: builtAt.value,
      layout: builtLayout.value,
      keyframeExport: exportConfig.value ?? undefined,
      project: project.value
    } satisfies PrevisRecord)
    savedAt.value = Date.now()
    saveError.value = ''
  } catch (err) {
    saveError.value = (err as Error).message
  }
}

/* ------------------------------------------------------------------ *
 * 编辑
 * ------------------------------------------------------------------ */

function touch(): void {
  scheduleSave()
  lastSyncedFrame = -1
}

function commitTransform(
  id: string,
  transform: { position: { x: number; y: number; z: number }; rotationDeg: { x: number; y: number; z: number }; scale: { x: number; y: number; z: number } },
  mode: 'translate' | 'rotate' | 'scale' = 'translate'
): void {
  const element = project.value?.elements.find((item) => item.id === id)
  if (!element) return

  // 旋转手柄：只改动朝向，且按"当前这一帧"的朝向算增量。
  // 这样转身动作中途被旋转时，动作前后的相对转角不会被抹平。
  if (mode === 'rotate') {
    const frame = plan.value && shots.value.length
      ? evaluateDirectorFrame(plan.value, project.value!.elements, timeSec.value)
      : null
    const current = frame?.elements.find((item) => item.id === id)?.rotationDeg ?? element.rotationDeg
    // 按朝向差算，不逐分量做差：同一朝向的欧拉角写法可能差 180°
    let deltaYaw = yawOf(transform.rotationDeg) - yawOf(current)
    deltaYaw = (((deltaYaw + 540) % 360) + 360) % 360 - 180
    if (Math.abs(deltaYaw) < 1e-6) return
    const addYaw = (value: { x: number; y: number; z: number }) => ({
      x: value.x,
      y: (value.y || 0) + deltaYaw,
      z: value.z
    })
    element.rotationDeg = addYaw(element.rotationDeg)
    for (const shot of shots.value) {
      const state = shot.elementStates[id]
      if (state) state.rotationDeg = addYaw(state.rotationDeg)
      for (const action of shot.actions) {
        if (action.elementId !== id) continue
        if (action.fromRotationDeg) action.fromRotationDeg = addYaw(action.fromRotationDeg)
        if (action.toRotationDeg) action.toRotationDeg = addYaw(action.toRotationDeg)
        for (const keyframe of action.keyframes ?? []) {
          if (keyframe.rotationDeg) keyframe.rotationDeg = addYaw(keyframe.rotationDeg)
        }
        // 朝向转了，走位路径也绕着起点转同样的角，否则人会横着「走」
        action.to = rotateAround(action.to, action.from, deltaYaw)
        for (const keyframe of action.keyframes ?? []) {
          if (keyframe.position) keyframe.position = rotateAround(keyframe.position, action.from, deltaYaw)
        }
      }
    }
    touch()
    applyTime(true)
    return
  }

  // 平移的基准是「当前帧」的位置：各镜站位是承接出来的，用元素初始坐标
  // 当基准会把位移在后面的段落放大，并让每一段都跟着多走一遍。
  const frame = plan.value && shots.value.length
    ? evaluateDirectorFrame(plan.value, project.value!.elements, timeSec.value)
    : null
  const current = frame?.elements.find((item) => item.id === id)?.position ?? element.position
  shiftSubjectPlacement(shots.value, element, current, transform.position)
  touch()
  applyTime(true)
}

function setPose(value: string | number | null): void {
  const actor = selectedActor.value
  if (!actor || typeof value !== 'string') return
  actor.poseId = value
  actor.joints = structuredClone(findPose(value)?.joints ?? {})
  touch()
  applyTime(true)
}

/**
 * 镜头 / 画面描述属于分镜：改了要写回 beat，预演重新生成才会按新描述重算。
 *
 * 但每敲一个字就 updateBeat 会换掉 beats.ordered 的引用，全应用唯一那份
 * segmentViews 随即把 284 段重算一遍（含接缝合成分、配音帧长、逐段校验）。
 * 改成本地草稿 + 失焦落库；切页时 onDeactivated 兜底把没来得及失焦的写回。
 */
const descDrafts = ref<Record<string, string>>({})
type DescField = 'direction' | 'visualDesc'

function descKey(beatId: string, field: DescField): string {
  return `${beatId}:${field}`
}
function descValue(beatId: string, field: DescField, base: string): string {
  return descDrafts.value[descKey(beatId, field)] ?? base
}
function draftDesc(beatId: string, field: DescField, value: string): void {
  const k = descKey(beatId, field)
  descDrafts.value = { ...descDrafts.value, [k]: value }
}
function setDirection(value: string): void {
  const beat = activeBeat.value
  if (beat) draftDesc(beat.id, 'direction', value)
}
function setVisualDesc(value: string): void {
  const beat = activeBeat.value
  if (beat) draftDesc(beat.id, 'visualDesc', value)
}
async function commitDesc(field: DescField): Promise<void> {
  const beat = activeBeat.value
  if (!beat) return
  const value = descDrafts.value[descKey(beat.id, field)]
  if (value === undefined || (beat[field] ?? '') === value) return
  if (field === 'direction') await beats.updateBeat(beat.id, { direction: value })
  else await beats.updateBeat(beat.id, { visualDesc: value })
}
onDeactivated(() => {
  for (const [k, value] of Object.entries(descDrafts.value)) {
    const [id, field] = k.split(':') as [string, DescField]
    const beat = beats.ordered.find((b) => b.id === id)
    if (!beat || (beat[field] ?? '') === value) continue
    if (field === 'direction') void beats.updateBeat(id, { direction: value })
    else void beats.updateBeat(id, { visualDesc: value })
  }
})

function setShotDuration(value: number | null): void {
  const shot = activeShot.value
  if (!shot || !plan.value) return
  shot.durationSec = Math.max(0.25, Number(value) || 0.25)
  const normalized = normalizeShotTimes(plan.value)
  plan.value.shots = normalized.shots
  timeSec.value = shots.value.find((item) => item.id === shot.id)?.startSec ?? 0
  touch()
  applyTime(true)
}

function setMove(value: string | number | null): void {
  const shot = activeShot.value
  if (!shot || typeof value !== 'string') return
  applyCameraMove(shot, value as DirectorCameraMove)
  touch()
  applyTime(true)
  syncPath()
}

function setNewAction(value: string | number | null): void {
  if (typeof value === 'string') newActionId.value = value as DirectorActionId
}

function addAction(): void {
  const actor = selectedActor.value
  const shot = activeShot.value
  if (!actor || !shot) {
    message.warning('先在舞台上点选一个主体')
    return
  }
  const templateId = newActionId.value
  const template = motionTemplate(templateId)
  const durationSec = Math.max(0.3, Math.min(shot.durationSec, template.defaultDurationSec))
  // 从这一镜当前站位起步，而不是元素的初始坐标：站位是跨镜承接来的
  const start = shot.elementStates[actor.id]?.position ?? actor.position
  const from = { x: start.x, y: 0, z: start.z }
  const fromRotationDeg = { ...(shot.elementStates[actor.id]?.rotationDeg ?? actor.rotationDeg) }
  const distance = template.suggestedDistance ?? (template.moving ? 0.8 : 0)
  const to = distance ? moveFrom(from, fromRotationDeg, distance) : { ...from }
  // 手动加的转身也要真的改朝向，不能只扭关节
  const toRotationDeg = templateId === 'turn' ? turnTo(fromRotationDeg, 'right', 180) : null
  const id = `act-${uid()}`
  shot.actions.push({
    id,
    elementId: actor.id,
    action: templateId,
    startSec: 0,
    durationSec,
    from,
    to,
    ...(toRotationDeg ? { fromRotationDeg, toRotationDeg } : {}),
    templateId,
    source: 'manual',
    keyframes: createMotionKeyframes(templateId, durationSec, from, to, 'manual')
  })
  expandedActionId.value = id
  touch()
  applyTime(true)
}

function removeAction(id: string): void {
  const shot = activeShot.value
  if (!shot) return
  shot.actions = shot.actions.filter((action) => action.id !== id)
  if (expandedActionId.value === id) expandedActionId.value = null
  touch()
  applyTime(true)
}

/* ------------------------------------------------------------------ *
 * 动作参数
 * ------------------------------------------------------------------ */

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function toggleAction(id: string): void {
  expandedActionId.value = expandedActionId.value === id ? null : id
}

function actionTemplateOf(action: DirectorActionClip) {
  return motionTemplate((action.templateId ?? action.action) as DirectorActionId)
}

function isMovingAction(action: DirectorActionClip): boolean {
  return !!actionTemplateOf(action).moving
}

function isTurnAction(action: DirectorActionClip): boolean {
  return (action.templateId ?? action.action) === 'turn'
}

function actionDistance(action: DirectorActionClip): number {
  return travelDistanceOf(action, activeShot.value?.elementStates[action.elementId]?.rotationDeg)
}

function actionTurnSpec(action: DirectorActionClip) {
  return turnSpecOf(action, activeShot.value?.elementStates[action.elementId]?.rotationDeg)
}

/** 时长 / 位移一变，关节与路径关键帧就按新参数重算 */
function refreshActionKeyframes(action: DirectorActionClip): void {
  action.keyframes = createMotionKeyframes(
    actionTemplateOf(action).id,
    action.durationSec,
    action.from,
    action.to,
    'manual'
  )
}

function setActionStart(action: DirectorActionClip, value: number | null): void {
  const shot = activeShot.value
  if (!shot) return
  action.startSec = clamp(Number(value) || 0, 0, Math.max(0, shot.durationSec - 0.2))
  if (action.startSec + action.durationSec > shot.durationSec) {
    action.durationSec = Math.max(0.2, shot.durationSec - action.startSec)
    refreshActionKeyframes(action)
  }
  touch()
  applyTime(true)
}

function setActionDuration(action: DirectorActionClip, value: number | null): void {
  const shot = activeShot.value
  if (!shot) return
  const maxDuration = Math.max(0.2, shot.durationSec - action.startSec)
  action.durationSec = clamp(Number(value) || 0.2, 0.2, maxDuration)
  refreshActionKeyframes(action)
  touch()
  applyTime(true)
}

function setActionDistance(action: DirectorActionClip, value: number | null): void {
  const shot = activeShot.value
  if (!shot) return
  const rotation = action.fromRotationDeg ?? shot.elementStates[action.elementId]?.rotationDeg ?? { x: 0, y: 0, z: 0 }
  action.to = moveFrom(action.from, rotation, Number(value) || 0)
  refreshActionKeyframes(action)
  touch()
  applyTime(true)
}

function setActionTurn(action: DirectorActionClip, patch: { side?: 'left' | 'right'; angle?: number | null }): void {
  const shot = activeShot.value
  if (!shot) return
  const stateRotation = shot.elementStates[action.elementId]?.rotationDeg ?? { x: 0, y: 0, z: 0 }
  const fromRotationDeg = action.fromRotationDeg ?? { ...stateRotation }
  const current = turnSpecOf(action, stateRotation)
  action.fromRotationDeg = { ...fromRotationDeg }
  action.toRotationDeg = turnTo(
    fromRotationDeg,
    patch.side ?? current.side,
    clamp(patch.angle ?? current.angle, 0, 360)
  )
  touch()
  applyTime(true)
}

function setActionTurnSide(action: DirectorActionClip, value: string | number | null): void {
  setActionTurn(action, { side: value === 'left' ? 'left' : 'right' })
}

function setActionTurnAngle(action: DirectorActionClip, value: number | null): void {
  setActionTurn(action, { angle: value })
}

/* ------------------------------------------------------------------ *
 * 生命周期
 * ------------------------------------------------------------------ */

/*
 * 这一页由 KeepAlive 缓存：切走时组件不再 patch，父级的 :active 会停在 true，
 * 播放的 requestAnimationFrame 与保存计时器就不会停。补上失活钩子。
 */
const keptAlive = ref(true)
onActivated(() => { keptAlive.value = true })
onDeactivated(() => { keptAlive.value = false })
const liveActive = computed(() => !!props.active && keptAlive.value)

watch(
  liveActive,
  async (active) => {
    if (active) {
      await ensureLoaded()
      await nextTick()
      ensureEngine()
      engine?.resize()
      applyTime(true)
      focusShot()
    } else {
      stop()
      await saveNow()
    }
  },
  { immediate: true }
)

watch(
  () => props.projectId,
  () => {
    stop()
    loaded.value = false
    project.value = null
    builtLayout.value = null
    builtStamp.value = ''
    builtAt.value = 0
    selectedId.value = null
    shotId.value = ''
    timeSec.value = 0
    savedAt.value = 0
    saveError.value = ''
    if (liveActive.value) void ensureLoaded()
  }
)

/**
 * 分镜比页面晚到：从别的 tab 立刻点进预演时，组件可能在 boot 读完分镜前就挂载，
 * 第一次生成只拿到空分镜。等分镜到位后补一次，别留下一个「0 个镜头」的空记录。
 */
watch(
  () => beats.beats.length,
  (count, prev) => {
    if (count > 0 && prev === 0 && loaded.value) {
      if (!shots.value.length || builtStamp.value !== currentStamp.value) void regenerate(true)
    }
  }
)

/**
 * 主体会被别处的同步改掉：删到入口条件不满足就立刻收工，别留一座旧台在上面；
 * 补回来再进页时重新读记录/重搭。
 */
watch(
  () => readiness.value.ready,
  (ready) => {
    if (!ready) {
      stop()
      teardownEngine()
      loaded.value = false
      project.value = null
      builtLayout.value = null
      builtStamp.value = ''
      builtAt.value = 0
      selectedId.value = null
      shotId.value = ''
      timeSec.value = 0
      return
    }
    if (liveActive.value) void ensureLoaded()
  }
)

watch(
  () => activeShot.value?.id,
  () => syncPath()
)

onUnmounted(() => {
  layoutRun += 1
  stop()
  void saveNow()
  teardownEngine()
})
</script>

<template>
  <div class="pv-page">
    <div class="pv-head">
      <span class="pv-title">白模预演</span>
      <span class="pv-fact">{{ shots.length }} 个镜头</span>
      <span class="pv-fact dim">{{ formatTime(total) }}</span>
      <span class="pv-fact dim">{{ sceneCount }} 个场景</span>
      <span class="pv-fact dim">{{ actorCount }} 个主体</span>
      <span v-if="clipIssues.length" class="pv-fact" :class="{ err: clipErrorCount > 0 }" title="按包围盒检测到的穿模 / 重叠">
        {{ clipErrorCount ? `穿模 ${clipErrorCount}` : `重叠 ${clipIssues.length}` }}
      </span>
      <span class="pv-fact" :class="{ dim: envSourceLabel === '默认环境', ai: envSourceLabel !== '默认环境' }" :title="layoutTitle">
        {{ envSourceLabel }}
      </span>
      <span class="pv-spacer" />
      <span class="pv-status" :class="{ err: saveError }">{{ saveLabel }}</span>
      <n-button
        size="small"
        :disabled="!!subjectBlock || !shots.length || exporting"
        title="按间隔把白模动画抽成关键帧，写进各拍参与生成"
        @click="openKeyframeExport"
      >
        白模 → 关键帧
      </n-button>
      <n-button
        size="small"
        type="primary"
        :disabled="!!subjectBlock"
        :title="subjectBlock ? subjectBlock.title : ''"
        :loading="loading || layoutLoading"
        @click="regenerate(false)"
      >
        重新从分镜生成
      </n-button>
    </div>

    <div v-if="stale && !subjectBlock" class="pv-stale">
      <span>分镜或主体改过了，这份预演还是旧稿</span>
      <n-button size="tiny" type="warning" :loading="loading" @click="regenerate(false)">重新生成</n-button>
    </div>

    <div v-if="subjectBlock" class="pv-gate">
      <div class="pv-gate-title">{{ subjectBlock.title }}</div>
      <p class="pv-gate-text">{{ subjectBlock.detail }}</p>
      <div v-if="subjectBlock.missing.length" class="pv-gate-missing">
        <div v-for="item in subjectBlock.missing" :key="item.id" class="pv-gate-subject">
          <div class="pv-gate-subject-h">
            <span class="mono">{{ item.id }}</span>
            <span class="muted">已删除的主体 · 点拍号去重新绑定</span>
          </div>
          <div class="pv-gate-refs">
            <button
              v-for="ref in item.refs"
              :key="`${ref.beatId}-${ref.field}`"
              class="pv-gate-ref"
              :title="`去「② 细节填充」第 ${ref.no} 拍，重新绑定${SUBJECT_REF_LABEL[ref.field]}`"
              @click="emit('focusBeat', ref.beatId)"
            >
              第 {{ ref.no }} 拍 · {{ ref.title || '未命名' }} ·
              {{ SUBJECT_REF_LABEL[ref.field] }}
            </button>
          </div>
        </div>
      </div>
      <n-button type="primary" @click="emit('register')">去主体登记</n-button>
    </div>

    <div v-else class="pv-body">
      <aside class="pv-shots">
        <div class="pv-panel-h">镜头</div>
        <div class="pv-shot-list">
          <template v-for="(section, sectionIndex) in sceneSections" :key="section.key || `sec-${sectionIndex}`">
            <div class="pv-scene-h">
              <span class="pv-scene-name" :title="section.name">{{ section.name }}</span>
              <span class="pv-scene-kind">{{ ENV_LABEL[section.kind] }}</span>
              <span class="pv-scene-meta">{{ section.shots.length }} 镜</span>
            </div>
            <button
              v-for="shot in section.shots"
              :key="shot.id"
              class="pv-shot"
              :class="{ on: activeShot?.id === shot.id, cut: isHardCut(shot) }"
              :title="`${shot.name} · ${formatTime(shot.startSec)}–${formatTime(shot.startSec + shot.durationSec)}`"
              @click="selectShot(shot.id)"
            >
              <span class="pv-shot-no">{{ shotNumbers.get(shot.id) }}</span>
              <span class="pv-shot-name" :title="shot.name">{{ shot.name }}</span>
              <span v-if="blockingMark(shot)" class="pv-shot-group">{{ blockingMark(shot) }}</span>
              <span v-if="shot.transitionIn" class="pv-shot-cut">转</span>
              <span class="pv-shot-meta">{{ shot.durationSec.toFixed(1) }}s</span>
            </button>
          </template>
          <div v-if="!shots.length" class="pv-empty-small">
            还没有分镜。先去「① 拆解」把这一集拆出来。
          </div>
        </div>
      </aside>

      <section class="pv-stage-wrap">
        <div ref="stageEl" class="pv-stage" />
        <div ref="monitorEl" class="pv-monitor" title="当前机位取景" />
        <div v-if="exporting" class="pv-stage-mask">
          <b>正在按帧截图…</b>
          <span>{{ exportDone }} / {{ exportTotal }} 张 · 完成前别切走这一页</span>
        </div>
        <div v-else-if="layoutLoading" class="pv-stage-mask">
          <b>AI 正在按分镜搭景…</b>
          <span>读场景与道具描述，给出体块和摆位；没接模型会自动退回默认环境。</span>
        </div>
        <div v-else-if="loading && !project" class="pv-stage-mask">正在搭景…</div>
        <div v-else-if="!shots.length" class="pv-stage-mask">
          <b>没有可预演的分镜</b>
          <span>分镜拆出来之后，这里会按每一拍自动摆好人、机位和时间轴。</span>
        </div>
        <div class="pv-stage-hint">左键环绕 · 滚轮缩放 · 点选主体后拖箭头走位，切「旋转」可原地转向</div>
      </section>

      <aside class="pv-inspector">
        <div class="pv-panel-h">当前镜头</div>
        <div v-if="activeShot" class="pv-fields">
          <div class="pv-row">
            <span class="pv-label">景别</span>
            <span class="pv-value">{{ scaleLabel }}</span>
          </div>
          <div class="pv-row">
            <span class="pv-label">场景</span>
            <span class="pv-value" :title="activeShot.sceneName">
              {{ activeShot.sceneName || '未指定场景' }} · {{ ENV_LABEL[activeShot.sceneKind ?? 'neutral'] }}
            </span>
          </div>
          <div v-if="activeSubjectLayout" class="pv-row pv-row-top">
            <span class="pv-label">环境</span>
            <span class="pv-value" :title="layoutTitle">
              主体模型 · {{ scenePartCount }} 个体块
              <em v-if="activeSceneSummary" class="pv-env-summary">{{ activeSceneSummary }}</em>
            </span>
          </div>
          <div v-else-if="activeSceneLayout" class="pv-row pv-row-top">
            <span class="pv-label">环境</span>
            <span class="pv-value" :title="layoutTitle">
              AI 建模 · {{ scenePartCount }} 个体块
              <em v-if="activeSceneSummary" class="pv-env-summary">{{ activeSceneSummary }}</em>
            </span>
          </div>
          <div v-else-if="activeShot" class="pv-row pv-row-top">
            <span class="pv-label">环境</span>
            <span class="pv-value muted" :title="layoutTitle">默认模板（没接模型或未生成）</span>
          </div>
          <div v-if="activeSegmentLabel" class="pv-row">
            <span class="pv-label">段落</span>
            <span class="pv-value">{{ activeSegmentLabel }}</span>
          </div>
          <template v-if="activeBeat">
            <div class="pv-row pv-row-top">
              <span class="pv-label">镜头描述</span>
              <n-input
                size="small"
                type="textarea"
                :autosize="{ minRows: 1, maxRows: 4 }"
                style="flex: 1"
                :value="descValue(activeBeat?.id ?? '', 'direction', activeBeat?.direction ?? '')"
                placeholder="medium shot, eye level"
                @update:value="setDirection"
                @blur="() => commitDesc('direction')"
              />
            </div>
            <div class="pv-row pv-row-top">
              <span class="pv-label">画面描述</span>
              <n-input
                size="small"
                type="textarea"
                :autosize="{ minRows: 1, maxRows: 4 }"
                style="flex: 1"
                :value="descValue(activeBeat?.id ?? '', 'visualDesc', activeBeat?.visualDesc ?? '')"
                placeholder="retaining the reference costume details"
                @update:value="setVisualDesc"
                @blur="() => commitDesc('visualDesc')"
              />
            </div>
            <div class="pv-desc-hint">改的是分镜里的英文描述；点上方「重新生成」后预演按新描述重算</div>
          </template>
          <div class="pv-row">
            <span class="pv-label">时长</span>
            <n-input-number
              size="small"
              :value="activeShot.durationSec"
              :min="0.25"
              :step="0.1"
              :precision="2"
              style="width: 112px"
              @update:value="setShotDuration"
            />
          </div>
          <div class="pv-row">
            <span class="pv-label">时间</span>
            <span class="pv-value mono">
              {{ formatTime(activeShot.startSec) }} – {{ formatTime(activeShot.startSec + activeShot.durationSec) }}
            </span>
          </div>
          <div class="pv-row pv-row-top">
            <span class="pv-label">运镜</span>
            <n-select
              size="small"
              :value="activeShot.cameraMove"
              :options="moveOptions"
              filterable
              style="width: 168px"
              @update:value="setMove"
            />
          </div>
          <div class="pv-row">
            <span class="pv-label">机位高</span>
            <span class="pv-value">{{ activeShot.position.y.toFixed(2) }} m · {{ moveLabel(activeShot.cameraMove) }}</span>
          </div>
        </div>
        <div v-else class="pv-empty-small">选一个镜头</div>

        <div class="pv-panel-h">穿模检测</div>
        <div class="pv-clip">
          <div class="pv-clip-sum">
            <span class="pv-clip-total" :class="{ err: clipErrorCount > 0, warn: !clipErrorCount && clipIssues.length > 0 }">
              全片 {{ clipIssues.length }} 处
              <em v-if="clipErrorCount"> · 穿模 {{ clipErrorCount }}</em>
            </span>
            <button
              v-if="clipIssues.length > activeClipIssues.length"
              class="pv-clip-toggle"
              @click="showAllClips = !showAllClips"
            >
              {{ showAllClips ? '只看本镜' : `看全片 ${clipIssues.length} 处` }}
            </button>
          </div>
          <div v-if="shownClipIssues.length" class="pv-clip-list">
            <button
              v-for="issue in shownClipIssues"
              :key="issue.id"
              class="pv-clip-item"
              :class="issue.severity"
              :title="`第 ${shotNumbers.get(issue.shotId)} 镜 · ${issue.message}`"
              @click="jumpToClip(issue)"
            >
              <span class="pv-clip-dot" />
              <span v-if="showAllClips" class="pv-clip-no">{{ shotNumbers.get(issue.shotId) }}</span>
              <span class="pv-clip-text">{{ issue.message }}</span>
              <span class="pv-clip-tag">{{ issue.severity === 'error' ? '穿模' : '重叠' }}</span>
            </button>
          </div>
          <div v-else class="pv-empty-small">
            {{ shots.length ? '这一镜没有检测到穿模' : '还没有可检测的镜头' }}
          </div>
        </div>

        <div class="pv-panel-h">主体</div>
        <div v-if="selectedActor" class="pv-fields">
          <div class="pv-row">
            <span class="pv-label">选中</span>
            <span class="pv-value" :style="{ color: selectedActor.color }">{{ selectedActor.name }}</span>
          </div>
          <div class="pv-row">
            <span class="pv-label">手柄</span>
            <n-button-group size="small">
              <n-button :type="gizmoMode === 'translate' ? 'primary' : 'default'" @click="setGizmoMode('translate')">移动</n-button>
              <n-button :type="gizmoMode === 'rotate' ? 'primary' : 'default'" @click="setGizmoMode('rotate')">旋转</n-button>
            </n-button-group>
          </div>
          <div class="pv-row pv-row-top">
            <span class="pv-label">姿势</span>
            <n-select
              size="small"
              :value="selectedActor.poseId"
              :options="poseOptions"
              style="width: 168px"
              @update:value="setPose"
            />
          </div>
          <div class="pv-row">
            <span class="pv-label">位置</span>
            <span class="pv-value mono">
              x {{ selectedActorPlacement ? selectedActorPlacement.x.toFixed(2) : '—' }} · z
              {{ selectedActorPlacement ? selectedActorPlacement.z.toFixed(2) : '—' }}
            </span>
          </div>
          <div class="pv-row">
            <span class="pv-label">朝向</span>
            <span class="pv-value mono">{{ selectedActorFacing.toFixed(0) }}°</span>
          </div>
        </div>
        <div v-else class="pv-fields">
          <div class="pv-empty-small">在台上点一个人白模，或点下面的名字</div>
          <div v-if="actors.length" class="pv-actor-list">
            <button v-for="actor in actors" :key="actor.id" class="pv-actor-chip" @click="selectActor(actor.id)">
              <i :style="{ background: actor.color }" />
              {{ actor.name }}
            </button>
          </div>
          <div v-else class="pv-empty-small">这一版预演里还没有人物</div>
        </div>

        <div class="pv-panel-h">动作</div>
        <div class="pv-actions">
          <div
            v-for="action in activeShot?.actions ?? []"
            :key="action.id"
            class="pv-action-card"
            :class="{ open: expandedActionId === action.id }"
          >
            <div class="pv-action" @click="toggleAction(action.id)">
              <span class="fold-caret" :class="{ open: expandedActionId === action.id }">▶</span>
              <span class="pv-action-name">
                {{ actionTemplateOf(action).label }}
                <em>{{ elementName(action.elementId) }}</em>
              </span>
              <span v-if="action.source === 'agent'" class="pv-ai-tag" title="AI 按分镜编排的动作">AI</span>
              <span class="mono">{{ action.startSec.toFixed(1) }}–{{ (action.startSec + action.durationSec).toFixed(1) }}s</span>
              <button class="pv-del" title="删除这个动作" @click.stop="removeAction(action.id)">×</button>
            </div>
            <div v-if="expandedActionId === action.id" class="pv-action-edit">
              <div class="pv-edit-row">
                <span class="pv-label">开始</span>
                <n-input-number
                  size="small"
                  :min="0"
                  :max="Math.max(0, (activeShot?.durationSec ?? 0) - 0.2)"
                  :step="0.1"
                  :precision="2"
                  :value="action.startSec"
                  style="width: 108px"
                  @update:value="setActionStart(action, $event)"
                />
                <span class="muted">s</span>
              </div>
              <div class="pv-edit-row">
                <span class="pv-label">时长</span>
                <n-input-number
                  size="small"
                  :min="0.2"
                  :max="Math.max(0.2, (activeShot?.durationSec ?? 0) - action.startSec)"
                  :step="0.1"
                  :precision="2"
                  :value="action.durationSec"
                  style="width: 108px"
                  @update:value="setActionDuration(action, $event)"
                />
                <span class="muted">s</span>
              </div>
              <div v-if="isMovingAction(action)" class="pv-edit-row">
                <span class="pv-label">位移</span>
                <n-input-number
                  size="small"
                  :step="0.1"
                  :precision="2"
                  :value="actionDistance(action)"
                  style="width: 108px"
                  @update:value="setActionDistance(action, $event)"
                />
                <span class="muted">m（沿朝向，负数后退）</span>
              </div>
              <template v-if="isTurnAction(action)">
                <div class="pv-edit-row">
                  <span class="pv-label">转向</span>
                  <n-select
                    size="small"
                    :value="actionTurnSpec(action).side"
                    :options="turnSideOptions"
                    style="width: 96px"
                    @update:value="setActionTurnSide(action, $event)"
                  />
                </div>
                <div class="pv-edit-row">
                  <span class="pv-label">角度</span>
                  <n-input-number
                    size="small"
                    :min="0"
                    :max="360"
                    :step="15"
                    :value="actionTurnSpec(action).angle"
                    style="width: 108px"
                    @update:value="setActionTurnAngle(action, $event)"
                  />
                  <span class="muted">°</span>
                </div>
              </template>
            </div>
          </div>
          <div v-if="!(activeShot?.actions ?? []).length" class="pv-empty-small">这一镜还没有动作</div>
          <div class="pv-add">
            <n-select :value="newActionId" size="small" :options="motionOptions" filterable style="flex: 1" @update:value="setNewAction" />
            <n-button size="small" :disabled="!selectedActor || !activeShot" @click="addAction">加上</n-button>
          </div>
        </div>
      </aside>
    </div>

    <footer v-if="!subjectBlock" class="pv-timeline">
      <div class="pv-transport">
        <button class="pv-play" :disabled="!shots.length" @click="togglePlay">
          {{ playing ? '暂停' : '播放' }}
        </button>
        <span class="pv-time mono">{{ formatTime(timeSec) }} / {{ formatTime(total) }}</span>
        <span class="pv-frame mono">第 {{ frameNo }} 帧</span>
        <span class="pv-spacer" />
        <span class="pv-tip">时间轴按每拍的帧数排；色带是场景，竖线是切点，拖动滑块可以逐帧看</span>
      </div>
      <div class="pv-track">
        <div class="pv-scene-bands">
          <div
            v-for="(section, index) in sceneSections"
            :key="`band-${section.key || index}`"
            class="pv-scene-band"
            :class="{ alt: index % 2 === 1 }"
            :style="{ left: pct(section.startSec), width: pct(section.durationSec) }"
            :title="`${section.name} · ${ENV_LABEL[section.kind]} · ${section.shots.length} 镜`"
          >
            <span>{{ section.name }}</span>
          </div>
        </div>
        <div class="pv-strip">
          <button
            v-for="shot in shots"
            :key="shot.id"
            class="pv-strip-shot"
            :class="{ on: activeShot?.id === shot.id, cut: shot.transitionIn }"
            :style="{ flexGrow: Math.max(0.2, shot.durationSec) }"
            :title="`${shotNumbers.get(shot.id)}. ${shot.name} · ${shot.durationSec.toFixed(2)}s`"
            @click="selectShot(shot.id)"
          >
            {{ shotNumbers.get(shot.id) }}
          </button>
        </div>
        <input
          class="pv-scrub"
          type="range"
          min="0"
          :max="Math.max(total, 0.1)"
          step="0.001"
          :value="timeSec"
          :disabled="!shots.length"
          @input="onScrub"
        />
        <div
          v-for="shot in cutShots"
          :key="`cut-${shot.id}`"
          class="pv-cut"
          :class="{ hard: isHardCut(shot) }"
          :style="{ left: pct(shot.startSec) }"
          :title="isHardCut(shot) ? '换场 / 转场切点' : '同场景切镜'"
        />
        <div v-if="total > 0" class="pv-playhead" :style="{ left: `${(timeSec / total) * 100}%` }" />
      </div>
    </footer>

    <n-modal
      v-model:show="exportOpen"
      preset="card"
      title="白模 → 关键帧"
      style="width: 720px; max-width: 94vw"
      :mask-closable="!exporting"
      :closable="!exporting"
      :close-on-esc="!exporting"
    >
      <div class="pv-export">
        <p class="pv-export-tip">
          把白模动画按间隔抽成一张张关键帧，作为各拍的「指定帧」参与生成。
          重新导出会整批替换上一次的白模图，不会碰你自己出的图。
        </p>

        <div class="pv-export-row">
          <span class="pv-label">间隔</span>
          <n-input-number
            :value="exportInterval"
            size="small"
            :min="1"
            :max="240"
            :step="1"
            style="width: 110px"
            :disabled="exporting"
            @update:value="setExportInterval"
          />
          <span class="muted">帧取一张</span>
          <span class="muted">（{{ (exportInterval / fps).toFixed(2) }}s @ {{ fps }}fps）</span>
          <span class="pv-spacer" />
          <n-button size="tiny" :disabled="exporting" @click="selectAllExportShots">全选</n-button>
          <n-button size="tiny" :disabled="exporting" @click="clearExportShots">全不选</n-button>
        </div>

        <div class="pv-export-row">
          <span class="pv-label">强度</span>
          <n-slider
            :value="exportStrength"
            :min="0"
            :max="100"
            :step="5"
            :tooltip="false"
            style="flex: 1"
            :disabled="exporting"
            @update:value="setExportStrength"
          />
          <span class="pv-export-num mono">{{ exportStrength }}</span>
          <span class="pv-export-tag">{{ strengthLabel(exportStrength) }}</span>
          <n-button-group size="tiny">
            <n-button :disabled="exporting" @click="setExportStrength(STRENGTH_REF)">参考 30</n-button>
            <n-button :disabled="exporting" @click="setExportStrength(STRENGTH_HARD)">硬锚点 100</n-button>
          </n-button-group>
        </div>
        <div class="pv-export-hint">{{ exportStrengthHint }}</div>

        <div class="pv-export-list">
          <template
            v-for="(section, sectionIndex) in sceneSections"
            :key="`ex-sec-${section.key || sectionIndex}`"
          >
            <div class="pv-export-scene">
              {{ section.name }} · {{ ENV_LABEL[section.kind] }}
            </div>
            <label
              v-for="shot in section.shots"
              :key="`ex-${shot.id}`"
              class="pv-export-shot"
              :class="{ off: !shot.beatId }"
            >
              <n-checkbox
                :checked="exportSelection.includes(shot.id)"
                :disabled="exporting || !shot.beatId"
                @update:checked="toggleExportShot(shot.id, $event)"
              />
              <span class="pv-shot-no">{{ shotNumbers.get(shot.id) }}</span>
              <span class="pv-export-name" :title="shot.name">{{ shot.name }}</span>
              <span class="muted">{{ shotFramesOf(shot) }} 帧</span>
              <span v-if="!shot.beatId" class="pv-export-warn">没有对应的分镜拍</span>
              <template v-else>
                <span class="pv-export-count">{{ jobOf(shot.id)?.plan.frames.length ?? 0 }} 张</span>
                <span v-if="jobOf(shot.id)?.plan.skipped" class="pv-export-warn">
                  跳过 {{ jobOf(shot.id)?.plan.skipped }} 帧（已有图）
                </span>
                <span v-if="jobOf(shot.id)?.plan.capped" class="pv-export-warn">
                  超过单拍上限，间隔已放大
                </span>
              </template>
            </label>
          </template>
          <div v-if="!shots.length" class="pv-empty-small">还没有镜头</div>
        </div>

        <div class="pv-export-foot">
          <span class="pv-export-total">
            将写入 <b>{{ exportFrameCount }}</b> 张关键帧 · {{ exportJobs.length }} 个镜头
            <em v-if="exportSkipCount">（{{ exportSkipCount }} 帧被已有图占位，跳过）</em>
            <em v-if="exportCappedShots">
              （{{ exportCappedShots }} 个镜头超过单拍 {{ EXPORT_MAX_PER_SHOT }} 张上限）
            </em>
          </span>
          <n-button size="small" :disabled="exporting" @click="exportOpen = false">取消</n-button>
          <n-button
            size="small"
            type="primary"
            :loading="exporting"
            :disabled="!exportFrameCount"
            @click="runKeyframeExport"
          >
            生成关键帧
          </n-button>
        </div>
      </div>
    </n-modal>

    <!-- 预演页只改这份预演：机位 / 站位 / 动作，不改分镜文字 -->
    <StageAdvice
      stage="previs"
      :previs="adviceApi"
      :presets="[
        '这一镜的构图太散，人物占画面太小，往近处推',
        '两个人站位挤在一起，帮我分开一点',
        '这几镜都在动，改成固定机位',
        '走位动作挡住了另一个人，换个方向'
      ]"
    />
  </div>
</template>

<style scoped>
.pv-page {
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px 12px;
  min-height: 0;
}

.pv-head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 0 0 auto;
  min-width: 0;
}

.pv-title {
  font-weight: 700;
  font-size: var(--fs-xl);
  color: var(--text);
}

.pv-fact {
  font-size: var(--fs-md);
  color: var(--text-2);
  padding: 1px 8px;
  border-radius: var(--r-pill);
  background: var(--stage-soft, var(--panel-2));
  color: var(--stage-ink, var(--text-2));
}

.pv-fact.dim {
  background: var(--panel-2);
  color: var(--muted);
}

.pv-fact.err {
  background: var(--err-soft);
  color: var(--err);
}

.pv-fact.ai {
  background: var(--stage-soft, var(--accent-soft));
  color: var(--stage-ink, var(--accent-ink, var(--text)));
}

.pv-env-summary {
  display: block;
  margin-top: 2px;
  font-style: normal;
  font-size: var(--fs-xs);
  color: var(--muted);
}

.pv-spacer {
  flex: 1;
}

.pv-status {
  font-size: var(--fs-sm);
  color: var(--muted-2);
}

.pv-status.err {
  color: var(--err);
}

.pv-stale {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 10px;
  border-radius: var(--r-md);
  background: var(--warn-soft);
  border: 1px solid var(--warn-line);
  color: var(--warn-ink);
  font-size: var(--fs-md);
  flex: 0 0 auto;
}

.pv-gate {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 40px 24px;
  text-align: center;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius);
}

.pv-gate-title {
  font-size: var(--fs-xl);
  font-weight: 600;
  color: var(--text);
}

.pv-gate-text {
  margin: 0;
  max-width: 480px;
  font-size: var(--fs-md);
  line-height: 1.9;
  color: var(--muted);
}

.pv-gate-missing {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  max-width: 560px;
  text-align: left;
}

.pv-gate-subject {
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  background: var(--panel-2);
}

.pv-gate-subject-h {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
  font-size: var(--fs-md);
}

.pv-gate-refs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.pv-gate-ref {
  padding: 2px 9px;
  border: 1px solid var(--click-line);
  border-radius: var(--r-pill);
  background: var(--click-bg);
  color: var(--click-ink);
  font: inherit;
  font-size: var(--fs-sm);
  font-weight: 500;
  cursor: pointer;
}

.pv-gate-ref:hover {
  border-color: var(--accent);
  color: var(--accent-ink);
  background: var(--click-bg-hover);
}

.pv-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 190px minmax(0, 1fr) 258px;
  gap: 8px;
}

.pv-shots,
.pv-inspector {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.pv-panel-h {
  flex: 0 0 auto;
  padding: 6px 10px;
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--text);
  background: var(--panel-2);
  border-bottom: 1px solid var(--line);
  border-left: 3px solid var(--stage, var(--accent));
}

.pv-shot-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.pv-scene-h {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 7px 3px;
  font-size: var(--fs-xs);
  color: var(--muted-2);
  border-top: 1px dashed var(--line);
}

.pv-scene-h:first-child {
  border-top: 0;
  padding-top: 2px;
}

.pv-scene-name {
  font-weight: 600;
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pv-scene-kind {
  padding: 0 5px;
  border-radius: var(--r-pill);
  background: var(--panel-3);
  color: var(--muted);
}

.pv-scene-meta {
  margin-left: auto;
  font-family: var(--mono);
  color: var(--muted-3);
}

.pv-shot.cut {
  border-left: 2px solid var(--stage, var(--accent));
}

.pv-shot-group,
.pv-shot-cut {
  font-size: var(--fs-xs);
  border-radius: var(--r-pill);
  padding: 0 5px;
  white-space: nowrap;
}

.pv-shot-group {
  color: var(--muted-2);
  background: var(--panel-3);
}

.pv-shot-cut {
  color: var(--warn, #b8862f);
  background: var(--warn-soft, rgba(184, 134, 47, 0.14));
}

.pv-shot {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 5px 7px;
  border: 1px solid transparent;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text);
  font-size: var(--fs-md);
  font-weight: 500;
  text-align: left;
  cursor: pointer;
}

.pv-shot:hover {
  background: var(--click-bg);
  border-color: var(--click-line);
}

.pv-shot.on {
  background: var(--stage-soft, var(--accent-soft));
  border-color: var(--stage, var(--accent));
  color: var(--stage-ink, var(--accent-ink));
  font-weight: 600;
}

.pv-shot-no {
  font-family: var(--mono);
  font-size: var(--fs-sm);
  opacity: 0.7;
  min-width: 16px;
}

.pv-shot-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pv-shot-meta {
  font-family: var(--mono);
  font-size: var(--fs-xs);
  color: var(--muted-2);
}

.pv-stage-wrap {
  position: relative;
  min-height: 0;
  border: 1px solid #2a2f36;
  border-radius: var(--radius);
  overflow: hidden;
  background: #16181c;
}

.pv-stage {
  position: absolute;
  inset: 0;
}

.pv-stage canvas {
  display: block;
}

.pv-monitor {
  position: absolute;
  right: 10px;
  bottom: 10px;
  width: 236px;
  height: 133px;
  border: 1px solid #3a414b;
  border-radius: var(--r-sm);
  overflow: hidden;
  background: #000;
  box-shadow: var(--shadow-3);
  z-index: 2;
}

.pv-stage-mask {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 24px;
  text-align: center;
  color: #c3c9d2;
  font-size: var(--fs-md);
  background: rgba(22, 24, 28, 0.72);
  z-index: 3;
}

.pv-stage-mask b {
  font-size: var(--fs-lg);
  color: #e8eaee;
}

.pv-stage-mask span {
  max-width: 440px;
  font-size: var(--fs-sm);
  color: #9aa3b0;
}

.pv-stage-hint {
  position: absolute;
  left: 10px;
  bottom: 10px;
  padding: 3px 8px;
  border-radius: var(--r-pill);
  background: rgba(18, 20, 24, 0.72);
  color: #9aa3b0;
  font-size: var(--fs-xs);
  z-index: 2;
  pointer-events: none;
}

.pv-inspector {
  overflow-y: auto;
}

.pv-fields {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--line-soft);
}

.pv-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-md);
}

.pv-row-top {
  align-items: flex-start;
}

.pv-label {
  flex: 0 0 44px;
  color: var(--label);
}

.pv-value {
  flex: 1;
  min-width: 0;
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pv-desc-hint {
  padding: 0 2px 2px;
  color: var(--muted-2);
  font-size: var(--fs-xs);
  line-height: 1.4;
}

.pv-clip {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
}

.pv-clip-sum {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-md);
  color: var(--muted);
}

.pv-clip-total em {
  font-style: normal;
}

.pv-clip-total.err {
  color: var(--err);
}

.pv-clip-total.warn {
  color: var(--warn-ink, #b8862f);
}

.pv-clip-toggle {
  margin-left: auto;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--stage-ink, var(--accent));
  font-size: var(--fs-sm);
  font-weight: 600;
  text-underline-offset: 2px;
  cursor: pointer;
}

.pv-clip-toggle:hover {
  text-decoration: underline;
}

.pv-clip-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-height: 180px;
  overflow-y: auto;
}

.pv-clip-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 4px 6px;
  border: 1px solid var(--line);
  border-radius: var(--r-sm);
  background: var(--panel-inset);
  color: var(--text);
  font-size: var(--fs-md);
  font-weight: 500;
  text-align: left;
  cursor: pointer;
}

.pv-clip-item:hover {
  border-color: var(--accent);
  background: var(--click-bg);
}

.pv-clip-dot {
  flex: 0 0 6px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--warn-ink, #b8862f);
}

.pv-clip-item.error .pv-clip-dot {
  background: var(--err);
}

.pv-clip-no {
  flex: none;
  font-family: var(--mono);
  color: var(--muted-3);
}

.pv-clip-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pv-clip-tag {
  flex: none;
  padding: 0 5px;
  border-radius: var(--r-pill);
  background: var(--warn-soft, rgba(184, 134, 47, 0.14));
  color: var(--warn-ink, #b8862f);
  font-size: var(--fs-xs);
}

.pv-clip-item.error .pv-clip-tag {
  background: var(--err-soft);
  color: var(--err);
}

.pv-actions {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
}

.pv-action-card {
  border-radius: var(--r-sm);
  background: var(--panel-inset);
  border: 1px solid var(--line-soft);
  overflow: hidden;
}

.pv-action-card.open {
  border-color: var(--line);
  background: #fff;
}

.pv-action {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  font-size: var(--fs-md);
  font-weight: 500;
  color: var(--text-2);
  cursor: pointer;
}

/* 动作行是"点开编辑"的折叠头：hover 转主色浅底，展开态左边压一条主色，
   和全局 .fold-head 说的是同一件事（徽标也换成同一颗 ▶）。 */
.pv-action:hover {
  background: var(--accent-soft);
  color: var(--accent-ink);
}

.pv-action-card.open .pv-action {
  background: var(--accent-soft);
  color: var(--accent-ink);
  box-shadow: inset 3px 0 0 var(--accent);
}

.pv-action-edit {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px 8px 22px;
  border-top: 1px dashed var(--line-soft);
}

.pv-edit-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 26px;
  font-size: var(--fs-md);
  color: var(--text-2);
}

.pv-edit-row .pv-label {
  width: 30px;
  flex: 0 0 30px;
}

.pv-actor-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 0 10px 8px;
}

.pv-actor-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 10px;
  border: 1px solid var(--click-line);
  border-radius: 999px;
  background: var(--click-bg);
  color: var(--click-ink);
  font-size: var(--fs-md);
  font-weight: 500;
  cursor: pointer;
}

.pv-actor-chip:hover {
  border-color: var(--accent);
  color: var(--accent-ink);
  background: var(--click-bg-hover);
}

.pv-actor-chip i {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

.pv-action-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pv-action-name em {
  font-style: normal;
  color: var(--muted-2);
  margin-left: 4px;
}

.pv-ai-tag {
  flex: none;
  font-size: var(--fs-xs);
  line-height: 1.5;
  padding: 0 5px;
  border-radius: var(--r-pill);
  background: var(--stage-soft, var(--accent-soft));
  color: var(--stage-ink, var(--accent-ink, var(--text-2)));
}

.pv-del {
  border: 1px solid var(--click-line);
  border-radius: 4px;
  background: var(--click-bg);
  color: var(--click-ink);
  font-size: var(--fs-sm);
  font-weight: 600;
  line-height: 17px;
  cursor: pointer;
  padding: 0 5px;
}

.pv-del:hover {
  color: #fff;
  background: var(--err);
  border-color: var(--err);
}

.pv-add {
  display: flex;
  gap: 6px;
  margin-top: 4px;
}

.pv-empty-small {
  padding: 10px;
  font-size: var(--fs-md);
  color: var(--muted-2);
  line-height: 1.8;
}

.pv-timeline {
  flex: 0 0 auto;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 6px 10px 8px;
}

.pv-transport {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: var(--fs-md);
  color: var(--text-2);
}

.pv-play {
  border: 1px solid var(--stage, var(--accent));
  background: var(--stage-soft, var(--accent-soft));
  color: var(--stage-ink, var(--accent-ink));
  border-radius: var(--r-sm);
  padding: 3px 12px;
  font-size: var(--fs-md);
  font-weight: 600;
  cursor: pointer;
}

.pv-play:disabled {
  opacity: 0.5;
  cursor: default;
}

.pv-time {
  color: var(--text);
}

.pv-frame {
  color: var(--muted-2);
}

.pv-tip {
  font-size: var(--fs-sm);
  color: var(--muted-3);
}

.pv-track {
  position: relative;
  margin-top: 5px;
}

.pv-scene-bands {
  position: relative;
  height: 16px;
}

.pv-scene-band {
  position: absolute;
  top: 0;
  height: 16px;
  overflow: hidden;
  border-radius: var(--r-xs);
  background: var(--panel-3);
  border-right: 1px solid var(--panel);
  box-sizing: border-box;
}

.pv-scene-band.alt {
  background: var(--panel-2);
}

.pv-scene-band span {
  display: block;
  padding: 0 6px;
  font-size: var(--fs-xs);
  line-height: 16px;
  color: var(--muted-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pv-strip {
  display: flex;
  gap: 2px;
  height: 22px;
  margin-top: 2px;
  border-radius: var(--r-xs);
  overflow: hidden;
}

.pv-strip-shot.cut {
  box-shadow: inset 2px 0 0 var(--stage, var(--accent));
}

.pv-cut {
  position: absolute;
  top: 16px;
  height: 24px;
  width: 0;
  border-left: 1px dashed rgba(255, 255, 255, 0.35);
  transform: translateX(-0.5px);
  pointer-events: none;
}

.pv-cut.hard {
  border-left: 2px solid var(--stage, var(--accent));
}

.pv-strip-shot {
  flex-basis: 0;
  min-width: 18px;
  border: 0;
  background: var(--panel-3);
  color: var(--label);
  font-family: var(--mono);
  font-size: var(--fs-xs);
  font-weight: 600;
  cursor: pointer;
  padding: 0;
}

.pv-strip-shot:hover {
  background: var(--click-bg-hover);
  color: var(--click-ink);
}

.pv-strip-shot.on {
  background: var(--stage, var(--accent));
  color: #fff;
}

.pv-scrub {
  width: 100%;
  margin: 4px 0 0;
  accent-color: var(--stage, var(--accent));
  cursor: pointer;
}

.pv-playhead {
  position: absolute;
  top: 16px;
  bottom: 0;
  width: 2px;
  background: var(--err);
  transform: translateX(-1px);
  pointer-events: none;
}

/* ── 白模 → 关键帧 ─────────────────────────────────────────────── */

.pv-export {
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: var(--fs-md);
}

.pv-export-tip {
  margin: 0;
  color: var(--text-2);
  line-height: 1.75;
}

.pv-export-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.pv-export-num {
  min-width: 30px;
  text-align: right;
  color: var(--text);
}

.pv-export-tag {
  padding: 1px 8px;
  border-radius: var(--r-pill);
  background: var(--panel-2);
  color: var(--text-2);
  font-size: var(--fs-sm);
}

.pv-export-hint {
  color: var(--muted-2);
  font-size: var(--fs-sm);
  line-height: 1.7;
}

.pv-export-list {
  max-height: 320px;
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  background: var(--panel-2);
}

.pv-export-scene {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 5px 10px;
  background: var(--panel);
  border-bottom: 1px solid var(--line);
  color: var(--muted-2);
  font-size: var(--fs-sm);
}

.pv-export-shot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  cursor: pointer;
  border-bottom: 1px dashed var(--line);
}

.pv-export-shot:last-child {
  border-bottom: none;
}

.pv-export-shot:hover {
  background: var(--click-bg);
  color: var(--click-ink);
}

.pv-export-shot.off {
  cursor: default;
  opacity: 0.6;
}

.pv-export-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text);
}

.pv-export-count {
  color: var(--stage, var(--accent));
  font-variant-numeric: tabular-nums;
}

.pv-export-warn {
  color: var(--warn-ink);
  font-size: var(--fs-sm);
}

.pv-export-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 4px;
}

.pv-export-total {
  flex: 1;
  color: var(--text-2);
}

.pv-export-total b {
  color: var(--text);
}

.pv-export-total em {
  font-style: normal;
  color: var(--muted-2);
  font-size: var(--fs-sm);
}
</style>
