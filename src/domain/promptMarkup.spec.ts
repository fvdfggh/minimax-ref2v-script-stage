import { describe, expect, it } from 'vitest'
import { hasPromptMarkup, parsePromptLine, parsePromptLines } from './promptMarkup'

describe('交付字段锚点拆行', () => {
  it('台词行：说话人编号、台词本体、前面的镜头时间码各自分出来', () => {
    const ln = parsePromptLine(
      '[Shot 2] At 00:01.500, Only 楚辞 is in frame. <Subject 1> (S1) says: <d>[Chinese] 我不信这世上没有解药。</d>'
    )
    expect(ln.kind).toBe('dialogue')
    if (ln.kind !== 'dialogue') return
    expect(ln.subjectN).toBe(1)
    expect(ln.dialogue).toBe('我不信这世上没有解药。')
    expect(ln.tail).toBe('')
    expect(ln.lead).toHaveLength(1)
    expect(ln.lead[0]).toEqual({
      type: 'text',
      text: '[Shot 2] At 00:01.500, Only 楚辞 is in frame. '
    })
  })

  it('画外音行：says in an off-screen voiceover 也拆成台词行', () => {
    const ln = parsePromptLine(
      '[Shot 1] At 00:00.000, <Subject 1> (S1) says in an off-screen voiceover: <d>[Chinese] 别回头。</d> while 楚辞\'s lips remain completely closed.'
    )
    expect(ln.kind).toBe('dialogue')
    if (ln.kind !== 'dialogue') return
    expect(ln.subjectN).toBe(1)
    expect(ln.dialogue).toBe('别回头。')
    expect(ln.tail).toBe("while 楚辞's lips remain completely closed.")
  })

  it('台词里的尖括号不会把台词截断', () => {
    const ln = parsePromptLine('<Subject 3> says: <d>[Chinese] 再等 <3> 秒。</d>')
    expect(ln.kind).toBe('dialogue')
    if (ln.kind !== 'dialogue') return
    expect(ln.dialogue).toBe('再等 <3> 秒。')
  })

  it('没有 <d> 的旁白行不算台词行', () => {
    const ln = parsePromptLine(
      '[Shot 1] At 00:00.000, A narrator voiceover sets the scene.'
    )
    expect(ln.kind).toBe('plain')
  })

  it('主体定义行：<Subject N> / <Picture N> 拆成锚点，中间文字原样保留', () => {
    const ln = parsePromptLine('<Subject 1> is 楚辞 in <Picture 1>, 深灰工装外套. (S1)')
    expect(ln.kind).toBe('markup')
    if (ln.kind !== 'markup') return
    expect(ln.tokens).toEqual([
      { type: 'subject', n: 1 },
      { type: 'text', text: ' is 楚辞 in ' },
      { type: 'picture', n: 1 },
      { type: 'text', text: ', 深灰工装外套. (S1)' }
    ])
  })

  it('多张 Picture 都在同一行时逐个拆', () => {
    const ln = parsePromptLine('Reference: <Picture 2>, <Picture 10>')
    expect(ln.kind).toBe('markup')
    if (ln.kind !== 'markup') return
    expect(ln.tokens.map((t) => (t.type === 'text' ? t.text : `${t.type}${t.n}`))).toEqual([
      'Reference: ',
      'picture2',
      ', ',
      'picture10'
    ])
  })

  it('普通段落保持 plain，不碰原文', () => {
    const ln = parsePromptLine('整个段落安静下来，只剩风声。')
    expect(ln).toEqual({ kind: 'plain', text: '整个段落安静下来，只剩风声。' })
  })

  it('换行（含 CRLF）按行拆开，空行保留', () => {
    const lines = parsePromptLines('a\r\n\r\nb')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toEqual({ kind: 'plain', text: 'a' })
    expect(lines[1]).toEqual({ kind: 'plain', text: '' })
    expect(lines[2]).toEqual({ kind: 'plain', text: 'b' })
  })

  it('hasPromptMarkup 只认 <Picture N> 与 says: <d>', () => {
    expect(hasPromptMarkup('summary 里没有锚点')).toBe(false)
    expect(hasPromptMarkup('<Subject 1> is 楚辞, no picture.')).toBe(false)
    expect(hasPromptMarkup('<Subject 1> is 楚辞 in <Picture 1>, 深灰工装。')).toBe(true)
    expect(hasPromptMarkup('<Subject 1> (S1) says: <d>[Chinese] 好。</d>')).toBe(true)
    expect(
      hasPromptMarkup('<Subject 1> (S1) says in an off-screen voiceover: <d>[Chinese] 好。</d>')
    ).toBe(true)
  })
})
