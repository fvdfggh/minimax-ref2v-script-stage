/**
 * 本机聚合服务（127.0.0.1）的所有文本调用都必须由后端发起。
 *
 * 这一份守的是两条容易回退的边界：
 * 1. 队列还没轮询过（queueReady=false）时也不能退回浏览器直连；
 * 2. 模型列表同样走后端 —— 列表直连、调用走后端会变成
 *    「下拉里选得出一个发不出去的模型」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { setDbImpl, setKvImpl } from '@/db'
import { createMemoryDb, createMemoryKv } from '@/db/memory'
import type { HubJob } from '@/domain/hubJob'

const { submitted, list, probeHub, jobOf } = vi.hoisted(() => {
  const submitted = { value: [] as any[] }
  const list = { value: [] as HubJob[] }
  const probeHub = vi.fn(async () => ['hub-model-a', 'hub-model-b'])
  const jobOf = (body: any): HubJob => ({
    id: `job-${submitted.value.length}`,
    kind: body.kind,
    label: body.label ?? '',
    hubBase: body.hubBase ?? '',
    path: body.path ?? '',
    refCount: 0,
    projectId: body.projectId ?? '',
    episodeId: body.episodeId ?? '',
    episodeName: body.episodeName ?? '',
    bind: body.bind ?? null,
    status: 'done',
    error: '',
    outputs: [],
    text: '后端返回的正文',
    progress: { phaseLabel: '完成', updatedAt: 0 },
    logs: [],
    submittedAt: 0,
    startedAt: 0,
    endedAt: 1,
    ms: 1,
    timeoutSec: 300,
    queuePosition: 0,
    applied: false,
    appliedAt: null
  })
  return { submitted, list, probeHub, jobOf }
})

vi.mock('@/core/backend', () => ({
  createBackendDb: () => ({}),
  backendKv: { get: async () => undefined, set: async () => {}, delete: async () => {} },
  hubListModels: probeHub,
  hubSubmit: vi.fn(async (body: any) => {
    submitted.value.push(body)
    const job = jobOf(body)
    list.value = [job, ...list.value]
    return job
  }),
  hubListJobs: vi.fn(async () => list.value.map((j) => ({ ...j }))),
  hubWatchStatus: vi.fn(async () => null),
  hubCancelJob: vi.fn(),
  hubForgetJob: vi.fn(async () => {}),
  hubClearFinished: vi.fn(async () => 0),
  hubOutputBlob: vi.fn(),
  hubMarkApplied: vi.fn(async () => {})
}))

import { useProviderStore } from './provider'

const LOCAL = 'http://127.0.0.1:8790/v1'

async function localProvider() {
  const p = useProviderStore()
  await p.load()
  await p.update(p.current!.id, {
    baseUrl: LOCAL,
    apiKey: 'sk-local',
    model: 'local-chat'
  })
  return p
}

beforeEach(() => {
  setDbImpl(createMemoryDb())
  setKvImpl(createMemoryKv())
  setActivePinia(createPinia())
  submitted.value = []
  list.value = []
  probeHub.mockClear()
  vi.unstubAllGlobals()
})

describe('聚合服务的文本调用只走后端队列', () => {
  it('★ 队列还没轮询过（queueReady=false）也不准直连', async () => {
    const p = await localProvider()
    // 没调过 hub.load()：这时 queueReady 一定是 false
    const text = await p.callText([{ role: 'user', content: 'hi' }], { label: '测试' })

    expect(text).toBe('后端返回的正文')
    expect(submitted.value).toHaveLength(1)
    const body = submitted.value[0]
    expect(body.kind).toBe('text')
    expect(body.hubBase).toBe('http://127.0.0.1:8790')
    expect(body.path).toBe('/v1/chat/completions')
    expect(body.body.model).toBe('local-chat')
    expect(body.body.messages).toEqual([{ role: 'user', content: 'hi' }])
  })

  it('模型列表也由后端代取（回环地址）', async () => {
    const p = await localProvider()
    const models = await p.probeModels()

    expect(models).toEqual(['hub-model-a', 'hub-model-b'])
    expect(probeHub).toHaveBeenCalledWith(LOCAL, 'sk-local')
  })
})

describe('远端供应商仍然浏览器直连', () => {
  it('非回环地址的文本调用不提交队列', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: '远端返回' } }] })
    }))
    vi.stubGlobal('fetch', fetchMock)

    const p = useProviderStore()
    await p.load()
    await p.update(p.current!.id, {
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-remote',
      model: 'deepseek-chat'
    })

    const text = await p.callText([{ role: 'user', content: 'hi' }])
    expect(text).toBe('远端返回')
    expect(submitted.value).toHaveLength(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('非回环地址的模型列表仍用现有直连', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: [{ id: 'deepseek-chat' }] })
    }))
    vi.stubGlobal('fetch', fetchMock)

    const p = useProviderStore()
    await p.load()
    await p.update(p.current!.id, {
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-remote',
      model: 'deepseek-chat'
    })

    expect(await p.probeModels()).toEqual(['deepseek-chat'])
    expect(probeHub).not.toHaveBeenCalled()
  })
})
