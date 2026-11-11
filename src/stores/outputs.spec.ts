/**
 * 分段产物：**只读剧本台后台的台账**。
 *
 * 这里锁住的是架构边界，不是超时数字：
 *   · 进页面 / 切段 / 二采，都不得再向 ComfyUI 的状态端点发请求；
 *   · 多台 ComfyUI 的地址一次性登记给后台，由后台逐台检测变化；
 *   · 后台没同步完、或台账读不到，都不能把整集画成「一段都没出片」；
 *   · 只有导出这种"动作"仍走 ComfyUI 转发。
 */
import { setActivePinia, createPinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setBackendBase } from '@/core/backend'
import { probeTimeoutSec, useOutputsStore, type ProductContext } from './outputs'
import type { ProductScope } from '@/core/backend'

/*
 * 桩要还原（文件级）：vitest 是 singleFork，同一个进程里串行跑所有测试文件，
 * 不还原全局 fetch 的话紧跟着打真后端的 series.integration.spec.ts 会收到假 JSON。
 */
afterEach(() => {
  vi.unstubAllGlobals()
})

const PLAN = [
  { frames: 120, beatCount: 2, refPrev: false },
  { frames: 141, beatCount: 3, refPrev: true }
]

const A = 'http://10.0.0.2:8188'
const B = 'http://127.0.0.1:8188'

const CTX: ProductContext = {
  episodeId: 'ep1',
  baseUrl: A,
  fallbacks: [B],
  nodeId: '39',
  workflowName: 'ep1',
  timelineSource: 'binding',
  timeline: { segments: [] },
  fps: 24
}

function pass(hasClip: boolean): ProductScope['segments'][number]['first'] {
  return { hasClip, hasFrames: false, hasLatent: true, stale: false }
}

function makeScope(patch: Partial<ProductScope> = {}): ProductScope {
  return {
    key: 'scope-1',
    episodeId: 'ep1',
    baseUrl: A,
    bases: [A, B],
    workflowName: 'ep1',
    nodeId: '39',
    timelineHash: 'abc',
    segments: [
      { index: 0, first: pass(true), second: pass(false), sample: { hasLatent: true, hasSecondLatent: true, canSecondSample: true } },
      { index: 1, first: pass(false), second: pass(false), sample: { hasLatent: false, hasSecondLatent: false, canSecondSample: false } }
    ],
    revision: 1,
    syncedAt: 1700000000000,
    changedAt: 1700000000000,
    servedBase: B,
    pending: false,
    retryAfter: 0,
    errors: {},
    probeError: '',
    ...patch
  }
}

interface Sent {
  url: string
  body: Record<string, unknown>
}

let sent: Sent[] = []
let scope: ProductScope
let pending = false
let broken = false

function json(payload: unknown) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  })
}

function stubBackend() {
  sent = []
  broken = false
  pending = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown, init: { body?: string } | undefined) => {
      const u = String(url)
      const body = (init?.body ? JSON.parse(init.body) : {}) as Record<string, unknown>
      sent.push({ url: u, body })
      if (broken) return new Response('down', { status: 500 })
      if (u.includes('/api/segment-products/register')) {
        return json(scope)
      }
      if (u.includes('/api/segment-products/sync')) return json({ queued: 1 })
      if (u.includes('/api/segment-products?')) {
        if (pending) return json({ changed: false, revision: scope.revision, syncedAt: scope.syncedAt, syncing: true })
        const since = Number(new URL(u).searchParams.get('since') ?? -1)
        if (since >= scope.revision) {
          return json({ changed: false, revision: scope.revision, syncedAt: scope.syncedAt, syncing: false })
        }
        return json({
          changed: true,
          revision: scope.revision,
          syncedAt: scope.syncedAt,
          syncing: false,
          scopes: [scope]
        })
      }
      if (u.includes('/api/comfy/proxy')) {
        // 导出动作：它才是唯一还该打 ComfyUI 的请求
        return json({ status: 200, ok: true, json: { files: ['seg01.mp4'] } })
      }
      return json({})
    })
  )
}

/** 所有发给 ComfyUI 状态端点的请求（正常情况下必须一个都没有） */
function stateProbeCalls(): Sent[] {
  return sent.filter((s) => String(s.body.path ?? '').includes('segment_export_status') ||
    String(s.body.path ?? '').includes('second_sample_status'))
}

describe('读后台台账', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setBackendBase('http://127.0.0.1:8787')
    scope = makeScope()
    stubBackend()
  })

  it('登记一次就够：多台 ComfyUI 一起交给后台，不碰状态端点', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)

    const regs = sent.filter((s) => s.url.includes('segment-products/register'))
    expect(regs).toHaveLength(1)
    expect(regs[0].body.bases).toEqual([A, B])
    expect(regs[0].body.episodeId).toBe('ep1')
    expect(String(regs[0].body.timeline)).toContain('segments')
    expect(stateProbeCalls()).toEqual([])
    expect(outputs.probed).toBe(true)
    expect(outputs.rows[0].first.hasClip).toBe(true)
    expect(outputs.rows[1].first.hasClip).toBe(false)
  })

  it('后台一次同步就把二采带回来了，不用再单独问节点', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN, { second: true })
    expect(outputs.secondProbedAt).toBeGreaterThan(0)
    expect(outputs.rows[0].canSecondSample).toBe(true)
    expect(stateProbeCalls()).toEqual([])
  })

  it('结果来自哪台就记哪台：取片地址跟着 servedBase 走', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)
    expect(outputs.ctx?.baseUrl).toBe(B)
    expect(outputs.servedBase).toBe(B)
    expect(decodeURIComponent(outputs.rows[0].firstUrl)).toContain(B)
  })

  it('后台还没同步完：说"同步中"，不把整集画成没片', async () => {
    scope = makeScope({ revision: 0, syncedAt: 0, pending: true, segments: [] })
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)
    expect(outputs.probed).toBe(false)
    expect(outputs.syncing).toBe(true)
    expect(outputs.error).toContain('后台')
    expect(outputs.rows).toHaveLength(2) // 段表还在，只是状态待同步
  })

  it('台账读不到 ≠ 没出片：留着段表、把原因说清楚', async () => {
    const outputs = useOutputsStore()
    broken = true
    await outputs.load(CTX, PLAN)
    expect(outputs.probed).toBe(false)
    expect(outputs.error).toContain('台账')
    expect(outputs.rows).toHaveLength(2)
  })

  it('缺 nodeId / timeline / 地址时不发请求，也不假装探过', async () => {
    const outputs = useOutputsStore()
    await outputs.load({ ...CTX, nodeId: '' }, PLAN)
    expect(sent).toHaveLength(0)
    expect(outputs.probed).toBe(false)
  })
})

describe('只检测变化', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setBackendBase('http://127.0.0.1:8787')
    scope = makeScope()
    stubBackend()
  })

  it('poll 带上上次 revision；没变化就不重绘行', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)
    const before = outputs.rows
    sent = []

    expect(await outputs.poll()).toBe(false)
    const u = new URL(sent[0].url)
    expect(u.searchParams.get('since')).toBe('1')
    expect(u.searchParams.get('key')).toBe('scope-1')
    expect(outputs.rows).toBe(before)
    expect(stateProbeCalls()).toEqual([])
  })

  it('后台同步出新结果：按变化刷新，并把取片地址换到那台', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)
    scope = makeScope({
      revision: 2,
      servedBase: A,
      segments: [
        { index: 0, first: pass(true), second: pass(true), sample: { hasLatent: true, hasSecondLatent: true, canSecondSample: true } },
        { index: 1, first: pass(true), second: pass(false), sample: { hasLatent: true, hasSecondLatent: false, canSecondSample: true } }
      ]
    })
    expect(await outputs.poll()).toBe(true)
    expect(outputs.firstCount).toBe(2)
    expect(outputs.secondCount).toBe(1)
    expect(outputs.ctx?.baseUrl).toBe(A)
    expect(decodeURIComponent(outputs.rows[0].firstUrl)).toContain(A)
    expect(stateProbeCalls()).toEqual([])
  })

  it('revision 变了但每段状态没变：行对象原样复用，段列表不必整列重渲', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)
    const before = [...outputs.rows]

    // 后台又同步了一次，两段结果一模一样，只有 revision / 时间戳往后走
    scope = makeScope({ revision: 2, syncedAt: 1700000001000 })
    expect(await outputs.poll()).toBe(true)

    // 数组本身是新的（以新计划为准），但行对象没换 —— 段行的 props 不变，
    // patch 时整行跳过。284 段每次轮询都造一遍新对象，正是"一刷新就整列卡"的来源。
    expect(outputs.rows).not.toBe(before)
    expect(outputs.rows[0]).toBe(before[0])
    expect(outputs.rows[1]).toBe(before[1])
  })

  it('手动「重新探测」＝通知后台排队，不是浏览器自己去扫', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)
    sent = []
    await outputs.reload()
    expect(sent.some((s) => s.url.includes('segment-products/sync'))).toBe(true)
    expect(stateProbeCalls()).toEqual([])
  })

  it('二采入口也只读台账', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)
    sent = []
    expect(await outputs.probeSecond()).toBe(outputs.secondCount)
    expect(stateProbeCalls()).toEqual([])
  })

  it('没有上下文时不轮询，不发任何请求', async () => {
    const outputs = useOutputsStore()
    expect(await outputs.poll()).toBe(false)
    expect(sent).toHaveLength(0)
  })
})

describe('状态同步的超时预算（后端也在用同一口径）', () => {
  it('小段数维持 30 秒', () => {
    expect(probeTimeoutSec(0)).toBe(30)
    expect(probeTimeoutSec(6)).toBe(30)
  })
  it('284 段按段数放大', () => {
    expect(probeTimeoutSec(284)).toBeGreaterThanOrEqual(120)
  })
  it('再大也有上限', () => {
    expect(probeTimeoutSec(5000)).toBe(240)
  })
})

describe('导出仍是动作：只在真的导出时打 ComfyUI', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setBackendBase('http://127.0.0.1:8787')
    scope = makeScope()
    stubBackend()
  })

  it('导出用后台给的那台地址，且只发一次动作请求', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)
    sent = []
    const res = await outputs.exportSegments([0], 'piecewise', 'first')
    expect(res.files.length).toBeGreaterThan(0)
    const proxy = sent.filter((s) => s.url.includes('comfy/proxy'))
    expect(proxy).toHaveLength(1)
    expect(proxy[0].body.base).toBe(B)
    expect(stateProbeCalls()).toEqual([])
  })

  it('首选那台关机了：导出换下一台，状态结论不动', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)
    const before = outputs.firstCount
    const original = vi.mocked(fetch).getMockImplementation()
    vi.mocked(fetch).mockImplementation(async (url: unknown, init: unknown) => {
      const u = String(url)
      if (u.includes('segment-products')) return original?.(url as never, init as never) as Promise<Response>
      const body = (init as { body?: string })?.body
      const req = body ? JSON.parse(body) : {}
      if (req.base === B) return new Response(JSON.stringify({ status: 502, ok: false, text: 'down' }), { status: 200 })
      return json({ status: 200, ok: true, json: { files: ['seg01.mp4'] } })
    })
    const res = await outputs.exportSegments([0], 'piecewise', 'first')
    expect(res.files.length).toBeGreaterThan(0)
    expect(outputs.ctx?.baseUrl).toBe(A)
    expect(outputs.firstCount).toBe(before)
  })
})
