import { describe, expect, it } from 'vitest'
import {
  ACTION_TEMPLATES,
  ACTION_CATEGORIES,
  ACTION_CATEGORY_LABELS
} from '../data/actionTemplates'
import { CAMERA_TEMPLATES } from '../data/cameraTemplates'
import {
  normalizeActionText,
  scoreActionTemplate,
  searchActionTemplates,
  tokenizeActionQuery
} from './actionTemplateSearch'

const labels = ACTION_CATEGORY_LABELS
const hit = (q: string, c = '全部') => searchActionTemplates(ACTION_TEMPLATES, q, c, labels)
const titles = () => new Set(ACTION_TEMPLATES.map((t) => t.t))

describe('动作分镜模板库 · 数据契约', () => {
  it('134 条 / 18 类，分组、别名、来源、标签齐全', () => {
    expect(ACTION_TEMPLATES).toHaveLength(134)
    expect(ACTION_CATEGORIES).toHaveLength(18)
    for (const t of ACTION_TEMPLATES) {
      expect(ACTION_CATEGORIES, t.t).toContain(t.c)
      expect(ACTION_CATEGORY_LABELS[t.c], t.c).toBeTruthy()
      expect(t.t && t.k && t.p && t.s && t.tag2, t.t).toBeTruthy()
      expect([
        'H3 官方指南', '案例改写', '高风险',
        '成品复盘', '独立复测', '作者实测', '案例收录', '实测高风险', '实测警示'
      ]).toContain(t.tag2)
    }
  })

  it('写实批不再出现不实的「H3 实测」标签', () => {
    expect(ACTION_TEMPLATES.some((t) => t.tag2 === 'H3 实测')).toBe(false)
    expect(ACTION_TEMPLATES.some((t) => /V\d+/.test(t.s))).toBe(false)
  })

  it('18 类都有条目：前 10 类是起势 → 收势的教学顺序，后 8 类是特效批', () => {
    for (const c of ACTION_CATEGORIES) {
      expect(ACTION_TEMPLATES.filter((t) => t.c === c).length, c).toBeGreaterThan(0)
    }
    expect(ACTION_CATEGORIES[0]).toBe('open')
    expect(ACTION_CATEGORIES[9]).toBe('settle')
    const fx = ACTION_CATEGORIES.slice(10)
    expect(fx).toHaveLength(8)
    expect(fx.every((c) => c.startsWith('fx'))).toBe(true)
    expect(fx.every((c) => ACTION_CATEGORY_LABELS[c].includes('特效'))).toBe(true)
  })

  it('标题 2~12 字、全局唯一、不带标点，也不是正文的复制', () => {
    expect(titles().size).toBe(134)
    for (const t of ACTION_TEMPLATES) {
      expect(t.t.length, t.t).toBeGreaterThanOrEqual(2)
      expect(t.t.length, t.t).toBeLessThanOrEqual(12)
      expect(/[\p{P}\p{S}]/u.test(t.t), t.t).toBe(false)
      expect(t.t, t.t).not.toBe(t.p)
      expect(t.t, t.t).not.toBe(t.p.replace(/。$/, ''))
    }
  })

  it('正文互不重复、≤64 字、完整句，且不含镜头语言与占位符', () => {
    const texts = new Set(ACTION_TEMPLATES.map((t) => t.p))
    expect(texts.size).toBe(134)
    for (const t of ACTION_TEMPLATES) {
      expect(t.p.length, t.t).toBeLessThanOrEqual(64)
      expect(/。$/.test(t.p), t.t).toBe(true)
      expect(/[\[\]<>@{}]/u.test(t.p), t.t).toBe(false)
      expect(/[0-9０-９]/.test(t.p), t.t).toBe(false)
      expect(
        /(镜头|摄影机|运镜|景别|机位|特写|近景|远景|全景|俯拍|仰拍|推近|拉远|摇镜|环绕|跟拍|画面|构图|焦点|慢动作|定格|切镜)/.test(t.p),
        t.t
      ).toBe(false)
      expect(/(秒|帧|fps|分辨率|时间线|时间戳)/.test(t.p), t.t).toBe(false)
    }
  })

  it('每条都写清双方互动，不是单人摆姿', () => {
    for (const t of ACTION_TEMPLATES) {
      expect(
        /(另一方|双方|两人|彼此|各自|互相|围拢者|居中者|对方|对手)/.test(t.p),
        t.t
      ).toBe(true)
    }
  })

  it('与镜头库正文完全不重叠：一份写人怎么动，一份写摄影机怎么动', () => {
    const cam = new Set(CAMERA_TEMPLATES.map((t) => t.p))
    expect(CAMERA_TEMPLATES.length).toBeGreaterThan(0)
    for (const t of ACTION_TEMPLATES) {
      expect(cam.has(t.p), `混进镜头库正文: ${t.t}`).toBe(false)
    }
  })

  it('来源两批互不混用：写实批 A1~A11，特效批 P1~P17 实践证据；高风险条目有标', () => {
    for (const t of ACTION_TEMPLATES) {
      const isFx = t.c.startsWith('fx')
      const refs = [...t.s.matchAll(/([AP])(\d+)/g)]
      expect(refs.length, `缺来源: ${t.t}`).toBeGreaterThan(0)
      for (const m of refs) {
        expect(m[1], `来源批次混用: ${t.t}`).toBe(isFx ? 'P' : 'A')
        const n = Number(m[2])
        expect(n, `来源越界: ${t.t}`).toBeGreaterThan(0)
        expect(n, `来源越界: ${t.t}`).toBeLessThanOrEqual(isFx ? 17 : 11)
      }
    }
    expect(ACTION_TEMPLATES.filter((t) => t.tag2.includes('高风险')).length).toBeGreaterThan(0)
  })

  it('特效批 56 条都可追溯到别人实践过的原文与结果', () => {
    const fx = ACTION_TEMPLATES.filter((t) => t.c.startsWith('fx'))
    expect(fx).toHaveLength(56)
    for (const t of fx) {
      expect(/^P\d+$/.test(t.s), `缺实践来源编号: ${t.t}`).toBe(true)
      expect(t.q && t.q.length >= 6, `缺原文摘录: ${t.t}`).toBe(true)
      expect(t.ev && t.ev.length >= 10, `缺实践结论: ${t.t}`).toBe(true)
      // q 是证据，绝不能和要填进画面描述的正文混成同一句
      expect(t.q, `原文摘录混进正文: ${t.t}`).not.toBe(t.p)
      expect(t.p.includes(t.q!), `正文不该整段抄原文: ${t.t}`).toBe(false)
      expect(t.ev!.length, `实践结论过短: ${t.t}`).toBeLessThan(300)
    }
  })

  it('特效批 56 条都有可改造槽：锚点在正文、备选 ≥2 且不写死', () => {
    const fx = ACTION_TEMPLATES.filter((t) => t.c.startsWith('fx'))
    expect(fx).toHaveLength(56)
    for (const t of fx) {
      expect(t.sw, `缺可替换槽: ${t.t}`).toBeTruthy()
      expect(t.k.includes('特效'), `别名缺特效标记: ${t.t}`).toBe(true)
      const m = t.sw!.match(/^(.+?)\s*→\s*(.+)$/)
      expect(m, `sw 格式错误: ${t.t}`).toBeTruthy()
      const anchor = m![1].trim()
      const options = m![2].split('/').map((s) => s.trim()).filter(Boolean)
      expect(t.p.includes(anchor), `锚点不在正文: ${t.t} / ${anchor}`).toBe(true)
      expect(options.length, `备选太少: ${t.t}`).toBeGreaterThanOrEqual(2)
      expect(new Set(options).size, `备选重复: ${t.t}`).toBe(options.length)
      for (const o of options) {
        expect(o, `备选与锚点相同: ${t.t}`).not.toBe(anchor)
        expect(t.p.includes(o), `备选写死在正文: ${t.t} / ${o}`).toBe(false)
      }
    }
  })

  it('写实批 78 条不带可改造槽与实践证据，正文也不含特效词', () => {
    const plain = ACTION_TEMPLATES.filter((t) => !t.c.startsWith('fx'))
    expect(plain).toHaveLength(78)
    for (const t of plain) {
      expect(t.sw, `写实批不该带 sw: ${t.t}`).toBeUndefined()
      expect(t.q, `写实批不该带 q: ${t.t}`).toBeUndefined()
      expect(t.ev, `写实批不该带 ev: ${t.t}`).toBeUndefined()
      expect(/(粒子|光流|光罩|残影|冲击波|环形波)/.test(t.p), `写实批混进特效: ${t.t}`).toBe(false)
    }
  })
})

describe('动作分镜模板库 · 搜索', () => {
  it('中英同义：中文招式与 H3 英文原文都能找到同一条', () => {
    for (const q of ['鞭腿', 'roundhouse']) {
      expect(hit(q).some((t) => t.t === '高位鞭腿'), q).toBe(true)
    }
    for (const q of ['摔投', 'takedown']) {
      expect(hit(q).some((t) => t.t === '抱腿过肩摔'), q).toBe(true)
    }
    expect(hit('parry').some((t) => t.t === '横臂格挡')).toBe(true)
    expect(hit('knockback').some((t) => t.t === '击飞直线')).toBe(true)
  })

  it('常见招式 / 分类词都搜得到，乱码搜不到', () => {
    const must = [
      '拳', '腿', '膝', '肘', '闪避', '格挡', '卸力', '摔投', '器械', '受击',
      '连招', '攻防', '群战', '对峙', '起势', '收势', '重心', '翻滚', '缴械',
      '虚晃', '三角步', '击飞', '防反', '留白', '高风险',
      'combo', 'feint', 'standoff', 'disarm', 'block',
      // 特效批：中文锚点、英文原文、以及「特效」这个筛选词都要能搜到
      '特效', 'vfx', '粒子', '冲击波', '残影', '护盾', '凝滞', '爆发',
      '碎屑', '波纹', 'shockwave', 'afterimage', 'particle', 'shield',
      // 实践证据：按证据等级 / 踩坑结论也能找得到
      '实测', '复测', '成品复盘', '作者实测', '案例收录', '实测高风险', '证据', '原文'
    ]
    for (const q of must) {
      expect(hit(q).length, `搜「${q}」无结果`).toBeGreaterThan(0)
    }
    expect(hit('zzzqqqvvv')).toEqual([])
    expect(hit('九霄云外拖拉机')).toEqual([])
  })

  it('「打斗」是总括词：单独搜列出全库，和招式词连用仍能收窄', () => {
    expect(hit('打斗')).toHaveLength(134)
    expect(hit('combat')).toHaveLength(134)
    const narrow = hit('打斗 腿法')
    expect(narrow.length).toBeGreaterThan(0)
    expect(narrow.length).toBeLessThan(134)
    expect(narrow.every((t) => t.c === 'kick')).toBe(true)
  })

  it('「特效」是筛选词不是总括词：只出特效批，叠加特效词继续收窄', () => {
    const all = hit('特效')
    expect(all).toHaveLength(56)
    expect(all.every((t) => t.c.startsWith('fx'))).toBe(true)
    expect(hit('vfx').length).toBe(56)
    const narrow = hit('特效 冲击波')
    expect(narrow.length).toBeGreaterThan(0)
    expect(narrow.length).toBeLessThan(56)
    expect(narrow.every((t) => t.c.startsWith('fx'))).toBe(true)
    expect(hit('特效', 'fxguard').every((t) => t.c === 'fxguard')).toBe(true)
  })

  it('实践证据词能按证据等级筛出来，且不会污染写实批', () => {
    const retest = hit('复测')
    expect(retest.length).toBeGreaterThan(0)
    expect(retest.every((t) => t.c.startsWith('fx'))).toBe(true)
    expect(hit('独立复测').every((t) => t.tag2 === '独立复测')).toBe(true)
    const risk = hit('实测高风险')
    expect(risk.length).toBeGreaterThan(0)
    expect(risk.every((t) => t.tag2 === '实测高风险')).toBe(true)
  })

  it('多个词是 AND，越搜越窄', () => {
    const a = hit('格挡')
    const b = hit('格挡 反击')
    expect(b.length).toBeGreaterThan(0)
    expect(b.length).toBeLessThanOrEqual(a.length)
    for (const t of b) expect(a).toContain(t)
  })

  it('分类过滤：切到器械就只剩器械条目，空查询保持原顺序', () => {
    expect(hit('', 'weapon').every((t) => t.c === 'weapon')).toBe(true)
    expect(hit('', 'weapon').length).toBeGreaterThan(0)
    expect(hit('')).toEqual(ACTION_TEMPLATES)
    expect(hit('打斗', 'group').every((t) => t.c === 'group')).toBe(true)
  })

  it('短字段逐词子序列容错：英文漏一个字母仍能命中', () => {
    expect(hit('rondhouse').some((t) => t.t === '高位鞭腿')).toBe(true)
  })

  it('打分与分词：标题命中权重最高，同义词只扩展不改写原词', () => {
    const tokens = tokenizeActionQuery('鞭腿')
    expect(tokens).toHaveLength(1)
    expect(tokens[0].text).toBe('鞭腿')
    expect(tokens[0].variants).toContain('roundhouse')
    const t = ACTION_TEMPLATES.find((x) => x.t === '高位鞭腿')!
    expect(scoreActionTemplate(t, tokens, labels[t.c])).toBeGreaterThan(0)
    expect(normalizeActionText('  High   Roundhouse ')).toBe('high roundhouse')
    expect(scoreActionTemplate(t, tokenizeActionQuery('zzzqqqvvv'), labels[t.c])).toBe(-1)
  })
})
