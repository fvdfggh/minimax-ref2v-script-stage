/**
 * 白模预演的「提意见」补丁：清单 / 预览 / 应用。
 *
 * 只动 `previs:<pid>` 这份记录里的机位、站位、动作，不回头改分镜
 * （镜头本身来自 Beat，加减镜头请回拆解）。站位沿用页面上的口径：
 * 拖一个人是整个时间轴一起平移，不是把某一镜的人瞬移过去。
 */
import { uid } from '@/core/id'
import type { AdvicePrevisBrief, AdvicePrevisPatch } from '@/core/llm/advice'
import { applyCameraMove } from './buildProject'
import { moveFrom, rotateAround, shiftSubjectPlacement, travelDistanceOf, yawOf, turnTo } from './actionEdit'
import { CAMERA_TEMPLATES, cameraTemplate } from './core/cameraTemplates'
import { createMotionKeyframes, MOTION_TEMPLATES, motionTemplate } from './core/motionTemplates'
import type {
  DirectorActionClip,
  DirectorActionId,
  DirectorCameraMove,
  DirectorElement,
  DirectorPlan,
  DirectorSequenceShot,
  Vec3
} from './core/types'

export interface PrevisPatchRow {
  label: string
  before: string
  after: string
  /** 定位不到 / 参数越界时的提示；有值说明这条套用不了 */
  warn?: string
  /** 不是错误、但套用前该知道的副作用 */
  note?: string
}

const MOTION_IDS = new Set<string>(MOTION_TEMPLATES.map((item) => item.id))
const MOVE_IDS = new Set<string>(CAMERA_TEMPLATES.map((item) => item.id))

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function vecOf(v: Vec3): [number, number, number] {
  return [Number(v.x.toFixed(2)), Number(v.y.toFixed(2)), Number(v.z.toFixed(2))]
}

function fmtVec(v: Vec3 | [number, number, number]): string {
  const [x, y, z] = Array.isArray(v) ? v : vecOf(v)
  return `(${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)})`
}

function shotAt(plan: DirectorPlan | null, index: number): DirectorSequenceShot | null {
  return plan?.shots[index - 1] ?? null
}

function actorOf(
  plan: DirectorPlan | null,
  elements: DirectorElement[],
  name: string | undefined
): DirectorElement | null {
  if (!plan || !name) return null
  const hit = elements.find((element) => element.kind === 'mannequin' && element.name === name)
  return hit ?? null
}

/** 这一镜里某个人物的动作，按开始时间编号（补丁里的 action 就是这个序号） */
function actorActions(shot: DirectorSequenceShot, elementId: string): DirectorActionClip[] {
  return shot.actions
    .filter((action) => action.elementId === elementId)
    .slice()
    .sort((a, b) => a.startSec - b.startSec)
}

function actionLabel(action: Pick<DirectorActionClip, 'action' | 'templateId'>): string {
  return motionTemplate((action.templateId ?? action.action) as DirectorActionId).label
}

function actionRange(action: Pick<DirectorActionClip, 'startSec' | 'durationSec'>): string {
  const start = action.startSec.toFixed(2)
  const end = (action.startSec + action.durationSec).toFixed(2)
  return `${start}s–${end}s`
}

/** 当前镜头里人物的站位 / 朝向（各镜是承接出来的，不能读元素初始坐标） */
function stateOf(shot: DirectorSequenceShot, element: DirectorElement) {
  return shot.elementStates[element.id] ?? null
}

/** 朝向整体加一个增量：元素基准、各镜站位、动作起止朝向与走位路径一起转 */
function rotateSubject(plan: DirectorPlan, element: DirectorElement, deltaYaw: number): void {
  if (Math.abs(deltaYaw) < 1e-6) return
  const addYaw = (v: Vec3): Vec3 => ({ x: v.x, y: (v.y || 0) + deltaYaw, z: v.z })
  element.rotationDeg = addYaw(element.rotationDeg)
  for (const shot of plan.shots) {
    const state = shot.elementStates[element.id]
    if (state) state.rotationDeg = addYaw(state.rotationDeg)
    for (const action of shot.actions) {
      if (action.elementId !== element.id) continue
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
}

/* ------------------------------------------------------------------ *
 * 清单：给模型看的镜头现状
 * ------------------------------------------------------------------ */

export function previsAdviceBrief(
  plan: DirectorPlan | null | undefined,
  elements: DirectorElement[]
): AdvicePrevisBrief {
  const shots = (plan?.shots ?? []).map((shot, index) => ({
    index: index + 1,
    title: shot.name,
    cameraMove: shot.cameraMove,
    cameraPosition: vecOf(shot.position),
    cameraTarget: vecOf(shot.target),
    fov: Number(shot.fov.toFixed(1)),
    actors: elements
      .filter((element) => element.kind === 'mannequin')
      .map((element) => {
        const state = stateOf(shot, element)
        if (!state || state.visible === false) return null
        const actions = actorActions(shot, element.id)
        return {
          name: element.name,
          position: vecOf(state.position),
          rotationY: Number(yawOf(state.rotationDeg).toFixed(1)),
          actions: actions.map((action, actionIndex) => ({
            index: actionIndex + 1,
            action: (action.templateId ?? action.action) as string,
            startSec: Number(action.startSec.toFixed(2)),
            durationSec: Number(action.durationSec.toFixed(2))
          }))
        }
      })
      .filter((actor): actor is NonNullable<typeof actor> => !!actor)
  }))
  return {
    shots,
    moves: CAMERA_TEMPLATES.map((item) => item.id),
    actions: MOTION_TEMPLATES.map((item) => item.id)
  }
}

/* ------------------------------------------------------------------ *
 * 预览：套用前先让人看清「原来 → 改成」
 * ------------------------------------------------------------------ */

export function previsPatchRows(
  plan: DirectorPlan | null,
  elements: DirectorElement[],
  patch: AdvicePrevisPatch
): PrevisPatchRow[] {
  const shot = shotAt(plan, patch.shot)
  const shotLabel = `第 ${patch.shot} 镜`
  if (!shot) {
    return [{ label: shotLabel, before: '—', after: '—', warn: '镜头不存在' }]
  }
  const label = `${shotLabel}「${shot.name}」`

  if (patch.op === 'camera') {
    const before = [
      `机位 ${fmtVec(shot.position)}`,
      `注视 ${fmtVec(shot.target)}`,
      `视角 ${shot.fov.toFixed(0)}°`,
      `运镜 ${cameraTemplate(shot.cameraMove).label}`
    ].join(' / ')
    const after = [
      patch.cameraPosition ? `机位 ${fmtVec(patch.cameraPosition)}` : null,
      patch.cameraTarget ? `注视 ${fmtVec(patch.cameraTarget)}` : null,
      patch.fov !== undefined ? `视角 ${patch.fov.toFixed(0)}°` : null,
      patch.cameraMove ? `运镜 ${moveName(patch.cameraMove)}` : null
    ].filter(Boolean).join(' / ')
    const warn = patch.cameraMove && !MOVE_IDS.has(patch.cameraMove) ? `未知运镜「${patch.cameraMove}」` : undefined
    return [{ label: `${label} 机位`, before, after: after || '—', warn }]
  }

  const actor = actorOf(plan, elements, patch.who)
  if (!actor) {
    return [{ label, before: '—', after: '—', warn: `这一镜里没有「${patch.who ?? '未指定人物'}」` }]
  }
  const state = stateOf(shot, actor)
  if (!state) {
    return [{ label, before: '—', after: '—', warn: `「${actor.name}」不在这一镜` }]
  }

  if (patch.op === 'blocking') {
    const before = `站位 ${fmtVec(state.position)} / 朝向 ${yawOf(state.rotationDeg).toFixed(0)}°`
    const after = [
      patch.position ? `站位 ${fmtVec(patch.position)}` : null,
      patch.rotationY !== undefined ? `朝向 ${patch.rotationY.toFixed(0)}°` : null
    ].filter(Boolean).join(' / ')
    return [{
      label: `${label} ${actor.name} 站位`,
      before,
      after: after || '—',
      note: '整条时间轴一起平移，保持跨镜连续'
    }]
  }

  if (patch.op === 'action-insert') {
    const templateId = patch.actionId ?? ''
    const known = MOTION_IDS.has(templateId)
    const template = known ? motionTemplate(templateId as DirectorActionId) : null
    const duration = patch.durationSec ?? template?.defaultDurationSec ?? 1.5
    const distance = patch.distance ?? template?.suggestedDistance ?? (template?.moving ? 0.8 : 0)
    const after = known
      ? `新增「${template?.label}」${(patch.startSec ?? 0).toFixed(1)}s 起 ${duration.toFixed(1)}s` +
        (distance ? `，${distance > 0 ? '前进' : '后退'} ${Math.abs(distance).toFixed(1)} 米` : '') +
        (patch.turn ? `，转 ${patch.turn > 0 ? '右' : '左'} ${Math.abs(patch.turn).toFixed(0)}°` : '')
      : `新增动作「${templateId || '未指定'}」`
    return [{
      label: `${label} ${actor.name} 动作`,
      before: '—',
      after,
      warn: known ? undefined : `未知动作「${templateId}」，不会套用`
    }]
  }

  const actions = actorActions(shot, actor.id)
  const index = patch.action ?? 0
  const clip = actions[index - 1]
  if (!clip) {
    return [{
      label: `${label} ${actor.name} 动作 ${index}`,
      before: '—',
      after: '—',
      warn: `「${actor.name}」在这一镜只有 ${actions.length} 个动作`
    }]
  }
  const before = `${actionLabel(clip)} ${actionRange(clip)}`

  if (patch.op === 'action-delete') {
    return [{ label: `${label} ${actor.name} 动作 ${index}`, before, after: '删除' }]
  }

  const parts: string[] = []
  if (patch.actionId) parts.push(MOTION_IDS.has(patch.actionId) ? `改成「${moveActionName(patch.actionId)}」` : `改成未知动作「${patch.actionId}」`)
  if (patch.startSec !== undefined || patch.durationSec !== undefined) {
    const start = patch.startSec ?? clip.startSec
    const duration = patch.durationSec ?? clip.durationSec
    parts.push(`时间 ${start.toFixed(2)}s–${(start + duration).toFixed(2)}s`)
  }
  if (patch.distance !== undefined) parts.push(`${patch.distance >= 0 ? '前进' : '后退'} ${Math.abs(patch.distance).toFixed(1)} 米`)
  if (patch.turn !== undefined) parts.push(`转 ${patch.turn >= 0 ? '右' : '左'} ${Math.abs(patch.turn).toFixed(0)}°`)
  return [{
    label: `${label} ${actor.name} 动作 ${index}`,
    before,
    after: parts.join('，') || '—',
    warn: patch.actionId && !MOTION_IDS.has(patch.actionId) ? `未知动作「${patch.actionId}」` : undefined
  }]
}

function moveName(id: string): string {
  return MOVE_IDS.has(id) ? cameraTemplate(id as DirectorCameraMove).label : id
}

function moveActionName(id: string): string {
  return MOTION_IDS.has(id) ? motionTemplate(id as DirectorActionId).label : id
}

/* ------------------------------------------------------------------ *
 * 应用
 * ------------------------------------------------------------------ */

export interface PrevisApplyReport {
  applied: number
  skipped: string[]
}

export function applyPrevisPatches(
  plan: DirectorPlan | null,
  elements: DirectorElement[],
  patches: AdvicePrevisPatch[]
): PrevisApplyReport {
  const skipped: string[] = []
  let applied = 0
  if (!plan) return { applied, skipped: ['预演还没生成，没法套用预演意见'] }

  for (const patch of patches) {
    const shot = shotAt(plan, patch.shot)
    if (!shot) {
      skipped.push(`第 ${patch.shot} 镜不存在`)
      continue
    }

    if (patch.op === 'camera') {
      if (patch.cameraPosition) shot.position = { x: patch.cameraPosition[0], y: patch.cameraPosition[1], z: patch.cameraPosition[2] }
      if (patch.cameraTarget) shot.target = { x: patch.cameraTarget[0], y: patch.cameraTarget[1], z: patch.cameraTarget[2] }
      if (patch.fov !== undefined) shot.fov = clamp(patch.fov, 12, 85)
      const move = patch.cameraMove
      if (move && !MOVE_IDS.has(move)) {
        skipped.push(`第 ${patch.shot} 镜：未知运镜「${move}」`)
        // 机位 / 视角已经改了，仍然重算关键帧，不让路径停在旧起点
        applyCameraMove(shot, shot.cameraMove)
        applied++
        continue
      }
      // 关键帧从 position/target 起算，位置改完要按当前运镜重铺一遍
      applyCameraMove(shot, (move as DirectorCameraMove | undefined) ?? shot.cameraMove)
      applied++
      continue
    }

    const actor = actorOf(plan, elements, patch.who)
    if (!actor) {
      skipped.push(`第 ${patch.shot} 镜里没有「${patch.who ?? '未指定人物'}」`)
      continue
    }
    const state = stateOf(shot, actor)
    if (!state) {
      skipped.push(`「${actor.name}」不在第 ${patch.shot} 镜`)
      continue
    }

    if (patch.op === 'blocking') {
      if (patch.position) {
        const to = { x: patch.position[0], y: patch.position[1], z: patch.position[2] }
        shiftSubjectPlacement(plan.shots, actor, state.position, to)
      }
      if (patch.rotationY !== undefined) {
        const delta = ((patch.rotationY - yawOf(state.rotationDeg) + 540) % 360) - 180
        rotateSubject(plan, actor, delta)
      }
      applied++
      continue
    }

    if (patch.op === 'action-insert') {
      const templateId = patch.actionId ?? ''
      if (!MOTION_IDS.has(templateId)) {
        skipped.push(`第 ${patch.shot} 镜：未知动作「${templateId || '未指定'}」`)
        continue
      }
      const template = motionTemplate(templateId as DirectorActionId)
      const durationSec = clamp(patch.durationSec ?? template.defaultDurationSec, 0.2, Math.max(0.2, shot.durationSec))
      const startSec = clamp(patch.startSec ?? 0, 0, Math.max(0, shot.durationSec - durationSec))
      const from = { x: state.position.x, y: 0, z: state.position.z }
      const fromRotationDeg = { ...state.rotationDeg }
      const distance = patch.distance ?? template.suggestedDistance ?? (template.moving ? 0.8 : 0)
      const to = distance ? moveFrom(from, fromRotationDeg, distance) : { ...from }
      const turn = patch.turn ?? (templateId === 'turn' ? 180 : 0)
      const toRotationDeg = turn ? turnTo(fromRotationDeg, turn >= 0 ? 'right' : 'left', Math.abs(turn)) : null
      const id = `act-${uid()}`
      shot.actions.push({
        id,
        elementId: actor.id,
        action: templateId as DirectorActionId,
        startSec,
        durationSec,
        from,
        to,
        ...(toRotationDeg ? { fromRotationDeg, toRotationDeg } : {}),
        templateId,
        source: 'agent',
        keyframes: createMotionKeyframes(templateId as DirectorActionId, durationSec, from, to, 'agent')
      })
      applied++
      continue
    }

    const actions = actorActions(shot, actor.id)
    const index = patch.action ?? 0
    const clip = actions[index - 1]
    if (!clip) {
      skipped.push(`「${actor.name}」在第 ${patch.shot} 镜只有 ${actions.length} 个动作，没有第 ${index} 个`)
      continue
    }

    if (patch.op === 'action-delete') {
      shot.actions = shot.actions.filter((action) => action !== clip)
      applied++
      continue
    }

    // action-update
    const templateId = patch.actionId
    if (templateId && !MOTION_IDS.has(templateId)) {
      skipped.push(`第 ${patch.shot} 镜：未知动作「${templateId}」`)
      continue
    }
    const action = (templateId as DirectorActionId | undefined) ?? clip.action
    if (templateId) {
      clip.action = action
      clip.templateId = templateId
    }
    const durationSec = clamp(
      patch.durationSec ?? clip.durationSec,
      0.2,
      Math.max(0.2, shot.durationSec)
    )
    clip.durationSec = durationSec
    clip.startSec = clamp(patch.startSec ?? clip.startSec, 0, Math.max(0, shot.durationSec - durationSec))

    const template = motionTemplate(action)
    if (patch.distance !== undefined || patch.turn !== undefined || templateId) {
      const fromRotationDeg = clip.fromRotationDeg ?? { ...state.rotationDeg }
      const distance = patch.distance ?? template.suggestedDistance ?? (template.moving ? travelDistanceOf(clip, fromRotationDeg) : 0)
      clip.from = { x: clip.from.x, y: 0, z: clip.from.z }
      clip.to = distance ? moveFrom(clip.from, fromRotationDeg, distance) : { ...clip.from }
      const turn = patch.turn ?? (action === 'turn' ? 180 : 0)
      if (turn) {
        clip.fromRotationDeg = { ...fromRotationDeg }
        clip.toRotationDeg = turnTo(fromRotationDeg, turn >= 0 ? 'right' : 'left', Math.abs(turn))
      } else {
        delete clip.toRotationDeg
      }
    }
    clip.keyframes = createMotionKeyframes(action, durationSec, clip.from, clip.to, 'agent')
    applied++
  }

  return { applied, skipped }
}
