/**
 * 角色预演台的工程装配 —— **只有角色，没有场景**。
 *
 * 与剧本台的白模预演（`buildProject`）刻意分成两条路：
 *   - 那边是「这一拍在什么空间里发生」，必须有环境、道具、分镜时间轴；
 *   - 这边只回答「这几个人怎么站、机位从哪拍」，所以一个场景元素都不生成。
 *
 * 为什么不能把环境留成"默认的那一套"：白模预演抽出来的帧是要当**参考图**用的。
 * 图里只要出现墙面、货架、桌角，模型就会照着画一间屋子 —— 用户拍的明明是街头。
 * 唯一保留的是引擎自带的地面网格，它只用于判读距离，抽帧时会被关掉。
 *
 * 输入是实体 + 站位（米），输出是一个标准的 `OpenDirectorProject`，所以
 * `DirectorEngine` / `evaluateDirectorFrame` / 截图 API 全部原样复用，不需要
 * 为这个台子另写一套渲染。
 */
import type { Entity, ID } from '@/domain/types'
import {
  PREVIS_GIRTH_DEFAULT,
  PREVIS_GIRTH_MAX,
  PREVIS_GIRTH_MIN,
  bodyPresetOf
} from '@/domain/previsLook'
import { layoutSlots, SHOT_SCALE_WIDTH, type ShotScale, type Tilt } from '@/domain/plate'
import { actorIdentityColor } from './core/identityPalette'
import { createMotionKeyframes } from './core/motionTemplates'
import { DIRECTOR_PROJECT_VERSION, type OpenDirectorProject } from './core/project'
import {
  ASPECT_RATIOS,
  type AspectId,
  type DirectorActionClip,
  type DirectorActionId,
  type DirectorElement,
  type DirectorElementState,
  type DirectorPlan,
  type DirectorSequenceShot,
  type MannequinElement,
  type Vec3
} from './core/types'

/** 台上最多几个人。再多，站位挤成一排，白模帧里也分不清谁是谁 */
export const STAGE_MAX_ACTORS = 6
/** 舞台可用宽度（米），与剧本台预演同一个口径 */
export const STAGE_WIDTH_M = 6
/** 默认时长：够走两步、够一次转身，又不至于让人等播放 */
export const STAGE_DEFAULT_SECONDS = 3
/** 垂直视角，与占位图 / 预演同一套 */
export const STAGE_FOV = 40
/** 机位离人至少这么远（米），否则特写会钻进身体里 */
const MIN_DISTANCE = 0.45

const D2R = Math.PI / 180

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

/** 一个上场的角色：实体本身 + 这一台上的站位（米、度） */
export interface StageActorPlacement {
  entity: Entity
  /** 横向站位（米，0 = 画面中央） */
  x: number
  /** 纵向站位（米）：正 = 靠近机位，负 = 退到后景 */
  z: number
  /** 朝向（度，0 = 面向机位） */
  faceDeg: number
  motion: DirectorActionId
}

export interface StageCameraInput {
  scale: ShotScale
  tilt: Tilt
  /**
   * 机位绕人群的方位角（度）：0 = 正前方，90 = 右侧，180 = 背面。
   *
   * 比"左/右/正"三档更好用：拍双人对话时 30° 的斜侧和 40° 的斜侧差很多，
   * 但都不属于"侧面"，预设档位表达不了。
   */
  azimuthDeg: number
  /** 机位高度（米）；null = 按景别与俯仰自动 */
  heightM: number | null
  /** 垂直视角；默认 STAGE_FOV */
  fov: number
}

export interface CharacterStageInput {
  projectId: ID
  name: string
  placements: StageActorPlacement[]
  camera: StageCameraInput
  aspect: AspectId
  durationSec: number
  createdAt?: number
}

/** 这一台的持久化记录（存 kv，不进项目库） */
export interface CharacterStageRecord {
  version: 1
  camera: StageCameraInput
  /** 只存 id 与站位：角色改名 / 改身高以后，台上要跟着变 */
  actors: Array<Pick<StageActorPlacement, 'x' | 'z' | 'faceDeg' | 'motion'> & { entityId: ID }>
  updatedAt: number
}

/** 项目里的角色（只认真人，不认旁白；旁白没有身体可摆） */
export function stageCastOf(entities: Entity[]): Entity[] {
  return entities.filter((entity) => entity.type === 'character' && !entity.voiceOnly)
}

/**
 * 按人数给一排出场站位。
 *
 * 横向位置沿用分镜的槽位比例（`layoutSlots`），再乘 0.9 收一点 —— 舞台 6 米，
 * 站到最边上会顶出画面。两个人刻意不并排居中：留出的 0.34 个身位是给
 * 对视、递物留的空间。
 */
export function defaultPlacements(entities: Entity[]): StageActorPlacement[] {
  const cast = stageCastOf(entities).slice(0, STAGE_MAX_ACTORS)
  const slots = layoutSlots(cast.length)
  return cast.map((entity, index) => ({
    entity,
    x: Number(((slots[index] - 0.5) * STAGE_WIDTH_M * 0.9).toFixed(2)),
    z: 0,
    faceDeg: 0,
    motion: 'stand'
  }))
}

/** 一个都没选时，把项目里的角色按编号顺序放上来（最多 3 个，免得一开页就满台） */
export function initialPlacements(entities: Entity[]): StageActorPlacement[] {
  return defaultPlacements(stageCastOf(entities).slice(0, 3))
}

/**
 * 新加一个人时该站哪。
 *
 * 不能一律给 `x = 0`：中间往往已经有人，两个人会完全重叠 —— 台上看起来只少了
 * 一个人，抽帧时才发现有人凭空消失（走动之后又冒出来）。这里按「加进来以后的
 * 人数」取一组默认槽位，挑离现有站位最远的那个，既能补空档，也不会推翻
 * 用户已经摆好的位置。
 */
export function freeSlotOf(list: Array<Pick<StageActorPlacement, 'x'>>): { x: number; z: number } {
  const candidates = layoutSlots(list.length + 1).map((slot) =>
    Number(((slot - 0.5) * STAGE_WIDTH_M * 0.9).toFixed(2))
  )
  const taken = list.map((placement) => placement.x)
  let best = candidates[0] ?? 0
  let bestGap = -Infinity
  for (const candidate of candidates) {
    const gap = taken.length
      ? Math.min(...taken.map((x) => Math.abs(x - candidate)))
      : Number.POSITIVE_INFINITY
    if (gap > bestGap + 1e-6) {
      bestGap = gap
      best = candidate
    }
  }
  return { x: best, z: 0 }
}

/** 默认机位：中景、平视、正前方 */
export function defaultCamera(): StageCameraInput {
  return { scale: 'ms', tilt: 'eye', azimuthDeg: 0, heightM: null, fov: STAGE_FOV }
}

/**
 * 景别 → 机位距离，按**当前画幅**换算。
 *
 * `buildProject` 里那个 `distanceForScale` 固定按 16:9 算；竖屏项目照搬会把
 * 人拍出画（同一距离上竖屏的横向画幅只有 0.56 倍）。这里按 aspect 反解，
 * 保证「中景」在横竖屏下都是"人占画面一半高"。
 */
export function stageCameraDistance(scale: ShotScale, fov: number, aspect: AspectId): number {
  const frameWidth = (SHOT_SCALE_WIDTH[scale] ?? SHOT_SCALE_WIDTH.ms) * STAGE_WIDTH_M
  const halfW = Math.tan((clamp(fov, 10, 120) / 2) * D2R) * (ASPECT_RATIOS[aspect] ?? 16 / 9)
  return Math.max(MIN_DISTANCE, frameWidth / 2 / Math.max(0.01, halfW))
}

/** 景别 + 俯仰 → 机位高度与注视高度；与剧本台预演同一套取值 */
export function stageCameraHeight(
  scale: ShotScale,
  tilt: Tilt
): { y: number; targetY: number } {
  const base =
    scale === 'ews' || scale === 'ws' || scale === 'fs'
      ? { y: 1.75, targetY: 1.0 }
      : scale === 'cu' || scale === 'ecu' || scale === 'xcu'
        ? { y: 1.6, targetY: 1.5 }
        : { y: 1.6, targetY: 1.2 }
  if (tilt === 'low') return { y: 0.75, targetY: base.targetY + 0.15 }
  if (tilt === 'high') return { y: Math.max(base.y + 1, 2.6), targetY: Math.max(0.4, base.targetY - 0.3) }
  return base
}

/** 人群中心：机位与注视点都从这里出发，单人时就是他本人 */
export function stageCenterOf(placements: StageActorPlacement[]): { x: number; z: number } {
  if (!placements.length) return { x: 0, z: 0 }
  const sum = placements.reduce(
    (acc, p) => ({ x: acc.x + p.x, z: acc.z + p.z }),
    { x: 0, z: 0 }
  )
  return { x: sum.x / placements.length, z: sum.z / placements.length }
}

/**
 * 机位姿态（位置 + 注视点）。
 *
 * 方位角从 +z 方向起算：站在正前方拍，机位在人群的 z+ 侧；转 90° 到右侧。
 * 这样"机位从前绕到后"就是 0→180 一条线，滑块推到一半正好是侧脸。
 */
export function stageCameraPose(
  placements: StageActorPlacement[],
  camera: StageCameraInput,
  aspect: AspectId
): { position: Vec3; target: Vec3; fov: number } {
  const center = stageCenterOf(placements)
  const { targetY } = stageCameraHeight(camera.scale, camera.tilt)
  const distance = stageCameraDistance(camera.scale, camera.fov || STAGE_FOV, aspect)
  const azimuth = camera.azimuthDeg * D2R
  const y = camera.heightM ?? stageCameraHeight(camera.scale, camera.tilt).y
  return {
    position: {
      x: Number((center.x + Math.sin(azimuth) * distance).toFixed(3)),
      y: Number(y.toFixed(3)),
      z: Number((center.z + Math.cos(azimuth) * distance).toFixed(3))
    },
    target: { x: Number(center.x.toFixed(3)), y: targetY, z: Number(center.z.toFixed(3)) },
    fov: camera.fov || STAGE_FOV
  }
}

/** 动作方向上的位移量（米）；纯摆姿势的动作不挪位置 */
function motionTravel(motion: DirectorActionId): number {
  if (motion === 'walk') return 1.2
  if (motion === 'fast-walk') return 1.7
  if (motion === 'run') return 2.3
  if (motion === 'step-forward') return 0.7
  if (motion === 'step-back') return -0.7
  if (motion === 'pass-by') return 0.9
  return 0
}

function shift(position: Vec3, yawDeg: number, distance: number): Vec3 {
  return {
    x: position.x + Math.sin(yawDeg * D2R) * distance,
    y: position.y,
    z: position.z + Math.cos(yawDeg * D2R) * distance
  }
}

/**
 * 装配这一台的导演工程。
 *
 * 元素只有 `mannequin`，一个 `scene` / `prop` 都没有 —— 这是这个模块的硬约束，
 * 单测里钉住了。环境要看，去剧本台的白模预演；这里要看的就是人。
 */
export function characterStageProject(input: CharacterStageInput): OpenDirectorProject {
  const now = input.createdAt ?? Date.now()
  const placements = input.placements.slice(0, STAGE_MAX_ACTORS)
  const durationSec = Math.max(1, input.durationSec || STAGE_DEFAULT_SECONDS)

  const elements: DirectorElement[] = []
  const elementStates: Record<string, DirectorElementState> = {}
  const actions: DirectorActionClip[] = []

  placements.forEach((placement, index) => {
    const body = bodyPresetOf(placement.entity.previs?.body)
    const heightM = clamp(placement.entity.previs?.heightM ?? body.heightM, 0.3, 2.6)
    const girth = clamp(
      placement.entity.previs?.girth ?? PREVIS_GIRTH_DEFAULT,
      PREVIS_GIRTH_MIN,
      PREVIS_GIRTH_MAX
    )
    const element: MannequinElement = {
      id: `el-char-${placement.entity.id}`,
      kind: 'mannequin',
      name: placement.entity.name || `角色 ${index + 1}`,
      position: { x: placement.x, y: 0, z: placement.z },
      rotationDeg: { x: 0, y: placement.faceDeg, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
      color: actorIdentityColor(index),
      visible: true,
      groupId: null,
      bodyType: body.bodyType,
      ...(body.animalSpecies ? { animalSpecies: body.animalSpecies } : {}),
      poseId: 'stand',
      joints: {},
      heightM,
      girth,
      identitySource: 'temporary',
      performanceProfileId: 'neutral'
    }
    elements.push(element)

    const from = { ...element.position }
    const to = shift(from, placement.faceDeg, motionTravel(placement.motion))
    elementStates[element.id] = {
      position: { ...from },
      rotationDeg: { ...element.rotationDeg },
      scale: { ...element.scale },
      visible: true
    }
    actions.push({
      id: `act-char-${placement.entity.id}`,
      elementId: element.id,
      action: placement.motion,
      startSec: 0,
      durationSec,
      from,
      to,
      fromRotationDeg: { ...element.rotationDeg },
      toRotationDeg: {
        ...element.rotationDeg,
        y: placement.motion === 'turn' ? placement.faceDeg + 180 : placement.faceDeg
      },
      keyframes: createMotionKeyframes(placement.motion, durationSec, from, to)
    })
  })

  const pose = stageCameraPose(placements, input.camera, input.aspect)
  const shot: DirectorSequenceShot = {
    id: `shot-${input.projectId}`,
    name: input.name || '角色预演',
    position: { ...pose.position },
    target: { ...pose.target },
    fov: pose.fov,
    aspect: input.aspect,
    createdAt: now,
    startSec: 0,
    durationSec,
    cameraEnd: { position: { ...pose.position }, target: { ...pose.target }, fov: pose.fov },
    cameraMove: 'static',
    elementStates,
    actions
  }

  const plan: DirectorPlan = {
    id: `plan-${input.projectId}`,
    name: '角色预演',
    summary: `${placements.length} 人 · ${durationSec.toFixed(1)}s · 无场景`,
    createdAt: now,
    shots: [shot]
  }

  return {
    version: DIRECTOR_PROJECT_VERSION,
    id: `stage-${input.projectId}`,
    name: input.name || '角色预演',
    aspect: input.aspect,
    elements,
    plans: [plan],
    activePlanId: plan.id,
    activeShotId: shot.id,
    currentFrame: 0,
    createdAt: now,
    updatedAt: now
  }
}

/**
 * 把存下来的记录套回当前角色库。
 *
 * 角色可能已经被删：那个位置的记录直接丢掉，不补一个空人 —— 台上多一个
 * 没名字的灰人比少一个人更难判断。剩下的按实体对象重新取，改名/改身高
 * 都跟着新数据走。
 */
export function restorePlacements(
  entities: Entity[],
  saved: CharacterStageRecord['actors'] | undefined
): StageActorPlacement[] | null {
  if (!saved?.length) return null
  const byId = new Map(entities.map((entity) => [entity.id, entity]))
  const out: StageActorPlacement[] = []
  for (const row of saved) {
    const entity = byId.get(row.entityId)
    if (!entity || entity.type !== 'character' || entity.voiceOnly) continue
    out.push({
      entity,
      x: Number.isFinite(row.x) ? row.x : 0,
      z: Number.isFinite(row.z) ? row.z : 0,
      faceDeg: Number.isFinite(row.faceDeg) ? row.faceDeg : 0,
      motion: row.motion || 'stand'
    })
  }
  return out.length ? out.slice(0, STAGE_MAX_ACTORS) : null
}

/** 落盘用：只留 id 和站位 */
export function recordOf(
  placements: StageActorPlacement[],
  camera: StageCameraInput
): CharacterStageRecord {
  return {
    version: 1,
    camera: { ...camera },
    actors: placements.slice(0, STAGE_MAX_ACTORS).map((placement) => ({
      entityId: placement.entity.id,
      x: placement.x,
      z: placement.z,
      faceDeg: placement.faceDeg,
      motion: placement.motion
    })),
    updatedAt: Date.now()
  }
}
