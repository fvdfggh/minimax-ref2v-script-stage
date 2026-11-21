import { describe, expect, it } from 'vitest'
import { buildVideoStageMessages } from './templateVideo'
import { emptyTemplate, type ShotTemplate } from '@/domain/shotTemplate'
import { defaultCast } from '@/domain/templateCast'

function white(): ShotTemplate {
  const tpl = emptyTemplate('white', 1)
  tpl.name = '测试一镜'
  tpl.stage.slots = [
    { id: 's1', role: 'lead', profileId: 'p1', x: 0, z: 0, faceDeg: 0, motion: 'wait', speak: false }
  ]
  return tpl
}

describe('视频转白模：消息结构', () => {
  it('把帧按时间顺序塞进 user 消息，并复用模板描述与词表', () => {
    const frames = ['data:image/jpeg;base64,a', 'data:image/jpeg;base64,b', 'data:image/jpeg;base64,c']
    const [system, user] = buildVideoStageMessages(white(), defaultCast(), {
      frames,
      duration: 4.2,
      times: [0.2, 2, 3.9]
    })
    expect(String(system.content)).toContain('补丁 JSON')
    expect(String(system.content)).toContain('不是逐帧动作捕捉')
    expect(Array.isArray(user.content)).toBe(true)
    const parts = user.content as Array<{ type: string; text?: string; image_url?: { url: string } }>
    const text = parts.filter((p) => p.type === 'text').map((p) => p.text ?? '').join('\n')
    expect(text).toContain('时长：4.2 秒')
    expect(text).toContain('按时间顺序抽了 3 帧')
    expect(text).toContain('id=p1')
    expect(text).toContain('left-front')
    expect(text).toContain('push（推拉 · 轨道推近）')
    expect(parts.filter((p) => p.type === 'image_url').map((p) => p.image_url?.url)).toEqual(frames)
    expect(text).toContain('第 2 帧（约 2.0s）')
  })

  it('时长不可读时让模型按画面估，不传 NaN', () => {
    const [system, user] = buildVideoStageMessages(white(), defaultCast(), {
      frames: ['data:image/jpeg;base64,a'],
      duration: Infinity
    })
    const text = (user.content as Array<{ type: string; text?: string }>)
      .filter((p) => p.type === 'text')
      .map((p) => p.text ?? '')
      .join('\n')
    expect(text).toContain('时长：未知')
    expect(text).not.toContain('NaN')
  })
})
