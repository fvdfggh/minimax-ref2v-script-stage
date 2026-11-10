import { describe, expect, it } from 'vitest'
import { applyNumbering, buildSubjectDefinitions, computeNumbering } from './registry'
import { firstSpeakerId, newBeat, resolveSubjectId } from './beats'
import { deriveDetailedDescription, deriveRetentionAnalysis, deriveSubjectDefinitions } from './derive'
import { packSegmentOf } from './packInput'
import { segmentSourceHash } from './cascade'
import { voiceoverCheck } from './voiceover'
import { refProblemOf } from './refSheet'
import { subjectPictureGaps } from './references'
import { validateGlobal, validateSegment } from './rules'
import { DEFAULT_SETTINGS, isVoiceOnly } from './types'
import type { Beat, Entity } from './types'

/* ------------------------------------------------------------------ *
 * 「只有声音」的主体（旁白 / 画外音）
 *
 * 它要同时满足两件相反的事：
 *   · 台词段拿它当说话人，配音走它的固定音色；
 *   · 其他所有画面相关的产物里都不能出现它 —— 不占 <Subject N>、
 *     不进 subject_definitions / retention_analysis、不占 <Picture N>、
 *     不是任何镜头的聚焦主体。
 * ------------------------------------------------------------------ */

const S = DEFAULT_SETTINGS

function ent(patch: Partial<Entity> & { name: string }): Entity {
  return {
    id: patch.id ?? patch.name,
    projectId: 'p',
    name: patch.name,
    type: patch.type ?? 'character',
    kind: patch.kind ?? 'non_speaking',
    subjectN: patch.subjectN ?? null,
    sx: patch.sx ?? null,
    pictureN: patch.pictureN ?? null,
    voiceDesc: patch.voiceDesc ?? null,
    voiceOnly: patch.voiceOnly,
    textDesc: patch.textDesc ?? null,
    createdAt: patch.createdAt ?? 1,
    updatedAt: 1
  }
}

const narrator = ent({
  id: 'e_narrator',
  name: '旁白',
  kind: 'speaking',
  voiceOnly: true,
  voiceDesc: 'speaking with a calm low male voice, slow and unhurried.',
  createdAt: 1
})
const hero = ent({
  id: 'e_hero',
  name: '林澈',
  kind: 'speaking',
  subjectN: 1,
  sx: 1,
  pictureN: 1,
  textDesc: '短发，灰色风衣',
  createdAt: 2
})
const cave = ent({ id: 'e_cave', name: '旧仓库', type: 'scene', subjectN: 2, pictureN: 2, createdAt: 3 })
const ALL = [narrator, hero, cave]
const BY_ID = new Map(ALL.map((e) => [e.id, e]))

function beat(patch: Partial<Beat> & { title: string; kind: Beat['kind'] }): Beat {
  return newBeat('p', { sceneId: 'e_cave', ...patch })
}

const narratorBeat = beat({
  id: 'b1',
  title: '雨夜',
  kind: 'dialogue',
  dialogue: '那年冬天，雨下了很久。',
  speakerId: 'e_narrator',
  // normalizeBeat 会把说话人塞进 entities —— 下游必须自己过滤
  entities: ['e_narrator'],
  visualDesc: '雨夜的老街空无一人',
  order: 0
})
const heroBeat = beat({
  id: 'b2',
  title: '回头',
  kind: 'dialogue',
  dialogue: '谁在那儿？',
  speakerId: 'e_hero',
  entities: ['e_hero'],
  order: 1
})
const BEATS = [narratorBeat, heroBeat]

describe('只有声音 · 编号与定义', () => {
  it('不参与 <Subject N> / (Sx) 编号，也不占场景编号', () => {
    const map = computeNumbering(ALL, BEATS)
    expect(map.get('e_narrator')).toBeUndefined()
    expect(map.get('e_hero')!.subjectN).toBe(1)
    expect(map.get('e_cave')!.subjectN).toBe(2)
  })

  it('applyNumbering 会把残留编号清掉', () => {
    const stale = { ...narrator, subjectN: 3, sx: 3 }
    const out = applyNumbering([stale], computeNumbering([stale], BEATS))
    expect(out[0].subjectN).toBeNull()
    expect(out[0].sx).toBeNull()
  })

  it('不进 subject_definitions', () => {
    expect(buildSubjectDefinitions(ALL)).not.toContain('旁白')
    expect(deriveSubjectDefinitions(BEATS, { settings: S, entityById: BY_ID })).not.toContain('旁白')
  })

  it('不进 retention_analysis', () => {
    const text = deriveRetentionAnalysis(BEATS, { settings: S, entityById: BY_ID })
    expect(text).not.toContain('旁白')
    expect(text).toContain('林澈')
  })
})

describe('只有声音 · 镜头归属', () => {
  it('resolveSubjectId 跳过旁白说话人，落到画面主体 / 场景', () => {
    expect(resolveSubjectId(narratorBeat, BY_ID)).toBe('e_cave')
    const mixed = { ...narratorBeat, entities: ['e_narrator', 'e_hero'] }
    expect(resolveSubjectId(mixed, BY_ID)).toBe('e_hero')
  })

  it('firstSpeakerId 跳过旁白，取第一个真正在画面里的说话人', () => {
    expect(firstSpeakerId(BEATS, BY_ID)).toBe('e_hero')
    expect(firstSpeakerId([narratorBeat], BY_ID)).toBeNull()
  })

  it('旁白台词镜头不写 says / <d>，也不写「旁白在画面里」', () => {
    const line = deriveDetailedDescription([narratorBeat], { settings: S, entityById: BY_ID })
    expect(line).not.toContain('says:')
    expect(line).not.toContain('<d>')
    expect(line).not.toContain('Only 旁白 is in frame')
    expect(line).toContain('雨夜的老街空无一人')
  })

  it('旁白 + 画面主体同拍时，只声明画面主体在镜头里', () => {
    const mixed = { ...narratorBeat, entities: ['e_narrator', 'e_hero'] }
    const line = deriveDetailedDescription([mixed], { settings: S, entityById: BY_ID })
    expect(line).toContain('Only 林澈 is in frame.')
    expect(line).not.toContain('says:')
  })
})

describe('只有声音 · 素材与打包', () => {
  it('不占 <Picture N>：packSegmentOf 的 entities 里没有它', () => {
    const seg = packSegmentOf(
      {
        group: { id: 'g1' },
        frames: 100,
        narrativeBeats: [narratorBeat],
        fields: {},
        refPrev: false,
        seam: null,
        nextSeam: null
      },
      [],
      BY_ID,
      []
    )
    // 场景仍按老口径带上；只有旁白被摘掉
    expect((seg.entities ?? []).map((e) => e.id)).toEqual(['e_cave'])
  })

  it('不需要「组头 + 三视图」拼接图', () => {
    expect(refProblemOf(narrator)).toBeNull()
  })

  it('段里绑了它也不报「主体还没有参考图」', () => {
    expect(subjectPictureGaps(narratorBeat, BY_ID, []).map((e) => e.name)).not.toContain('旁白')
  })

  it('旁白开关改变输入形态，必须让片段指纹失效', () => {
    const on = segmentSourceHash([narratorBeat], [narrator])
    const off = segmentSourceHash([narratorBeat], [{ ...narrator, voiceOnly: false }])
    expect(on).not.toBe(off)
    // 普通实体不受影响：false / undefined 都不追加 token
    expect(segmentSourceHash([heroBeat], [{ ...hero, voiceOnly: false }])).toBe(
      segmentSourceHash([heroBeat], [hero])
    )
  })
})

describe('只有声音 · 配音与校验', () => {
  it('固定音色后仍能配音（audio keyframe 的来源）', () => {
    const voiced = {
      ...narrator,
      voicePack: { id: 'voice_narrator', desc: '低男声', sample: 's.wav', seed: 1, text: 't', fixedAt: 1 }
    }
    const check = voiceoverCheck(narratorBeat, new Map([[voiced.id, voiced]]))
    expect(check.reason).toBeNull()
    expect(check.target?.speaker.id).toBe('e_narrator')
    expect(check.target?.text).toBe('那年冬天，雨下了很久。')
  })

  it('单段校验不会因为旁白没有编号而报错', () => {
    const issues = validateSegment(
      { beats: [narratorBeat], narrativeBeats: [narratorBeat], fields: {}, seam: null },
      { settings: S, entityById: BY_ID, schema: [], lang: 'zh' }
    )
    const aboutNarrator = issues.filter((i) => i.message.includes('旁白'))
    expect(aboutNarrator).toEqual([])
  })

  it('全局校验不把「旁白缺编号」算成编号过期', () => {
    const issues = validateGlobal(
      { entities: ALL, beats: BEATS, segments: [] },
      { settings: S, entityById: BY_ID, schema: [], lang: 'zh' }
    )
    const narratorIssues = issues.filter((i) => i.message.includes('旁白'))
    expect(narratorIssues.map((i) => i.ruleId)).not.toContain('registry:stale-number')
  })

  it('只有声音仍要求写音色描述', () => {
    const silentNarrator = { ...narrator, voiceDesc: null }
    const issues = validateGlobal(
      { entities: [silentNarrator], beats: [], segments: [] },
      {
        settings: S,
        entityById: new Map([[silentNarrator.id, silentNarrator]]),
        schema: [],
        lang: 'zh'
      }
    )
    expect(issues.some((i) => i.ruleId === 'registry:voice-missing')).toBe(true)
  })

  it('isVoiceOnly 只认 true', () => {
    expect(isVoiceOnly({ voiceOnly: true })).toBe(true)
    expect(isVoiceOnly({ voiceOnly: false })).toBe(false)
    expect(isVoiceOnly({})).toBe(false)
  })
})
