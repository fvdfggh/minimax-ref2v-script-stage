/**
 * 产物探测：首屏只问一采。
 *
 * 背景（实测）：ComfyUI 那两个状态端点按段扫盘，~270–450ms/段，6 段就是 1.7s
 * 一个；更糟的是节点那边同步阻塞单事件循环，三个探测并发发出也会排队 ——
 * 首屏光这一项就要 5 秒以上。所以 `load()` 默认只问一采，二采交给
 * `probeSecond()`（用户真进二采时现问）。
 *
 * 这里锁住的是"别哪天又顺手把二采塞回首屏"这件事。
 */
import { setActivePinia, createPinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setBackendBase } from '@/core/backend'
import { useOutputsStore, type ProductContext } from './outputs'

const PLAN = [
  { frames: 120, beatCount: 2, refPrev: false },
  { frames: 141, beatCount: 3, refPrev: true }
]

const CTX: ProductContext = {
  baseUrl: 'http://127.0.0.1:8188',
  nodeId: '39',
  workflowName: 'ep1',
  timelineSource: 'binding',
  timeline: { segments: [] },
  fps: 24
}

/** 每次探到的 path（用来看到底发了哪些请求） */
let paths: string[] = []

function stubProxy() {
  paths = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: unknown, init: { body?: string } | undefined) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        path?: string
        body?: { source?: string }
      }
      paths.push(`${body.path}|${body.body?.source ?? '-'}`)
      const json = {
        segments: [
          { index: 0, hasClip: true, hasFrames: false, hasLatent: true, exportable: true, stale: false },
          { index: 1, hasClip: false, hasFrames: false, hasLatent: true, exportable: true, stale: false }
        ]
      }
      return new Response(JSON.stringify({ status: 200, ok: true, json }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    })
  )
}

describe('产物探测的请求面', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setBackendBase('http://127.0.0.1:8787')
    stubProxy()
  })

  it('默认只问一采：二采一个请求都不发，也不谎称"问过了"', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN)

    expect(paths).toEqual(['/minimax/director_opt/segment_export_status|1st'])
    expect(outputs.rows[0].first.hasClip).toBe(true)
    // 没问过 ≠ 问回来是空：导出弹窗据此决定要不要现检
    expect(outputs.secondProbedAt).toBe(0)
    expect(outputs.probed).toBe(true)
  })

  it('要二采时才补那两个请求', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN, { second: true })

    expect(paths).toHaveLength(3)
    expect(paths).toContain('/minimax/director_opt/segment_export_status|2nd')
    expect(paths).toContain('/minimax/director_opt/second_sample_status|-')
    expect(outputs.secondProbedAt).toBeGreaterThan(0)
  })

  it('重探时保留"二采已问过"：不会把二采状态打回待检测', async () => {
    const outputs = useOutputsStore()
    await outputs.load(CTX, PLAN, { second: true })
    paths = []
    await outputs.reload()

    expect(paths).toHaveLength(3)
    expect(outputs.secondProbedAt).toBeGreaterThan(0)
  })

  it('一采挂了才算彻底失败：只问一采时不能报"三个都挂了"', async () => {
    const outputs = useOutputsStore()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('down', { status: 500 }))
    )
    await outputs.load(CTX, PLAN)
    expect(outputs.probed).toBe(false)
    expect(outputs.error).toContain('一采状态')
  })
})

/* ------------------------------------------------------------------------- */

const A = 'http://10.0.0.2:8188'
const B = 'http://127.0.0.1:8188'

/**
 * 按地址给不同应答：
 *   down  —— 连不上（服务关机 / 端口不通）
 *   empty —— 连上了，但这份缓存是空的（典型：这台没挂上共享 output）
 *   ok    —— 有片
 */
function stubByServer(mode: Record<string, 'down' | 'empty' | 'ok'>) {
  paths = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: unknown, init: { body?: string } | undefined) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as {
        base?: string
        path?: string
        body?: { source?: string }
      }
      const base = String(req.base ?? '')
      paths.push(`${base}|${req.path ?? ''}|${req.body?.source ?? '-'}`)
      const how = mode[base] ?? 'ok'
      if (how === 'down') {
        return new Response(JSON.stringify({ status: 502, ok: false, text: 'connection refused' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      const segments =
        how === 'empty'
          ? []
          : [{ index: 0, hasClip: true, hasFrames: false, hasLatent: true, exportable: true, stale: false }]
      return new Response(JSON.stringify({ status: 200, ok: true, json: { segments } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    })
  )
}

/**
 * 产物在共享缓存里：latent / 分段 mp4 / 连段 mp4 都落在 ComfyUI 的 output 目录，
 * 几台服务指同一个 output 时谁都能读、谁都能导出。所以绑定那台只是"上次提交到
 * 哪台"，它关机了不该把这一集判死。
 */
describe('产物探测的服务兜底', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setBackendBase('http://127.0.0.1:8787')
  })

  const CTX2: ProductContext = { ...CTX, baseUrl: A, fallbacks: [B] }

  it('首选连不上就换下一台，并把上下文换成真正给出结果的那台', async () => {
    stubByServer({ [A]: 'down', [B]: 'ok' })
    const outputs = useOutputsStore()
    await outputs.load(CTX2, PLAN)

    expect(outputs.rows[0].first.hasClip).toBe(true)
    expect(outputs.probed).toBe(true)
    // 候选中前面失败不算"部分状态没取到"——那正是兜底生效
    expect(outputs.error).toBe('')
    // 取片 URL 必须跟着换，否则 <video> 还指着关机那台
    expect(outputs.ctx?.baseUrl).toBe(B)
    expect(decodeURIComponent(outputs.rows[0].firstUrl)).toContain(B)
  })

  it('首选能连上但全空：接着问下一台，不拿这份空结论判死', async () => {
    stubByServer({ [A]: 'empty', [B]: 'ok' })
    const outputs = useOutputsStore()
    await outputs.load(CTX2, PLAN)

    expect(outputs.rows[0].first.hasClip).toBe(true)
    expect(outputs.ctx?.baseUrl).toBe(B)
    expect(paths.filter((p) => p.startsWith(A))).toHaveLength(1)
  })

  it('全都连不上才报错，并把每台的地址带出来', async () => {
    stubByServer({ [A]: 'down', [B]: 'down' })
    const outputs = useOutputsStore()
    await outputs.load(CTX2, PLAN)

    expect(outputs.probed).toBe(false)
    expect(outputs.error).toContain(A)
    expect(outputs.error).toContain(B)
  })

  it('导出时首选挂了也换一台：共享缓存下哪台执行都一样', async () => {
    // 先让 A 在线，把上下文定在 A
    stubByServer({ [A]: 'ok' })
    const outputs = useOutputsStore()
    await outputs.load(CTX2, PLAN)
    expect(outputs.ctx?.baseUrl).toBe(A)

    // 导出那一刻 A 关机了
    stubByServer({ [A]: 'down', [B]: 'ok' })
    const res = await outputs.exportSegments([0], 'piecewise', 'first')
    expect(res).toBeTruthy()
    expect(outputs.ctx?.baseUrl).toBe(B)
  })
})
