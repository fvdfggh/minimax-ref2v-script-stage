import { describe, expect, it } from 'vitest'
import {
  VOICE_STYLE_MAX,
  composeSpeechText,
  normalizeSpeechStyle,
  speechStyleSummary,
  speechStyleTags
} from './voiceStyle'

/**
 * s2-pro 的情绪只在文本里：标签写错了不会被报错，只会被当成标点念出来。
 * 所以这一层的每条规则都得有测试兜着 —— 它决定"配出来到底有没有情绪"。
 */
describe('normalizeSpeechStyle', () => {
  it('S1 的圆括号语法必须改成方括号（S2 不解释圆括号）', () => {
    expect(normalizeSpeechStyle('(angry) (shouting)')).toBe('[angry] [shouting]')
    expect(normalizeSpeechStyle('（愤怒）（低声）')).toBe('[愤怒] [低声]')
  })

  it('裸词 / 逗号分隔也收束成标签', () => {
    expect(normalizeSpeechStyle('angry, slow')).toBe('[angry] [slow]')
    expect(normalizeSpeechStyle('压着火')).toBe('[压着火]')
  })

  it('去掉模型爱加的前缀、引号、代码块', () => {
    expect(normalizeSpeechStyle('说话提示词：[angry] [slow]')).toBe('[angry] [slow]')
    expect(normalizeSpeechStyle('Speaking style: [sad]')).toBe('[sad]')
    expect(normalizeSpeechStyle('```\n[angry]\n```')).toBe('[angry]')
    expect(normalizeSpeechStyle('"[whisper]"')).toBe('[whisper]')
  })

  it('多行合成一行（标签之间只留一个空格）', () => {
    expect(normalizeSpeechStyle('[angry]\n[slow]\n\n[low voice]')).toBe(
      '[angry] [slow] [low voice]'
    )
  })

  it('重复标签只留一个：写两次不会让它念两遍', () => {
    expect(normalizeSpeechStyle('[angry] [Angry] [slow]')).toBe('[angry] [slow]')
  })

  it('括号外的自由描述也包成标签，顺序不变', () => {
    expect(normalizeSpeechStyle('[angry] 咬着牙说完 [slow]')).toBe(
      '[angry] [咬着牙说完] [slow]'
    )
  })

  it('空 / 纯空白返回空串（调用方据此退回默认语气）', () => {
    expect(normalizeSpeechStyle('')).toBe('')
    expect(normalizeSpeechStyle('   \n ')).toBe('')
    expect(normalizeSpeechStyle(null)).toBe('')
    expect(normalizeSpeechStyle(undefined)).toBe('')
  })

  it('超长时按完整标签截断，不留半截括号', () => {
    const long = Array.from({ length: 40 }, (_, i) => `[tag${i}]`).join(' ')
    const out = normalizeSpeechStyle(long)
    expect(out.length).toBeLessThanOrEqual(VOICE_STYLE_MAX)
    expect(out.endsWith(']')).toBe(true)
    expect(out.startsWith('[tag0]')).toBe(true)
  })
})

describe('composeSpeechText', () => {
  it('没有提示词时原样返回台词（不带任何多余空格）', () => {
    expect(composeSpeechText('  我不信。 ', '')).toBe('我不信。')
    expect(composeSpeechText('我不信。', '   ')).toBe('我不信。')
  })

  it('提示词在台词前面，空一格', () => {
    expect(composeSpeechText('我不信。', '[angry] [slow]')).toBe('[angry] [slow] 我不信。')
  })

  it('台词里的方括号原样保留（句中的停顿是用户自己写的）', () => {
    expect(composeSpeechText('我不信[pause]你再说一遍', '[sad]')).toBe(
      '[sad] 我不信[pause]你再说一遍'
    )
  })

  it('没有台词就返回空串：合成器不该收到只有标签的文本', () => {
    expect(composeSpeechText('   ', '[angry]')).toBe('')
  })
})

describe('speechStyleTags / speechStyleSummary', () => {
  it('只取标签内的内容', () => {
    expect(speechStyleTags('[angry] [low voice]')).toEqual(['angry', 'low voice'])
    expect(speechStyleTags('')).toEqual([])
  })

  it('摘要用 · 连接，空则空串', () => {
    expect(speechStyleSummary('[angry] [slow]')).toBe('angry · slow')
    expect(speechStyleSummary(undefined)).toBe('')
  })
})
