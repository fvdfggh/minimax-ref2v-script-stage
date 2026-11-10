import { describe, expect, it } from 'vitest'
import { assignBlocking, blockingGroupsOf, normalizeBlockingStarts } from './blocking'
import type { Beat, BeatKind, ID } from './types'

let seq = 0

function beat(p: Partial<Beat> = {}): Beat {
  seq += 1
  return {
    id: (p.id ?? `b${seq}`) as ID,
    projectId: 'p1' as ID,
    order: seq,
    kind: (p.kind ?? 'action') as BeatKind,
    title: `第 ${seq} 拍`,
    entities: [],
    manualFrames: false,
    locked: false,
    enriched: false,
    createdAt: seq,
    updatedAt: seq,
    ...p
  }
}

describe('normalizeBlockingStarts', () => {
  it('按升序去重，丢掉越界 / 非法起点', () => {
    const got = normalizeBlockingStarts(
      {
        groups: [
          { start: 3, label: 'B' },
          { start: 1, label: 'A' },
          { start: 3, label: '重复的' },
          { start: '4.4', label: 'D' },
          { start: 9, label: '越界' },
          { start: 'x', label: '非数字' }
        ]
      },
      5
    )
    expect(got).toEqual([
      { start: 1, label: 'A' },
      { start: 3, label: 'B' },
      { start: 4, label: 'D' }
    ])
  })

  it('出现 0 就当作 0 基序号整体右移一位', () => {
    const got = normalizeBlockingStarts(
      { groups: [{ start: 0, label: 'A' }, { start: 2, label: 'B' }] },
      4
    )
    expect(got).toEqual([
      { start: 1, label: 'A' },
      { start: 3, label: 'B' }
    ])
  })

  it('第一组没从 1 开始：补一组无标签的，不把后面的标签抄过来', () => {
    const got = normalizeBlockingStarts({ groups: [{ start: 3, label: 'B' }] }, 5)
    expect(got).toEqual([{ start: 1, label: undefined }, { start: 3, label: 'B' }])
  })

  it('空结果 / 非法 count 返回空；裸数组也认', () => {
    expect(normalizeBlockingStarts({ groups: [] }, 5)).toEqual([])
    expect(normalizeBlockingStarts(null, 5)).toEqual([])
    expect(normalizeBlockingStarts({ groups: [{ start: 1 }] }, 0)).toEqual([])
    expect(normalizeBlockingStarts([{ start: 1, label: 'A' }], 3)).toEqual([{ start: 1, label: 'A' }])
  })
})

describe('assignBlocking', () => {
  it('按起点切成连续分组，每拍恰好落进一组', () => {
    const list = [beat(), beat(), beat(), beat(), beat()]
    const got = assignBlocking(list, {
      groups: [
        { start: 1, label: '陈默在左，老周在右' },
        { start: 4, label: '老周走到柜台后' }
      ]
    })
    expect(got.map((x) => x.group)).toEqual([1, 1, 1, 2, 2])
    expect(got.map((x) => x.id)).toEqual(list.map((b) => b.id))
    expect(got[0].label).toBe('陈默在左，老周在右')
    expect(got[4].label).toBe('老周走到柜台后')
  })

  it('模型没给分组时整段视为一组（可能真的没人换位）', () => {
    const list = [beat(), beat(), beat()]
    const got = assignBlocking(list, { groups: [] })
    expect(got.map((x) => x.group)).toEqual([1, 1, 1])
    expect(got.every((x) => x.label === undefined)).toBe(true)
  })

  it('起点漏报时从 1 补一组，后续起点照旧', () => {
    const list = [beat(), beat(), beat(), beat()]
    const got = assignBlocking(list, { groups: [{ start: 0, label: 'A' }, { start: 2, label: 'B' }] })
    // 0 基 → 起点 [1, 3]
    expect(got.map((x) => x.group)).toEqual([1, 1, 2, 2])
    expect(got[0].label).toBe('A')
    expect(got[3].label).toBe('B')
  })

  it('自动镜头跟随前一组，片头自动镜头跟随第一组', () => {
    const list = [
      beat({ kind: 'preshoot' }),
      beat(),
      beat({ kind: 'black' }),
      beat()
    ]
    const got = assignBlocking(list, {
      groups: [{ start: 1, label: 'A' }, { start: 2, label: 'B' }]
    })
    expect(got.map((x) => x.group)).toEqual([1, 1, 1, 2])
  })

  it('全是自动镜头时没有可判定的拍', () => {
    const list = [beat({ kind: 'preshoot' }), beat({ kind: 'tail_cut' })]
    expect(assignBlocking(list, { groups: [{ start: 1 }] })).toEqual([])
  })
})

describe('blockingGroupsOf', () => {
  it('按组摊开，保持片序', () => {
    const list = [
      beat({ blockingGroup: 1, blockingLabel: 'A' }),
      beat({ blockingGroup: 1, blockingLabel: 'A' }),
      beat({ blockingGroup: 2, blockingLabel: 'B' })
    ]
    const groups = blockingGroupsOf(list)
    expect(groups.map((g) => [g.group, g.label, g.beats.length])).toEqual([
      [1, 'A', 2],
      [2, 'B', 1]
    ])
  })

  it('没打标的片段不出现在任何组里', () => {
    const list = [beat(), beat({ blockingGroup: 1 })]
    expect(blockingGroupsOf(list).map((g) => g.beats.length)).toEqual([1])
  })
})
