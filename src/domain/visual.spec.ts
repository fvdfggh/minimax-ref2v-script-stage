import { describe, expect, it } from 'vitest'
import {
  VISUAL_BEAT_KEY,
  VISUAL_PARTS,
  composePerfText,
  composeVisualDesc,
  composeVisualParts,
  hasVisualParts,
  parseVisualParts,
  visualPartsOf
} from './visual'

describe('画面四块：读取与判定', () => {
  it('visualPartsOf 去掉首尾空白，缺的块给空串', () => {
    expect(
      visualPartsOf({ visualAction: ' 擦着收银台 ', visualGaze: '看向门口' })
    ).toEqual({ action: '擦着收银台', expression: '', gaze: '看向门口', displacement: '' })
  })

  it('null / undefined 当成四块全空，不抛错', () => {
    expect(visualPartsOf(null)).toEqual({ action: '', expression: '', gaze: '', displacement: '' })
    expect(visualPartsOf(undefined).action).toBe('')
  })

  it('hasVisualParts 只在任意一块有字时为真', () => {
    expect(hasVisualParts({ visualDesc: '旧写法' } as never)).toBe(false)
    expect(hasVisualParts({ visualDisplacement: '站着' })).toBe(true)
  })

  it('四块与 Beat 字段名一一对应，顺序固定为 动作 / 表情 / 视线 / 位移', () => {
    expect(VISUAL_PARTS).toEqual(['action', 'expression', 'gaze', 'displacement'])
    expect(VISUAL_BEAT_KEY.displacement).toBe('visualDisplacement')
  })
})

describe('画面四块：合成', () => {
  it('按固定顺序用中文逗号连起来，空块跳过', () => {
    expect(
      composeVisualParts({
        gaze: '看向门口',
        action: '擦着收银台',
        displacement: '站着'
      })
    ).toBe('擦着收银台，看向门口，站着')
  })

  it('全空合成空串（调用方据此决定要不要写 visualDesc）', () => {
    expect(composeVisualParts({})).toBe('')
    expect(composeVisualParts(null)).toBe('')
    expect(composeVisualParts({ action: '   ' })).toBe('')
  })

  it('合成结果不再带标签 —— 下游读到的就是一段话', () => {
    const text = composeVisualParts({
      action: '抬头',
      expression: '皱眉',
      gaze: '看向他',
      displacement: '坐着'
    })
    expect(text).toBe('抬头，皱眉，看向他，坐着')
    expect(text).not.toContain('动作：')
  })

  it('块尾自带句读时先剥掉，别拼出「。，」', () => {
    expect(
      composeVisualParts({ action: '地面有水渍，雨点砸在玻璃门上。', displacement: '站着' })
    ).toBe('地面有水渍，雨点砸在玻璃门上，站着')
    expect(composeVisualParts({ action: '抬头！', expression: '皱眉；' })).toBe('抬头，皱眉')
  })
})

describe('画面四块：解析单点 AI 的四行输出', () => {
  it('四个标准标签行都能认出来', () => {
    expect(
      parseVisualParts('动作：擦着收银台\n表情：眉头皱起\n视线：抬眼看门口\n位移：从柜台走到门口')
    ).toEqual({
      action: '擦着收银台',
      expression: '眉头皱起',
      gaze: '抬眼看门口',
      displacement: '从柜台走到门口'
    })
  })

  it('容忍列表符号、加粗反引号与全角半角冒号', () => {
    expect(
      parseVisualParts('- **动作**: 擦着收银台\n* `视线`：看向门口')
    ).toEqual({ action: '擦着收银台', gaze: '看向门口' })
  })

  it('没认出来的行直接丢掉，不当成画面内容', () => {
    const parts = parseVisualParts(
      '好的，这是四块：\n动作：擦着收银台\n（这里补一句解释）\n表情：\n位移：站着'
    )
    expect(parts).toEqual({ action: '擦着收银台', displacement: '站着' })
    expect(parts.expression).toBeUndefined()
  })

  it('没有位移时写上一刻的位置，照样能解析', () => {
    expect(parseVisualParts('位移：坐在角落')).toEqual({ displacement: '坐在角落' })
  })
})

describe('角色表演四块：按角色合成并并入画面描述', () => {
  const names: Record<string, string> = { a: '楚辞', b: '老掌柜' }
  const nameOf = (id: string) => names[id] ?? ''

  it('每个角色一行：主体在前，然后位移 / 动作 / 表情 / 视线，用分号隔开角色', () => {
    expect(
      composePerfText(
        {
          a: { action: '推门', gaze: '看向柜台' },
          b: { action: '抬头', displacement: '坐着' }
        },
        nameOf
      )
    ).toBe('楚辞推门，看向柜台；老掌柜坐着，抬头')
  })

  it('块上不带「动作 / 表情 / 视线 / 位移」标签，角色名后也不加冒号', () => {
    const text = composePerfText(
      { a: { action: '推门', expression: '皱眉', gaze: '看向柜台', displacement: '站着' } },
      nameOf
    )
    expect(text).toBe('楚辞站着，推门，皱眉，看向柜台')
    expect(text).not.toContain('动作：')
    expect(text).not.toContain('位移：')
    expect(text).not.toContain('：')
  })

  it('空角色、空块、纯标点都跳过；全空给空串', () => {
    expect(composePerfText({ a: { action: '  ' }, b: { gaze: '' } }, nameOf)).toBe('')
    expect(composePerfText(null, nameOf)).toBe('')
    expect(composePerfText(undefined, nameOf)).toBe('')
  })

  it('认不出名字就只留表演', () => {
    expect(composePerfText({ x: { action: '转身' } }, nameOf)).toBe('转身')
  })

  it('有角色行就只认角色行；没有角色行才回落到整拍四块（老数据）', () => {
    expect(
      composeVisualDesc(
        { visualAction: '擦着收银台', visualDisplacement: '站着' },
        '楚辞推门'
      )
    ).toBe('楚辞推门')
    expect(composeVisualDesc({ visualAction: '擦着收银台' })).toBe('擦着收银台')
    expect(composeVisualDesc({}, '楚辞推门')).toBe('楚辞推门')
    expect(composeVisualDesc({}, undefined)).toBe('')
  })
})
