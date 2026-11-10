/**
 * 主体描述 → 白模参数（AI 量体 / 场景建模）。
 *
 * 白模的体型 / 身高 / 体宽、场景环境与空间、道具尺寸原来只有手填和默认值。
 * 这里把主体的文字设定交给接入的模型：角色 / 道具给量体参数，场景直接给一套
 * 简易体块模型（地面 / 墙 / 陈设），主体预览和预演台共用这一份。
 * 只影响白模预演，不进任何出图提示词。
 *
 * 模型不可用或输出不成形时不编数据：调用方保留原值，由界面提示失败。
 */
import type { ChatMessage } from '@/core/llm/types'
import { PREVIS_GIRTH_MAX, PREVIS_GIRTH_MIN, type EnvKind } from '@/domain/previsLook'
import type { Entity, EntityPrevisLook, PrevisBodyPreset, PrevisPart } from '@/domain/types'
import { defaultPalette, parseLayoutParts, type LayoutPart } from './sceneModel'

export interface LookSubject {
  name: string
  type: Entity['type']
  textDesc?: string | null
  costumeDesc?: string | null
  note?: string | null
}

export type LookJsonCall = (
  messages: ChatMessage[],
  options: { temperature?: number; max_tokens?: number; label?: string }
) => Promise<unknown>

const BODY_IDS: readonly PrevisBodyPreset[] = ['adult', 'tall', 'child', 'quadruped', 'small']

const TYPE_LABEL: Record<Entity['type'], string> = {
  character: '角色',
  scene: '场景',
  prop: '道具'
}

/** 没写过任何设定时没有依据可推，界面先拦住，别让模型凭空编 */
export function hasLookDescription(subject: LookSubject): boolean {
  return [subject.textDesc, subject.costumeDesc, subject.note].some((value) => (value ?? '').trim().length > 0)
}

export function buildPrevisLookMessages(subject: LookSubject): ChatMessage[] {
  const system = `你是影视三维预演（白模）的量体师与搭景师。根据主体的文字设定，给出搭白模要用的尺寸与体块。
只做量体与粗模：不写剧情、不写外观描述、不生成服饰。

角色输出：
{ "body": "adult|tall|child|quadruped|small", "heightM": 数字或 null, "girth": 数字或 null }
- body：成年普通人 adult；明显高个 tall；儿童 / 少年 child；四足动物 quadruped；小型动物 small
- heightM：米，0.3~2.6；描述里没有依据就给 null（按体型默认）
- girth：横向宽窄系数，1 为标准；描述偏瘦给 <1，偏壮给 >1，0.6~1.8；没依据给 null

场景输出：
{ "envKind": "indoor|outdoor|neutral", "room": { "width": 数字, "depth": 数字, "wallH": 数字 } 或 null,
  "summary": "一句话说这套体块搭了什么",
  "parts": [
    { "kind": "wall|box|cylinder|sphere", "name": "地面 / 后墙 / 货架", "position": { "x": 0, "y": 1.2, "z": -3 },
      "size": { "w": 2, "h": 2.4, "d": 0.12 }, "rotationY": 0, "color": "#4b525a" }
  ] }
- envKind 按描述判断室内 / 室外；判断不了给 neutral
- room 是这一场景在白模里的可用空间（米）：width 4~30、depth 3~40、wallH 0.5~8；没依据给 null
- 这是一套简易建模：按设定把空间搭出来 —— 地面、墙体 / 柱子，以及能表意的陈设（货架、柜台、桌子、门框）
- 4~10 个块；必须有一块和 room 同宽同深的地面（薄 wall）；室内一般有后墙，室外用低矮远景块，不要四面围死
- position 是体块中心（米），原点在场景地面中心，+Z 朝机位；底面贴地时 y = 高度 / 2
- 只做大体块，不做门窗细节、贴图、人物、植被叶片；颜色用低饱和 hex
- parts 没依据就给空数组，不要编

道具输出：
{ "size": { "w": 数字, "h": 数字, "d": 数字 } 或 null }
- 宽 / 高 / 深，单位米，0.05~6；没依据给 null

只输出一个 JSON 对象，不要 Markdown、不要解释。没有依据的字段用 null，不要编。`

  const lines = [
    `【主体】${subject.name || '未命名'}（${TYPE_LABEL[subject.type]}）`,
    subject.textDesc?.trim() ? `【长相 / 设定】${subject.textDesc.trim()}` : '',
    subject.costumeDesc?.trim() ? `【服装与身形】${subject.costumeDesc.trim()}` : '',
    subject.note?.trim() ? `【备注】${subject.note.trim()}` : ''
  ].filter(Boolean)

  return [
    { role: 'system', content: system },
    { role: 'user', content: `${lines.join('\n')}\n\n请按上面的结构输出量体参数与场景体块。` }
  ]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function numOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function clampNum(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function bodyOf(value: unknown): PrevisBodyPreset {
  return typeof value === 'string' && (BODY_IDS as readonly string[]).includes(value)
    ? (value as PrevisBodyPreset)
    : 'adult'
}

function envKindOf(value: unknown): EnvKind | 'auto' {
  return value === 'indoor' || value === 'outdoor' || value === 'neutral' ? value : 'auto'
}

function partOf(part: LayoutPart): PrevisPart {
  return {
    kind: part.kind,
    name: part.name,
    position: part.position,
    size: part.size,
    rotationY: part.rotationY,
    color: part.color
  }
}

export function parsePrevisLook(raw: unknown, type: Entity['type']): EntityPrevisLook {
  const root = isRecord(raw) ? (isRecord(raw.previs) ? raw.previs : raw) : {}

  if (type === 'scene') {
    const envKind = envKindOf(root.envKind)
    const roomRaw = isRecord(root.room) ? root.room : null
    const width = numOf(roomRaw?.width)
    const depth = numOf(roomRaw?.depth)
    const wallH = numOf(roomRaw?.wallH)
    const room =
      width == null && depth == null && wallH == null
        ? null
        : {
            ...(width == null ? {} : { width: clampNum(width, 4, 30) }),
            ...(depth == null ? {} : { depth: clampNum(depth, 3, 40) }),
            ...(wallH == null ? {} : { wallH: clampNum(wallH, 0.5, 8) })
          }
    const parts = parseLayoutParts(root.parts, defaultPalette(envKind === 'auto' ? 'neutral' : envKind)).map(partOf)
    const summary = typeof root.summary === 'string' ? root.summary.trim().slice(0, 100) : ''
    return {
      envKind,
      room,
      // 没给出体块就把旧模型清掉：重新生成失败时不能留着一套对不上的景
      model: parts.length ? { ...(summary ? { summary } : {}), parts } : null
    }
  }

  if (type === 'prop') {
    const sizeRaw = isRecord(root.size) ? root.size : null
    const w = numOf(sizeRaw?.w)
    const h = numOf(sizeRaw?.h)
    const d = numOf(sizeRaw?.d)
    const size =
      w == null && h == null && d == null
        ? null
        : {
            ...(w == null ? {} : { w: clampNum(w, 0.05, 6) }),
            ...(h == null ? {} : { h: clampNum(h, 0.05, 6) }),
            ...(d == null ? {} : { d: clampNum(d, 0.05, 6) })
          }
    return { size }
  }

  const heightM = numOf(root.heightM)
  const girth = numOf(root.girth)
  return {
    body: bodyOf(root.body),
    heightM: heightM == null ? null : clampNum(heightM, 0.3, 2.6),
    girth: girth == null ? null : clampNum(girth, PREVIS_GIRTH_MIN, PREVIS_GIRTH_MAX)
  }
}

export async function generatePrevisLook(
  subject: LookSubject,
  call: LookJsonCall,
  model = ''
): Promise<EntityPrevisLook> {
  // 场景要出整套体块，500 token 装不下；角色 / 道具仍然只回几个数字
  const scene = subject.type === 'scene'
  const raw = await call(buildPrevisLookMessages(subject), {
    temperature: 0.2,
    max_tokens: scene ? 1600 : 500,
    label: `${scene ? '白模建模' : '白模量体'}${model ? ` · ${model}` : ''}`
  })
  return parsePrevisLook(raw, subject.type)
}
