/**
 * 两个部分：验证中 / 模板，外加「整库存哪」。
 *
 * 最容易出事的不是 UI，而是"收录"和"验证结论"混成一个字段：一旦混了，判挂
 * 一次就会把一条好好的模板踢出库、或者反过来把没验过的自动供起来。这里把
 * 两条轨道钉死：`listed` 只由人按，`status` 只跟试次走。
 *
 * 另一半是迁移本身：库从 localStorage 搬到后端 kv 之后，旧浏览器缓存要迁一次，
 * 而迁移**不能**顺手把用户手切的人数再推回去 —— 这类问题不报错，只是下次打开
 * 时 seed / 人数悄悄变了，所以在这里锁死。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { kvGet, kvSet, setDbImpl, setKvImpl } from '@/db'
import { createMemoryDb, createMemoryKv } from '@/db/memory'
import { checksFor, inferCastFor, seedTemplates, type ShotTemplate } from '@/domain/shotTemplate'
import { useShotTemplateStore } from './shotTemplates'

const KV_LIB = 'templateLibrary.v3'
const LEGACY_KEY = 'scriptstage.shotTemplates.v2'

/** 数写入次数：批量收录要一次落盘，不能每条一次 */
let writes = { sets: 0 }

function countingKv() {
  const base = createMemoryKv()
  writes = { sets: 0 }
  return {
    async get<T>(key: string): Promise<T | undefined> {
      return base.get<T>(key)
    },
    async set(key: string, value: unknown): Promise<void> {
      writes.sets += 1
      await base.set(key, value)
    },
    async delete(key: string): Promise<void> {
      return base.delete(key)
    }
  }
}

/** 旧版浏览器缓存：只实现迁移会用的三个方法，并记录 key 有没有被删 */
function stubLegacy(raw: string | null) {
  const removed: string[] = []
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => (k === LEGACY_KEY ? raw : null),
    setItem: () => undefined,
    removeItem: (k: string) => {
      removed.push(k)
    }
  })
  return removed
}

async function savedLibrary(): Promise<ShotTemplate[]> {
  const saved = await kvGet<{ v: number; items: ShotTemplate[] } | null>(KV_LIB, null)
  return saved?.items ?? []
}

describe('模板库：验证中 / 模板', () => {
  beforeEach(() => {
    setDbImpl(createMemoryDb())
    setKvImpl(countingKv())
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('导进来的条目全在「验证中」，架上一条都没有', async () => {
    const s = useShotTemplateStore()
    await s.load()
    expect(s.items.length).toBeGreaterThan(200)
    expect(s.counts.listed).toBe(0)
    expect(s.counts.pool).toBe(s.items.length)
  })

  it('加入模板只改收录与版本号，试次和验收勾选一个字不动', async () => {
    const s = useShotTemplateStore()
    await s.load()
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

  it('移出只是回候选池，试次与版本都留着，随时能再加回去', async () => {
    const s = useShotTemplateStore()
    await s.load()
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

  it('复制出来的新版本不进架：它还没验过', async () => {
    const s = useShotTemplateStore()
    await s.load()
    const tpl = s.items[0]
    s.setListed(tpl.id, true)
    const copy = s.duplicate(tpl.id)

    expect(copy?.listed).toBe(false)
    expect(copy?.ver).toBe(0)
    expect(s.counts.listed).toBe(1)
  })

  it('批量收录一次落盘 —— 几百条不能把整库序列化几百遍', async () => {
    const s = useShotTemplateStore()
    await s.load()
    writes.sets = 0 // 首次落种子不计
    const ids = s.items.slice(0, 40).map((t) => t.id)

    s.setListedMany(ids, true)
    await s.flush()

    expect(writes.sets).toBe(1)
    expect(s.counts.listed).toBe(40)
    expect(s.counts.pool).toBe(s.items.length - 40)
  })

  it('批量移出只回候选池，试次、验收与版本都留着', async () => {
    const s = useShotTemplateStore()
    await s.load()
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

  it('已经在对面的不算改动：返回的是真实改了几条', async () => {
    const s = useShotTemplateStore()
    await s.load()
    const ids = s.items.slice(0, 6).map((t) => t.id)
    s.setListed(ids[0], true)

    expect(s.setListedMany(ids, true)).toBe(5)
    expect(s.setListedMany(ids, true)).toBe(0)
  })

  it('判定只重算状态，不刷 updatedAt —— 卡片不能在判定时跳位置', async () => {
    const s = useShotTemplateStore()
    await s.load()
    const tpl = s.items.find((t) => t.kind === 'prompt' && t.trials.length === 0)
    if (!tpl) throw new Error('种子里没有可用的提示词模板')
    for (const c of checksFor(tpl.kind)) tpl.checks[c.key] = true
    s.addTrial(tpl.id, {
      id: 'tr_v',
      line: tpl.line,
      frame: tpl.frame,
      cast: tpl.cast,
      prompt: tpl.prompt.text,
      setup: '测试棚',
      verdict: 'unknown',
      faults: [],
      note: '',
      at: 1
    })
    const stamped = tpl.updatedAt
    expect(tpl.status).not.toBe('live')

    s.setTrialVerdict(tpl.id, 'tr_v', { verdict: 'pass' })
    await s.flush()

    expect(tpl.status).toBe('live')
    expect(tpl.updatedAt).toBe(stamped)
    expect((await savedLibrary()).find((t) => t.id === tpl.id)?.trials[0].verdict).toBe('pass')
  })
})

describe('模板库：落到后端 kv', () => {
  beforeEach(() => {
    setDbImpl(createMemoryDb())
    setKvImpl(countingKv())
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('浏览器里没有旧库时，种子写到后端而不是 localStorage', async () => {
    stubLegacy(null)
    const s = useShotTemplateStore()
    await s.load()
    await s.flush()

    expect(writes.sets).toBeGreaterThanOrEqual(1)
    expect((await savedLibrary()).length).toBe(s.items.length)
  })

  it('旧浏览器库迁一次：剥掉死英文、修掉 any，落库成功后才删旧 key', async () => {
    const seeds = seedTemplates()
    const victim = seeds.find((t) => t.source === 'library' && t.trials.length === 0)
    if (!victim) throw new Error('种子里没有可迁移的库条目')
    // 老版本的样子：不限人数 + 整篇英文缓存
    victim.cast = 'any' as unknown as ShotTemplate['cast']
    ;(victim.prompt as unknown as Record<string, unknown>).en = 'stale whole-text english'
    const removed = stubLegacy(JSON.stringify(seeds))

    const s = useShotTemplateStore()
    await s.load()

    expect(s.loaded).toBe(true)
    expect(s.items.some((t) => String(t.cast) === 'any')).toBe(false)
    expect(s.items.some((t) => 'en' in (t.prompt as unknown as Record<string, unknown>))).toBe(false)
    const persisted = await savedLibrary()
    expect(persisted.length).toBe(seeds.length)
    expect(removed).toContain(LEGACY_KEY)
  })

  it('再打开不重推人数：用户手切过的档位留得住', async () => {
    const seeds = seedTemplates()
    // 找一条按文字推断不是「四人」的库条目，手切成四人
    const tpl = seeds.find((t) => t.source === 'library' && !t.trials.length && inferCastFor(t.name, t.line) !== 4)
    if (!tpl) throw new Error('种子里找不到可验证的条目')
    tpl.cast = 4
    await kvSet(KV_LIB, { v: 3, items: seeds })

    const s = useShotTemplateStore()
    await s.load()
    expect(s.get(tpl.id)?.cast).toBe(4)

    await s.load(true)
    expect(s.get(tpl.id)?.cast).toBe(4)
  })
})
