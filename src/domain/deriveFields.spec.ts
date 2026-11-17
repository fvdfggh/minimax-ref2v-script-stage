import { describe, expect, it } from 'vitest'
import { SUBJECT_DEFINITIONS_KEY, deriveFields } from './derive'
import { DEFAULT_SETTINGS } from './types'
import type { Beat, Entity, FieldSchema, Lang } from './types'

/* ------------------------------------------------------------------ *
 * 主体定义不存副本
 *
 * 这一段文字整段来自主体自己的词条（名字 / 长相 / 服装 / 音色 + 本段谁开口），
 * 所以它必须每次按当前词条重拼：改完主体英文，各段立刻跟着变；
 * 也不该让 ④ 本地化再逐段翻一遍同一句话。
 * 唯一例外是人工在某一段改过的那一侧 —— 显式覆盖优先。
 * ------------------------------------------------------------------ */

const SCHEMA: FieldSchema[] = [
  {
    key: SUBJECT_DEFINITIONS_KEY,
    label: SUBJECT_DEFINITIONS_KEY,
    order: 1,
    source: 'derived',
    deriveKey: SUBJECT_DEFINITIONS_KEY,
    editable: true,
    required: true,
    lang: 'en'
  }
]

function ent(patch: Partial<Entity> & { name: string }): Entity {
  const base: Omit<Entity, 'name'> = {
    id: patch.id ?? patch.name,
    projectId: 'p',
    type: 'character',
    kind: patch.kind ?? 'non_speaking',
    subjectN: patch.subjectN ?? 1,
    sx: patch.sx ?? null,
    pictureN: patch.pictureN ?? null,
    voiceDesc: patch.voiceDesc ?? null,
    textDesc: patch.textDesc ?? null,
    createdAt: 1,
    updatedAt: 1
  }
  return { ...base, ...patch }
}

function beat(entities: string[]): Beat {
  return {
    id: 'b1',
    projectId: 'p',
    order: 0,
    kind: 'action',
    title: 'a',
    entities,
    manualFrames: false,
    locked: false,
    enriched: true,
    createdAt: 1,
    updatedAt: 1
  }
}

function ctxOf(entities: Entity[], lang: Lang) {
  return {
    settings: { ...DEFAULT_SETTINGS, workLanguage: lang },
    entityById: new Map(entities.map((e) => [e.id, e])),
    pad: null
  }
}

const suhe = ent({
  id: 'suhe',
  name: '苏禾',
  nameEn: 'Su He',
  textDesc: '瘦高，短发，锁骨深',
  textDescEn: 'tall and lean, short hair, deep collarbones',
  subjectN: 1
})

describe('主体定义：由主体词条现拼', () => {
  it('英文按主体的英文字段拼出来，不掺中文', () => {
    const out = deriveFields(SCHEMA, [beat(['suhe'])], {}, ctxOf([suhe], 'en'), {
      force: [SUBJECT_DEFINITIONS_KEY]
    })
    expect(out[SUBJECT_DEFINITIONS_KEY]).toContain('Su He')
    expect(out[SUBJECT_DEFINITIONS_KEY]).toContain('deep collarbones')
    expect(out[SUBJECT_DEFINITIONS_KEY]).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it('主体英文一改，拼出来的定义立刻跟着变（段里存的那份不算数）', () => {
    const stored = { [SUBJECT_DEFINITIONS_KEY]: '<Subject 1> is Su He, an old translation.' }
    const out = deriveFields(SCHEMA, [beat(['suhe'])], stored, ctxOf([suhe], 'en'), {
      force: [SUBJECT_DEFINITIONS_KEY]
    })
    expect(out[SUBJECT_DEFINITIONS_KEY]).not.toContain('old translation')
    expect(out[SUBJECT_DEFINITIONS_KEY]).toContain('deep collarbones')
  })

  it('没有 force 时沿用存稿（其余派生字段的历史口径不变）', () => {
    const stored = { [SUBJECT_DEFINITIONS_KEY]: '手写的一句话' }
    const out = deriveFields(SCHEMA, [beat(['suhe'])], stored, ctxOf([suhe], 'en'))
    expect(out[SUBJECT_DEFINITIONS_KEY]).toBe('手写的一句话')
  })

  it('人工改过的这一侧，即便在 force 里也保留', () => {
    const stored = { [SUBJECT_DEFINITIONS_KEY]: '<Subject 1> is Su He, hand-tuned.' }
    const out = deriveFields(SCHEMA, [beat(['suhe'])], stored, ctxOf([suhe], 'en'), {
      force: [SUBJECT_DEFINITIONS_KEY],
      keep: [SUBJECT_DEFINITIONS_KEY]
    })
    expect(out[SUBJECT_DEFINITIONS_KEY]).toBe('<Subject 1> is Su He, hand-tuned.')
  })
})
