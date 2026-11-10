/**
 * 片段 → 主体的悬空引用。
 *
 * 删主体时刻意**不动**片段绑定（见 SubjectManager 的删除注释）：让引用以
 * 「未绑定」显形，比悄悄改别人的绑定安全。但"显形"这件事必须有人做：
 * 只把实体从登记表里摘掉，卡片上只是少了一个图块，②③④⑤ 看起来全都正常，
 * 直到出图 / 出片才发现那几拍少人少景。白模页早就按这套口径挡门，
 * 现在把同一份判定抽出来，所有引用主体的页面共用。
 *
 * 这里只做纯计算：给定片段与登记表，返回「哪个 id、在第几拍的哪个字段」。
 */
import type { Beat, Entity, ID } from './types'

/** 引用主体 id 的字段。顺序即"越具体越先报"：场景 / 说话人 / 聚焦 / 主体 */
export type SubjectRefField = 'sceneId' | 'speakerId' | 'focusEntityId' | 'entities'

export const SUBJECT_REF_LABEL: Record<SubjectRefField, string> = {
  sceneId: '场景',
  speakerId: '说话人',
  focusEntityId: '聚焦主体',
  entities: '主体'
}

export interface SubjectRef {
  beatId: ID
  /** 1 基拍号：界面上说的"第 N 拍" */
  no: number
  title: string
  field: SubjectRefField
}

export interface MissingSubject {
  id: ID
  refs: SubjectRef[]
}

export interface SubjectRefAudit {
  /** 分镜绑过、登记表里已经没有的主体（含场景 / 说话人），按首次出现排序 */
  missing: MissingSubject[]
  /** 涉及的拍数（去重） */
  beatCount: number
  /** 引用处数：一个主体被多拍引用会算多处的 */
  refCount: number
}

export interface IdLookup {
  has(id: ID): boolean
}

/** 这个片段需要、但登记表里没有的主体（同一拍的同一 id 只报一次，取最具体的字段） */
export type BeatRefs = Pick<Beat, 'id' | 'title' | 'entities' | 'sceneId' | 'speakerId' | 'focusEntityId'>

export function missingRefsOfBeat(
  beat: BeatRefs,
  registered: IdLookup
): Array<{ id: ID; field: SubjectRefField }> {
  const out: Array<{ id: ID; field: SubjectRefField }> = []
  const seen = new Set<ID>()
  const add = (id: ID | undefined | null, field: SubjectRefField) => {
    if (!id || registered.has(id) || seen.has(id)) return
    seen.add(id)
    out.push({ id, field })
  }
  add(beat.sceneId, 'sceneId')
  add(beat.speakerId, 'speakerId')
  add(beat.focusEntityId, 'focusEntityId')
  for (const id of beat.entities ?? []) add(id, 'entities')
  return out
}

export function auditSubjectRefs(
  beats: BeatRefs[],
  entities: Pick<Entity, 'id'>[]
): SubjectRefAudit {
  const registered = new Set(entities.map((entity) => entity.id))
  const missing = new Map<ID, MissingSubject>()
  const hitBeats = new Set<ID>()
  let refCount = 0

  beats.forEach((beat, index) => {
    for (const { id, field } of missingRefsOfBeat(beat, registered)) {
      const entry = missing.get(id) ?? { id, refs: [] }
      entry.refs.push({ beatId: beat.id, no: index + 1, title: beat.title, field })
      missing.set(id, entry)
      hitBeats.add(beat.id)
      refCount++
    }
  })

  return {
    missing: [...missing.values()],
    beatCount: hitBeats.size,
    refCount
  }
}

/** 所有引用处拍平（带主体 id），给界面做跳转用 */
export interface SubjectRefHit extends SubjectRef {
  subjectId: ID
}

export function allSubjectRefs(audit: SubjectRefAudit): SubjectRefHit[] {
  return audit.missing.flatMap((item) =>
    item.refs.map((ref) => ({ ...ref, subjectId: item.id }))
  )
}

function shortTitle(title: string): string {
  const t = (title ?? '').trim()
  if (!t) return ''
  return t.length > 12 ? `${t.slice(0, 12)}…` : t
}

/**
 * 一句话说清"哪几拍的哪个字段还绑着已删除的主体"。
 *
 * 只报「N 个主体不在表里」等于让用户自己去整集翻 —— 白模页已经证明这行不通，
 * 所以这里必须点名拍号与字段；超过 max 处用「等 N 处」收口，别把提示条撑爆。
 */
export function subjectRefSummary(audit: SubjectRefAudit, max = 3): string {
  const refs = allSubjectRefs(audit)
  const parts = refs.slice(0, max).map((ref) => {
    const title = shortTitle(ref.title)
    return `第 ${ref.no} 拍${title ? `「${title}」` : ''}的${SUBJECT_REF_LABEL[ref.field]}`
  })
  const head = parts.join('、')
  return refs.length > max ? `${head} 等 ${refs.length} 处` : head
}

/** 门禁 / 提示条共用的一句：数量 + 位置 */
export function subjectGapMessage(audit: SubjectRefAudit, max = 3): string {
  if (!audit.missing.length) return ''
  return `${audit.missing.length} 个主体已不在登记表里：${subjectRefSummary(audit, max)}`
}
