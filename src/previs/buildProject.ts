/**
 * 分镜 → 白模预演工程。
 *
 * 一个 Beat 就是一个镜头：时长读它自己的帧数，景别/俯仰读运镜描述
 * （`defaultScaleOf` / `tiltOfBeat`，和占位图裁切同一套口径），机位距离按
 * 景别换算成米。人物站位、每一镜的机位与运镜优先用模型编排的结果，
 * 模型没给（旧记录 / 没接模型）才退回平均站位和镜头描述里的正则。
 *
 * 全部 id 都是**确定性**的（`shot-<beatId>` / `el-<entityId>`）：重新生成时
 * 同一拍还是同一个镜头，UI 里选中的镜头不会因为顺序变动而跳到别人身上。
 */
import type { Beat, Entity, ID, ProjectSettings } from '@/domain/types'
import { AUTO_KINDS } from '@/domain/types'
import {
  bodyPresetOf,
  PREVIS_GIRTH_DEFAULT,
  PREVIS_GIRTH_MAX,
  PREVIS_GIRTH_MIN,
  PREVIS_PROP_SIZE
} from '@/domain/previsLook'
import { beatFrames } from '@/domain/timing'
import {
  defaultSceneLayoutOf,
  sceneLayoutFromLook,
  type LayoutPart,
  type LayoutProp,
  type PrevisLayout,
  type SceneLayout
} from './sceneModel'
import {
  defaultScaleOf,
  layoutSlots,
  tiltOfBeat,
  SHOT_SCALE_WIDTH,
  type ShotScale,
  type Tilt
} from '@/domain/plate'
import { cameraPatchFromTemplate } from './core/cameraTemplates'
import { actorIdentityColor } from './core/identityPalette'
import { createMotionKeyframes } from './core/motionTemplates'
import { DIRECTOR_PROJECT_VERSION, type OpenDirectorProject } from './core/project'
import type {
  AspectId,
  DirectorActionClip,
  DirectorActionId,
  DirectorCameraKeyframe,
  DirectorCameraMove,
  DirectorElement,
  DirectorElementState,
  DirectorPlan,
  DirectorSequenceShot,
  DirectorShotScale,
  MannequinElement,
  PrimitiveElement,
  Vec3
} from './core/types'

export { envKindOf } from './sceneModel'

/** 舞台可用宽度（米）：站位锚点 0~1 直接映射到这段区间 */
export const PREVIS_STAGE_WIDTH = 6
/** 预演机位垂直视角；和占位图同一套景别宽度，换算成距离才对得上 */
export const PREVIS_FOV = 40
/** 机位离被摄主体至少这么远（米），避免钻进人物里 */
const MIN_CAMERA_DISTANCE = 0.9

const D2R = Math.PI / 180

export function aspectOf(settings: Pick<ProjectSettings, 'outputWidth' | 'outputHeight'>): AspectId {
  const ratio = settings.outputHeight > 0 ? settings.outputWidth / settings.outputHeight : 16 / 9
  const options: Array<[AspectId, number]> = [
    ['16:9', 16 / 9],
    ['9:16', 9 / 16],
    ['4:3', 4 / 3],
    ['1:1', 1]
  ]
  return options.reduce((best, current) =>
    Math.abs(Math.log(current[1] / ratio)) < Math.abs(Math.log(best[1] / ratio)) ? current : best
  )[0]
}

/**
 * 景别 → 机位到主体的距离。
 *
 * 成片画幅宽度 = 景别占宽 × 舞台宽；竖屏项目在同一距离上画幅更窄，
 * 所以这里不按项目比例放大距离 —— 否则竖屏会把人物拍成蚂蚁。
 */
export function distanceForScale(scale: ShotScale): number {
  const frameWidth = (SHOT_SCALE_WIDTH[scale] ?? SHOT_SCALE_WIDTH.ms) * PREVIS_STAGE_WIDTH
  const halfWidth = Math.tan((PREVIS_FOV / 2) * D2R) * (16 / 9)
  return Math.max(MIN_CAMERA_DISTANCE, frameWidth / 2 / halfWidth)
}

/** 景别 + 俯仰 → 机位高度与注视高度（米） */
export function cameraForScale(scale: ShotScale, tilt: Tilt): { y: number; targetY: number } {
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

/**
 * 运镜文字 → 机位模板。
 *
 * 长的写法必须排在短的写法前面：甩镜先于摇镜、环绕先于跟拍、
 * 升降先于推拉。「推」单独出现时按轨道推近算。
 */
const MOVE_RULES: ReadonlyArray<readonly [DirectorCameraMove, RegExp]> = [
  ['dolly-zoom', /希区柯克|dolly\s*zoom/i],
  ['whip-pan-left', /左甩|甩向左|whip\s*pan\s*left/i],
  ['whip-pan-right', /右甩|甩向右|whip\s*pan\s*right/i],
  ['arc-left', /左弧|arc\s*left/i],
  ['arc-right', /右弧|arc\s*right/i],
  ['orbit', /环绕|绕拍|orbit/i],
  ['truck-left', /左横移|truck\s*left/i],
  ['truck-right', /右横移|truck\s*right/i],
  ['crane-up', /升镜头|摇臂升起|摇臂升|crane\s*up|jib\s*up/i],
  ['crane-down', /降镜头|摇臂落下|摇臂降|crane\s*down|jib\s*down/i],
  ['handheld-intense', /强手持|剧烈晃动|handheld\s*intense/i],
  ['handheld', /手持|handheld/i],
  ['roll-left', /左倾|roll\s*left/i],
  ['roll-right', /右倾|roll\s*right/i],
  ['tilt-up', /上摇|仰摇|tilt\s*up/i],
  ['tilt-down', /下摇|俯摇|tilt\s*down/i],
  ['pan-left', /左摇|向左摇|pan\s*left/i],
  ['pan-right', /右摇|向右摇|pan\s*right/i],
  ['zoom-in', /变焦推|推焦|zoom\s*in/i],
  ['zoom-out', /变焦拉|拉焦|zoom\s*out/i],
  ['push', /推近|推镜头|推进|\bpush\b/i],
  ['pull', /拉远|拉开|后退|\bpull\b/i],
  ['follow', /跟拍|跟随|follow/i],
  ['tracking', /侧向跟|tracking/i],
  ['steadicam', /稳定器|steadicam/i]
]

/** 只认这一拍自己写的运镜；中文先判完再看英文（同 plate.ts 的理由） */
export function cameraMoveOf(
  beat: Pick<Beat, 'direction' | 'directionEn' | 'visualDesc' | 'visualDescEn'>
): DirectorCameraMove {
  const zh = [beat.direction, beat.visualDesc].filter((x): x is string => !!x && !!x.trim()).join(' ')
  const en = [beat.directionEn, beat.visualDescEn].filter((x): x is string => !!x && !!x.trim()).join(' ')
  for (const text of [zh, en]) {
    if (!text) continue
    for (const [move, re] of MOVE_RULES) if (re.test(text)) return move
  }
  return 'static'
}

const ACTION_RULES: ReadonlyArray<readonly [DirectorActionId, RegExp]> = [
  ['run', /奔跑|跑动|跑|run/i],
  ['walk', /行走|走向|走过|走|walk/i],
  ['turn', /转身|回头|turn/i],
  ['sit', /坐下|坐着|sit/i],
  ['stand-up', /起身|站起|stand\s*up/i],
  ['kneel', /跪下|跪地|kneel/i],
  ['wave', /挥手|招手|wave/i],
  ['point', /指向|point/i],
  ['hug', /拥抱|hug/i],
  ['fall', /跌倒|摔倒|倒地|fall/i]
]

const MOVING_ACTIONS = new Set<DirectorActionId>(['run', 'walk', 'turn', 'fall'])

function actionOf(beat: Beat): DirectorActionId | null {
  if (beat.kind === 'dialogue') return 'speak'
  if (beat.kind !== 'action') return null
  const text = [beat.direction, beat.visualDesc, beat.directionEn, beat.visualDescEn]
    .filter((x): x is string => !!x && !!x.trim())
    .join(' ')
  if (!text) return null
  for (const [action, re] of ACTION_RULES) if (re.test(text)) return action
  return null
}

function clampKeyframes(frames: DirectorCameraKeyframe[]): DirectorCameraKeyframe[] {
  return frames.map((frame) => {
    const dx = frame.position.x - frame.target.x
    const dy = frame.position.y - frame.target.y
    const dz = frame.position.z - frame.target.z
    const distance = Math.hypot(dx, dy, dz)
    if (distance >= MIN_CAMERA_DISTANCE) return frame
    const k = MIN_CAMERA_DISTANCE / Math.max(distance, 0.001)
    return {
      ...frame,
      position: {
        x: frame.target.x + dx * k,
        y: Math.max(0.4, frame.target.y + dy * k),
        z: frame.target.z + dz * k
      }
    }
  })
}

function zero(): Vec3 {
  return { x: 0, y: 0, z: 0 }
}

/** 换运镜模板：关键帧位置按最短距离夹一次，避免特写被推穿人物 */
export function applyCameraMove(shot: DirectorSequenceShot, move: DirectorCameraMove): void {
  const patch = cameraPatchFromTemplate(shot, move)
  const frames = clampKeyframes(patch.cameraKeyframes ?? [])
  const end = frames[frames.length - 1]
  shot.cameraMove = move
  shot.cameraKeyframes = frames
  shot.cameraEnd = {
    position: { ...end.position },
    target: { ...end.target },
    fov: end.fov,
    rollDeg: end.rollDeg
  }
}

interface CharacterPlan {
  entity: Entity
  element: MannequinElement
  slot: number
}

/** 角色按首次绑定的先后站位；一个都没绑过时退回全部角色 */
function pickCharacters(beats: Beat[], entities: Entity[]): Entity[] {
  const characters = entities.filter((e) => e.type === 'character' && !e.voiceOnly)
  const firstSeen = new Map<ID, number>()
  beats.forEach((beat, index) => {
    for (const id of beat.entities ?? []) if (!firstSeen.has(id)) firstSeen.set(id, index)
  })
  const used = characters.filter((e) => firstSeen.has(e.id))
  const ordered = (used.length ? used : characters).sort(
    (a, b) => (firstSeen.get(a.id) ?? Infinity) - (firstSeen.get(b.id) ?? Infinity)
  )
  return ordered
}

function pickProps(beats: Beat[], entities: Entity[]): Entity[] {
  const props = entities.filter((e) => e.type === 'prop')
  const bound = new Set<ID>()
  for (const beat of beats) for (const id of beat.entities ?? []) bound.add(id)
  return props.filter((e) => bound.has(e.id))
}

/** 景别 → 3D 导演台的景别枚举（只用于显示和导出，不再反推机位） */
export function directorScaleOf(scale: ShotScale): DirectorShotScale {
  if (scale === 'ews') return 'extreme-wide'
  if (scale === 'ws' || scale === 'fs') return 'wide'
  if (scale === 'ms') return 'medium'
  if (scale === 'mcu') return 'medium-close'
  if (scale === 'cu') return 'close-up'
  return 'extreme-close-up'
}

/**
 * 生成来源的指纹。
 *
 * 只有分镜/主体/画幅变了才提示重新生成 —— 时长、机位这些在预演页里
 * 自己调过的东西不该反复把人拉回「重新生成」。
 */
export function sourceStamp(input: Pick<PrevisBuildInput, 'beats' | 'entities' | 'settings'>): string {
  const beats = input.beats.map((beat) => [
    beat.id,
    beat.order,
    beat.kind,
    beat.title,
    beat.entities,
    beat.speakerId,
    beat.focusEntityId,
    beat.sceneId,
    beat.blockingGroup,
    beat.blockingLabel,
    beat.transitionIn,
    beat.direction,
    beat.visualDesc,
    beat.directionEn,
    beat.visualDescEn,
    beat.estFrames,
    beat.updatedAt
  ])
  const entities = input.entities.map((entity) => [
    entity.id,
    entity.name,
    entity.type,
    entity.voiceOnly,
    entity.textDesc,
    entity.previs ?? null,
    entity.updatedAt
  ])
  const raw = JSON.stringify({
    beats,
    entities,
    settings: [input.settings.fps, input.settings.outputWidth, input.settings.outputHeight]
  })
  let hash = 5381
  for (let i = 0; i < raw.length; i += 1) hash = ((hash << 5) + hash + raw.charCodeAt(i)) | 0
  return `${(hash >>> 0).toString(36)}-${raw.length.toString(36)}`
}

export interface PrevisBuildInput {
  projectId: ID
  projectName: string
  beats: Beat[]
  entities: Entity[]
  settings: ProjectSettings
  /** AI 搭景结果；缺省 = 按场景名推断的默认环境（没接模型时） */
  layout?: PrevisLayout | null
}

/* ------------------------------------------------------------------ *
 * 环境 / 道具粗模
 * ------------------------------------------------------------------ */

/** engine 里各原语的基础尺寸：scale 就是按这个基数换算成米的 */
const PRIMITIVE_BASE: Record<PrimitiveElement['kind'], { w: number; h: number; d: number }> = {
  box: { w: 1, h: 1, d: 1 },
  sphere: { w: 1, h: 1, d: 1 },
  cylinder: { w: 0.8, h: 1, d: 0.8 },
  wall: { w: 3, h: 2.4, d: 0.12 }
}

function sizeToScale(
  kind: PrimitiveElement['kind'],
  size: { w: number; h: number; d: number }
): Vec3 {
  const base = PRIMITIVE_BASE[kind]
  return { x: size.w / base.w, y: size.h / base.h, z: size.d / base.d }
}

function partElement(
  sceneKey: string,
  sceneName: string,
  part: LayoutPart,
  index: number
): PrimitiveElement {
  const label = sceneName ? `环境 · ${sceneName}` : '环境 · 未指定场景'
  return {
    id: `el-env-${sceneKey || 'default'}-${part.id || `part${index + 1}`}`,
    kind: part.kind,
    name: `${label} · ${part.name}`,
    position: { ...part.position },
    rotationDeg: { x: 0, y: part.rotationY, z: 0 },
    scale: sizeToScale(part.kind, part.size),
    color: part.color,
    visible: true,
    groupId: null
  }
}

function layoutEnvElements(sceneKey: string, sceneName: string, layout: SceneLayout): DirectorElement[] {
  return layout.parts.map((part, index) => partElement(sceneKey, sceneName, part, index))
}

/**
 * 道具粗模尺寸：手动绑定优先，其次模型给的轮廓尺寸，最后才是默认盒子。
 * 手动绑定是用户明确设过的，不能被一次重新搭景改掉。
 */
function propSizeOf(entity: Entity, model?: LayoutProp): { w: number; h: number; d: number } {
  const bound = entity.previs?.size
  const pick = (key: 'w' | 'h' | 'd') => {
    const value = bound?.[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    return model?.size[key] ?? PREVIS_PROP_SIZE
  }
  return {
    w: clamp(pick('w'), 0.05, 6),
    h: clamp(pick('h'), 0.05, 6),
    d: clamp(pick('d'), 0.05, 6)
  }
}

function placementOf(model: LayoutProp | undefined, sceneKey: string) {
  return model?.placements.find((placement) => placement.sceneId === sceneKey) ?? null
}

interface CarryState {
  position: Vec3
  rotationDeg: Vec3
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

export function buildPrevisProject(input: PrevisBuildInput): OpenDirectorProject {
  const { projectId, projectName, beats, entities, settings } = input
  const chars = pickCharacters(beats, entities)
  const slots = layoutSlots(chars.length)
  const characterPlans: CharacterPlan[] = chars.map((entity, index) => {
    // 主体上绑了体型 / 身高 / 体宽就用它，没绑走成人默认值
    const body = bodyPresetOf(entity.previs?.body)
    const heightM = clamp(entity.previs?.heightM ?? body.heightM, 0.3, 2.6)
    const girth = clamp(entity.previs?.girth ?? PREVIS_GIRTH_DEFAULT, PREVIS_GIRTH_MIN, PREVIS_GIRTH_MAX)
    return {
      entity,
      slot: slots[index] ?? 0.5,
      element: {
        id: `el-${entity.id}`,
        kind: 'mannequin',
        name: entity.name || `主体 ${index + 1}`,
        position: { x: (slots[index] - 0.5) * PREVIS_STAGE_WIDTH * 0.9, y: 0, z: 0 },
        rotationDeg: zero(),
        scale: { x: 1, y: 1, z: 1 },
        color: actorIdentityColor(index),
        visible: true,
        groupId: null,
        poseId: 'stand',
        joints: {},
        heightM,
        girth,
        bodyType: body.bodyType,
        ...(body.animalSpecies ? { animalSpecies: body.animalSpecies } : {}),
        identitySource: 'temporary',
        performanceProfileId: 'neutral',
        characterId: entity.id
      }
    }
  })
  const characterById = new Map(characterPlans.map((plan) => [plan.entity.id, plan]))

  const props = pickProps(beats, entities)
  const layoutPropById = new Map((input.layout?.props ?? []).map((prop) => [prop.entityId, prop]))
  const propElements: Array<{ entity: Entity; element: DirectorElement; model: LayoutProp | null }> = props.map(
    (entity, index) => {
      const model = layoutPropById.get(entity.id) ?? null
      const kind = model?.kind ?? 'box'
      const size = propSizeOf(entity, model ?? undefined)
      // 第一个落点当元素基准；每一镜再用这一场自己的 placement
      const placement = model?.placements[0] ?? null
      const position = placement
        ? { x: placement.x, y: size.h / 2, z: placement.z }
        : { x: PREVIS_STAGE_WIDTH * 0.42 - index * 0.9, y: size.h / 2, z: 0.9 + index * 0.5 }
      return {
        entity,
        model,
        element: {
          id: `el-${entity.id}`,
          kind,
          name: entity.name || `道具 ${index + 1}`,
          position,
          rotationDeg: { x: 0, y: placement?.rotationY ?? 0, z: 0 },
          scale: sizeToScale(kind, size),
          color: model?.color ?? '#8a9099',
          visible: true,
          groupId: null
        }
      }
    }
  )

  // 场景 → 环境：同一场景的镜头共用一组体块，换场就整组切掉。
  // 主体里已经建好的模型优先，其次本集按分镜的 AI 搭景，最后默认环境，保证页面不空。
  const scenes = new Map<string, { name: string; layout: SceneLayout }>()
  for (const beat of beats) {
    const key = beat.sceneId ?? ''
    if (scenes.has(key)) continue
    const entity = entities.find((item) => item.id === beat.sceneId && item.type === 'scene')
    const subjectLayout = entity?.previs?.model?.parts?.length
      ? sceneLayoutFromLook(entity.name, entity.textDesc, entity.previs)
      : null
    scenes.set(key, {
      name: entity?.name || '未指定场景',
      layout:
        subjectLayout ??
        input.layout?.scenes[key] ??
        defaultSceneLayoutOf(entity?.name ?? '', entity?.textDesc, entity?.previs)
    })
  }
  if (!scenes.size) {
    scenes.set('', { name: '未指定场景', layout: defaultSceneLayoutOf('未指定场景') })
  }
  const sceneEnvs = new Map<string, DirectorElement[]>(
    [...scenes.entries()].map(([key, info]) => [key, layoutEnvElements(key, info.name, info.layout)])
  )

  const elements: DirectorElement[] = [
    ...characterPlans.map((plan) => plan.element),
    ...propElements.map((item) => item.element),
    ...[...sceneEnvs.values()].flat()
  ]

  const fps = settings.fps > 0 ? settings.fps : 24
  const shots: DirectorSequenceShot[] = []
  const elementById = new Map<string, DirectorElement>(elements.map((element) => [element.id, element]))
  const singleSceneKey = scenes.size === 1 ? [...scenes.keys()][0] : ''
  let cursor = 0
  let prevSceneKey: string | null = null
  /**
   * 跨镜承接的站位：人物只走不瞬移，机位可以切。
   *
   * 不随换场、转场清空 —— 换场只换环境，人接着上一镜的落点站。
   * 清空过一次就会出现"从 A 点瞬移到 B 点"，那正是要避免的。
   */
  const carry = new Map<string, CarryState>()
  // 模型给的开场站位：场景 → 角色。只在角色第一次出镜时生效，之后一律接着走。
  const stagingByScene = new Map(
    (input.layout?.staging ?? []).map((entry) => [
      entry.sceneKey,
      new Map(entry.actors.map((actor) => [actor.actorEntityId, actor]))
    ])
  )
  const appeared = new Set<string>()

  for (const beat of beats) {
    const durationSec = Math.max(0.25, beatFrames(beat, settings) / fps)
    const scale = defaultScaleOf(beat)
    const tilt = tiltOfBeat(beat)
    const sceneKey: string = beat.sceneId && scenes.has(beat.sceneId)
      ? beat.sceneId
      : prevSceneKey ?? singleSceneKey
    const sceneInfo = scenes.get(sceneKey) ?? {
      name: '未指定场景',
      layout: defaultSceneLayoutOf('未指定场景')
    }
    prevSceneKey = sceneKey

    const bound = new Set(beat.entities ?? [])
    const autoShot = AUTO_KINDS.includes(beat.kind)
    const elementStates: DirectorSequenceShot['elementStates'] = {}
    for (const plan of characterPlans) {
      const visible = !autoShot && bound.has(plan.entity.id)
      const carried = appeared.has(plan.entity.id) ? carry.get(plan.element.id) : undefined
      // 第一次出镜且模型给了这一场的站位就用它；之后靠 carry 连续走位
      const staged = !carried && visible ? stagingByScene.get(sceneKey)?.get(plan.entity.id) ?? null : null
      const state: DirectorElementState = {
        position: carried
          ? { ...carried.position }
          : staged
            ? { x: staged.x, y: 0, z: staged.z }
            : { ...plan.element.position },
        rotationDeg: carried
          ? { ...carried.rotationDeg }
          : staged
            ? { x: 0, y: staged.facingDeg, z: 0 }
            : zero(),
        scale: { x: 1, y: 1, z: 1 },
        visible
      }
      elementStates[plan.element.id] = state
      if (visible) appeared.add(plan.entity.id)
    }
    for (const item of propElements) {
      // 这一场有明确摆位就用摆位；换场后不能把上一场的落点带过来
      const placement = placementOf(item.model ?? undefined, sceneKey)
      const carried = placement ? null : carry.get(item.element.id)
      elementStates[item.element.id] = {
        position: placement
          ? { x: placement.x, y: item.element.position.y, z: placement.z }
          : carried
            ? { ...carried.position }
            : { ...item.element.position },
        rotationDeg: placement
          ? { x: 0, y: placement.rotationY, z: 0 }
          : carried
            ? { ...carried.rotationDeg }
            : { ...item.element.rotationDeg },
        scale: { ...item.element.scale },
        visible: !autoShot && bound.has(item.entity.id)
      }
    }
    const activeEnv = sceneEnvs.get(sceneKey)
    for (const env of sceneEnvs.values()) {
      for (const element of env) {
        elementStates[element.id] = {
          position: { ...element.position },
          rotationDeg: { ...element.rotationDeg },
          scale: { ...element.scale },
          visible: env === activeEnv
        }
      }
    }

    // 聚焦主体可以是角色也可以是道具：特写拍木箱时就该对着木箱，
    // 不能因为道具不在 characterPlans 里就退回成"对着旁边那个人"。
    const focusEl =
      elementById.get(`el-${beat.focusEntityId ?? ''}`) ??
      characterPlans.find((plan) => plan.entity.id === beat.speakerId)?.element ??
      characterPlans.find((plan) => (beat.entities ?? []).includes(plan.entity.id))?.element ??
      propElements.find((item) => (beat.entities ?? []).includes(item.entity.id))?.element ??
      null
    // 机位跟着承接后的位置走：人物上一镜走开了，这一镜不能还盯着原地
    const focusState = focusEl ? elementStates[focusEl.id] : null
    const anchorX = focusState ? focusState.position.x : 0
    const anchorZ = focusState ? focusState.position.z : 0
    // 模型给了这一拍的机位就按它的取景参数；没给（旧记录 / 没接模型）走景别默认
    const plannedCam = input.layout?.shots?.find((item) => item.beatId === beat.id)?.camera ?? null
    const { y, targetY } = cameraForScale(scale, tilt)
    const distance = Math.max(
      MIN_CAMERA_DISTANCE,
      distanceForScale(scale) * (plannedCam?.distanceFactor ?? 1)
    )
    // 道具重心低，机位跟着压低，免得近景俯拍只剩地面
    const defaultFocusY =
      focusEl && focusEl.kind !== 'mannequin' && focusState ? focusState.position.y : targetY
    const focusY = plannedCam?.targetHeightM ?? defaultFocusY
    const camHeight =
      plannedCam?.heightM ??
      (focusEl && focusEl.kind !== 'mannequin' ? Math.max(0.75, focusY + 0.35) : y)
    // angleDeg 让机位绕聚焦主体偏到一侧，正 = 往画面右侧绕
    const angle = (plannedCam?.angleDeg ?? 0) * D2R
    const position: Vec3 = {
      x: anchorX + Math.sin(angle) * distance,
      y: camHeight,
      z: anchorZ + Math.cos(angle) * distance
    }
    const target: Vec3 = { x: anchorX, y: focusY, z: anchorZ }

    const actions: DirectorActionClip[] = []
    // 模型编排过的拍优先用它的动作 / 走位 / 转身；没有（旧记录、没接模型、
    // 解析时整条丢了）才回到镜头描述里的正则兜底。
    const planned = input.layout?.actions?.find((item) => item.beatId === beat.id) ?? null
    const actionId = planned?.action ?? actionOf(beat)
    const actor =
      characterById.get(planned?.actorEntityId ?? '') ??
      characterById.get(beat.speakerId ?? '') ??
      characterById.get(beat.focusEntityId ?? '') ??
      ((beat.kind === 'action' || planned)
        ? characterPlans.find((plan) => (beat.entities ?? []).includes(plan.entity.id)) ?? null
        : null)
    if (actionId && actor && !autoShot) {
      const actorState = elementStates[actor.element.id]
      const actionDuration = planned
        ? clamp(planned.durationSec, 0.2, Math.min(durationSec, 2.6))
        : Math.max(0.2, Math.min(durationSec, 2.6))
      const from = { x: actorState.position.x, y: 0, z: actorState.position.z }
      const to = planned
        ? {
            x: clamp(from.x + planned.moveX, -PREVIS_STAGE_WIDTH * 0.46, PREVIS_STAGE_WIDTH * 0.46),
            y: 0,
            z: clamp(from.z + planned.moveZ, -1.6, 2.6)
          }
        : MOVING_ACTIONS.has(actionId) && actionId !== 'turn'
          ? {
              x: clamp(from.x, -PREVIS_STAGE_WIDTH * 0.46, PREVIS_STAGE_WIDTH * 0.46),
              y: 0,
              z: clamp(from.z + 0.5, -1.6, 2.6)
            }
          : { ...from }
      const fromRotationDeg = { ...actorState.rotationDeg }
      const turnDeg = planned ? planned.turnDeg : actionId === 'turn' ? 180 : 0
      const toRotationDeg =
        turnDeg === 0
          ? { ...fromRotationDeg }
          : { ...fromRotationDeg, y: fromRotationDeg.y + turnDeg }
      actions.push({
        id: `act-${beat.id}`,
        elementId: actor.element.id,
        action: actionId,
        startSec: 0,
        durationSec: actionDuration,
        from,
        to,
        fromRotationDeg,
        toRotationDeg,
        templateId: actionId,
        source: planned ? 'agent' : 'template',
        keyframes: createMotionKeyframes(actionId, actionDuration, from, to)
      })
    }

    // 记录这一镜结束时的落点 / 朝向，下一镜接着用
    if (!autoShot) {
      for (const plan of characterPlans) {
        // 还没出过场的人不算落点：否则模型给的开场站位永远赶不上他的首镜
        if (!appeared.has(plan.entity.id)) continue
        const state = elementStates[plan.element.id]
        const action = actions.find((item) => item.elementId === plan.element.id)
        carry.set(plan.element.id, {
          position: action ? { x: action.to.x, y: 0, z: action.to.z } : { ...state.position },
          rotationDeg: { ...(action?.toRotationDeg ?? state.rotationDeg) }
        })
      }
      for (const item of propElements) {
        const state = elementStates[item.element.id]
        carry.set(item.element.id, {
          position: { ...state.position },
          rotationDeg: { ...state.rotationDeg }
        })
      }
    }

    const shot: DirectorSequenceShot = {
      id: `shot-${beat.id}`,
      name: beat.title || `镜头 ${shots.length + 1}`,
      position,
      target,
      fov: PREVIS_FOV,
      shotScale: directorScaleOf(scale),
      aspect: aspectOf(settings),
      createdAt: Date.now(),
      startSec: cursor,
      durationSec,
      cameraEnd: { position: { ...position }, target: { ...target }, fov: PREVIS_FOV },
      cameraMove: 'static',
      elementStates,
      actions,
      beatId: beat.id,
      sceneId: sceneKey || null,
      sceneName: sceneInfo.name,
      sceneKind: sceneInfo.layout.envKind,
      blockingGroup: beat.blockingGroup,
      blockingLabel: beat.blockingLabel,
      transitionIn: !!beat.transitionIn
    }
    applyCameraMove(shot, plannedCam?.move ?? cameraMoveOf(beat))
    shots.push(shot)
    cursor += durationSec
  }

  const plan: DirectorPlan = {
    id: `plan-${projectId}`,
    name: '主方案',
    summary: shots.length
      ? `${shots.length} 个分镜 · ${scenes.size} 个场景 · ${cursor.toFixed(1)}s · ${characterPlans.length} 个主体`
      : '还没有分镜',
    createdAt: Date.now(),
    shots
  }
  const now = Date.now()
  return {
    version: DIRECTOR_PROJECT_VERSION,
    id: `previs-${projectId}`,
    name: `${projectName} · 白模预演`,
    aspect: aspectOf(settings),
    elements,
    plans: [plan],
    activePlanId: plan.id,
    activeShotId: shots[0]?.id ?? '',
    currentFrame: 0,
    createdAt: now,
    updatedAt: now
  }
}
