import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from './types'
import type { Beat, Entity, FieldSchema } from './types'
import { newBeat, normalizeBeat, resolveSubjectId } from './beats'
import { beatShotLine } from './seam'
import { makeSeeders } from './derive'
import { validateSegment } from './rules'
import {
  OFF_SCREEN_VOICEOVER,
  isOffScreenVoice,
  lipsClosedClause,
  voiceModeOf
} from './voiceMode'

function ent(patch: Partial<Entity> & { id: string; name: string }): Entity {
  return {
    projectId: 'p',
    type: patch.type ?? 'character',
    kind: patch.kind ?? 'speaking',
    subjectN: patch.subjectN ?? 1,
    sx: patch.sx ?? 1,
    pictureN: patch.pictureN ?? 1,
    voiceDesc: patch.voiceDesc ?? null,
    textDesc: patch.textDesc ?? null,
    createdAt: 1,
    updatedAt: 1,
    ...patch
  }
}

function beat(patch: Partial<Beat> & { title: string; kind: Beat['kind'] }): Beat {
  return newBeat('p', { sceneId: 'e_cave', ...patch })
}

const chuci = ent({ id: 'e_chuci', name: '楚辞', subjectN: 1, sx: 1 })
const lin = ent({ id: 'e_lin', name: '林晚', subjectN: 2, sx: 2 })
const cave = ent({ id: 'e_cave', name: '九幽毒渊', type: 'scene', kind: 'non_speaking', subjectN: 3, sx: null, pictureN: 5 })
const narrator = ent({ id: 'e_narr', name: '旁白', voiceOnly: true, subjectN: null, sx: null, pictureN: null })
const entityById = new Map([chuci, lin, cave, narrator].map((e) => [e.id, e]))

const seeders = makeSeeders(entityById, 'zh')
const lineOf = (b: Beat): string =>
  beatShotLine(b, 1, 0, { settings: DEFAULT_SETTINGS, entityById }, seeders.nameOf, seeders.subjectTagOf, seeders.sxTagOf)

describe('台词方式取值', () => {
  it('只有台词段有台词方式，缺省是对白', () => {
    expect(voiceModeOf(beat({ title: 'a', kind: 'action' }))).toBe('spoken')
    expect(voiceModeOf(beat({ title: 'd', kind: 'dialogue' }))).toBe('spoken')
    expect(voiceModeOf({ kind: 'dialogue', voiceMode: 'voiceover' })).toBe('voiceover')
    expect(voiceModeOf({ kind: 'dialogue', voiceMode: 'inner' })).toBe('inner')
    expect(voiceModeOf({ kind: 'action', voiceMode: 'voiceover' })).toBe('spoken')
  })

  it('画外音与内心话都算「不张嘴」', () => {
    expect(isOffScreenVoice({ kind: 'dialogue' })).toBe(false)
    expect(isOffScreenVoice({ kind: 'dialogue', voiceMode: 'voiceover' })).toBe(true)
    expect(isOffScreenVoice({ kind: 'dialogue', voiceMode: 'inner' })).toBe(true)
  })

  it('嘴唇不动的从句拼上名字', () => {
    expect(lipsClosedClause('楚辞')).toBe(" while 楚辞's lips remain completely closed.")
  })
})

describe('规范一拍时的台词方式', () => {
  it('spoken 是缺省，不落库；非台词段一律清掉', () => {
    const d = normalizeBeat(beat({ title: 'd', kind: 'dialogue', speakerId: 'e_chuci', dialogue: '走。' }))
    expect(d.voiceMode).toBeUndefined()

    const a = normalizeBeat(beat({ title: 'a', kind: 'action', voiceMode: 'voiceover' }))
    expect(a.voiceMode).toBeUndefined()
  })

  it('画外音说话人不自动塞进本拍主体', () => {
    const b = normalizeBeat(
      beat({
        title: 'd',
        kind: 'dialogue',
        speakerId: 'e_chuci',
        dialogue: '别回头。',
        entities: ['e_lin'],
        voiceMode: 'voiceover'
      })
    )
    expect(b.voiceMode).toBe('voiceover')
    expect(b.entities).toEqual(['e_lin'])
  })

  it('内心话说话人在画面里，仍会自动入主体', () => {
    const b = normalizeBeat(
      beat({ title: 'd', kind: 'dialogue', speakerId: 'e_chuci', dialogue: '我不能再退了。', entities: [], voiceMode: 'inner' })
    )
    expect(b.voiceMode).toBe('inner')
    expect(b.entities).toContain('e_chuci')
  })

  it('画外音说话人不在主体里时，镜头主体退回其他主体', () => {
    const b = beat({
      title: 'd',
      kind: 'dialogue',
      speakerId: 'e_chuci',
      dialogue: '别回头。',
      entities: ['e_lin'],
      voiceMode: 'voiceover'
    })
    expect(resolveSubjectId(b, entityById)).toBe('e_lin')

    const inner = beat({
      title: 'd',
      kind: 'dialogue',
      speakerId: 'e_chuci',
      dialogue: '我不能再退了。',
      entities: ['e_chuci'],
      voiceMode: 'inner'
    })
    expect(resolveSubjectId(inner, entityById)).toBe('e_chuci')
  })
})

describe('按 H3 语法生成台词行', () => {
  it('内心话：说在画外，嘴唇不动', () => {
    const b = beat({
      title: 'd',
      kind: 'dialogue',
      speakerId: 'e_chuci',
      dialogue: '我不信这世上没有解药。',
      entities: ['e_chuci'],
      voiceMode: 'inner'
    })
    expect(lineOf(b)).toBe(
      '[Shot 1] At 00:00.000, <Subject 1> (S1) says in an off-screen voiceover: <d>[Chinese] 我不信这世上没有解药。</d> while 楚辞\'s lips remain completely closed.'
    )
  })

  it('画外音且说话人不在画面：镜头不给说话人，也不提嘴唇', () => {
    const b = beat({
      title: 'd',
      kind: 'dialogue',
      speakerId: 'e_chuci',
      dialogue: '别回头。',
      entities: ['e_lin', 'e_cave'],
      voiceMode: 'voiceover'
    })
    const line = lineOf(b)
    expect(line).toContain(OFF_SCREEN_VOICEOVER)
    expect(line).toContain('<Subject 1> (S1)')
    expect(line).toContain('Only 林晚 is in frame.')
    expect(line).not.toContain('楚辞 is in frame')
    expect(line).not.toContain('lips remain completely closed')
  })

  it('画外音但说话人写进了画面：补嘴唇不动', () => {
    const b = beat({
      title: 'd',
      kind: 'dialogue',
      speakerId: 'e_chuci',
      dialogue: '这是我最后一次信你。',
      entities: ['e_chuci'],
      voiceMode: 'voiceover'
    })
    expect(lineOf(b)).toContain("while 楚辞's lips remain completely closed.")
  })

  it('对白保持原样', () => {
    const b = beat({
      title: 'd',
      kind: 'dialogue',
      speakerId: 'e_chuci',
      dialogue: '我不信这世上没有解药。',
      entities: ['e_chuci']
    })
    expect(lineOf(b)).toBe(
      '[Shot 1] At 00:00.000, Only 楚辞 is in frame. <Subject 1> (S1) says: <d>[Chinese] 我不信这世上没有解药。</d>'
    )
  })

  it('有画面描述的对白行按官方 §5 写清画面，不再只写 Only X is in frame', () => {
    const b = beat({
      title: 'd',
      kind: 'dialogue',
      speakerId: 'e_chuci',
      dialogue: '我不信这世上没有解药。',
      entities: ['e_chuci', 'e_lin'],
      focusEntityId: 'e_chuci',
      visualDesc: '楚辞站在窗边，林晚站在柜台后。',
      direction: '近景，平视'
    })
    const line = lineOf(b)
    expect(line).toContain('楚辞站在窗边，林晚站在柜台后。 近景，平视.')
    expect(line).not.toContain('Only')
    expect(line).toContain('<Subject 1> (S1) says: <d>[Chinese] 我不信这世上没有解药。</d>')
  })

  it('没有画面描述时保持 Only X is in frame', () => {
    const b = beat({
      title: 'd',
      kind: 'dialogue',
      speakerId: 'e_chuci',
      dialogue: '我不信。',
      entities: ['e_chuci']
    })
    expect(lineOf(b)).toContain('Only 楚辞 is in frame.')
  })

  it('旁白（只有声音的主体）不走画外语式，也不写 says', () => {
    const b = beat({
      title: 'd',
      kind: 'dialogue',
      speakerId: 'e_narr',
      dialogue: '那一夜，雨没停。',
      entities: [],
      voiceMode: 'inner'
    })
    const line = lineOf(b)
    expect(line).not.toContain('says')
    expect(line).not.toContain('<d>')
    expect(line).not.toContain('lips remain completely closed')
  })
})

describe('校验接受画外音台词行', () => {
  const ctx = {
    settings: DEFAULT_SETTINGS,
    entityById,
    schema: [] as FieldSchema[],
    lang: 'zh' as const
  }

  function issuesFor(line: string) {
    return validateSegment(
      { beats: [], narrativeBeats: [], fields: { detailed_description: line }, seam: null },
      ctx
    )
  }

  it('画外音行格式合法，且不要求 Only 说话人', () => {
    const line =
      '[Shot 1] At 00:00.000, <Subject 1> (S1) says in an off-screen voiceover: <d>[Chinese] 别回头。</d>'
    const ids = issuesFor(line).map((i) => i.ruleId)
    expect(ids).not.toContain('dialogue:format')
    expect(ids).not.toContain('shot:no-only')
    expect(ids).not.toContain('shot:wrong-speaker')
  })

  it('画外音镜头里出现别人也不算说错人', () => {
    const line =
      '[Shot 1] At 00:00.000, Only 林晚 is in frame. <Subject 1> (S1) says in an off-screen voiceover: <d>[Chinese] 别回头。</d>'
    expect(issuesFor(line).map((i) => i.ruleId)).not.toContain('shot:wrong-speaker')
  })

  it('对白行缺 Only 仍然要报', () => {
    const line = '[Shot 1] At 00:00.000, <Subject 1> (S1) says: <d>[Chinese] 别回头。</d>'
    expect(issuesFor(line).map((i) => i.ruleId)).toContain('shot:no-only')
  })
})
