/**
 * 站位分组：连续且站位没有变化的片段归为一类。
 *
 * 站位 = 画面里谁在场、各自站在场地的哪儿（左/中/右、前后）、彼此什么朝向。
 * 换机位、换景别、反打、切到另一个人说话都**不**改变站位 —— 只有人进出画面、
 * 走动换位、或换了场地才算。
 *
 * 模型只负责回答「从第几拍开始换站位」和一句标签；分组本身在这里按顺序切，
 * 所以模型多报、漏报、乱序都不会切出重叠或空洞 —— 每拍恰好落进一组。
 */
import { AUTO_KINDS } from './types'
import type { Beat, ID } from './types'

export interface BlockingMark {
  /** 1 起的拍序号：这一组从第几拍开始 */
  start: number
  /** 一句人话标签（谁在哪、朝哪），可空 */
  label?: string
}

export interface BlockingAssignment {
  id: ID
  group: number
  label?: string
}

export interface BlockingGroupInfo {
  group: number
  label?: string
  beats: Beat[]
}

function pickGroups(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  const groups = (raw as { groups?: unknown })?.groups
  return Array.isArray(groups) ? groups : []
}

/**
 * 归一模型给的「换站位起点」。
 *
 * - 只认整数 `start`；模型偶尔交 0 基序号，检测到 0 就整体 +1（多数的失败是这一种）；
 * - 越界 / 非数字直接丢；
 * - 同一拍报了两次：保留先到的非空标签；
 * - 第一组必须从第 1 拍开始：模型从第 3 拍起报时，前面几拍单独成一组的
 *   标签是未知的（不能把第 3 拍的标签抄给它们）。
 */
export function normalizeBlockingStarts(raw: unknown, count: number): BlockingMark[] {
  if (count <= 0) return []

  const entries: Array<{ start: number; label: string }> = []
  for (const item of pickGroups(raw)) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const start = Math.round(Number(o.start))
    if (!Number.isFinite(start) || start < 0) continue
    entries.push({ start, label: typeof o.label === 'string' ? o.label.trim() : '' })
  }

  // 出现 0 → 当作 0 基序号整体右移一位；否则按 1 基原样用
  const shift = entries.some((e) => e.start === 0) ? 1 : 0
  const labels = new Map<number, string>()
  for (const e of entries) {
    const start = e.start + shift
    if (start < 1 || start > count) continue
    if (!labels.has(start) || (!labels.get(start) && e.label)) labels.set(start, e.label)
  }

  const starts = [...labels.keys()].sort((a, b) => a - b)
  if (!starts.length) return []
  if (starts[0] !== 1) starts.unshift(1)
  return starts.map((start) => ({ start, label: labels.get(start) || undefined }))
}

/**
 * 把「换站位起点」摊到每一拍上。
 *
 * 自动镜头（预拍 / 尾切 / 黑屏）没有人物、也就没有站位：跟随前一组；
 * 片头连续几拍都是自动镜头时，跟随第一组。模型一个起点都没给，
 * 视为全片同一站位组 —— 可能真的没人换过位置，不算失败。
 */
export function assignBlocking(beats: Beat[], raw: unknown): BlockingAssignment[] {
  const narrative = beats.filter((b) => !AUTO_KINDS.includes(b.kind))
  if (!narrative.length) return []

  const marks = normalizeBlockingStarts(raw, narrative.length)
  const runs = marks.length ? marks : [{ start: 1, label: undefined }]

  const at = new Map<ID, { group: number; label?: string }>()
  let cursor = 0
  narrative.forEach((b, i) => {
    while (cursor + 1 < runs.length && runs[cursor + 1].start === i + 1) cursor += 1
    at.set(b.id, { group: cursor + 1, label: runs[cursor].label })
  })

  const out: BlockingAssignment[] = []
  let prev = at.get(narrative[0].id)!
  for (const b of beats) {
    const hit = at.get(b.id)
    if (hit) prev = hit
    out.push({ id: b.id, group: prev.group, label: prev.label })
  }
  return out
}

/** 已打标的片段按组摊开（保持片序），给界面列组用 */
export function blockingGroupsOf(beats: Beat[]): BlockingGroupInfo[] {
  const out: BlockingGroupInfo[] = []
  for (const b of beats) {
    if (b.blockingGroup == null) continue
    const last = out[out.length - 1]
    if (last && last.group === b.blockingGroup) last.beats.push(b)
    else out.push({ group: b.blockingGroup, label: b.blockingLabel, beats: [b] })
  }
  return out
}
