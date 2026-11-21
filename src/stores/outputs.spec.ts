/**
 * 分段产物：**只读剧本台后台的台账**。
 *
 * 这里锁住的是架构边界，不是超时数字：
 *   · 进页面 / 切段 / 二采，都不得再向 ComfyUI 的端点发任何请求；
 *   · 地址以台账回填的 servedBase 为准，取片 / 导出都跟着它走；
 *   · 后台没同步完、或台账读不到，都不能把整集画成「一段都没出片」；
 *   · 导出走 h3svc 原生 `/api/run/jobs/{id}/export`，按任务分组。
 */
import { setActivePinia, createPinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setBackendBase } from '@/core/backend'
import { useOutputsStore, type ProductContext } from './outputs'
import type { ProductPassState, ProductScope } from '@/core/backend'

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

const A = 'http://10.0.0.2:8190'
const B = 'http://127.0.0.1:8190'
const BACKEND = 'http://127.0.0.1:8787'

const CTX: ProductContext = {
  episodeId: 'ep1',
  baseUrl: A,
  fallbacks: [B],
  nodeId: 'h3svc',
  workflowName: 'ep1',
  timelineSource: 'binding',
  timeline: { segments: [] },
  fps: 24
}

function pass(hasClip: boolean, job = 'job1'): ProductPassState {
  return {
    hasClip,
    hasFrames: false,
    hasLatent: true,
    stale: false,
    url: hasClip ? `/api/run/file?job=h3-${job}&name=seg_0001.mp4` : '',
    filename: hasClip ? 'seg_0001.mp4' : '',
    bytes: hasClip ? 1024 : 0,
    jobId: hasClip ? job : '',
    h3JobId: hasClip ? `h3-${job}` : '',
    base: hasClip ? A : ''
  }
}

function makeScope(patch: Partial<ProductScope> = {}): ProductScope {
  return {
    key: 'scope-1',
    episodeId: 'ep1',
    baseUrl: A,
    bases: [A, B],
    workflowName: 'ep1',
    nodeId: 'h3svc',
    timelineHash: 'abc',
    segmentTotal: 2,
    segments: [
      {
        index: 0,
        first: pass(true),
        second: pass(false),
        sample: { hasLatent: true, hasSecondLatent: true, canSecondSample: true },
        jobId: 'job1',
        h3JobId: 'h3-job1',
        base: A,
        secondStage: 'off'
      },
      {
        index: 1,
        first: pass(false),
        second: pass(false),
        sample: { hasLatent: false, hasSecondLatent: false, canSecondSample: false },
        jobId: 'job1',
        h3JobId: 'h3-job1',
        base: A,
        secondStage: 'off'
      }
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
        if (pending) {
          return json({
            changed: false,
            revision: scope.revision,
            syncedAt: scope.syncedAt,
            syncing: true
          })
        }
        const since = Number(new URL(u).searchParams.get('since') ?? -1)
        if (since >= scope.revision) {
          return json({
            changed: false,
            revision: scope.revision,
            syncedAt: scope.syncedAt,
            syncing: false
          })
        }
        return json({
          changed: true,
          revision: scope.revision,
          syncedAt: scope.syncedAt,
          syncing: false,
          scopes: [scope]
        })
      }
      if (u.includes('/api/run/jobs/') && u.includes('/export')) {
        // 原生导出：h3svc 只会导出它自己那一跑的段
        const job = decodeURIComponent(u.split('/jobs/')[1].split('/export')[0])
        const req = body as { indices?: number[] }
        return json({
          files: (req.indices ?? []).map((i) => ({
            name: `seg_${String(i + 1).padStart(4, '0')}.mp4`,
            bytes: 4,
            content_type: 'video/mp4',
            segments: [i]
          })),
          skipped: [],
          export_dir: '/tmp/out',
          mode: 'piecewise',
          source: '1st'
        })
      }
      return json({})
    })
  )
}

/** 任何打到 ComfyUI / 节点端点的请求（正常情况下必须一个都没有） */
function comfyCalls(): Sent[] {
  return sent.filter((s) => s.url.includes('/api/comfy/') || s.url.includes('8188'))
}

describe('读后台台账', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setBackendBase(BACKEND)
    scope = makeScope()
    stubBackend()
  })

  it('登记一次就够：地址与时间线交给后台，不碰节点', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)

    const regs = sent.filter((s) => s.url.includes('segment-products/register'))
    expect(regs).toHaveLength(1)
    expect(regs[0].body.bases).toEqual([A, B])
    expect(regs[0].body.episodeId).toBe('ep1')
    expect(String(regs[0].body.timeline)).toContain('segments')
    expect(comfyCalls()).toEqual([])
    expect(outputs.probed).toBe(true)
    expect(outputs.rows[0].first.hasClip).toBe(true)
    expect(outputs.rows[1].first.hasClip).toBe(false)
  })

  it('后台一次同步就把二采带回来了，不用再单独问节点', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN, { second: true })
    expect(outputs.secondProbedAt).toBeGreaterThan(0)
    expect(outputs.rows[0].canSecondSample).toBe(true)
    expect(comfyCalls()).toEqual([])
  })

  it('结果来自哪台就记哪台：取片地址跟着台账走', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)
    expect(outputs.ctx?.baseUrl).toBe(B)
    expect(outputs.servedBase).toBe(B)
    expect(outputs.rows[0].firstUrl).toBe(scope.segments[0].first.url)
    expect(outputs.rows[0].first.jobId).toBe('job1')
    expect(outputs.rows[0].first.h3JobId).toBe('h3-job1')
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

  it('缺地址 / 时间线时不发请求，也不假装探过', async () => {
    const outputs = useOutputsStore()
    await outputs.load({ ...CTX, baseUrl: '' }, PLAN)
    expect(sent).toHaveLength(0)
    expect(outputs.probed).toBe(false)

    await outputs.load({ ...CTX, timeline: null }, PLAN)
    expect(sent).toHaveLength(0)
    expect(outputs.probed).toBe(false)
  })
})

describe('只检测变化', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setBackendBase(BACKEND)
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
    expect(comfyCalls()).toEqual([])
  })

  it('后台同步出新结果：按变化刷新，并把取片地址换到那台', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)
    scope = makeScope({
      revision: 2,
      servedBase: A,
      segments: [
        {
          index: 0,
          first: pass(true, 'job2'),
          second: pass(true, 'job2'),
          sample: { hasLatent: true, hasSecondLatent: true, canSecondSample: true },
          jobId: 'job2',
          h3JobId: 'h3-job2',
          base: A,
          secondStage: 'pair'
        },
        {
          index: 1,
          first: pass(true, 'job2'),
          second: pass(false),
          sample: { hasLatent: true, hasSecondLatent: false, canSecondSample: true },
          jobId: 'job2',
          h3JobId: 'h3-job2',
          base: A,
          secondStage: 'pair'
        }
      ]
    })
    expect(await outputs.poll()).toBe(true)
    expect(outputs.firstCount).toBe(2)
    expect(outputs.secondCount).toBe(1)
    expect(outputs.ctx?.baseUrl).toBe(A)
    expect(outputs.rows[0].first.jobId).toBe('job2')
    expect(comfyCalls()).toEqual([])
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
    expect(comfyCalls()).toEqual([])
  })

  it('二采入口也只读台账', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)
    sent = []
    expect(await outputs.probeSecond()).toBe(outputs.secondCount)
    expect(comfyCalls()).toEqual([])
  })

  it('没有上下文时不轮询，不发任何请求', async () => {
    const outputs = useOutputsStore()
    expect(await outputs.poll()).toBe(false)
    expect(sent).toHaveLength(0)
  })
})

describe('导出走 h3svc 原生接口', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setBackendBase(BACKEND)
    scope = makeScope()
    stubBackend()
  })

  it('只导出有片的段，按任务发一次动作请求', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)
    sent = []
    const res = await outputs.exportSegments([0, 1], 'piecewise', 'first')
    expect(res.files).toHaveLength(1)
    expect(res.files[0].jobId).toBe('job1')
    expect(res.files[0].h3JobId).toBe('h3-job1')
    expect(res.files[0].segments).toEqual([0])
    expect(res.skipped).toEqual([{ index: 1, reason: '第 2 段没有一采成片' }])
    const exports = sent.filter((s) => s.url.includes('/export'))
    expect(exports).toHaveLength(1)
    expect(exports[0].url).toContain('/api/run/jobs/job1/export')
    expect(exports[0].body).toMatchObject({ mode: 'piecewise', source: '1st', indices: [0] })
    expect(comfyCalls()).toEqual([])
  })

  it('跨任务勾选时拒绝连段：拼不出先后关系', async () => {
    scope = makeScope({
      segments: [
        {
          index: 0,
          first: pass(true, 'job1'),
          second: pass(false),
          sample: { hasLatent: true, hasSecondLatent: false, canSecondSample: true },
          jobId: 'job1',
          h3JobId: 'h3-job1',
          base: A
        },
        {
          index: 1,
          first: pass(true, 'job2'),
          second: pass(false),
          sample: { hasLatent: true, hasSecondLatent: false, canSecondSample: true },
          jobId: 'job2',
          h3JobId: 'h3-job2',
          base: A
        }
      ]
    })
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)
    await expect(outputs.exportSegments([0, 1], 'continuous', 'first')).rejects.toThrow(
      '连段只能拼同一次任务里的相邻段'
    )
  })

  it('跨任务的逐段导出：各发各的，文件带上各自出处', async () => {
    scope = makeScope({
      segments: [
        {
          index: 0,
          first: pass(true, 'job1'),
          second: pass(false),
          sample: { hasLatent: true, hasSecondLatent: false, canSecondSample: true },
          jobId: 'job1',
          h3JobId: 'h3-job1',
          base: A
        },
        {
          index: 1,
          first: pass(true, 'job2'),
          second: pass(false),
          sample: { hasLatent: true, hasSecondLatent: false, canSecondSample: true },
          jobId: 'job2',
          h3JobId: 'h3-job2',
          base: A
        }
      ]
    })
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)
    sent = []
    const res = await outputs.exportSegments([0, 1], 'piecewise', 'first')
    expect(res.files.map((f) => f.jobId).sort()).toEqual(['job1', 'job2'])
    const exports = sent.filter((s) => s.url.includes('/export'))
    expect(exports).toHaveLength(2)
    expect(exports.map((s) => s.url.split('/jobs/')[1].split('/export')[0]).sort()).toEqual([
      'job1',
      'job2'
    ])
  })
})
