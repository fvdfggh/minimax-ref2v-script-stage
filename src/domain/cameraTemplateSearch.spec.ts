import { describe, it, expect } from 'vitest'
import {
  CAMERA_TEMPLATES,
  CAMERA_CATEGORIES,
  CAMERA_CATEGORY_LABELS
} from '@/data/cameraTemplates'
import type { CameraTemplate } from '@/data/cameraTemplates'
import {
  normalizeText,
  scoreCameraTemplate,
  searchCameraTemplates,
  tokenizeQuery
} from './cameraTemplateSearch'

const LABELS: Record<string, string> = { 单运镜: '02 单运镜', 公式: '01 公式骨架' }

function tpl(patch: Partial<CameraTemplate>): CameraTemplate {
  return { c: '单运镜', t: '', k: '', p: '', s: '', tag2: '', ...patch }
}

const ITEMS: CameraTemplate[] = [
  tpl({ t: '缓慢推进', k: '推', p: 'Camera: slow push in toward the subject, keep framing stable.' }),
  tpl({ t: 'Orbit around the product', k: '环绕', p: 'A 360 orbit shot, product stays centered.' }),
  tpl({ t: 'Dolly in on a face', k: '推近', p: 'Dolly in at a steady pace, end on a close-up.' }),
  tpl({ c: '公式', t: '极简公式', k: '公式', p: 'Subject + Action + Environment + Camera + Lighting.' })
]

describe('镜头模板模糊搜索', () => {
  it('空查询按原顺序返回全部', () => {
    expect(searchCameraTemplates(ITEMS, '', '', LABELS)).toEqual(ITEMS)
  })

  it('空查询也遵守分类过滤', () => {
    const rows = searchCameraTemplates(ITEMS, '', '公式', LABELS)
    expect(rows).toHaveLength(1)
    expect(rows[0].t).toBe('极简公式')
  })

  it('正文里的精确子串能搜到', () => {
    const rows = searchCameraTemplates(ITEMS, 'close-up', '', LABELS)
    expect(rows.map((r) => r.t)).toContain('Dolly in on a face')
  })

  it('多个关键词是 AND，不是各自捞一堆', () => {
    expect(searchCameraTemplates(ITEMS, 'dolly slow', '', LABELS)).toHaveLength(0)
    const rows = searchCameraTemplates(ITEMS, 'dolly face', '', LABELS)
    expect(rows.map((r) => r.t)).toEqual(['Dolly in on a face'])
  })

  it('中文词能通过同义变体找到英文模板', () => {
    const rows = searchCameraTemplates(ITEMS, '环绕', '', LABELS)
    expect(rows.map((r) => r.t)).toContain('Orbit around the product')
  })

  it('漏一个字母也能靠子序列匹配找到', () => {
    const rows = searchCameraTemplates(ITEMS, 'doly', '', LABELS)
    expect(rows.map((r) => r.t)).toContain('Dolly in on a face')
  })

  it('标题命中排在只命中正文的前面', () => {
    const rows = searchCameraTemplates(ITEMS, 'dolly', '', LABELS)
    expect(rows[0].t).toBe('Dolly in on a face')
  })

  it('完全不沾边时返回空，评分是 -1', () => {
    expect(searchCameraTemplates(ITEMS, '九霄云外拖拉机', '', LABELS)).toEqual([])
    expect(scoreCameraTemplate(ITEMS[0], tokenizeQuery('九霄云外拖拉机'), '02 单运镜')).toBe(-1)
  })

  it('tokenizeQuery 会带出中英同义变体并去掉空白', () => {
    const [tk] = tokenizeQuery('  环绕  推近 ')
    expect(tk.text).toBe('环绕')
    expect(tk.variants).toContain('orbit')
    expect(normalizeText('  A   B ')).toBe('a b')
  })
})

describe('通用镜头指令库', () => {
  const hit = (q: string) =>
    searchCameraTemplates(CAMERA_TEMPLATES, q, '', CAMERA_CATEGORY_LABELS)

  // 这次清洗的硬约束：任何一条混进具体剧情、槽位或声音描述，都算回退。
  it('150 条 14 类，分组、别名、来源、标签齐全', () => {
    expect(CAMERA_TEMPLATES).toHaveLength(150)
    expect(CAMERA_CATEGORIES).toHaveLength(14)
    for (const t of CAMERA_TEMPLATES) {
      expect(CAMERA_CATEGORIES).toContain(t.c)
      expect(CAMERA_CATEGORY_LABELS[t.c], t.c).toBeTruthy()
      expect(t.t && t.k && t.s && t.tag2, t.t).toBeTruthy()
      expect([
        '实测稳定', '进阶', '高风险', '官方示例', '景别机位', '对称补齐',
        '官方词表', '官方案例', 'H3 实测', '打斗规范', '打斗实测', '打斗高风险'
      ]).toContain(t.tag2)
    }
  })

  // 网络扩充新增的 3 个分类专门承接 H3 官方词表里旧库缺的维度。
  it('幅度与速度 / 落点与收尾 / 抖动与滚转 三类都有条目', () => {
    for (const c of ['pace', 'land', 'shake']) {
      expect(CAMERA_CATEGORIES, c).toContain(c)
      expect(CAMERA_TEMPLATES.filter((t) => t.c === c).length, c).toBeGreaterThan(0)
    }
  })

  // 打斗批次单独成类，弹窗里能一键筛出；这批资料原文全是招式与特效，
  // 最容易回退的就是把「谁打了谁」「火花」「慢动作」写回镜头描述字段。
  it('打斗与动作 32 条，正文仍是纯摄影机语言', () => {
    expect(CAMERA_CATEGORIES).toContain('combat')
    expect(CAMERA_CATEGORY_LABELS.combat).toBe('打斗与动作')
    const fight = CAMERA_TEMPLATES.filter((t) => t.c === 'combat')
    expect(fight).toHaveLength(32)
    const combatBanned = /拳|腿|刀|剑|枪|招|击中|命中|击飞|敌人|对手|胜者|武侠|武士|忍者|机械|火花|尘土|血液|慢动作|切镜|硬切|时间戳|@|\[|\]/
    for (const t of fight) {
      expect(combatBanned.test(t.p), `${t.t}: ${t.p}`).toBe(false)
      expect(/F\d+/.test(t.s), `打斗条目缺 F 来源: ${t.t}`).toBe(true)
      expect(/[#W]\d/.test(t.s), `打斗条目混进别批来源: ${t.t}`).toBe(false)
      expect(['打斗规范', '打斗实测', '打斗高风险']).toContain(t.tag2)
    }
    expect(hit('打斗').length).toBeGreaterThanOrEqual(32)
  })

  it('每条都是选中即用的纯镜头描述：无占位符、具体主体、音频对白', () => {
    const banned = /[\[\]<>@]|\(S\d\)|Shot\s?\d|00:\d|fps|音频|音效|对白|台词|旁白|口型|参考图|音色|字幕|BGM|Sound|保持身份|服装不变|Logo|品牌|冰湖|红屋|厨房|腕表|小提琴|灯塔|舞台|走廊|沙漠|雨夜|夜市|咖啡|画廊|公园|护士|狐狸|宇航员|便利店|医院|竹林/i
    const texts = new Set<string>()
    for (const t of CAMERA_TEMPLATES) {
      expect(t.p.length, t.t).toBeLessThanOrEqual(46)
      expect(t.p.endsWith('。'), t.t).toBe(true)
      expect(banned.test(t.p), `${t.t}: ${t.p}`).toBe(false)
      expect(texts.has(t.p), `重复正文: ${t.p}`).toBe(false)
      texts.add(t.p)
      // 三批来源：清洗 69 条用手册 #索引；官方扩充 49 条用 W 编号（18 份）；
      // 打斗扩充 32 条用 F 编号（12 份 H3 打斗资料）。
      const web = [...t.s.matchAll(/W(\d+)/g)].map((m) => Number(m[1]))
      const fight = [...t.s.matchAll(/F(\d+)/g)].map((m) => Number(m[1]))
      expect(/#[0-9]+/.test(t.s) || web.length > 0 || fight.length > 0, `缺来源: ${t.t}`).toBe(true)
      for (const m of t.s.matchAll(/#(\d+)/g)) {
        expect(Number(m[1]), `手册来源越界: ${t.t}`).toBeLessThan(322)
      }
      for (const n of web) {
        expect(n, `H3 来源越界: ${t.t}`).toBeGreaterThan(0)
        expect(n, `H3 来源越界: ${t.t}`).toBeLessThanOrEqual(18)
      }
      for (const n of fight) {
        expect(n, `H3 打斗来源越界: ${t.t}`).toBeGreaterThan(0)
        expect(n, `H3 打斗来源越界: ${t.t}`).toBeLessThanOrEqual(12)
      }
    }
  })

  it('中英 / 漏字 / 多词查询都落在合理范围', () => {
    expect(hit('环绕').length).toBeGreaterThan(3)
    expect(hit('orbit').length).toBeGreaterThan(3)
    expect(hit('doly').length).toBeGreaterThan(0)
    expect(hit('推 dolly').length).toBeLessThan(hit('推').length)
    expect(hit('推').length).toBeLessThan(CAMERA_TEMPLATES.length / 2)
    expect(hit('九霄云外拖拉机')).toEqual([])
  })

  // 标题是列表里唯一能区分相邻条目的东西，也是搜索权重最高的字段。
  // 重新起名时最容易出的事：两条撞名、标题长到把卡片挤成两行、或干脆照抄正文。
  it('150 条标题短、唯一、不带标点，也不是正文的复制', () => {
    const titles = new Set<string>()
    for (const t of CAMERA_TEMPLATES) {
      expect(t.t.length, t.t).toBeGreaterThanOrEqual(2)
      expect(t.t.length, t.t).toBeLessThanOrEqual(12)
      expect(/[\[\]<>@，。；：、,.!?]/.test(t.t), t.t).toBe(false)
      expect(titles.has(t.t), `标题重复: ${t.t}`).toBe(false)
      expect(t.t, t.t).not.toBe(t.p.replace(/。$/, ''))
      titles.add(t.t)
    }
    expect(titles.size).toBe(150)
  })

  // 换标题时最怕「词还在，却搜不到了」：旧说法（焦点转移、反向、希区柯克、
  // 无人机）和常见运镜词都必须至少命中一条，交给别名与同义词兜住。
  it('常见运镜词与旧说法都还能搜到', () => {
    const must = [
      '固定', '锁定', '推', '拉', '摇', '甩镜', '移轨', '跟拍', '上升', '下降',
      '环绕', '变焦', '焦点转移', '反向', '特写', '俯拍', '仰拍', '一镜到底',
      'POV', '无人机', '希区柯克', '斯坦尼康', '匀速', '居中',
      // 网络扩充带进来的新维度：中文口语与 H3 官方英文术语都要能命中
      '抖动', '滚转', '幅度', '慢速', '快速', '落点', '收尾', '出画', '视差',
      '微距', '中远景', '极远景', '全身', '眼高', '胸高', '腰高', '水位',
      '三分线', '正面构图', '三分之四', '长焦', '近距对焦', '水平线',
      'shake', 'roll', 'amplitude', 'landing', 'macro', 'parallax',
      'chest height', 'waist height', 'medium-wide', 'three-quarter',
      // 打斗批次：中文口语、H3 打斗 prompt 原文术语、改写后的摄影机新词
      '打斗', '格斗', '武打', '动作戏', '对战', '冲击', '急推', '骤停', '贴身',
      '绕弧', '震动', '深焦', '遮挡', '轴线', '变速', '定格', '多人',
      'combat', 'fight', 'battle', 'counter-orbit', 'whip pan', 'impact',
      'crash push', 'snap zoom', 'deep focus', 'obstruction reveal'
    ]
    for (const q of must) {
      expect(hit(q).length, `搜「${q}」无结果`).toBeGreaterThan(0)
    }
    expect(hit('九霄云外拖拉机')).toEqual([])
  })

  // 扩库最容易出的事：新条目和旧条目正文撞车，或标题撞名。
  // 生成器脚本里已有硬校验，这里再兜一次，防止有人手改数据文件。
  it('150 条正文互不重复，三批来源编号各自独立', () => {
    const texts = new Set(CAMERA_TEMPLATES.map((t) => t.p))
    expect(texts.size).toBe(150)
    const web = CAMERA_TEMPLATES.filter((t) => /W\d+/.test(t.s))
    expect(web.length).toBe(49)
    for (const t of web) {
      expect(/[#F]\d/.test(t.s), `官方扩充混进别批来源: ${t.t}`).toBe(false)
    }
    const fight = CAMERA_TEMPLATES.filter((t) => /F\d+/.test(t.s))
    expect(fight.length).toBe(32)
    for (const t of fight) {
      expect(t.c, `打斗条目不在 combat: ${t.t}`).toBe('combat')
      expect(/[#W]\d/.test(t.s), `打斗条目混进别批来源: ${t.t}`).toBe(false)
    }
    expect(CAMERA_TEMPLATES.filter((t) => /#\d/.test(t.s))).toHaveLength(69)
  })
})
