/**
 * 主体 → 白模的绑定参数。
 *
 * 这里是适配器与主体管理界面共用的唯一口径：界面上的占位默认值、适配器
 * 真正落进工程的尺寸，都读这一份。改默认值只改这里。
 */
import type { PrevisBodyPreset } from './types'

export type EnvKind = 'indoor' | 'outdoor' | 'neutral'

export interface PrevisBodyPresetInfo {
  id: PrevisBodyPreset
  label: string
  heightM: number
  bodyType: 'person' | 'animal'
  animalSpecies?: 'quadruped' | 'small'
}

export const PREVIS_BODY_PRESETS: readonly PrevisBodyPresetInfo[] = [
  { id: 'adult', label: '成人', heightM: 1.72, bodyType: 'person' },
  { id: 'tall', label: '高个', heightM: 1.88, bodyType: 'person' },
  { id: 'child', label: '儿童', heightM: 1.25, bodyType: 'person' },
  { id: 'quadruped', label: '四足动物', heightM: 1.05, bodyType: 'animal', animalSpecies: 'quadruped' },
  { id: 'small', label: '小型动物', heightM: 0.55, bodyType: 'animal', animalSpecies: 'small' }
]

export function bodyPresetOf(id: string | null | undefined): PrevisBodyPresetInfo {
  return PREVIS_BODY_PRESETS.find((preset) => preset.id === id) ?? PREVIS_BODY_PRESETS[0]
}

/**
 * 体宽系数：只放大横向（半径 / 肩宽 / 髋宽），身高另外管。
 * 1 = 标准；0.6 很瘦，1.8 很壮。
 */
export const PREVIS_GIRTH_DEFAULT = 1
export const PREVIS_GIRTH_MIN = 0.6
export const PREVIS_GIRTH_MAX = 1.8

/** 道具不填尺寸时的边长（米） */
export const PREVIS_PROP_SIZE = 0.8

export const PREVIS_ENV_LABEL: Record<EnvKind, string> = {
  indoor: '室内',
  outdoor: '室外',
  neutral: '通用'
}

export interface PrevisRoom {
  width: number
  depth: number
  wallH: number
}

/**
 * 场景不填空间尺寸时的默认值。
 *
 * 宽度跟舞台对齐（6m × 1.9）；进深和墙高按室内外分开：室内像个房间，
 * 室外要留出地平线和远景的位置。
 */
export function defaultRoomOf(kind: EnvKind): PrevisRoom {
  return kind === 'outdoor'
    ? { width: 11.4, depth: 16, wallH: 1.8 }
    : { width: 11.4, depth: 8.4, wallH: 2.5 }
}
