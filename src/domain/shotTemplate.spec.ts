/**
 * 人数档与默认画面：一个数只在一处。
 *
 * 「多人」档出现过 6 与 8 两个数（结构里的 group、文案里的"背景约 N 人"、
 * 译英文时的默认值各写各的），换档后提示词里的人数就是假的。这里把 6
 * 钉成唯一默认值，并验证换档只在「文案还是默认」时才覆盖。
 */
import { describe, expect, it } from 'vitest'
import {
  MANY_DEFAULT_N,
  defaultFrame,
  defaultSlots,
  emptyTemplate,
  recastTemplate
} from './shotTemplate'

describe('人数档与默认画面', () => {
  it('多人档的默认画面跟着人数走，缺省是 MANY_DEFAULT_N', () => {
    expect(defaultFrame('many')).toContain(`约 ${MANY_DEFAULT_N} 人`)
    expect(defaultFrame('many', 8)).toContain('约 8 人')
  })

  it('换到四人/单人：默认文案跟着换，站位重建', () => {
    const tpl = emptyTemplate('prompt', 'many')
    expect(tpl.frame).toBe(defaultFrame('many', MANY_DEFAULT_N))

    recastTemplate(tpl, 1)
    expect(tpl.frame).toBe(defaultFrame(1))
    expect(tpl.stage.group).toBeUndefined()
    expect(tpl.stage.slots.length).toBe(1)

    recastTemplate(tpl, 'many')
    expect(tpl.frame).toBe(defaultFrame('many', MANY_DEFAULT_N))
    expect(tpl.stage.group?.n).toBe(MANY_DEFAULT_N)
    expect(defaultSlots('many').length).toBe(2)
  })

  it('手改过的画面描述不被换档冲掉', () => {
    const tpl = emptyTemplate('prompt', 2)
    tpl.frame = '我自己的构图'
    recastTemplate(tpl, 'many')
    expect(tpl.frame).toBe('我自己的构图')
    expect(tpl.stage.group?.n).toBe(MANY_DEFAULT_N)
  })
})
