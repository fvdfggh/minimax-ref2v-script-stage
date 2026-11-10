import { describe, expect, it } from 'vitest'
import {
  buildPrevisLookMessages,
  generatePrevisLook,
  hasLookDescription,
  parsePrevisLook,
  type LookJsonCall
} from './lookModel'

describe('hasLookDescription', () => {
  it('长相 / 服装 / 备注都空时没有依据', () => {
    expect(hasLookDescription({ name: '陈默', type: 'character' })).toBe(false)
    expect(hasLookDescription({ name: '陈默', type: 'character', textDesc: '  ' })).toBe(false)
    expect(hasLookDescription({ name: '陈默', type: 'character', costumeDesc: '湿透的外套' })).toBe(true)
  })
})

describe('parsePrevisLook', () => {
  it('角色：身高与体宽夹到可用区间，未知体型退回成人', () => {
    expect(parsePrevisLook({ body: 'child', heightM: 9, girth: 0.2 }, 'character')).toEqual({
      body: 'child',
      heightM: 2.6,
      girth: 0.6
    })
    expect(parsePrevisLook({ body: 'giant', heightM: 'tall' }, 'character')).toEqual({
      body: 'adult',
      heightM: null,
      girth: null
    })
  })

  it('角色：四足 / 小型动物按体型走', () => {
    expect(parsePrevisLook({ body: 'quadruped' }, 'character').body).toBe('quadruped')
    expect(parsePrevisLook({ body: 'small' }, 'character').body).toBe('small')
  })

  it('场景：判断室内，并把空间夹进预演可用范围', () => {
    expect(
      parsePrevisLook({ envKind: 'indoor', room: { width: 99, depth: 2, wallH: 1 } }, 'scene')
    ).toEqual({ envKind: 'indoor', room: { width: 30, depth: 3, wallH: 1 }, model: null })
  })

  it('场景：判断不了给 auto，没尺寸给 null', () => {
    expect(parsePrevisLook({ envKind: 'space' }, 'scene')).toEqual({
      envKind: 'auto',
      room: null,
      model: null
    })
  })

  it('场景：模型给的体块收进 previs.model，缺块就清空', () => {
    const look = parsePrevisLook(
      {
        envKind: 'indoor',
        summary: '  便利店门面  ',
        parts: [
          {
            kind: 'wall',
            name: '地面',
            position: { x: 0, y: -0.04, z: 0 },
            size: { w: 8, h: 0.08, d: 6 }
          },
          {
            kind: 'box',
            name: '收银台',
            position: { x: 1, y: 0.5, z: -1 },
            size: { w: 2, h: 1, d: 0.8 },
            rotationY: 15,
            color: '#4A4F57'
          }
        ]
      },
      'scene'
    )
    expect(look.model?.summary).toBe('便利店门面')
    expect(look.model?.parts).toHaveLength(2)
    expect(look.model?.parts[1]).toEqual({
      kind: 'box',
      name: '收银台',
      position: { x: 1, y: 0.5, z: -1 },
      size: { w: 2, h: 1, d: 0.8 },
      rotationY: 15,
      color: '#4a4f57'
    })
    expect(parsePrevisLook({ envKind: 'indoor', parts: [] }, 'scene').model).toBeNull()
  })

  it('道具：只保留模型给出的维度，并夹到 0.05~6 米', () => {
    expect(parsePrevisLook({ size: { w: 0.01, h: 1.2 } }, 'prop')).toEqual({
      size: { w: 0.05, h: 1.2 }
    })
    expect(parsePrevisLook({}, 'prop')).toEqual({ size: null })
  })

  it('兼容包了一层 previs 的输出', () => {
    expect(parsePrevisLook({ previs: { body: 'tall', heightM: 1.9 } }, 'character').body).toBe('tall')
  })
})

describe('buildPrevisLookMessages', () => {
  it('把设定和备注一起交给模型', () => {
    const [system, user] = buildPrevisLookMessages({
      name: '林晚',
      type: 'character',
      textDesc: '短发，眼窝深',
      costumeDesc: '深色围裙',
      note: '夜班店员'
    })
    expect(system.role).toBe('system')
    expect(system.content).toContain('只输出一个 JSON 对象')
    expect(user.content).toContain('林晚')
    expect(user.content).toContain('短发，眼窝深')
    expect(user.content).toContain('深色围裙')
    expect(user.content).toContain('夜班店员')
  })

  it('场景的提示词要体块，不只是尺寸', () => {
    const [system] = buildPrevisLookMessages({ name: '便利店', type: 'scene', textDesc: '窄门面' })
    expect(system.content).toContain('"parts"')
    expect(system.content).toContain('简易建模')
  })
})

describe('generatePrevisLook', () => {
  it('场景留够 token 并挂建模任务名，角色仍是量体', async () => {
    const calls: Array<{ label?: string; max_tokens?: number }> = []
    const call: LookJsonCall = async (_messages, options) => {
      calls.push(options)
      return {}
    }
    await generatePrevisLook({ name: '便利店', type: 'scene', textDesc: '窄门面' }, call, 'deepseek-chat')
    await generatePrevisLook({ name: '林晚', type: 'character', textDesc: '短发' }, call)
    expect(calls[0]).toMatchObject({ max_tokens: 1600, label: '白模建模 · deepseek-chat' })
    expect(calls[1]).toMatchObject({ max_tokens: 500, label: '白模量体' })
  })
})
