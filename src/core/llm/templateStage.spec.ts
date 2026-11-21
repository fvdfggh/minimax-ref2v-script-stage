import { describe, expect, it } from 'vitest'
import { applyTemplateStagePatch, buildTemplateStageMessages, parseStageReply } from './templateStage'
import { emptyTemplate, type ShotTemplate } from '@/domain/shotTemplate'
import { defaultCast } from '@/domain/templateCast'

function white(): ShotTemplate {
  const tpl = emptyTemplate('white', 1)
  tpl.name = '测试一镜'
  tpl.stage.slots = [
    {
      id: 's1',
      role: 'lead',
      profileId: 'p1',
      x: 0,
      z: 0,
      faceDeg: 0,
      motion: 'wait',
      speak: false
    }
  ]
  return tpl
}

describe('白模搭景补丁', () => {
  it('清单里给出序号、成员 id 与三张词表；不收自由坐标', () => {
    const [system, user] = buildTemplateStageMessages(white(), defaultCast(), '退到后景')
    const sys = String(system.content)
    expect(sys).toContain('position')
    expect(sys).toContain('faceDeg')
    expect(sys).toContain('不要编造坐标')
    const body = String(user.content)
    expect(body).toContain('1. ')
    expect(body).toContain('id=p1')
    expect(body).toContain('left-front')
    expect(body).toContain('push（推拉 · 轨道推近）')
  })

  it('能解析带围栏的回复', () => {
    const patch = parseStageReply('```json\n{"slots":[{"index":1,"position":"back"}]}\n```')
    expect(patch.slots?.[0].position).toBe('back')
  })

  it('按补丁改站位 / 朝向 / 动作 / 机位 / 时长，并回一条变化清单', () => {
    const tpl = white()
    const out = applyTemplateStagePatch(
      tpl,
      {
        slots: [{ index: 1, position: 'left', faceDeg: 30, motion: 'walk' }],
        camera: { move: 'push', fov: 35 },
        durationSec: 6
      },
      defaultCast()
    )
    expect(tpl.stage.slots[0]).toMatchObject({ x: -1.1, z: 0, faceDeg: 30, motion: 'walk' })
    expect(tpl.camera).toMatchObject({ move: 'push', fov: 35 })
    expect(tpl.stage.durationSec).toBe(6)
    expect(out.warnings).toEqual([])
    expect(out.changes.length).toBeGreaterThanOrEqual(4)
  })

  it('加人时人数档跟着槽位数走；画面描述还是默认句时一起换', () => {
    const tpl = white()
    tpl.frame = ''
    const out = applyTemplateStagePatch(tpl, { add: [{ profileId: 'p2', position: 'right' }] }, defaultCast())
    expect(tpl.stage.slots).toHaveLength(2)
    expect(tpl.cast).toBe(2)
    expect(tpl.frame).toContain('<Subject 2>')
    expect(out.changes.join('')).toContain('加一位主体')
  })

  it('删光会留最后一位；不认识的主体序号、词表外的 id 都回报而不是硬写', () => {
    const tpl = white()
    const out = applyTemplateStagePatch(
      tpl,
      {
        remove: [1],
        slots: [
          { index: 9, position: 'center' },
          { index: 1, position: 'moon', motion: 'dance' },
          { index: 1, profileId: 'nobody' }
        ],
        camera: { move: 'warp' },
        durationSec: 99
      },
      defaultCast()
    )
    expect(tpl.stage.slots).toHaveLength(1)
    expect(tpl.camera.move).toBe('static')
    expect(tpl.stage.durationSec).toBe(10)
    expect(out.warnings.join('\n')).toContain('没有第 9 个主体')
    expect(out.warnings.join('\n')).toContain('不能把主体删光')
    expect(out.warnings.join('\n')).toContain('moon')
    expect(out.warnings.join('\n')).toContain('dance')
    expect(out.warnings.join('\n')).toContain('nobody')
    expect(out.warnings.join('\n')).toContain('warp')
  })

  it('提示词模板不改站位：它的站位是测试条件', () => {
    const tpl = emptyTemplate('prompt', 1)
    const out = applyTemplateStagePatch(tpl, { durationSec: 5 }, defaultCast())
    expect(tpl.stage.durationSec).toBe(4)
    expect(out.warnings[0]).toContain('只有白模模板')
  })
})
