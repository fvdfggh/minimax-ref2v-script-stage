/**
 * 两个部分：验证中 / 模板。
 *
 * 最容易出事的不是 UI，而是"收录"和"验证结论"混成一个字段：一旦混了，判挂
 * 一次就会把一条好好的模板踢出库、或者反过来把没验过的自动供起来。这里把
 * 两条轨道钉死：`listed` 只由人按，`status` 只跟试次走。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useShotTemplateStore } from './shotTemplates'

describe('模板库：验证中 / 模板', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('导进来的条目全在「验证中」，架上一条都没有', () => {
    const s = useShotTemplateStore()
    s.load()
    expect(s.items.length).toBeGreaterThan(200)
    expect(s.counts.listed).toBe(0)
    expect(s.counts.pool).toBe(s.items.length)
  })

  it('加入模板只改收录与版本号，试次和验收勾选一个字不动', () => {
    const s = useShotTemplateStore()
    s.load()
    const tpl = s.items[0]
    tpl.trials = [
      {
        id: 'tr_x',
        line: tpl.line,
        frame: tpl.frame,
        cast: tpl.cast,
        prompt: tpl.prompt.text,
        setup: '测试棚',
        verdict: 'fail',
        faults: ['人崩'],
        note: '跑过一次',
        at: 1
      }
    ]
    const before = JSON.stringify({ checks: tpl.checks, trials: tpl.trials })
    const statusBefore = tpl.status

    s.setListed(tpl.id, true)

    expect(tpl.listed).toBe(true)
    expect(tpl.ver).toBeGreaterThanOrEqual(1)
    expect(s.counts.listed).toBe(1)
    expect(JSON.stringify({ checks: tpl.checks, trials: tpl.trials })).toBe(before)
    // 收录不动验证标签 —— 两条轨道
    expect(tpl.status).toBe(statusBefore)
  })

  it('移出只是回候选池，试次与版本都留着，随时能再加回去', () => {
    const s = useShotTemplateStore()
    s.load()
    const tpl = s.items[0]
    s.setListed(tpl.id, true)
    const ver = tpl.ver
    s.setListed(tpl.id, false)

    expect(tpl.listed).toBe(false)
    expect(tpl.ver).toBe(ver)
    expect(s.counts.pool).toBe(s.items.length)

    s.setListed(tpl.id, true)
    expect(s.counts.listed).toBe(1)
  })

  it('复制出来的新版本不进架：它还没验过', () => {
    const s = useShotTemplateStore()
    s.load()
    const tpl = s.items[0]
    s.setListed(tpl.id, true)
    const copy = s.duplicate(tpl.id)

    expect(copy?.listed).toBe(false)
    expect(copy?.ver).toBe(0)
    expect(s.counts.listed).toBe(1)
  })

  it('批量收录一次落盘 —— 几百条不能把整库序列化几百遍', () => {
    // 测试跑在 node 环境：自己搭一个只数调用次数的 localStorage
    let writes = 0
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {
        writes += 1
      },
      removeItem: () => undefined
    })
    const s = useShotTemplateStore()
    s.load()
    writes = 0 // load 首次会写一份空库，不计
    const ids = s.items.slice(0, 40).map((t) => t.id)

    s.setListedMany(ids, true)

    const calls = writes
    vi.unstubAllGlobals()
    // 一次 persist：不是每条一次
    expect(calls).toBe(1)
    expect(s.counts.listed).toBe(40)
    expect(s.counts.pool).toBe(s.items.length - 40)
  })

  it('批量移出只回候选池，试次、验收与版本都留着', () => {
    const s = useShotTemplateStore()
    s.load()
    const ids = s.items.slice(0, 5).map((t) => t.id)
    s.setListedMany(ids, true)
    const ver = s.get(ids[0])?.ver
    const checksBefore = JSON.stringify(s.get(ids[0])?.checks)

    const n = s.setListedMany(ids, false)

    expect(n).toBe(ids.length)
    expect(s.counts.listed).toBe(0)
    expect(s.get(ids[0])?.ver).toBe(ver)
    expect(JSON.stringify(s.get(ids[0])?.checks)).toBe(checksBefore)
  })

  it('已经在对面的不算改动：返回的是真实改了几条', () => {
    const s = useShotTemplateStore()
    s.load()
    const ids = s.items.slice(0, 6).map((t) => t.id)
    s.setListed(ids[0], true)

    expect(s.setListedMany(ids, true)).toBe(5)
    expect(s.setListedMany(ids, true)).toBe(0)
  })
})
