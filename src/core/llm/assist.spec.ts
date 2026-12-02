import { describe, expect, it } from 'vitest'
import {
  buildBeatSplitMessages,
  buildBeatWriteMessages,
  buildEntityWriteMessages,
  buildSheetPromptMessages,
  type BeatWriteInput,
  type EntityWriteInput
} from './assist'

const beatInput: BeatWriteInput = {
  field: 'visualDesc',
  beat: {
    title: '林晚把硬币推回去',
    kind: 'action',
    frames: 36,
    fps: 24,
    current: '林晚抬头看了他一眼'
  },
  scene: '便利店 夜',
  cast: [{ name: '林晚', look: '短发，眼下有一颗痣', costume: '藏青针织衫', pictureN: 2 }],
  prevTitle: '陈默推门进来',
  nextTitle: '林晚回应',
  language: 'zh'
}

function text(messages: Array<{ content: string }>): string {
  return messages.map((m) => m.content).join('\n')
}

describe('单点助手：一拍的镜头 / 画面', () => {
  it('镜头描述只写机位语言，明确禁止写动作与台词', () => {
    const t = text(buildBeatWriteMessages({ ...beatInput, field: 'direction' }))
    expect(t).toContain('只写机位语言')
    expect(t).toContain('一次只给一个运镜')
    expect(t).toContain('不写动作、表情、台词')
    // 默认是固定机位的切镜，运镜只在需要时才加
    expect(t).toContain('默认固定机位')
    expect(t).toContain('大多数镜头只写景别与角度')
    // 台词拍要提示用固定机位，避免口型对不上
    expect(t).toContain('口型')
  })

  it('画面描述禁止把说话前的动作写进台词拍', () => {
    const t = text(
      buildBeatWriteMessages({
        ...beatInput,
        field: 'visualDesc',
        beat: { ...beatInput.beat, kind: 'dialogue', dialogue: '你每次都这么说' }
      })
    )
    expect(t).toContain('台词拍例外')
    expect(t).toContain('不许写说话前的动作')
    expect(t).toContain('一拍只写一个动作')
  })

  it('输出只要一项内容：禁止前缀 / 引号 / JSON', () => {
    const t = text(buildBeatWriteMessages(beatInput))
    expect(t).toContain('只输出改写后的这一项内容')
    expect(t).toContain('不要标题、不要引号')
  })

  it('把当前写法当起点，而不是从零重写', () => {
    const t = text(buildBeatWriteMessages(beatInput))
    expect(t).toContain('【当前写法】林晚抬头看了他一眼')
    expect(t).toContain('在它基础上改')
  })

  it('用户那句要求会原样进提示词；没给就不出现这一段', () => {
    const withReq = text(buildBeatWriteMessages({ ...beatInput, requirement: '只写手部特写' }))
    expect(withReq).toContain('【我的要求】只写手部特写')
    expect(text(buildBeatWriteMessages(beatInput))).not.toContain('【我的要求】')
  })

  it('出场角色带上长相与服装，避免跨拍换一身衣服', () => {
    const t = text(buildBeatWriteMessages(beatInput))
    expect(t).toContain('林晚（<Picture 2>）')
    expect(t).toContain('长相：短发，眼下有一颗痣')
    expect(t).toContain('服装：藏青针织衫')
  })

  it('★ 长相与服装只用来认人，画面四块里不许复述', () => {
    const t = text(buildBeatWriteMessages(beatInput))
    expect(t).toContain('不要把长相、体型、服装写进四块')
    expect(t).toContain('外观在主体定义里已经写过一遍')
    expect(t).toContain('长相 / 服装只用来认人')
  })

  it('★ 画面描述拆成动作 / 表情 / 视线 / 位移四块：位移写位置，动作写动作', () => {
    const t = text(buildBeatWriteMessages(beatInput))
    expect(t).toContain('动作：不改变位置的身体或手上动作')
    expect(t).toContain('表情：脸上的表情')
    expect(t).toContain('视线：看向哪里')
    expect(t).toContain('位移：人物与空间的关系')
    // 位移没有变化时承接上一拍的位置，不许用泛词固定
    expect(t).toContain('照写上一拍结束时的位置')
    expect(t).toContain('不要用「站着」「坐着」这类泛词兜底')
    expect(t).toContain('位移这一行永远不许留空')
    // 进出 / 走动整句归位移，不许拆成动作 + 位移各写一半
    expect(t).toContain('整句都归「位移」')
    expect(t).toContain('「推门进来」就是位移')
    // 四块只写角色本人，雨 / 地面 / 背景属于场景总述
    expect(t).toContain('四块只写**这个角色本人')
    expect(t).toContain('那些属于场景总述')
    expect(t).toContain('雨水顺着帽檐往下滴，脚边积成一小片')
    // 角色状态在主体定义里已经写好，四块里不定义
    expect(t).toContain('在主体定义里已经写好')
    expect(t).toContain('别再定义一遍')
    // 第④样已经换成「位移」，旧的「与场景的关系」不许再回来
    expect(t).not.toContain('与场景 / 道具的关系')
  })

  it('★ 输出格式是四行固定标签，不是一段话', () => {
    const t = text(buildBeatWriteMessages(beatInput))
    expect(t).toContain('四行')
    expect(t).toContain('「动作：」「表情：」「视线：」「位移：」')
    expect(t).toContain('请直接输出这四行')
  })
})

describe('单点助手：把一拍拆细', () => {
  const input = {
    beat: {
      title: '林晚抬头看他，把找零推回去',
      kind: 'action',
      frames: 72,
      fps: 24,
      visualDesc: '林晚抬头看了他一眼'
    },
    scene: '便利店 夜',
    language: 'zh' as const
  }

  it('限定 2~4 拍，并给出拆的判据', () => {
    const t = text(buildBeatSplitMessages(input))
    expect(t).toContain('只输出 2~4 拍')
    expect(t).toContain('两个以上的动作')
    expect(t).toContain('台词拍里带着说话前的动作')
  })

  it('台词不许改字、不许拆断', () => {
    const t = text(buildBeatSplitMessages(input))
    expect(t).toContain('台词必须')
    expect(t).toContain('不许改字')
    expect(t).toContain('不许断句')
  })

  it('要求 weight 有判断，不许全填一样', () => {
    const t = text(buildBeatSplitMessages(input))
    expect(t).toContain('相对时长')
    expect(t).toContain('不要把 weight 全填成一样')
  })

  it('kind 只允许四种，且不新增剧情', () => {
    const t = text(buildBeatSplitMessages(input))
    expect(t).toContain('action、dialogue、reaction、insert')
    expect(t).toContain('不新增原文没有的人物')
  })
})

describe('单点助手：主体的描述字段', () => {
  const base: EntityWriteInput = {
    field: 'textDesc',
    entity: {
      name: '陈默',
      type: 'character',
      kind: 'speaking',
      textDesc: '三十岁上下，脸瘦，下颌线明显',
      voiceDesc: '青年男声，偏低'
    },
    storyExcerpt: '陈默推门进来，外套湿透。',
    peers: ['林晚', '老周'],
    language: 'zh'
  }

  it('长相：绝对不许写穿着，且要点名去哪写', () => {
    const t = text(buildEntityWriteMessages(base))
    expect(t).toContain('绝对不许写穿着')
    expect(t).toContain('服装与身形')
  })

  it('服装：不重复长相、不写只属于某一拍的状态', () => {
    const t = text(buildEntityWriteMessages({ ...base, field: 'costumeDesc' }))
    expect(t).toContain('不重复长相')
    expect(t).toContain('不要写"雨淋湿了"')
  })

  it('音色：给的是音色描述，不是台词或性格分析', () => {
    const t = text(buildEntityWriteMessages({ ...base, field: 'voiceDesc' }))
    expect(t).toContain('不是台词、不是性格分析')
    expect(t).toContain('年龄与性别')
    expect(t).toContain('音色是固定的，情绪属于某一拍')
  })

  it('原文片段与同项目其他主体都会进上下文', () => {
    const t = text(buildEntityWriteMessages(base))
    expect(t).toContain('陈默推门进来，外套湿透。')
    expect(t).toContain('林晚')
    expect(t).toContain('【当前写法】三十岁上下，脸瘦，下颌线明显')
  })
})

describe('buildSheetPromptMessages：三个槽位各写各的', () => {
  const base = {
    name: 'Lin Wan',
    look: '短发，眼下有一颗痣',
    costume: '藏青针织衫，个子偏瘦',
    variant: '染了亚麻色头发'
  }

  const system = (slot: 'master' | 'head' | 'view') =>
    buildSheetPromptMessages({ ...base, slot }).find((m) => m.role === 'system')!.content
  const user = (slot: 'master' | 'head' | 'view') =>
    buildSheetPromptMessages({ ...base, slot }).find((m) => m.role === 'user')!.content

  it('基模头只写脸，明确禁止设计服装，也不把服装喂进去', () => {
    expect(system('master')).toContain('基模头')
    expect(system('master')).toContain('绝对不写衣服')
    expect(user('master')).toContain('【长相】')
    // 喂了服装模型就会画进头肩像里 —— 这一步必须剪掉
    expect(user('master')).not.toContain('【服装与身形】')
    expect(user('master')).toContain('请直接输出这句基模头出图提示词')
  })

  it('组头是编辑指令：先写死别换脸，只改造型', () => {
    expect(system('head')).toContain('组头')
    expect(system('head')).toContain('keep the exact same person')
    expect(user('head')).toContain('【造型变体】染了亚麻色头发')
    expect(user('head')).not.toContain('【服装与身形】')
  })

  it('三视图才带服装，并要求全身正侧背', () => {
    expect(system('view')).toContain('三视图')
    expect(user('view')).toContain('【服装与身形】藏青针织衫')
    expect(user('view')).toContain('请直接输出这句三视图出图提示词')
  })

  it('不传 slot 时退回三视图（老调用方不受影响）', () => {
    const legacy = buildSheetPromptMessages(base)
    const view = buildSheetPromptMessages({ ...base, slot: 'view' })
    expect(legacy).toEqual(view)
  })
})
