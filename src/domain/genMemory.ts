/**
 * 出图槽位「上一次跑成什么样」的记忆。
 *
 * 点开「重新生成 / 编辑」时，人期待的是**接着上一次改**：提示词还是那句
 * （可能手改过），参考图还是那几张。但提示词模板是**按现在的段字段现拼**的，
 * 出了图再进来，看到的是重新拼过的一句，手改的部分没了 —— "编辑"于是变成
 * "从头再写一遍"。这里把每跑成一次的样子记下来，下次进同一个槽位先铺它。
 *
 * 记的是**槽位**不是素材 id：重出一张会换素材 id，槽位没变。
 *
 * 存 localStorage 而不是项目数据：它只是界面记忆 —— 记不住（隐私模式、
 * 换了机器）最多是回到老样子，不会让任何产物出错，也就不该污染项目文件。
 */
import type { ID } from './types'

export interface GenMemory {
  /** 当时框里那句正文（不含参考图点名 —— 点名每次按当次勾的现拼） */
  prompt: string
  /** 当时的尺寸 */
  size?: string
  /** 当时勾上的参考图素材 id */
  refIds: ID[]
  at: number
}

/**
 * 「上一次那一跑」的样子：调用方手上有什么就给什么。
 *
 * 四个字段都可缺 —— 素材上记着 genPrompt / refAssetIds 的（关键帧、生成图）
 * 就给真的；老数据没有就留给 `memory-key` 那份本地记忆补，再不行退回模板。
 */
export interface GenPrevRun {
  /** 当时真正发出去的那句（带不带参考图点名都行，弹窗会剥掉重新拼） */
  prompt?: string
  size?: string
  /** 当时勾上的参考图素材 id */
  refIds?: ID[]
  /** 上一跑的产物地址：先铺在结果区，标成「上一次」 */
  resultUrl?: string | null
}

const STORE_KEY = 'scriptstage.genMemory.v1'

/**
 * 上限。一集几百段、一季几十集，键会一直长；旧的按时间淘汰。
 * 400 大约够两三集的改动留在手边。
 */
const LIMIT = 400

type Table = Record<string, GenMemory>

function readTable(): Table {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    return parsed as Table
  } catch {
    // 存坏了 / 被别的版本写成别的形状：当没记过，别让出图跟着挂
    return {}
  }
}

export function readGenMemory(key: string): GenMemory | null {
  if (!key) return null
  const hit = readTable()[key]
  if (!hit || typeof hit.prompt !== 'string') return null
  return { ...hit, refIds: Array.isArray(hit.refIds) ? hit.refIds : [] }
}

export function writeGenMemory(
  key: string,
  entry: { prompt: string; size?: string; refIds?: ID[] }
): void {
  if (!key) return
  try {
    const table = readTable()
    table[key] = {
      prompt: entry.prompt ?? '',
      size: entry.size,
      refIds: entry.refIds ?? [],
      at: Date.now()
    }
    const keys = Object.keys(table)
    if (keys.length > LIMIT) {
      keys.sort((a, b) => (table[a].at || 0) - (table[b].at || 0))
      for (const stale of keys.slice(0, keys.length - LIMIT)) delete table[stale]
    }
    localStorage.setItem(STORE_KEY, JSON.stringify(table))
  } catch {
    // 隐私模式 / 配额满：记不住就算了，出图本身不受影响
  }
}
