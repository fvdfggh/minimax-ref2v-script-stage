import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from './types'
import type { Beat, Entity, ProjectSettings } from './types'
import { newBeat } from './beats'
import { deriveSubjectDefinitions } from './derive'
import { isScenePerfNA, scenePerfText } from './perf'

/* ------------------------------ 夹具 ------------------------------ */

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

function beat(patch: Partial<Beat> & { title: string; kind: Beat['kind'] }): Beat {
  return newBeat('p', { sceneId: 'e_cave', ...patch })
}

/* ------------------------------ 用例 ------------------------------ */

describe('场景总述：NA 与拼装', () => {
  it('NA / 空 / 中文的「无变化」都算没有场景要求', () => {
    for (const v of ['', '  ', 'NA', 'n/a', 'N.A.', '无', '无变化', '不变']) {
      expect(isScenePerfNA(v)).toBe(true)
    }
    expect(isScenePerfNA('阴雨夜')).toBe(false)
  })

  it('中文侧拼成「全片场景：…」，NA 不拼', () => {
    expect(scenePerfText({ scenePerf: '全片阴雨，湿冷' }, 'zh')).toBe('全片场景：全片阴雨，湿冷')
    expect(scenePerfText({ scenePerf: 'NA' }, 'zh')).toBe('')
    expect(scenePerfText(null, 'zh')).toBe('')
  })

  it('英文侧优先英文，缺了回退中文', () => {
    expect(scenePerfText({ scenePerf: '阴雨', scenePerfEn: 'constant drizzle' }, 'en')).toBe(
      'global scene: constant drizzle'
    )
    expect(scenePerfText({ scenePerf: '阴雨' }, 'en')).toBe('global scene: 阴雨')
    expect(scenePerfText({ scenePerf: '阴雨', scenePerfEn: 'NA' }, 'en')).toBe('')
  })
})

describe('场景总述并进 subject_definitions', () => {
  it('只挂在场景主体那一行，NA 时不出现', () => {
    const role = ent({ id: 'e_a', name: '楚辞', subjectN: 1, pictureN: 1, textDesc: 'dark robe' })
    const map = new Map<string, Entity>([
      ['e_a', role],
      ['e_cave', ent({ id: 'e_cave', name: '九幽毒渊', type: 'scene', subjectN: 2, pictureN: 5 })]
    ])
    const beats = [beat({ title: '空镜', kind: 'establishing', entities: ['e_a'] })]

    const withScene = deriveSubjectDefinitions(beats, {
      settings: { ...DEFAULT_SETTINGS, scenePerf: '全片阴雨' } as ProjectSettings,
      entityById: map
    })
    const characterLine = withScene.split('\n').find((l) => l.includes('<Subject 1>'))!
    const sceneLine = withScene.split('\n').find((l) => l.includes('<Subject 2>'))!
    expect(characterLine).not.toContain('全片场景')
    expect(sceneLine).toContain('全片场景：全片阴雨')

    const noScene = deriveSubjectDefinitions(beats, {
      settings: { ...DEFAULT_SETTINGS, scenePerf: 'NA' } as ProjectSettings,
      entityById: map
    })
    expect(noScene).not.toContain('全片场景')
  })

  it('英文终稿：场景总述走英文词条且不夹中文', () => {
    const role = ent({
      id: 'e_a',
      name: '楚辞',
      nameEn: 'Chuci',
      subjectN: 1,
      pictureN: 1,
      textDesc: 'dark robe',
      textDescEn: 'dark robe'
    })
    const scene = ent({
      id: 'e_cave',
      name: '九幽毒渊',
      type: 'scene',
      nameEn: 'Abyss',
      subjectN: 2,
      pictureN: 5,
      textDesc: 'cave',
      textDescEn: 'a poisonous cavern'
    })
    const map = new Map<string, Entity>([
      ['e_a', role],
      ['e_cave', scene]
    ])
    const beats = [beat({ title: '空镜', kind: 'establishing', entities: ['e_a'] })]
    const text = deriveSubjectDefinitions(beats, {
      settings: {
        ...DEFAULT_SETTINGS,
        workLanguage: 'en',
        scenePerf: '阴雨',
        scenePerfEn: 'constant drizzle'
      } as ProjectSettings,
      entityById: map
    })
    expect(text).toContain('global scene: constant drizzle')
    expect(text).not.toMatch(/[\u4e00-\u9fff]/)
  })
})
