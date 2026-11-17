import { describe, expect, it } from 'vitest'
import { buildTermMessages, cleanJsonReply, leftoverChinese, parseTermReply } from './templateEn'

describe('模板英文词条翻译', () => {
  it('只发词条，不发整篇；每条带 kind 说明用途', () => {
    const [system, user] = buildTermMessages([
      { key: 'p1.look', zh: '二十多岁的女性，鹅蛋脸', kind: 'look' },
      { key: 'tpl.line', zh: '镜头缓缓推近', kind: 'line' }
    ])
    const sys = String(system.content)
    for (const kind of ['name', 'look', 'wear', 'voice', 'line', 'frame']) expect(sys).toContain(kind)
    const payload = JSON.parse(String(user.content)) as Record<string, { zh: string; kind: string }>
    expect(Object.keys(payload)).toEqual(['p1.look', 'tpl.line'])
    expect(payload['p1.look']).toEqual({ zh: '二十多岁的女性，鹅蛋脸', kind: 'look' })
  })

  it('要求里没有「整篇六段式」这种提法：固定段落不该进模型', () => {
    const [system] = buildTermMessages([{ key: 'tpl.line', zh: '固定机位', kind: 'line' }])
    const sys = String(system.content)
    expect(sys).not.toContain('subject_definitions')
    expect(sys).toContain('JSON')
  })

  it('削掉围栏和前言，只留 JSON 本体', () => {
    expect(cleanJsonReply('```json\n{"a":"b"}\n```')).toBe('{"a":"b"}')
    expect(cleanJsonReply('Here is the translation:\n{"a":"b"}')).toBe('{"a":"b"}')
  })

  it('只认请求里出现过的键：多给的一律丢掉', () => {
    const out = parseTermReply('{"p1.look":"a woman","p1.name":"Su He","zh":"中文"}', ['p1.look'])
    expect(out).toEqual({ 'p1.look': 'a woman' })
  })

  it('没按 JSON 回要报错，不能当成译好了', () => {
    expect(() => parseTermReply('Locked-off camera.', ['tpl.line'])).toThrow(/JSON/)
    expect(() => parseTermReply('{"x":"y"}', ['tpl.line'])).toThrow(/没有返回任何可用译文/)
  })

  it('残留中文按片段列出来，台词不算', () => {
    const en = 'Locked-off camera. <Subject 1>（苏禾）stands center. <d>别动</d>'
    expect(leftoverChinese(en)).toEqual(['苏禾'])
    expect(leftoverChinese('All English here. <d>走！</d>')).toEqual([])
  })
})
