import { describe, expect, it } from 'vitest'
import { buildBlockingMessages } from './blocking'

const messages = buildBlockingMessages({
  beats: [
    {
      index: 1,
      title: '陈默进店',
      kind: 'action',
      scene: '便利店',
      cast: ['陈默'],
      focus: '陈默',
      direction: '中景 · 固定',
      visualDesc: '陈默走到柜台前'
    },
    {
      index: 2,
      title: '陈默开口',
      kind: 'dialogue',
      scene: '便利店',
      cast: ['陈默', '老周'],
      focus: '陈默',
      dialogue: '来一包烟'
    }
  ]
})

describe('buildBlockingMessages', () => {
  it('系统提示把站位和机位分开，并给出严格 JSON 口径', () => {
    const sys = String(messages[0].content)
    expect(sys).toContain('不算站位变化')
    expect(sys).toContain('换景别')
    expect(sys).toContain('第一组必须从第 1 拍开始')
    expect(sys).toContain('{"groups":[{"start":1,"label":"..."}]}')
  })

  it('逐拍带上场景 / 在场 / 聚焦 / 台词，序号与 index 一致', () => {
    const user = String(messages[1].content)
    expect(user).toContain('共 2 拍')
    expect(user).toContain('1. 「陈默进店」')
    expect(user).toContain('2. 「陈默开口」')
    expect(user).toContain('场景：便利店')
    expect(user).toContain('在场：陈默、老周')
    expect(user).toContain('聚焦：陈默')
    expect(user).toContain('台词：来一包烟')
  })
})
