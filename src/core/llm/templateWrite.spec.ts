import { describe, expect, it } from 'vitest'
import { buildTemplateWriteMessages, cleanTemplateText } from './templateWrite'
import { defaultFrame } from '@/domain/shotTemplate'

function text(msgs: Array<{ content: string }>): string {
  return msgs.map((m) => m.content).join('\n')
}

describe('提示词模板 AI 写字段', () => {
  it('镜头线写机位：系统提示里只准写摄影机，并点名不许写什么', () => {
    const t = text(
      buildTemplateWriteMessages({ field: 'line', lane: 'camera', cast: 1, name: '缓推半身' })
    )
    expect(t).toContain('镜头指令')
    expect(t).toContain('固定机位')
    expect(t).toContain('不写人物动作、台词、场景、光线')
    expect(t).toContain('缓推半身')
    expect(t).toContain('单人')
  })

  it('动作线写人：用「主体」指代，不写机位', () => {
    const t = text(buildTemplateWriteMessages({ field: 'line', lane: 'action', cast: 2 }))
    expect(t).toContain('动作指令')
    expect(t).toContain('「主体」')
    expect(t).toContain('不写机位')
  })

  it('模板必须能跨项目复用：提示词里明确禁止写人名与地点', () => {
    const t = text(buildTemplateWriteMessages({ field: 'line', lane: 'camera', cast: 1 }))
    expect(t).toContain('不写具体人名')
    expect(t).toContain('<Subject N>')
  })

  it('写画面描述时带上已有指令与这一档的默认画面，方便对齐构图', () => {
    const [system, user] = buildTemplateWriteMessages({
      field: 'frame',
      lane: 'camera',
      cast: 'many',
      groupN: 9,
      line: '缓慢横移',
      current: '两人并排'
    })
    expect(String(system.content)).toContain('画面描述')
    expect(String(user.content)).toContain('【已有指令】缓慢横移')
    expect(String(user.content)).toContain(defaultFrame('many', 9))
    expect(String(user.content)).toContain('【当前写法】两人并排')
    expect(String(user.content)).toContain('多人')
  })

  it('写指令时不带画面描述的那一段上下文', () => {
    const [, user] = buildTemplateWriteMessages({ field: 'line', lane: 'camera', cast: 1 })
    expect(String(user.content)).not.toContain('默认画面描述')
  })

  it('用户要求进上下文', () => {
    const [, user] = buildTemplateWriteMessages({
      field: 'line',
      lane: 'action',
      cast: 1,
      requirement: '只写回头'
    })
    expect(String(user.content)).toContain('【我的要求】只写回头')
  })
})

describe('模板字段清洗', () => {
  it('剥掉代码围栏、字段前缀与引号', () => {
    expect(cleanTemplateText('```\n镜头指令：缓缓推近\n```')).toBe('缓缓推近')
    expect(cleanTemplateText('“固定机位，摄影机全程不移动”')).toBe('固定机位，摄影机全程不移动')
    expect(cleanTemplateText('画面描述: 主体位于中央')).toBe('主体位于中央')
  })

  it('多行合成一句，不改写内容', () => {
    expect(cleanTemplateText('第一行\r\n\r\n第二行')).toBe('第一行 第二行')
  })

  it('只清壳：模型没写东西时返回空串，交给调用方报错', () => {
    expect(cleanTemplateText('  \n ')).toBe('')
    expect(cleanTemplateText('画面描述：')).toBe('')
  })
})
