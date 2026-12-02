import { describe, expect, it } from 'vitest'
import { DEFAULT_FIELD_SCHEMA, DEFAULT_SETTINGS } from './types'
import type { Beat, Entity, FieldSchema, ProjectSettings } from './types'
import { newBeat } from './beats'
import { composeSegmentText, deriveRetentionAnalysis } from './derive'
import { validateSegment } from './rules'

/* ------------------------------------------------------------------ *
 * 官方口径（MiniMax-H3 ref-en §4 / base-en §4.5）
 *
 *   1. retention 行 = `<Subject N> (appears in [Shot 1]): marker - 具体特征`，
 *      不能只写「取自 <Picture N>」—— 那只是来源，不是"保留了什么"。
 *   2. 官方指南没有「关掉字幕」的段落（base-en §4.5 只规定确实可见的文字要
 *      写进英文双引号）。画面里出现字幕/乱码字，是这一拍没有画面描述时
 *      模型退回照抄参考图（整张人物卡上屏）带出来的 —— 修法在 seam.ts 的
 *      对白行：把 beat 的画面描述按官方 §5 写进去。
 * ------------------------------------------------------------------ */

function ent(patch: Partial<Entity> & { name: string }): Entity {
  return {
    id: patch.id ?? patch.name,
    projectId: 'p',
    name: patch.name,
    type: patch.type ?? 'character',
    kind: patch.kind ?? 'speaking',
    subjectN: patch.subjectN ?? 1,
    sx: patch.sx ?? 1,
    pictureN: patch.pictureN ?? 1,
    voiceDesc: patch.voiceDesc ?? 'a quiet voice',
    textDesc: patch.textDesc ?? null,
    costumeDesc: patch.costumeDesc ?? null,
    nameEn: patch.nameEn ?? null,
    voiceDescEn: patch.voiceDescEn ?? null,
    textDescEn: patch.textDescEn ?? null,
    costumeDescEn: patch.costumeDescEn ?? null,
    createdAt: 1,
    updatedAt: 1
  }
}

const linwan = ent({
  id: 'linwan',
  name: '林婉',
  nameEn: 'Lin Wan',
  subjectN: 2,
  sx: 2,
  pictureN: 2,
  textDesc: '二十多岁，齐肩黑发',
  textDescEn: 'a woman in her twenties with shoulder-length black hair',
  costumeDesc: '浅蓝便利店制服，别着工牌',
  costumeDescEn: 'a pale-blue convenience-store uniform with a name badge'
})

const scene = ent({
  id: 'store',
  name: '便利店',
  nameEn: 'Convenience Store',
  type: 'scene',
  kind: 'non_speaking',
  subjectN: 4,
  sx: null,
  pictureN: 3,
  textDesc: '夜里，雨',
  textDescEn: 'interior at night, rain on the glass'
})

const ctxOf = (lang: 'zh' | 'en') => ({
  settings: { ...DEFAULT_SETTINGS, workLanguage: lang } as ProjectSettings,
  entityById: new Map<string, Entity>([linwan, scene].map((e) => [e.id, e])),
  pad: null
})

const beats: Beat[] = [
  newBeat('p', {
    title: '林婉开口',
    kind: 'dialogue',
    dialogue: '十二点，你那个仓库又加班。',
    entities: ['linwan', 'store'],
    speakerId: 'linwan',
    focusEntityId: 'linwan'
  })
]

describe('retention_analysis 按官方语法写', () => {
  it('英文终稿：标记后是具体的长相与服装，不再只写「取自 <Picture N>」', () => {
    const text = deriveRetentionAnalysis(beats, ctxOf('en'))
    expect(text).toContain('<Subject 2> (appears in [Shot 1]): fully_preserved - ')
    expect(text).toContain('shoulder-length black hair')
    expect(text).toContain('name badge')
    expect(text).not.toMatch(/retained from <Picture/i)
    expect(text).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it('中文工作稿：同样是标记 + 具体特征，标题仍是英文标记', () => {
    const text = deriveRetentionAnalysis(beats, ctxOf('zh'))
    expect(text).toContain('<Subject 2> (appears in [Shot 1]): fully_preserved - ')
    expect(text).toContain('齐肩黑发')
    expect(text).not.toMatch(/取自 <Picture/i)
  })

  it('没有长相词条时才退回参考图 / 上方定义', () => {
    const bare = ent({ id: 'bare', name: '无名', subjectN: 5, pictureN: 5, textDesc: null, costumeDesc: null })
    const ctx = {
      settings: { ...DEFAULT_SETTINGS, workLanguage: 'en' } as ProjectSettings,
      entityById: new Map<string, Entity>([[bare.id, bare]]),
      pad: null
    }
    const b = newBeat('p', { title: 'x', kind: 'action', entities: ['bare'], focusEntityId: 'bare' })
    expect(deriveRetentionAnalysis([b], ctx)).toContain('follow <Picture 5>')
  })
})

describe('合成提示词', () => {
  const schema: FieldSchema[] = DEFAULT_FIELD_SCHEMA
  const fields: Record<string, string> = {
    subject_definitions: '<Subject 2> is Lin Wan in <Picture 2>, ...',
    summary: '[reference generation] Lin Wan talks in the store.',
    retention_analysis: '<Subject 2> (appears in [Shot 1]): fully_preserved - a, b.',
    detailed_description: '[Shot 1] At 00:00.000, Only Lin Wan is in frame. <Subject 2> (S2) says: <d>[Chinese] 十二点。</d>',
    overall_soundscape: 'rain',
    non_diegetic_music: 'N/A'
  }

  it('按 Schema 顺序原样拼六段，不往里加任何自造句子（官方指南没有这种段落）', () => {
    const text = composeSegmentText(schema, fields)
    for (const f of schema) expect(text).toContain(`${f.key}:\n${fields[f.key]}`)
    expect(text).not.toMatch(/Generation controls|No subtitles/i)
  })
})

describe('留存分析格式门禁', () => {
  const issuesFor = (retention: string) =>
    validateSegment(
      {
        beats,
        narrativeBeats: beats,
        fields: {
          subject_definitions: '<Subject 2> is Lin Wan in <Picture 2>, ...',
          summary: '[reference generation] ok.',
          retention_analysis: retention,
          detailed_description: '[Shot 1] At 00:00.000, dark store.',
          overall_soundscape: 'rain',
          non_diegetic_music: 'N/A'
        },
        seam: null
      },
      { settings: DEFAULT_SETTINGS, entityById: ctxOf('en').entityById, schema: DEFAULT_FIELD_SCHEMA }
    ).filter((i) => i.ruleId === 'retention:shape')

  it('官方写法不报', () => {
    expect(issuesFor('<Subject 2> (appears in [Shot 1]): fully_preserved - black hair and uniform are retained.')).toHaveLength(0)
  })

  it('缺标记 / 只写来源的行报 warn', () => {
    expect(issuesFor('<Subject 2> (appears in [Shot 1]): 与 subject_definitions 完全一致。').length).toBeGreaterThan(0)
    expect(issuesFor('<Subject 2> (appears in [Shot 1]): fully_preserved -')).toHaveLength(1)
  })
})
