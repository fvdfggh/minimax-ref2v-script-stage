import { auditSubjectRefs, type MissingSubject, type SubjectRef } from '@/domain/subjectRefs'
import type { Beat, Entity } from '@/domain/types'

/** 兼容旧导出名：白模页的引用位置，与全站共用同一种结构 */
export type MissingSubjectRef = SubjectRef
export type { MissingSubject }

export interface PrevisSubjectReadiness {
  /** 可以进白模：至少登记过一个主体，且分镜绑的主体都还认得出来 */
  ready: boolean
  /** 主体登记表是空的 */
  empty: boolean
  /** 分镜绑定过、登记表里已经没有的主体（含场景），带上引用位置 */
  missing: MissingSubject[]
}

type BeatRefs = Pick<Beat, 'id' | 'title' | 'entities' | 'sceneId' | 'speakerId' | 'focusEntityId'>

/**
 * 白模的人、场景、道具全部从主体登记表取：登记表为空时只能搭出一座空台，
 * 分镜绑过的主体被删掉后那几拍也会静默少人/少景。
 *
 * 判定本身已抽到 `domain/subjectRefs`：②③④⑤ 与同步页要报的是同一份悬空引用，
 * 这里只把它收敛成白模门的形状，避免各页各写一套口径。
 */
export function previsSubjectReadiness(
  beats: BeatRefs[],
  entities: Pick<Entity, 'id'>[]
): PrevisSubjectReadiness {
  const audit = auditSubjectRefs(beats, entities)
  return {
    ready: entities.length > 0 && audit.missing.length === 0,
    empty: entities.length === 0,
    missing: audit.missing
  }
}
