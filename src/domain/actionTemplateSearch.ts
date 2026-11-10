/**
 * 招式 / 动作分镜模板库的模糊搜索（纯函数，不碰 UI）。
 *
 * 匹配规则和镜头库（cameraTemplateSearch.ts）完全一致：多词 AND、中英同义、
 * 短字段逐词子序列容错、命中位置决定排序、空查询保持库里的教学顺序。
 * 这里刻意**不共用**同义词表 —— 招式词（鞭腿 / roundhouse）和运镜词
 * （环绕 / orbit）是两套完全不同的词汇，合成一张表会互相污染搜索结果。
 * 两份库的数据与搜索各自独立，只共用数据结构与打分口径。
 */
import type { ActionTemplate } from '@/data/actionTemplates'

/** 常见招式口语说法、H3 打斗 prompt 的英文原文、以及改写后留下的新词 */
const SYNONYMS: Record<string, string[]> = {
  打斗: ['combat', 'fight', 'battle', 'action scene', '格斗', '武打', '对战', '动作戏'],
  格斗: ['combat', 'fight', '打斗', 'martial arts'],
  武打: ['martial arts', 'wushu', '打斗', 'combat'],
  动作: ['action', 'movement', 'choreography', '招式', '动作戏'],
  招式: ['technique', 'move', 'strike', '动作', '招数'],
  招数: ['technique', 'combo', '招式'],
  拳: ['punch', 'fist', 'strike', '出拳', '打'],
  出拳: ['punch', 'jab', 'straight', '直拳', 'hook', '勾拳'],
  直拳: ['jab', 'straight punch', 'cross', '直线拳', '中线'],
  刺拳: ['jab', 'double jab', '直刺'],
  勾拳: ['hook', 'body shot', '摆拳', '侧击'],
  崩拳: ['short punch', 'close-range', '贴身短打'],
  掌: ['palm strike', 'palm push', '掌推', '掌根'],
  靠撞: ['shoulder check', 'body check', '铁山靠', '撞入'],
  重击: ['power shot', 'heavy blow', 'hard hit', '后手'],
  腿: ['kick', 'leg', '腿法', 'kicking'],
  鞭腿: ['roundhouse', 'high kick', 'high roundhouse', '高位'],
  扫腿: ['low sweep', 'sweep', '扫堂腿', '扫倒'],
  飞踢: ['flying kick', 'jump kick', '腾空'],
  回旋踢: ['spinning kick', 'spinning heel kick', '旋身'],
  下劈: ['axe kick', 'downward kick', '劈落'],
  膝: ['knee', 'knee strike', 'clinch', '膝撞'],
  肘: ['elbow', 'elbow strike', '横肘'],
  接腿: ['catch kick', 'leg catch', '接腿摔', '托腿'],
  闪避: ['dodge', 'evade', 'slip', 'duck', 'near miss', '躲避', '让开'],
  险闪: ['near miss', 'graze', '擦过', '近失'],
  近失: ['near miss', 'graze', 'blade graze', '擦过'],
  下潜: ['duck', 'duck under', '屈膝'],
  后仰: ['lean back', 'back bend', 'recoil', '后折'],
  格挡: ['block', 'parry', 'guard', '横挡', '挡'],
  反切: ['counter cut', 'counter', '反切'],
  反切回击: ['counter', 'block and counter', '防反'],
  卸力: ['redirection', 'redirect', 'parry', '导力', '引向'],
  导力: ['redirection', 'redirect', '卸力'],
  摔投: ['throw', 'takedown', 'grapple', '摔出', '投'],
  擒拿: ['grab', 'grapple', 'wrist lock', '抓腕', '拿'],
  抓腕: ['wrist grab', 'wrist lock', '拧腕'],
  过肩摔: ['shoulder throw', 'over the shoulder', 'takedown'],
  接腿摔: ['catch and throw', 'leg catch', '接腿'],
  挣脱: ['escape', 'break free', '脱出', '翻出去'],
  压制: ['pin', 'hold down', '压到低位'],
  器械: ['weapon', 'blade', 'sword', 'swordplay', '兵刃', '持械', '械'],
  兵刃: ['weapon', 'blade', '器械'],
  劈: ['slash', 'cut', '斩', '斜劈', '横切'],
  刺: ['thrust', 'stab', '直刺', '直刺三下'],
  缴械: ['disarm', 'weapon loss', '落械', '拨落'],
  交叉锁: ['blade bind', 'bind', '交叉', '僵持'],
  弹开: ['rebound', 'bounce off', 'clash', '对撞'],
  击飞: ['knockback', 'launch', 'blown back', '飞出', '腾空后飞'],
  受击: ['impact', 'recoil', 'hit reaction', '中招', '命中'],
  后坐: ['recoil', 'impact', '受击'],
  踉跄: ['stagger', 'stumble', '横踉'],
  翻滚: ['roll', 'tumble', '侧滚', '团身'],
  卸力起身: ['roll', 'get up', '翻滚', '起身'],
  重心: ['weight transfer', 'center of gravity', 'balance', '重心转移', '压住重心'],
  平衡: ['balance', 'landing', '稳住', '回稳'],
  落地: ['landing', 'land', '着地', '落稳'],
  硬抗: ['tank', 'absorb', '硬接', '不闪不避'],
  连锁: ['chain reaction', 'collision', '撞退', '带倒'],
  连招: ['combination', 'combo', 'chain', '连击', '连打', '无缝'],
  连击: ['combination', 'combo', '连招'],
  攻防: ['attack and defense', 'turn taking', 'block and counter', '互换', '轮换'],
  防反: ['counter', 'block and counter', '反击', '回击'],
  反击: ['counter', 'counterattack', '防反', '回击'],
  轮换: ['turn taking', 'alternating', '交替', '攻守'],
  留白: ['room between hits', 'pause', 'beat', '停半拍', '留白'],
  变速: ['tempo shift', 'speed ramp', '节奏', '先慢后快'],
  节奏: ['tempo', 'rhythm', 'pacing', '拍'],
  追击: ['relentless re-entry', 'pressure', '连压', '逼退'],
  虚晃: ['feint', 'fake', '骗重心', '虚实'],
  试探: ['probe', 'probing step', 'footwork', '试距'],
  步法: ['footwork', 'evasive footwork', 'triangular footwork', '滑步', '碎步'],
  三角步: ['triangular footwork', 'angle', '折线'],
  内线: ['inside line', 'step inside', '切入', '贴进'],
  转肩: ['shoulder turn', 'hip rotation', '转髋', '转腰'],
  蹬地: ['lunge', 'push off', '突进', '前冲'],
  重踏: ['foot plant', 'stomp', '踩踏定势'],
  群战: ['group fight', 'multiple attackers', 'group battle', '围攻', '多人'],
  围攻: ['surrounded', 'group battle', '合围', '围拢'],
  分层: ['foreground background layers', 'depth', '前后排', '侧翼'],
  多主体: ['multiple subjects', 'group', '多人', '数名'],
  对峙: ['standoff', 'face-off', 'stare down', '僵持', '蓄势'],
  起势: ['guard', 'fighting stance', 'opening', '戒备', '蓄力'],
  收势: ['reset', 'finish', 'ending', '收招', '收尾', '收住架势'],
  僵持: ['standoff', 'unresolved', '未揭胜负'],
  未完: ['end mid-exchange', 'unresolved', '留白', '不交代结果'],
  弹开回稳: ['rebound', 'recoil', '弹开'],
  高风险: ['complex', 'multi-person', 'knockback', '高风险', '实测高风险'],
  实测: ['tested', '作者实测', '实测高风险', '实测警示', '独立复测', '成品复盘'],
  复测: ['retest', '独立复测', '跨模型复测', '已有人复测'],
  成品: ['成品复盘', '实做', '跑通'],
  复盘: ['成品复盘', 'postmortem', '翻车'],
  案例: ['案例收录', '公开案例', 'prompt 案例'],
  证据: ['实践证据', '原文摘录', 'provenance', '可核对', '实测', '复测', '原文', '翻车'],
  实践: ['实践证据', 'tested', '实测', '复测'],
  tested: ['实测', '作者实测', '独立复测', '成品复盘'],
  retest: ['复测', '独立复测', '跨模型复测'],
  原文: ['原文摘录', '逐字', 'prompt 原文'],
  翻车: ['实测高风险', '实测警示', '失败', '不稳'],
  踩坑: ['实测高风险', '实测警示', '翻车', '规避'],
  写实: ['grounded', 'realistic body mechanics', '不浮空', '贴地'],
  同时: ['simultaneous', 'at once', '两侧', '同时'],
  落空: ['missed strike', 'whiff', '走空', '收势不及'],

  /* 特效批（fx*）：这批正文只用中性锚点（光流 / 粒子 / 碎屑 / 波纹 / 残影），
   * 具体元素、颜色、材质留给 sw 可替换槽。下面的同义词只负责「找得到」，
   * 不把任何具体特效写进搜索层，避免污染写实批的结果。
   * 注意「特效」不进 BROAD_WORDS：它是筛选词，命中分类名带「特效」的 8 类。 */
  特效: ['vfx', 'visual effects', 'energy fx', 'particle fx', '光效', '异能'],
  vfx: ['特效', 'visual effects', 'energy fx', 'particle fx', '光效'],
  异能: ['superpower', 'energy', '特效'],
  能量: ['energy', 'power', 'aura', 'charge', '光流', '蓄能'],
  蓄能: ['charge up', 'power up', 'energy build', '凝聚', '附能'],
  附能: ['energy coating', 'empower', 'charge up', '械身走光'],
  粒子: ['particle', 'particles', 'motes', 'dust', '碎光', '光点'],
  光点: ['sparks', 'light particles', 'motes', '粒子'],
  冲击波: ['shockwave', 'blast wave', 'ring blast', '环形波', '气浪'],
  环形波: ['shockwave', 'circular shockwave', 'ring wave', '冲击波'],
  环波: ['shockwave', 'ring wave', '冲击波', '环形波'],
  气浪: ['air blast', 'pressure wave', 'shockwave', '尘浪'],
  残影: ['afterimage', 'afterimages', 'ghost trail', '虚影', '拖尾'],
  拖尾: ['trail', 'motion trail', 'speed trail', '光尾', '残影'],
  光尾: ['afterimage trail', 'motion trail', '拖尾'],
  光轨: ['light trail', 'energy arc', 'trail', '弧形'],
  护盾: ['shield', 'barrier', 'energy shield', '光罩', '光幕'],
  shield: ['护盾', '光罩', '光幕', 'barrier'],
  barrier: ['护盾', '光罩', '光幕', 'shield'],
  光罩: ['shield', 'barrier', 'aura', '光幕'],
  光幕: ['barrier', 'energy wall', '护盾'],
  凝滞: ['freeze', 'time stop', 'frozen', '悬停', '骤停'],
  骤停: ['sudden stop', 'freeze', 'pause', '急停'],
  爆发: ['burst', 'eruption', 'explosion', 'release', '外放'],
  碎屑: ['debris', 'fragments', 'rubble', '石屑', '尘片'],
  波纹: ['ripple', 'distortion', 'heat haze', '涟漪', '扭曲'],
  涟漪: ['ripple', 'ripples', '波纹'],
  光刃: ['energy blade', 'energy crescent', 'arc slash', '剑气'],
  余辉: ['afterglow', 'residual glow', 'powered-up', '余烬'],
  余烬: ['embers', 'fading particles', '余辉']
}

export function normalizeActionText(s: string): string {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim()
}

export interface ActionSearchToken {
  /** 原词（归一化后） */
  text: string
  /** 原词 + 同义变体，都已归一化 */
  variants: string[]
}

/** 把查询串拆成 AND 的一组词，每个词带同义扩展 */
export function tokenizeActionQuery(query: string): ActionSearchToken[] {
  const words = normalizeActionText(query).split(' ').filter(Boolean)
  return words.map((text) => {
    const variants = [text]
    for (const v of SYNONYMS[text] ?? []) {
      const n = normalizeActionText(v)
      if (n && !variants.includes(n)) variants.push(n)
    }
    return { text, variants }
  })
}

/** q 的字符能否在 text 里按顺序全部找到（中间允许夹别的字符） */
function isSubsequence(q: string, text: string): boolean {
  let i = 0
  for (let j = 0; j < text.length && i < q.length; j++) {
    if (text[j] === q[i]) i++
  }
  return i === q.length
}

/**
 * 漏字容错只在一个「词」内发生：切成词再比，避免短查询跨多个词凑字母。
 * （镜头库里搜 POV 曾误命中 pull out / level，这条规则就是那次修出来的。）
 */
function fuzzyMetaHit(q: string, fields: string[]): boolean {
  if (q.length < 3 || q.includes(' ')) return false
  for (const field of fields) {
    for (const word of field.split(/[^a-z0-9\u4e00-\u9fa5]+/).filter(Boolean)) {
      if (word.length > q.length * 3 + 2) continue
      if (isSubsequence(q, word)) return true
    }
  }
  return false
}

/**
 * 证据类查询词才去翻 q 原文摘录 / ev 实践结论。
 * 这两段文字很长、还带具体人物场景，若和标题别名一样参与全词匹配，
 * 会把「粒子」「冲击波」这类普通招式词的搜索结果撑得又宽又乱。
 */
const EVIDENCE_WORDS = new Set([
  '实测', '复测', '成品', '复盘', '案例', '证据', '实践', '原文',
  '翻车', '踩坑', '参数', 'retest', 'tested', 'provenance'
])

/** 一条模板对一组关键词的得分；-1 = 不匹配 */
export function scoreActionTemplate(
  t: ActionTemplate,
  tokens: ActionSearchToken[],
  categoryLabel: string
): number {
  if (!tokens.length) return 0
  const fields = [t.t, t.k, categoryLabel, t.s, t.tag2].map(normalizeActionText)
  const title = fields[0]
  const meta = fields.join(' ')
  const body = normalizeActionText(t.p)
  const evidence = [t.q ?? '', t.ev ?? ''].map(normalizeActionText).join(' ')
  let score = 0
  for (const token of tokens) {
    let best = 0
    for (const v of token.variants) {
      if (!v) continue
      if (title.includes(v)) best = Math.max(best, 30)
      else if (meta.includes(v)) best = Math.max(best, 18)
      else if (body.includes(v)) best = Math.max(best, 8)
      else if (fuzzyMetaHit(v, fields)) best = Math.max(best, 10)
      else if (EVIDENCE_WORDS.has(token.text) && evidence.includes(v)) best = Math.max(best, 6)
    }
    if (!best) return -1
    score += best
  }
  return score
}

/**
 * 总括词：搜「打斗」的人其实是在说「把动作库打开看看」，不是要找某条含
 * 「打斗」两个字的模板（库里正文刻意不写这种空话）。这类词当成不参与过滤的
 * 修饰词丢掉，只留下真正限定招式的词；全都丢光时就按分类返回全库原顺序。
 * 这样「打斗」能列出全库，「打斗 腿法」也能正常收窄到腿法那几类。
 */
const BROAD_WORDS = new Set([
  '打斗', '格斗', '武打', '对战', '动作戏', 'combat', 'fight', 'battle',
  'action', '招式', '动作', '模板'
])

/** 按分类 + 模糊查询筛模板，有查询时按相关度排序 */
export function searchActionTemplates(
  items: ActionTemplate[],
  query: string,
  category: string,
  labels: Record<string, string>
): ActionTemplate[] {
  const tokens = tokenizeActionQuery(query).filter((t) => !BROAD_WORDS.has(t.text))
  if (!tokens.length) {
    return category && category !== '全部'
      ? items.filter((t) => t.c === category)
      : items.slice()
  }
  const rows: Array<{ t: ActionTemplate; score: number; i: number }> = []
  items.forEach((t, i) => {
    if (category && category !== '全部' && t.c !== category) return
    const score = scoreActionTemplate(t, tokens, labels[t.c] ?? t.c)
    if (score < 0) return
    rows.push({ t, score, i })
  })
  rows.sort((a, b) => b.score - a.score || a.i - b.i)
  return rows.map((r) => r.t)
}
