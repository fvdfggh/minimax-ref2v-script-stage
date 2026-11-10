/**
 * 主体 → 白模预览的规格。
 *
 * 和 `buildPrevisProject` 共用同一套口径：体型预设 / 体宽范围 / 道具默认尺寸 /
 * 场景空间都读 `domain/previsLook` 和 `sceneModel`，所以详情里看到的白模就是
 * 预演里会摆出来的那个 —— 改完身高别在一个地方是 1.72、到台上变成 1.85。
 *
 * 这里只产出纯数据（尺寸、体块、文案），three 的装配留给界面组件：
 * 测试不需要 WebGL，也能把默认值与夹取边界盯住。
 */
import type { Entity } from '@/domain/types'
import {
  bodyPresetOf,
  PREVIS_GIRTH_DEFAULT,
  PREVIS_GIRTH_MAX,
  PREVIS_GIRTH_MIN,
  PREVIS_PROP_SIZE
} from '@/domain/previsLook'
import { sceneLayoutFromLook, type SceneLayout } from './sceneModel'

/** 素模用中性灰：详情里只有这一个主体，不需要预演台上那套身份色区分 */
export const WHITE_MODEL_ACTOR_COLOR = '#c9d1da'
/** 道具默认色，和预演里没接 AI 搭景时的方块一致 */
export const WHITE_MODEL_PROP_COLOR = '#8a9099'

export type WhiteModelSpec =
  | {
      kind: 'mannequin'
      bodyType: 'person' | 'animal'
      animalSpecies?: 'quadruped' | 'small'
      heightM: number
      girth: number
      color: string
      caption: string
    }
  | {
      kind: 'prop'
      size: { w: number; h: number; d: number }
      color: string
      caption: string
    }
  | {
      kind: 'scene'
      layout: SceneLayout
      caption: string
    }

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

/** 2 位小数并去掉多余的 0：11.40 → 11.4，0.80 → 0.8 */
function fmt(value: number): string {
  return String(Number(value.toFixed(2)))
}

export function whiteModelOf(
  entity: Pick<Entity, 'id' | 'name' | 'type' | 'textDesc' | 'previs'>
): WhiteModelSpec {
  if (entity.type === 'character') {
    const body = bodyPresetOf(entity.previs?.body)
    const heightM = clamp(entity.previs?.heightM ?? body.heightM, 0.3, 2.6)
    const girth = clamp(
      entity.previs?.girth ?? PREVIS_GIRTH_DEFAULT,
      PREVIS_GIRTH_MIN,
      PREVIS_GIRTH_MAX
    )
    return {
      kind: 'mannequin',
      bodyType: body.bodyType,
      ...(body.animalSpecies ? { animalSpecies: body.animalSpecies } : {}),
      heightM,
      girth,
      color: WHITE_MODEL_ACTOR_COLOR,
      caption: `${fmt(heightM)}m · 体宽 ×${fmt(girth)}`
    }
  }

  if (entity.type === 'scene') {
    // AI 搭好的体块优先；还没建模就画默认环境，用户至少能看到空间尺寸长什么样
    const layout = sceneLayoutFromLook(entity.name, entity.textDesc, entity.previs)
    const { width, depth, wallH } = layout.room
    const modeled = !!entity.previs?.model?.parts?.length
    return {
      kind: 'scene',
      layout,
      caption: `${fmt(width)} × ${fmt(depth)}m · 墙高 ${fmt(wallH)}m${modeled ? ` · ${layout.parts.length} 块` : ''}`
    }
  }

  const size = {
    w: clamp(entity.previs?.size?.w ?? PREVIS_PROP_SIZE, 0.05, 6),
    h: clamp(entity.previs?.size?.h ?? PREVIS_PROP_SIZE, 0.05, 6),
    d: clamp(entity.previs?.size?.d ?? PREVIS_PROP_SIZE, 0.05, 6)
  }
  return {
    kind: 'prop',
    size,
    color: WHITE_MODEL_PROP_COLOR,
    caption: `${fmt(size.w)} × ${fmt(size.h)} × ${fmt(size.d)}m`
  }
}
