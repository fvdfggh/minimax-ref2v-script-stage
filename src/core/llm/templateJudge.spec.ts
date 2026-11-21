import { describe, expect, it } from 'vitest'
import { buildTemplateJudgeMessages, parseJudgeReply } from './templateJudge'
import { emptyTemplate, TRIAL_FAULTS, type ShotTemplate } from '@/domain/shotTemplate'

function promptTpl(): ShotTemplate {
  const tpl = emptyTemplate('prompt', 2)
  tpl.name = '双人对望'
  tpl.line = '固定机位，摄影机全程不移动'
  tpl.frame = '<Subject 1> 在左，<Subject 2> 在右，两人同框中景。'
  return tpl
}

function whiteTpl(): ShotTemplate {
  const tpl = emptyTemplate('white', 1)
  tpl.name = '单人缓推'
  return tpl
}

describe('AI 判片提示词', () => {
  it('提示词模板：把试次快照里的指令与画面一起交给模型', () => {
    const [system, user] = buildTemplateJudgeMessages(promptTpl(), ['data:image/jpeg;base64,AA'])
    expect(String(system.content)).toContain('pass')
    expect(String(system.content)).toContain('usable')
    expect(String(system.content)).toContain('fail')
    // 判片不许发明新故障点，只能在人工判定那张词表里选
    for (const f of TRIAL_FAULTS) expect(String(system.content)).toContain(f)
    expect(String(system.content)).toContain('AI 成片')

    const parts = user.content as Array<{ type: string; text?: string; image_url?: { url: string } }>
    expect(parts[0].text).toContain('固定机位')
    expect(parts[0].text).toContain('<Subject 1> 在左')
    expect(parts[0].text).toContain('双人')
    expect(parts.filter((p) => p.type === 'image_url')).toHaveLength(1)
  })

  it('白模模板：判的是站位与机位，不因灰模没人脸判挂', () => {
    const [system, user] = buildTemplateJudgeMessages(whiteTpl(), ['data:image/jpeg;base64,AA'])
    expect(String(system.content)).toContain('白模预演')
    expect(String(system.content)).toContain('不要因为没有人脸')
    const parts = user.content as Array<{ type: string; text?: string }>
    expect(parts[0].text).toContain('站位')
    expect(parts[0].text).toContain('摄影机')
  })

  it('多帧按顺序编号', () => {
    const [, user] = buildTemplateJudgeMessages(promptTpl(), ['a', 'b', 'c'])
    const parts = user.content as Array<{ type: string; text?: string }>
    expect(parts[0].text).toContain('3 帧')
    expect(parts.some((p) => p.text === '第 2 帧：')).toBe(true)
  })
})

describe('AI 判片解析', () => {
  it('接受对象与带围栏的字符串', () => {
    expect(parseJudgeReply({ verdict: 'pass', faults: [], reason: '一致' })).toEqual({
      verdict: 'pass',
      faults: [],
      reason: '一致'
    })
    const r = parseJudgeReply('```json\n{"verdict":"usable","faults":["幅度过火"],"reason":"推得猛"}\n```')
    expect(r.verdict).toBe('usable')
    expect(r.faults).toEqual(['幅度过火'])
  })

  it('故障点只留词表里的，去重并最多三条', () => {
    const r = parseJudgeReply({
      verdict: 'fail',
      faults: ['人崩', '人崩', '瞎编的', '手穿模', '方向错', '没动', '多人粘连']
    })
    expect(r.faults).toEqual(['人崩', '手穿模', '方向错'])
  })

  it('没给判档或不是对象就报错，不静默当 unknown', () => {
    expect(() => parseJudgeReply({ faults: [] })).toThrow(/pass/)
    expect(() => parseJudgeReply({ verdict: 'unknown', faults: [] })).toThrow()
    expect(() => parseJudgeReply('[]')).toThrow(/不是对象/)
  })
})
