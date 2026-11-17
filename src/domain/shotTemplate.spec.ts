import { describe, expect, it } from 'vitest'
import {
  CAST_ORDER,
  TEMPLATE_KINDS,
  checksFor,
  checksPassed,
  composePrompt,
  defaultFrame,
  defaultSlots,
  emptyChecks,
  emptyTemplate,
  importActionTemplates,
  importCameraTemplates,
  inferCast,
  inferCastFor,
  kindMeta,
  promptDigest,
  promptOf,
  recastTemplate,
  seedTemplates,
  validateTemplate,
  type ShotTemplate,
  type TemplateKind
} from './shotTemplate'
import { promptEnOf, promptEnState } from './shotTemplateEn'
import { CAST_SEED } from './templateCast'

describe('两类模板', () => {
  it('白模模板与提示词模板的验收项不同', () => {
    expect(checksFor('white').map((c) => c.key)).toEqual(['blocking', 'camera'])
    expect(checksFor('prompt').map((c) => c.key)).toEqual(['prompt', 'output'])
  })

  it('白模模板缺主体时报错，提示词模板不报', () => {
    const white = emptyTemplate('white', 1)
    white.stage.slots = []
    expect(validateTemplate(white).some((s) => s.includes('任何主体'))).toBe(true)

    const prompt = emptyTemplate('prompt', 1)
    prompt.stage.slots = []
    expect(validateTemplate(prompt).some((s) => s.includes('任何主体'))).toBe(false)
  })

  it('提示词模板没写指令时报错', () => {
    const tpl = emptyTemplate('prompt', 1)
    expect(validateTemplate(tpl).some((s) => s.includes('还没写指令'))).toBe(true)
    tpl.line = '固定机位，摄影机全程不移动，只有主体自身在动。'
    expect(validateTemplate(tpl).some((s) => s.includes('还没写指令'))).toBe(false)
  })

  it('指令超过 120 字给出警告', () => {
    const tpl = emptyTemplate('prompt', 1)
    tpl.line = '推'.repeat(121)
    expect(validateTemplate(tpl).some((s) => s.includes('120 字'))).toBe(true)
  })
})

describe('提示词模板的提交 prompt', () => {
  it('指令进 detailed_description 的「镜头：」一行，原文一字不改', () => {
    const tpl = emptyTemplate('prompt', 2)
    tpl.line = '小幅左摇即停，到位就停，不来回摆。'
    tpl.prompt.text = composePrompt(tpl)
    expect(tpl.prompt.text).toContain('镜头：小幅左摇即停，到位就停，不来回摆。')
    expect(tpl.prompt.text).toContain('subject_definitions:')
    expect(tpl.prompt.text).toContain('<Subject 1> is 苏禾')
    expect(tpl.prompt.text).toContain('<Subject 2> is 陆行')
    expect(tpl.prompt.text).not.toContain('<Subject 3>')
  })

  it('画面描述进「画面：」一行', () => {
    const tpl = emptyTemplate('prompt', 1)
    tpl.line = '固定机位。'
    tpl.frame = '只拍到苏禾的上半身。'
    tpl.prompt.text = composePrompt(tpl)
    expect(tpl.prompt.text).toContain('画面：只拍到苏禾的上半身。')
  })

  it('人数档决定 subject_definitions 的行数', () => {
    for (const cast of [1, 2, 3, 4] as const) {
      const tpl = emptyTemplate('prompt', cast)
      tpl.line = '固定机位。'
      const text = composePrompt(tpl)
      const rows = text.split('\n').filter((l) => /^<Subject \d+> is /.test(l))
      expect(rows.length).toBe(cast)
    }
  })

  it('多人档带群组定义', () => {
    const tpl = emptyTemplate('prompt', 'many')
    tpl.line = '全景缓慢横移。'
    const text = composePrompt(tpl)
    expect(text).toContain('背景人群')
    expect(text).toContain('约 6 人')
  })

  it('单人档只拼一条 subject_definitions', () => {
    const tpl = emptyTemplate('prompt', 1)
    tpl.line = '固定机位。'
    const rows = composePrompt(tpl)
      .split('\n')
      .filter((l) => /^<Subject \d+> is /.test(l))
    expect(rows.length).toBe(1)
  })
})

describe('人数档', () => {
  it('默认站位的具名人数与档位一致', () => {
    for (const cast of [1, 2, 3, 4] as const) {
      expect(defaultSlots(cast).filter((s) => s.role !== 'extra').length).toBe(cast)
    }
    expect(defaultSlots('many').length).toBe(2)
  })

  it('只有五档，没有「不限」', () => {
    expect(CAST_ORDER).toEqual([1, 2, 3, 4, 'many'])
  })

  it('每档的画面描述互不相同', () => {
    const frames = CAST_ORDER.map((cast) => defaultFrame(cast))
    expect(new Set(frames).size).toBe(frames.length)
  })
})

describe('从正文推断适用人数', () => {
  it('纯机位指令判不出人数时落到单人', () => {
    expect(inferCast('固定机位，摄影机全程不移动，只有主体自身在动。')).toBe(1)
    expect(inferCast('从中景匀速推到近景，结尾稳住不再移动。')).toBe(1)
  })

  it('出现双方 / 对方收敛到双人', () => {
    expect(inferCast('双方隔一段距离站定，谁都不先出手。')).toBe(2)
    expect(inferCast('一方以小步前压试距，另一方后撤半步。')).toBe(2)
  })

  it('出现人群 / 围拢收敛到多人', () => {
    expect(inferCast('人群从两侧向中间聚拢。')).toBe('many')
    expect(inferCast('四方围拢，重心压低。')).toBe('many')
  })

})

describe('逐条核对后固化的人数覆盖表', () => {
  it('7 条正则误判的条目以人工判定为准', () => {
    // 镜头指令里要求多人群像，但正文没有「人群/围拢」字样
    expect(inferCastFor('高位俯视看站位', '高位俯视静止，让多个主体的相对位置始终清楚可读。')).toBe('many')
    expect(inferCastFor('多人同框环绕', '以中景匀速环绕，让画面里的多个主体始终同时完整入画。')).toBe('many')
    // 出拳者 + 被击者 + 身后一人 = 三人，正则只看到「两人」
    expect(
      inferCastFor('撞退连锁', '另一方被撞退时带倒身后一人，两人各自侧身撑地，先后爬起。')
    ).toBe(3)
    // 1 对多：正文没有任何命中词
    expect(inferCastFor('逐个应对', '居中者每转一次身只处理一名来者，得手后立即转向下一个，不背对任何人。')).toBe(
      'many'
    )
    // 前排两人 + 后排两人 + 居中者 = 五人，「四人都纳进正面」的「四人」被正则截走
    expect(
      inferCastFor('前后分层', '前排两人同时压上，后排两人绕向侧翼，居中者先退半步把四人都纳进正面。')
    ).toBe('many')
    // 两个来者 + 居中者 = 三人，「彼此错开」说的是两条来势
    expect(
      inferCastFor('同时近失', '两侧来势同时擦过居中者，后者压低身形从中间穿出，两个来势彼此错开。')
    ).toBe(3)
  })

  it('未覆盖的标题仍走正则推断', () => {
    expect(inferCastFor('固定机位', '固定机位，摄影机全程不移动，只有主体自身在动。')).toBe(1)
    expect(inferCastFor('隔距对峙蓄势', '双方隔一段距离站定，前脚各自压稳，肩线微转蓄力，谁都不先出手。')).toBe(2)
  })
})

describe('导入库内 284 条', () => {
  it('镜头 150 条、动作 134 条', () => {
    expect(importCameraTemplates().length).toBe(150)
    expect(importActionTemplates().length).toBe(134)
  })

  it('id 唯一，正文原样带过来', () => {
    const all = [...importCameraTemplates(), ...importActionTemplates()]
    expect(new Set(all.map((t) => t.id)).size).toBe(284)
    const first = all[0]
    expect(first.line).toBe('固定机位，摄影机全程不移动，只有主体自身在动。')
    expect(first.kind).toBe('prompt')
  })

  it('来源证据进 evidence，不写进任何结论字段', () => {
    const first = importCameraTemplates()[0]
    expect(first.evidence?.src).toBe('#14 #37')
    expect(first.evidence?.tag).toBe('实测稳定')
    expect(first.status).toBe('draft')
    expect(first.trials).toEqual([])
  })

  it('动作批的原文与翻车结论也带进 evidence', () => {
    const fx = importActionTemplates().find((t) => t.evidence?.quote)
    expect(fx).toBeTruthy()
    expect(fx?.evidence?.result).toBeTruthy()
  })

  it('导入进来的都还没验收', () => {
    const first = importCameraTemplates()[0]
    expect(first.checks).toEqual(emptyChecks())
    expect(checksPassed(first)).toBe(false)
  })
})

describe('预置库', () => {
  it('15 条白模 + 284 条提示词', () => {
    const all = seedTemplates()
    expect(all.length).toBe(299)
    expect(all.filter((t) => t.kind === 'white').length).toBe(15)
    expect(all.filter((t) => t.kind === 'prompt').length).toBe(284)
  })

  it('白模预置的提示词已经拼好', () => {
    const white = seedTemplates().find((t) => t.kind === 'white')
    expect(white?.prompt.text).toContain('subject_definitions:')
  })
})

/*
 * 两类模板共用一套骨架，差别全在 KIND 元数据里（见 shotTemplate 的 TEMPLATE_KINDS）。
 * 界面按表取词，所以表缺字段 = 界面上出现空白，这一组守的就是那张表。
 */
describe('两种表达方式', () => {
  const kinds: TemplateKind[] = ['white', 'prompt']

  it('每一种都有完整的措辞，没有留空', () => {
    for (const kind of kinds) {
      const meta = TEMPLATE_KINDS[kind]
      expect(meta.label).toBeTruthy()
      expect(meta.short).toBeTruthy()
      expect(meta.mark).toHaveLength(1)
      expect(meta.mode).toBeTruthy()
      expect(meta.canvas).toBeTruthy()
      expect(meta.how).toBeTruthy()
    }
  })

  it('只有白模自己决定机位：提示词模板的机位来自指令', () => {
    expect(TEMPLATE_KINDS.white.ownCamera).toBe(true)
    expect(TEMPLATE_KINDS.prompt.ownCamera).toBe(false)
  })

  it('同一个 kind 取到的总是同一份，short 不重复', () => {
    expect(kindMeta('white')).toBe(TEMPLATE_KINDS.white)
    const shorts = kinds.map((k) => TEMPLATE_KINDS[k].short)
    expect(new Set(shorts).size).toBe(shorts.length)
  })
})

/* ------------------------------------------------------------------ *
 * 看的那一份 vs 交的那一份
 *
 * 提交给模型的必须是英文终稿；中文只在界面上看。这两份必须分得开：
 * 中文改了英文就作废，绝不能出现「改了却还在交上一版英文」。
 * ------------------------------------------------------------------ */

function promptTpl(line = '固定机位，摄影机全程不移动'): ShotTemplate {
  const tpl = emptyTemplate('prompt', 1)
  tpl.line = line
  return tpl
}

describe('英文终稿（拼出来的那一份）', () => {
  it('镜头一句没译 = missing，但固定段落已经就位', () => {
    const tpl = promptTpl()
    expect(promptEnState(tpl, CAST_SEED)).toBe('missing')
    const en = promptEnOf(tpl, CAST_SEED)
    expect(en).toContain('subject_definitions:')
    expect(en).toContain('overall_soundscape:')
  })

  it('固定段落是英文常量，不需要译：段名 / summary / N/A 全在', () => {
    const en = promptEnOf(promptTpl(), CAST_SEED)
    for (const key of ['subject_definitions:', 'summary:', 'retention_analysis:', 'detailed_description:', 'overall_soundscape:', 'non_diegetic_music:']) {
      expect(en).toContain(key)
    }
    expect(en).toContain('[reference generation]')
    expect(en).toContain('N/A')
    // summary 与 retention 两段是定死的英文，不该混进中文
    const fixed = en.split('summary:\n')[1]?.split('retention_analysis:')[0] ?? ''
    expect(fixed).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it('主体外观取主体模块的英文，不在模板里重翻', () => {
    const en = promptEnOf(promptTpl(), CAST_SEED)
    expect(en).toContain('Su He')
    expect(en).toContain('oval face')
  })

  it('镜头一句译好 = ok，并且拼进 Shot 那一行', () => {
    const tpl = promptTpl()
    tpl.prompt.lineEn = 'Locked-off camera, no camera movement at all.'
    tpl.prompt.lineFrom = promptDigest(tpl.line.trim())
    expect(promptEnState(tpl, CAST_SEED)).toBe('ok')
    expect(promptEnOf(tpl, CAST_SEED)).toContain('Shot: Locked-off camera')
  })

  it('中文一改，旧译文立刻作废（不是悄悄继续用旧版）', () => {
    const tpl = promptTpl()
    tpl.prompt.lineEn = 'Locked-off camera.'
    tpl.prompt.lineFrom = promptDigest(tpl.line.trim())
    tpl.line = '缓慢推近，结尾停在近景'
    expect(promptEnState(tpl, CAST_SEED)).toBe('stale')
    expect(promptEnOf(tpl, CAST_SEED)).not.toContain('Locked-off camera.')
  })

  it('换人数档不产生新词条：默认画面描述直接拼英文', () => {
    const tpl = promptTpl()
    tpl.prompt.lineEn = 'Locked-off camera.'
    tpl.prompt.lineFrom = promptDigest(tpl.line.trim())
    recastTemplate(tpl, 3)
    expect(tpl.frame).toBe(defaultFrame(3))
    expect(promptEnState(tpl, CAST_SEED)).toBe('ok')
    expect(promptEnOf(tpl, CAST_SEED)).toContain('three-shot')
  })

  it('手改画面描述才需要单独译', () => {
    const tpl = promptTpl()
    tpl.prompt.lineEn = 'Locked-off camera.'
    tpl.prompt.lineFrom = promptDigest(tpl.line.trim())
    tpl.frame = '两个人一左一右，中景，背后是一面白墙'
    expect(promptEnState(tpl, CAST_SEED)).toBe('stale')
    tpl.prompt.frameEn = 'Two people, one left one right, medium shot, a white wall behind.'
    tpl.prompt.frameFrom = promptDigest(tpl.frame.trim())
    expect(promptEnState(tpl, CAST_SEED)).toBe('ok')
  })

  it('白模模板整份可拼：站位/动作/机位都是枚举，不含中文', () => {
    const tpl = emptyTemplate('white', 2)
    const en = promptEnOf(tpl, CAST_SEED)
    expect(promptEnState(tpl, CAST_SEED)).toBe('ok')
    expect(en).toContain('facing the camera')
    expect(en).toContain('locked-off camera')
    expect(en).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it('指纹只认内容：空白差异不算改过', () => {
    expect(promptDigest('  abc  ')).toBe(promptDigest('abc'))
    expect(promptDigest('abc')).not.toBe(promptDigest('abd'))
  })
})
