import { describe, expect, it } from 'vitest'
import { ADVICE_BEAT_BLOCK_KEYS, buildAdviceMessages, limitAdviceToFocus } from './advice'
import type { AdviceBeatBlock, AdviceInput, AdvicePrevisBrief, StageAdvice } from './advice'
import type { Beat, Entity, FieldSchema } from '@/domain/types'

const schema: FieldSchema[] = [
  {
    key: 'summary',
    label: '概述',
    order: 1,
    source: 'llm',
    editable: true,
    required: false,
    lang: 'any'
  }
]

const beat = {
  id: 'b1',
  projectId: 'p',
  order: 1,
  kind: 'action',
  title: '进门',
  direction: '中景',
  visualDesc: '林晚推门进来',
  entities: ['e1'],
  createdAt: 1,
  updatedAt: 1
} as unknown as Beat

const entity = {
  id: 'e1',
  projectId: 'p',
  name: '林晚',
  type: 'character',
  kind: 'speaking',
  voiceDesc: '清冷女声',
  createdAt: 1,
  updatedAt: 1
} as unknown as Entity

const previs: AdvicePrevisBrief = {
  shots: [
    {
      index: 1,
      title: '进门',
      cameraMove: 'static',
      cameraPosition: [0, 1.6, 4],
      cameraTarget: [0, 1, 0],
      fov: 40,
      actors: [
        {
          name: '林晚',
          position: [0, 0, 0],
          rotationY: 0,
          actions: [{ index: 1, action: 'walk', startSec: 0.6, durationSec: 1.4 }]
        }
      ]
    }
  ],
  moves: ['static', 'push', 'pull'],
  actions: ['walk', 'turn', 'nod']
}

function messages(input: Partial<AdviceInput> & Pick<AdviceInput, 'stage' | 'request'>) {
  return buildAdviceMessages({
    beats: [beat],
    entities: [entity],
    schema,
    ...input
  })
}

function systemOf(input: Parameters<typeof messages>[0]): string {
  return messages(input)[0].content
}

function userOf(input: Parameters<typeof messages>[0]): string {
  return messages(input)[1].content
}

describe('分阶段意见提示词', () => {
  it('主体登记只给实体补丁，不出现预演词表', () => {
    const system = systemOf({ stage: 'subjects', request: '补上没登记的', scope: 'entities' })
    expect(system).toContain('这个阶段只允许 entities 补丁')
    expect(system).toContain('只增删改实体')
    expect(system).not.toContain('previs[]')
  })

  it('同步阶段把中英两侧都摆出来，并要求每条写 lang', () => {
    const system = systemOf({ stage: 'sync', request: '按中文重译' })
    const user = userOf({
      stage: 'sync',
      request: '按中文重译',
      segments: [
        {
          index: 1,
          beats: [beat],
          fields: { summary: '中文概述' },
          fieldsEn: { summary: 'English summary' },
          stale: false
        }
      ]
    })
    expect(system).toContain('每条必须写 lang')
    expect(system).toContain('lang        写哪一侧')
    expect(user).toContain('summary: 中文「中文概述」 / 英文「English summary」')
  })

  it('预演阶段给镜头清单、运镜与动作词表', () => {
    const system = systemOf({ stage: 'previs', request: '推近一点', previs })
    const user = userOf({ stage: 'previs', request: '推近一点', previs })
    expect(system).toContain('这个阶段只允许 previs 补丁')
    expect(system).toContain('0° = 朝 +Z')
    expect(system).toContain('previs[]')
    expect(user).toContain('【白模预演镜头清单（共 1 个）】')
    expect(user).toContain('镜头 1「进门」 机位 (0.00, 1.60, 4.00)')
    expect(user).toContain('人物「林晚」 站位 (0.00, 0.00, 0.00)')
    expect(user).toContain('1. walk 从 0.60s 起')
    expect(user).toContain('【运镜词表】static / push / pull')
    expect(user).toContain('【动作词表】walk / turn / nod')
  })

  it('其它阶段即使传了预演清单也不渲染，避免串台', () => {
    const user = userOf({ stage: 'enrich', request: '补细节', previs })
    expect(user).not.toContain('白模预演镜头清单')
    expect(user).not.toContain('动作词表')
  })
})

describe('分块选中：范围提示词与补丁硬裁剪', () => {
  const beats2 = [beat, { ...beat, id: 'b2', order: 2, title: '出门' } as Beat]
  const focus = { beatIndexes: [2], beatBlocks: ['direction', 'visualDesc'] as AdviceBeatBlock[] }

  it('清单只给选中的片段打 ★，没选的仍全文给模型当上下文', () => {
    const user = userOf({ stage: 'enrich', request: '把镜头推近', beats: beats2, focus })
    expect(user).toContain('★ 本次选中')
    expect(user).toContain('进门')
    expect(user).toContain('出门')
    expect(user).toContain('只改标 ★ 的 1 个片段')
    expect(user).toContain('只允许改：direction / visualDesc')
  })

  it('system 里写死范围：不动未选片段、不增删片段、不越出字段白名单', () => {
    const system = systemOf({ stage: 'enrich', request: '把镜头推近', beats: beats2, focus })
    expect(system).toContain('本次范围限制')
    expect(system).toContain('严禁出现在任何补丁里')
    expect(system).toContain('不要新增 / 删除片段')
    expect(system).toContain('本次字段限制')
    expect(system).toContain('direction / visualDesc')
  })

  it('没传 focus 时提示词和补丁都保持原口径（其它阶段不受影响）', () => {
    const system = systemOf({ stage: 'enrich', request: '把镜头推近' })
    expect(system).not.toContain('本次范围限制')
    const raw: StageAdvice = { beats: [{ op: 'update', index: 1, title: '进门（改）' }] }
    expect(limitAdviceToFocus(raw)).toBe(raw)
    expect(limitAdviceToFocus(raw, {})).toBe(raw)
    expect(limitAdviceToFocus(raw, { beatIndexes: [], beatBlocks: [] })).toBe(raw)
  })

  it('越界片段、insert / delete 一律丢，避免编号漂移后补丁指错对象', () => {
    const raw: StageAdvice = {
      beats: [
        { op: 'update', index: 2, direction: '近景', visualDesc: '推门' },
        { op: 'update', index: 1, direction: '远景' },
        { op: 'insert', afterIndex: 2, title: '新增一拍' },
        { op: 'delete', index: 2 }
      ]
    }
    expect(limitAdviceToFocus(raw, focus).beats).toEqual([
      { op: 'update', index: 2, direction: '近景', visualDesc: '推门' }
    ])
  })

  it('没勾的字段块被裁掉；一条补丁被裁空就整条丢', () => {
    const raw: StageAdvice = {
      beats: [
        { op: 'update', index: 2, direction: '近景', title: '顺手改标题', reason: '说明' },
        { op: 'update', index: 2, title: '只改了标题' }
      ]
    }
    expect(limitAdviceToFocus(raw, focus).beats).toEqual([
      { op: 'update', index: 2, direction: '近景', reason: '说明' }
    ])
  })

  it('选了块就等于没授权改别处：主体 / 分段 / 段字段 / 预演补丁全清', () => {
    const raw: StageAdvice = {
      summary: '打算改一批',
      notes: '还有人工项',
      beats: [{ op: 'update', index: 2, direction: '近景' }],
      entities: [{ op: 'update', name: '林晚', voiceDesc: '换音色' }],
      groups: [{ op: 'split', atBeatIndex: 2 }],
      fields: [{ segment: 1, key: 'summary', value: '重写' }],
      previs: [{ op: 'camera', shot: 1, fov: 40 }]
    }
    const out = limitAdviceToFocus(raw, focus)
    expect(out.summary).toBe('打算改一批')
    expect(out.notes).toBe('还有人工项')
    expect(out.beats).toEqual([{ op: 'update', index: 2, direction: '近景' }])
    expect(out.entities).toEqual([])
    expect(out.groups).toEqual([])
    expect(out.fields).toEqual([])
    expect(out.previs).toEqual([])
  })

  it('字段块词表和白名单是同一份，全选时不产生范围限制', () => {
    expect(ADVICE_BEAT_BLOCK_KEYS).toContain('direction')
    expect(ADVICE_BEAT_BLOCK_KEYS).toContain('scene')
    expect(ADVICE_BEAT_BLOCK_KEYS.length).toBe(9)
    const raw: StageAdvice = { beats: [{ op: 'update', index: 1, title: '进门（改）' }] }
    const out = limitAdviceToFocus(raw, { beatIndexes: [1], beatBlocks: ADVICE_BEAT_BLOCK_KEYS })
    expect(out.beats).toEqual(raw.beats)
  })
})
