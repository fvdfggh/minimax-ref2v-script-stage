import { describe, expect, it } from 'vitest'
import {
  alignText,
  collectSyncItems,
  forceStep,
  planSyncRuns,
  statsOf,
  syncLedger,
  type SyncFieldMeta,
  type SyncSegmentInput
} from './fieldSync'
import type { FieldSync } from './types'

/* ------------------------------------------------------------------ *
 * 同步清单：一格一个方向
 * ------------------------------------------------------------------ */

const FIELDS: SyncFieldMeta[] = [
  { key: 'summary', label: '段落概述', source: 'llm' },
  { key: 'overall_soundscape', label: '整体声景', source: 'llm' },
  { key: 'non_diegetic_music', label: '非叙事配乐', source: 'llm' },
  { key: 'subject_definitions', label: '主体定义', source: 'derived' }
]

function seg(
  sync: Record<string, FieldSync>,
  extra: { segNo?: number; stale?: boolean; srcNote?: string } = {}
): SyncSegmentInput {
  // 内容按声明的状态生成：没有内容的格子本来就不该进清单，用例里不能自相矛盾
  const zh: Record<string, string> = {}
  const en: Record<string, string> = {}
  for (const [k, st] of Object.entries(sync)) {
    if (st === 'zh-only') zh[k] = '中文稿'
    else if (st === 'en-only') en[k] = 'english draft'
    else if (st !== 'empty') {
      zh[k] = '中文稿'
      en[k] = 'english draft'
    }
  }
  // 没有逐字段状态、只用段级过期兜底的用例
  if (!Object.keys(sync).length) {
    zh.summary = '中文稿'
    en.summary = 'english draft'
  }
  return {
    groupId: 'g1',
    segNo: extra.segNo ?? 1,
    zh,
    en,
    sync,
    stale: extra.stale ?? false,
    srcNote: extra.srcNote
  }
}

describe('同步清单：分类', () => {
  it('中文改了 → 英文对齐中文，动作是重译', () => {
    const items = collectSyncItems([seg({ summary: 'zh-newer' })], FIELDS)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      fieldKey: 'summary',
      kind: 'zh',
      steps: ['translate'],
      needsManual: false,
      zh: '中文稿',
      en: 'english draft'
    })
    expect(alignText(items[0])).toBe('英文对齐中文')
  })

  it('英文改了 → 中文对齐英文，动作是回写中文', () => {
    const items = collectSyncItems([seg({ summary: 'en-newer' })], FIELDS)
    expect(items[0]).toMatchObject({ kind: 'en', steps: ['backtranslate'] })
    expect(alignText(items[0])).toBe('中文对齐英文')
  })

  it('引用变了 → 先重生成中文再重译英文，两份都算旧稿', () => {
    const items = collectSyncItems(
      [seg({ summary: 'src-newer' }, { srcNote: '第 2 拍的画面描述改了' })],
      FIELDS
    )
    expect(items[0]).toMatchObject({
      kind: 'src',
      steps: ['regen', 'translate'],
      canKeep: true
    })
    expect(items[0].reason).toContain('第 2 拍')
    expect(alignText(items[0])).toBe('两份按新素材重做')
  })

  it('只有一侧有内容 → 补另一侧，不算"冲突"', () => {
    const zhOnly = collectSyncItems([seg({ summary: 'zh-only' })], FIELDS)[0]
    expect(zhOnly).toMatchObject({ kind: 'zh', steps: ['translate'], canKeep: false })
    const enOnly = collectSyncItems([seg({ summary: 'en-only' })], FIELDS)[0]
    expect(enOnly).toMatchObject({ kind: 'en', steps: ['backtranslate'], canKeep: false })
  })

  it('两侧都改过 → 不自动动，标为待人工', () => {
    const items = collectSyncItems([seg({ summary: 'conflict' })], FIELDS)
    expect(items[0]).toMatchObject({ kind: 'conflict', needsManual: true, steps: [] })
  })

  it('对齐 / 保留差异 / 空 → 都不进清单', () => {
    expect(collectSyncItems([seg({ summary: 'both' })], FIELDS)).toHaveLength(0)
    expect(collectSyncItems([seg({ summary: 'kept' })], FIELDS)).toHaveLength(0)
    expect(collectSyncItems([seg({ summary: 'empty' })], FIELDS)).toHaveLength(0)
  })

  it('派生字段永远不进清单（引擎按词条各算一遍）', () => {
    const items = collectSyncItems([seg({ subject_definitions: 'zh-newer' })], FIELDS)
    expect(items).toHaveLength(0)
  })
})

describe('同步清单：段级过期只做兜底', () => {
  it('没有逐字段状态、但段过期了 → 有内容的字段都算引用变化', () => {
    const items = collectSyncItems([seg({}, { stale: true })], FIELDS)
    // summary 两侧都有内容 → 一条；其它字段没有内容 → 不收
    expect(items).toHaveLength(1)
    expect(items[0].kind).toBe('src')
  })

  it('段过期但字段两侧都空 → 不收', () => {
    const s = seg({}, { stale: true })
    s.zh = {}
    s.en = {}
    expect(collectSyncItems([s], FIELDS)).toHaveLength(0)
  })

  it('★ 段过期不压过逐字段冲突：两份都改过仍然要人定', () => {
    const items = collectSyncItems(
      [seg({ summary: 'conflict' }, { stale: true, srcNote: '第 2 拍的画面描述改了' })],
      FIELDS
    )
    expect(items[0].kind).toBe('conflict')
    expect(items[0].needsManual).toBe(true)
    expect(items[0].reason).toContain('第 2 拍')
  })

  it('★ 段过期不压过已重新对齐的字段：基线说 both 就不该再报', () => {
    const items = collectSyncItems([seg({ summary: 'both' }, { stale: true })], FIELDS)
    expect(items).toHaveLength(0)
  })
})

describe('同步清单：排序与统计', () => {
  it('按段号升序，段内按字段顺序', () => {
    const items = collectSyncItems(
      [
        { ...seg({ non_diegetic_music: 'zh-newer' }, { segNo: 2 }), groupId: 'g2' },
        {
          ...seg({ non_diegetic_music: 'zh-newer', summary: 'zh-newer' }, { segNo: 1 }),
          groupId: 'g1'
        }
      ],
      FIELDS
    )
    expect(items.map((i) => `${i.segNo}:${i.fieldKey}`)).toEqual([
      '1:summary',
      '1:non_diegetic_music',
      '2:non_diegetic_music'
    ])
  })

  it('统计变化类型与涉及段数', () => {
    const items = collectSyncItems(
      [
        { ...seg({ summary: 'zh-newer', overall_soundscape: 'src-newer' }), groupId: 'g1' },
        { ...seg({ summary: 'conflict' }, { segNo: 2 }), groupId: 'g2' }
      ],
      FIELDS
    )
    const s = statsOf(items)
    expect(s.total).toBe(3)
    expect(s.manual).toBe(1)
    expect(s.segments).toBe(2)
    expect(s.byChanged).toEqual({ zh: 1, en: 0, src: 1, conflict: 1 })
  })
})

describe('执行计划：一次请求只朝一个方向', () => {
  it('同一段多个字段同方向 → 合并成一次请求', () => {
    const items = collectSyncItems(
      [seg({ summary: 'zh-newer', overall_soundscape: 'zh-newer' })],
      FIELDS
    )
    const runs = planSyncRuns(items)
    expect(runs).toHaveLength(1)
    expect(runs[0].step).toBe('translate')
    expect(runs[0].keys).toEqual(['summary', 'overall_soundscape'])
  })

  it('★ 同一段里方向相反 → 拆成两轮，绝不合并', () => {
    const items = collectSyncItems(
      [seg({ summary: 'zh-newer', overall_soundscape: 'en-newer' })],
      FIELDS
    )
    const runs = planSyncRuns(items)
    expect(runs.map((r) => [r.step, r.keys])).toEqual([
      ['translate', ['summary']],
      ['backtranslate', ['overall_soundscape']]
    ])
  })

  it('引用变了的段：先重生成再翻译，顺序固定', () => {
    const items = collectSyncItems([seg({ summary: 'src-newer' })], FIELDS)
    const runs = planSyncRuns(items)
    expect(runs.map((r) => r.step)).toEqual(['regen', 'translate'])
    expect(runs.every((r) => r.keys.join() === 'summary')).toBe(true)
  })

  it('段间按段号排序', () => {
    const items = collectSyncItems(
      [
        { ...seg({ summary: 'zh-newer' }, { segNo: 2 }), groupId: 'g2' },
        { ...seg({ summary: 'zh-newer' }, { segNo: 1 }), groupId: 'g1' }
      ],
      FIELDS
    )
    expect(planSyncRuns(items).map((r) => r.groupId)).toEqual(['g1', 'g2'])
  })

  it('待人工的项不进入计划', () => {
    const items = collectSyncItems(
      [seg({ summary: 'conflict', overall_soundscape: 'zh-newer' })],
      FIELDS
    )
    const runs = planSyncRuns(items)
    expect(runs).toHaveLength(1)
    expect(runs[0].keys).toEqual(['overall_soundscape'])
  })

  it('定完方向的冲突项可以进入计划，且只跑选中的一步', () => {
    const items = collectSyncItems([seg({ summary: 'conflict' })], FIELDS)
    const en = forceStep(items[0], 'translate')
    expect(en.needsManual).toBe(false)
    const runs = planSyncRuns([en])
    expect(runs.map((r) => r.step)).toEqual(['translate'])
    expect(planSyncRuns([forceStep(items[0], 'backtranslate')])[0].step).toBe('backtranslate')
  })
})

describe('执行台账：一步写成功不等于一项对齐', () => {
  it('★ 重生成成功、翻译没写回 → 不记对齐', () => {
    const items = collectSyncItems([seg({ summary: 'src-newer' })], FIELDS)
    const runs = planSyncRuns(items)
    const ledger = syncLedger(runs)
    ledger.complete(runs[0], ['summary'])
    expect(ledger.stats()).toEqual({ done: 0, total: 1 })
    expect(ledger.settled().size).toBe(0)

    ledger.complete(runs[1], ['summary'])
    expect(ledger.stats()).toEqual({ done: 1, total: 1 })
    expect(ledger.settled().get('g1')).toEqual(['summary'])
  })

  it('模型漏掉某字段（没写回）→ 该项留在线账上', () => {
    const items = collectSyncItems(
      [seg({ summary: 'zh-newer', overall_soundscape: 'zh-newer' })],
      FIELDS
    )
    const runs = planSyncRuns(items)
    const ledger = syncLedger(runs)
    ledger.complete(runs[0], ['summary'])
    expect(ledger.stats()).toEqual({ done: 1, total: 2 })
    // 漏掉的那一格没有被结清，下一轮还在清单里
    expect(ledger.settled().get('g1')).toEqual(['summary'])
  })

  it('★ 方向相反的字段互不结清：译了中文那份，不会把回写那份也标成对齐', () => {
    const items = collectSyncItems(
      [seg({ summary: 'zh-newer', overall_soundscape: 'en-newer' })],
      FIELDS
    )
    const runs = planSyncRuns(items)
    const ledger = syncLedger(runs)
    ledger.complete(runs[0], runs[0].keys)
    expect(ledger.settled().get('g1')).toEqual(['summary'])
    expect(ledger.stats()).toEqual({ done: 1, total: 2 })
  })
})
