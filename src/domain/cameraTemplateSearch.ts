/**
 * 镜头模板库的模糊搜索（纯函数，不碰 UI）。
 *
 * 库里是一百多条通用中文镜头短句，中英术语放在别名里：搜「环绕」的人想找的
 * 往往是标着 orbit / arc 的那条，搜「推」想找 push in。只做 includes 的话，
 * 一半条目等于搜不到。所以这里做三件事：
 *   1. 关键词按空格拆，多个词之间是 AND（越搜越窄，不是越搜越宽）；
 *   2. 每个词带一组中英同义变体，任一变体命中就算这个词命中；
 *   3. 短字段（标题 / 别名 / 分类 / 出处 / 标签）允许「字符按顺序出现」的
 *      子序列匹配，容忍漏字、插字、拼写差一个字母；正文只在精确子串时命中。
 *
 * 命中位置决定排序：标题 > 别名/分类 > 正文，子序列兜底排在精确之后。
 * 空查询按分类过滤后保持原顺序（分组顺序即「固定 → 推 → 拉 → …」的教学顺序）。
 */
import type { CameraTemplate } from '@/data/cameraTemplates'

/** 同一个运镜/概念在库里的中英写法，搜其中一种都要能找到另一种 */
const SYNONYMS: Record<string, string[]> = {
  推: ['推近', '推进', 'push in', 'push forward', 'dolly in', 'push-in'],
  拉: ['拉远', '后拉', 'pull out', 'pull back', 'pullback', 'dolly out'],
  摇: ['摇镜', '横摇', 'pan', 'pan left', 'pan right', 'whip pan'],
  上摇: ['tilt up', '向上摇'],
  下摇: ['tilt down', '向下摇'],
  移: ['平移', '移轨', '轨道', 'truck', 'tracking', 'dolly', 'lateral'],
  环绕: ['绕拍', 'orbit', 'arc', '360'],
  固定: ['固定机位', '锁定', 'locked', 'static', 'tripod'],
  锁定: ['固定机位', 'locked framing', 'static', '不移动'],
  手持: ['handheld', 'hand-held'],
  俯拍: ['俯视', 'top down', 'overhead', 'high angle'],
  仰拍: ['低角度', 'low angle'],
  特写: ['close-up', 'closeup', 'close up'],
  近景: ['medium close', 'close shot'],
  远景: ['wide shot', 'establishing shot', 'long shot'],
  全景: ['wide', 'establishing'],
  过肩: ['over-the-shoulder', 'ots'],
  运镜: ['camera movement', 'camera move', 'camera motion', '镜头运动'],
  景别: ['framing', 'shot size', '取景'],
  机位: ['angle', 'camera position', '机位'],
  聚焦: ['rack focus', 'focus pull', '焦点转移', '移焦'],
  // 标题改成「前景移焦至主体」后，旧说法仍要能搜到：命中别名里的 rack focus。
  焦点转移: ['rack focus', 'focus pull', '移焦'],
  反向: ['reverse', '逆时针', 'counter-orbit', '反向绕行'],
  变焦: ['zoom', 'zoom in', 'zoom out', 'crash zoom', 'dolly zoom'],
  希区柯克: ['dolly zoom', 'vertigo', '推轨变焦', '后撤变焦'],
  升降: ['crane', 'jib', 'pedestal', '上升', '下降'],
  跟拍: ['follow shot', 'follow', 'tracking shot', 'tracking'],
  斯坦尼康: ['steadicam', 'gimbal'],
  pov: ['first person', '第一人称', '主观镜头'],
  荷兰角: ['dutch angle', 'roll', '倾斜'],
  甩镜: ['whip pan', 'whip', '快速右摇', 'vertical whip climb', 'double whip pan'],
  一镜到底: ['one take', 'oner', 'continuous shot', 'single take'],
  匀速: ['constant speed', 'steady', '恒速'],
  起幅: ['hold then move', '开场停留'],
  复合: ['sequential', 'then', '依次'],
  实测: ['tested', '实测稳定'],
  高风险: ['dolly zoom', 'orbit 360', 'vertigo'],
  稳定: ['实测稳定', 'locked', 'static'],
  机位不动: ['static', 'locked', '固定机位'],
  // 网络扩充带进来的 H3 官方维度与新分类，旧说法也要能搜到英文原文。
  抖动: ['shake', 'shake slightly', 'shake strongly', '机身抖动', '手持抖动', 'impact shake', 'camera shake'],
  滚转: ['roll', 'roll clockwise', 'roll counterclockwise', '倾斜', '荷兰角'],
  幅度: ['amplitude', 'small amplitude', 'large amplitude', '大幅', '小幅'],
  慢速: ['at slow speed', 'slow speed', '缓慢'],
  快速: ['at fast speed', 'fast speed', '甩镜'],
  速度: ['speed', 'slow speed', 'fast speed', '匀速'],
  落点: ['landing', 'toward', 'revealing', 'ending state', '结束构图', '收尾'],
  收尾: ['ending', 'ending state', 'ending composition', '落点'],
  出画: ['exits the frame', 'exit frame', '走出画面'],
  视差: ['parallax', '前后景', 'spatial displacement'],
  微距: ['macro', 'extreme close-up', '极近特写'],
  中远景: ['medium-wide', 'medium wide shot', 'opening framing'],
  极远景: ['extreme wide', 'ultra wide'],
  全身: ['full-body', 'full body shot', '全身景别'],
  眼高: ['eye level', 'eye-level', '视线等高'],
  胸高: ['chest height'],
  腰高: ['waist height'],
  水位: ['water level', 'ground level', '低机位'],
  三分线: ['rule of thirds', 'right third', 'lower third', '三分之一'],
  正面构图: ['front-facing', 'front facing', 'hero composition'],
  三分之四: ['three-quarter', 'three quarter'],
  长焦: ['telephoto', 'telephoto adjustment', '焦点'],
  近距对焦: ['close-focus', 'close focus', 'crisp focus'],
  水平线: ['level', 'locked wide lens', '不倾斜'],
  // 打斗批次：分类名「打斗与动作」本身就能命中「打斗」，这里补的是口语说法、
  // H3 打斗 prompt 里的英文原文，以及从招式改写成摄影机语言后留下的新词。
  打斗: ['combat', 'fight', 'battle', 'action scene', '格斗', '武打', '动作戏', '对战'],
  格斗: ['combat', 'fight', '打斗', 'martial arts'],
  武打: ['martial arts', 'wushu', '打斗', 'combat'],
  动作戏: ['action scene', 'action sequence', 'combat', '打斗'],
  对战: ['duel', 'combat', '打斗'],
  // 库里别名统一用 combat，但 H3 打斗 prompt 里 fight / battle 一样常见。
  fight: ['combat', 'battle', '打斗', 'duel'],
  battle: ['combat', 'fight', '打斗'],
  combat: ['fight', 'battle', '打斗'],
  冲击: ['impact', 'impact push-in', 'impact shake', 'crash', 'contact'],
  急推: ['crash push', 'impact push-in', 'snap zoom in', '急速推'],
  骤停: ['sudden stop', 'freeze beat', '急停', '定格'],
  贴身: ['chest-height', 'combat handheld', 'intimate handheld', '贴身跟拍'],
  绕弧: ['arc', 'counter-orbit', 'short arc', 'orbit'],
  震动: ['shake', 'impact shake', 'camera shake', '抖动'],
  深焦: ['deep focus', 'split lens', '前后景清晰'],
  遮挡: ['obstruction reveal', 'reveal', '前景遮挡'],
  轴线: ['axis', 'single axis', 'no axis switch', '不越轴'],
  变速: ['speed ramp', 'time remap', 'slow then fast', '节奏'],
  定格: ['freeze frame', 'freeze beat', 'hold', '停住'],
  多人: ['group orbit', 'multiple subjects', 'overhead', '站位']
}

export function normalizeText(s: string): string {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim()
}

export interface SearchToken {
  /** 原词（归一化后） */
  text: string
  /** 原词 + 同义变体，都已归一化 */
  variants: string[]
}

/** 把查询串拆成 AND 的一组词，每个词带同义扩展 */
export function tokenizeQuery(query: string): SearchToken[] {
  const words = normalizeText(query).split(' ').filter(Boolean)
  return words.map((text) => {
    const variants = [text]
    for (const v of SYNONYMS[text] ?? []) {
      const n = normalizeText(v)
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
 * 漏字容错只在一个「词」内发生。
 *
 * 早先是在拼好的整条 meta 上做子序列，结果搜 POV 能命中「pull out / level」：
 * p 取 pull、o 取 out、v 取 level，三个字母跨了三个词凑出来。库精简成短句后
 * 这种误报很明显，所以切成词再比，并限制词长，避免短查询在长词里瞎凑。
 * 多词变体（one take / first person）不走这条路，交给精确子串。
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

/** 一条模板对一组关键词的得分；-1 = 不匹配 */
export function scoreCameraTemplate(
  t: CameraTemplate,
  tokens: SearchToken[],
  categoryLabel: string
): number {
  if (!tokens.length) return 0
  const fields = [t.t, t.k, categoryLabel, t.s, t.tag2].map(normalizeText)
  const title = fields[0]
  const meta = fields.join(' ')
  const body = normalizeText(t.p)
  let score = 0
  for (const token of tokens) {
    let best = 0
    for (const v of token.variants) {
      if (!v) continue
      if (title.includes(v)) best = Math.max(best, 30)
      else if (meta.includes(v)) best = Math.max(best, 18)
      else if (body.includes(v)) best = Math.max(best, 8)
      else if (fuzzyMetaHit(v, fields)) best = Math.max(best, 10)
    }
    if (!best) return -1
    score += best
  }
  return score
}

/** 按分类 + 模糊查询筛模板，有查询时按相关度排序 */
export function searchCameraTemplates(
  items: CameraTemplate[],
  query: string,
  category: string,
  labels: Record<string, string>
): CameraTemplate[] {
  const tokens = tokenizeQuery(query)
  const rows: Array<{ t: CameraTemplate; score: number; i: number }> = []
  items.forEach((t, i) => {
    if (category && category !== '全部' && t.c !== category) return
    const score = scoreCameraTemplate(t, tokens, labels[t.c] ?? t.c)
    if (score < 0) return
    rows.push({ t, score, i })
  })
  if (tokens.length) rows.sort((a, b) => b.score - a.score || a.i - b.i)
  return rows.map((r) => r.t)
}
