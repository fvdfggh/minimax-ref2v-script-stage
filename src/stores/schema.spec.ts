/**
 * 节点表按 ComfyUI 服务分桶。
 *
 * 背景：剧本台可以同时连多台 ComfyUI，不同集对应不同服务。两台的节点、
 * 枚举候选、显存档位都不一样 —— 只留一份表，切到另一台的集就会拿上一台的
 * 枚举去套参数：界面上是个正常下拉，提交过去是个那台机器不存在的选项。
 *
 * 这里锁住三件事：
 *   1. 同一台（只差尾斜杠）不重复拉；
 *   2. 切走再切回来命中内存桶，不发请求；
 *   3. 切到一台没拉过的、且拉取失败时，旧表必须清掉 —— 宁可退化成手写规格，
 *      也不能把 A 的枚举当成 B 的。
 */
import { setActivePinia, createPinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  get: vi.fn(async () => null as unknown),
  set: vi.fn(async () => undefined)
}))

vi.mock('@/db', () => ({ kvGet: db.get, kvSet: db.set }))

import { setBackendBase } from '@/core/backend'
import { useSchemaStore } from './schema'

const A = 'http://10.0.0.2:8188'
const B = 'http://127.0.0.1:8188'

/** 每台服务的 object_info 只放一个特征节点，方便断言"现在是哪台的表" */
const DOCS: Record<string, unknown> = {
  [A]: { NodeOnA: { input: { required: { seed: ['INT', { min: 0, max: 9 }] } }, category: 'x' } },
  [B]: { NodeOnB: { input: { required: { steps: ['INT', { min: 1, max: 4 }] } }, category: 'x' } }
}

let bases: string[] = []

function stubProxy() {
  bases = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: unknown, init: { body?: string } | undefined) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { base?: string; path?: string }
      const base = String(req.base ?? '')
      bases.push(base)
      const doc = DOCS[base]
      // 没登记的就当那台没起：返回 ok:false，模拟连不上
      const payload = doc
        ? { status: 200, ok: true, json: doc }
        : { status: 502, ok: false, json: null, text: 'connection refused' }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    })
  )
}

describe('节点表按服务隔离', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setBackendBase('http://127.0.0.1:8787')
    db.get.mockResolvedValue(null)
    stubProxy()
  })

  it('同一台（含尾斜杠差异）只拉一次', async () => {
    const s = useSchemaStore()
    await s.ensureFor(A)
    await s.ensureFor(`${A}/`)

    expect(bases).toEqual([A])
    expect(s.online.map((n) => n.type)).toEqual(['NodeOnA'])
    expect(s.onlineBase).toBe(A)
  })

  it('切到另一台会换表，切回来命中内存桶', async () => {
    const s = useSchemaStore()
    await s.ensureFor(A)
    await s.ensureFor(B)
    expect(s.online.map((n) => n.type)).toEqual(['NodeOnB'])

    await s.ensureFor(A)
    expect(bases).toEqual([A, B]) // 第三次没发请求
    expect(s.online.map((n) => n.type)).toEqual(['NodeOnA'])
  })

  it('切到没拉过的、又连不上时清空旧表，不把 A 的枚举留给 B', async () => {
    const s = useSchemaStore()
    await s.ensureFor(A)
    expect(s.online).toHaveLength(1)

    await s.ensureFor('http://10.0.0.9:8188')
    expect(s.online).toEqual([])
    expect(s.onlineBase).toBe('')
    expect(s.error).toMatch(/502/)
  })

  it('磁盘缓存只顶一个地址，而且是当前没有表的时候', async () => {
    db.get.mockResolvedValue({
      at: 123,
      base: A,
      nodes: [{ type: 'CachedNode', display: 'CachedNode', category: '', group: 'other', params: [], source: 'object_info' }]
    })
    const s = useSchemaStore()
    await s.load()
    expect(s.online.map((n) => n.type)).toEqual(['CachedNode'])
    expect(s.onlineBase).toBe(A)

    // 已有表时 load 不抢占：切集时由 ensureFor 决定用哪份
    await s.load()
    expect(s.online.map((n) => n.type)).toEqual(['CachedNode'])
  })
})
