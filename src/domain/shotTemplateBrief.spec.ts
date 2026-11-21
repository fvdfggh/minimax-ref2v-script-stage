import { describe, expect, it } from 'vitest'
import { composeBrief, emptyTemplate, type ShotTemplate } from './shotTemplate'
import { composePromptEn } from './shotTemplateEn'
import { defaultCast } from './templateCast'

/** 双人 + 背景人群，摇臂升起：最容易被写成「点名 + 具体参数」的一档 */
function crowdShot(): ShotTemplate {
  const tpl = emptyTemplate('white', 'many')
  tpl.name = '测试 · 人群摇臂'
  tpl.camera = { move: 'jib-up', fov: 40 }
  tpl.stage.ratio = '16:9'
  tpl.stage.durationSec = 4
  tpl.stage.group = { n: 12, spread: 1.8 }
  tpl.stage.slots = [
    {
      id: 's1',
      role: 'lead',
      profileId: 'p1',
      x: 0,
      z: 0.6,
      faceDeg: 0,
      motion: 'stand',
      speak: false
    },
    {
      id: 's2',
      role: 'support',
      profileId: 'p2',
      x: 1.2,
      z: 0,
      faceDeg: -90,
      motion: 'wait',
      speak: false
    }
  ]
  return tpl
}

function detailsOf(text: string): string {
  const hit = text.match(/detailed_description:\s*([\s\S]*?)\noverall_soundscape:/)
  return (hit ? hit[1] : '').trim()
}

describe('白模正文：通用的那一份', () => {
  it('不点名、不写人数 / 时长 / 画幅 / 视角', () => {
    const brief = composeBrief(crowdShot(), defaultCast())
    expect(brief).not.toContain('苏禾')
    expect(brief).not.toContain('周阿婆')
    expect(brief).not.toContain('12 人')
    expect(brief).not.toContain('4.0')
    expect(brief).not.toContain('16:9')
    expect(brief).not.toContain('40')
    expect(brief).not.toContain('垂直视角')
  })

  it('站位 / 朝向 / 动作 / 运镜 / 连续性都还在', () => {
    const brief = composeBrief(crowdShot(), defaultCast())
    expect(brief).toContain('<Subject 1> 站在画面中央前景，朝向镜头')
    expect(brief).toContain('<Subject 2> 站在画面右侧中景，朝向画面左侧')
    expect(brief).toContain('背景人群在<Subject 1>身后横向散布')
    expect(brief).toContain('摇臂升起')
    expect(brief).toContain('一镜到底，中途不切镜、不重置机位')
    expect(brief).toContain('面朝方向与站位在整镜内保持连续')
  })

  it('时长 / 画幅 / 视角 / 时长档怎么改，正文一个字不变', () => {
    const a = crowdShot()
    const b = crowdShot()
    b.stage.durationSec = 9
    b.stage.ratio = '9:16'
    b.camera.fov = 22
    expect(composeBrief(b, defaultCast())).toBe(composeBrief(a, defaultCast()))
  })

  it('英文终稿的 detailed_description 与中文正文同一套写法', () => {
    const text = composePromptEn(crowdShot(), defaultCast()).text
    const details = detailsOf(text)
    expect(details).not.toContain('苏禾')
    expect(details).not.toContain('Zhou')
    expect(details).not.toContain('12')
    expect(details).not.toContain('4.0')
    expect(details).not.toContain('16:9')
    expect(details).not.toContain('40')
    expect(details).toContain('<Subject 1> stands centre of frame, foreground')
    expect(details).toContain('one continuous take, no cut and no camera reset')
    expect(details).toContain('nobody teleports or passes through another person')
  })
})
