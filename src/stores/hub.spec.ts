/**
 * 聚合队列 store：下单 → 读 → **替前端把产物登记成素材**。
 *
 * 这一份守的是这次改造最要紧的那条承诺：「切页面不会把任务带走」。
 * 光把活交给后端还不够 —— 跑完那一刻发起它的弹窗可能已经卸载了，
 * 落库必须由这份 store 来做，而且做之前不能唤醒还在等结果的调用方，
 * 否则它回去一看素材库里没有这张图，比报错更难查。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { needsApply } from '@/domain/hubJob'
import type { HubJob } from '@/domain/hubJob'

const { list, applied, calls } = vi.hoisted(() => ({
  /** 后端任务表（替身）：poll 每次读它 */
  list: { value: [] as HubJob[] },
  /** 被打过勾的任务 id */
  applied: { value: [] as string[] },
  calls: { value: [] as string[] }
}))

vi.mock('@/core/backend', () => ({
  hubListJobs: vi.fn(async () => list.value.map((j) => ({ ...j }))),
  hubWatchStatus: vi.fn(async () => ({
    ok: true,
    singleFlight: true,
    running: '',
    runningLabel: '',
    runningKind: '',
    hubBase: 'http://127.0.0.1:8790',
    phaseLabel: '空闲',
    pending: 0,
    active: 0,
    total: list.value.length,
    lastError: ''
  })),
  hubSubmit: vi.fn(async (body: any) => {
    calls.value.push('submit')
    return { ...baseJob, id: 'new-1', label: body.label ?? '', bind: body.bind ?? null }
  }),
  // 模拟后端 mark_applied：按文件累计，全部登记完才把整条置为 applied
  hubMarkApplied: vi.fn(async (id: string, files?: string[], result?: boolean) => {
    const j = list.value.find((x) => x.id === id)
    if (!j) {
      applied.value.push(id)
      return
    }
    const done = new Set(j.appliedFiles ?? [])
    if (files) for (const f of files) done.add(f)
    else for (const o of j.outputs ?? []) done.add(o.filename)
    j.appliedFiles = [...done]
    if (result || !files) j.appliedResult = !!j.result
    const all =
      (j.outputs ?? []).every((o) => done.has(o.filename)) && (!j.result || !!j.appliedResult)
    if (all && !j.applied) {
      j.applied = true
      applied.value.push(id)
    }
  }),
  hubOutputBlob: vi.fn(async () => new Blob(['PNG'], { type: 'image/png' })),
  hubCancelJob: vi.fn(async (id: string) => ({ ...baseJob, id, status: 'cancelled' })),
  hubForgetJob: vi.fn(async () => {}),
  hubClearFinished: vi.fn(async () => 0)
}))

const writeAsset = vi.hoisted(() => vi.fn(async (..._args: any[]): Promise<any> => ({ id: 'a1' })))
const removeAsset = vi.hoisted(() => vi.fn(async () => {}))
const plateFor = vi.hoisted(() => vi.fn(() => null as { id: string } | null))
const updateEntity = vi.hoisted(() => vi.fn(async () => {}))
/** 主体的设定图结构：sheetSlot 落库要读它、也要写回它 */
const sheetEntity = vi.hoisted(() => ({ value: { id: 'ent1', refSheet: null as any } }))
const setRefSheet = vi.hoisted(() =>
  vi.fn(async (_id: string, s: any) => {
    sheetEntity.value.refSheet = s
  })
)
const composeRef = vi.hoisted(() => vi.fn(async () => ({ id: 'ref1' })))
/** 配音的落库语义在 voiceover store 里（占位让位 / 旧配音让位 / 改段长），这里只验证队列把活交给它 */
const attachVoice = vi.hoisted(() => vi.fn(async (..._args: any[]): Promise<any> => ({ id: 'v1' })))

const updateAsset = vi.hoisted(() => vi.fn(async () => {}))
const registryAssets = vi.hoisted(() => ({ value: [] as Array<{ originalName?: string }> }))
const scenePrev = vi.hoisted(() => ({ value: null as { id: string } | null }))
const projectCurrentId = vi.hoisted(() => ({ value: 'p1' }))
/** registry 真正载入的项目：项目层（母版）和 currentProjectId 不是一回事 */
const registryLoadedProjectId = vi.hoisted(() => ({ value: null as string | null }))

vi.mock('./registry', () => ({
  useRegistryStore: () => ({
    addGeneratedKeyframe: writeAsset,
    addGeneratedImage: writeAsset,
    attachEntityImage: writeAsset,
    addSheetImage: writeAsset,
    removeAsset,
    updateAsset,
    updateEntity,
    plateFor,
    sceneImageFor: () => scenePrev.value,
    assets: registryAssets.value,
    loadedProjectId: registryLoadedProjectId.value,
    entityById: { get: (id: string) => (id === sheetEntity.value.id ? sheetEntity.value : undefined) },
    setRefSheet,
    composeGroupAsReference: composeRef
  })
}))

vi.mock('./voiceover', () => ({
  useVoiceoverStore: () => ({ attach: attachVoice })
}))

vi.mock('./project', () => ({
  useProjectStore: () => ({ currentId: projectCurrentId.value })
}))

import { useHubStore } from './hub'

const baseJob: HubJob = {
  id: 'j1',
  kind: 'image-batch',
  label: '批量出图 2 张',
  hubBase: 'http://127.0.0.1:8790',
  path: '/v1/images/generations',
  refCount: 0,
  projectId: 'p1',
  episodeId: 'e1',
  episodeName: '第 1 集',
  bind: null,
  status: 'queued',
  error: '',
  outputs: [],
  text: '',
  progress: { phaseLabel: '排队中', updatedAt: 0 },
  logs: [],
  submittedAt: 1000,
  startedAt: null,
  endedAt: null,
  ms: 0,
  timeoutSec: 1800,
  queuePosition: 0,
  applied: false,
  appliedAt: null
}

function out(key: string) {
  return { key, kind: 'image' as const, filename: `hub-j1-${key}.png`, mime: 'image/png', bytes: 3, url: `/api/projects/p1/assets/hub-j1-${key}.png` }
}

let hub: ReturnType<typeof useHubStore>

beforeEach(() => {
  setActivePinia(createPinia())
  list.value = []
  applied.value = []
  calls.value = []
  writeAsset.mockClear()
  writeAsset.mockResolvedValue({ id: 'a1' })
  removeAsset.mockClear()
  updateAsset.mockClear()
  registryAssets.value = []
  scenePrev.value = null
  projectCurrentId.value = 'p1'
  registryLoadedProjectId.value = null
  updateEntity.mockClear()
  attachVoice.mockClear()
  setRefSheet.mockClear()
  composeRef.mockClear()
  sheetEntity.value.refSheet = {
    masterId: 'm1',
    groups: [
      { id: 'g1', label: '造型 1', headId: 'h1', viewIds: ['v1'], pickedViewId: 'v1', createdAt: 0 }
    ],
    active: null
  }
  plateFor.mockImplementation(() => null)
  hub = useHubStore()
})

describe('hub store 的可用性口径', () => {
  it('没读过后端之前不算能用（老后端 / 没起时调用方退回浏览器直连）', async () => {
    expect(hub.queueReady).toBe(false)
    await hub.load()
    expect(hub.queueReady).toBe(true)
  })

  it('读失败就收回这个结论：不能把出图交给一条读不通的队列', async () => {
    await hub.load()
    expect(hub.queueReady).toBe(true)
    list.value = []
    vi.spyOn(console, 'error').mockImplementation(() => {})
    // 让下一次读失败
    const backend = await import('@/core/backend')
    vi.mocked(backend.hubListJobs).mockRejectedValueOnce(new Error('404'))
    await hub.poll()
    expect(hub.queueReady).toBe(false)
    expect(hub.readError).toContain('404')
  })
})

describe('产物落库', () => {
  it('带 bind 的一跑：poll 读到 done 就按 bind 登记，并回后端打勾', async () => {
    list.value = [
      {
        ...baseJob,
        status: 'done',
        outputs: [out('b1#0'), out('b1#40')],
        bind: {
          byKey: {
            'b1#0': { to: 'keyframe', beatId: 'b1', placement: 'at', frameIdx: 0 },
            'b1#40': { to: 'keyframe', beatId: 'b1', placement: 'at', frameIdx: 40, replaceAssetId: 'slot-2' }
          }
        }
      }
    ]
    await hub.poll()
    // 等 applyOne 里那几个 await 走完（poll 是 void 起它的）
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    expect(writeAsset).toHaveBeenCalledTimes(2)
    // addGeneratedKeyframe(项目, 片段, 文件, 落点)
    expect(writeAsset.mock.calls[0][1]).toBe('b1')
    expect(writeAsset.mock.calls[0][3]).toMatchObject({ placement: 'at', frameIdx: 0 })
    expect(writeAsset.mock.calls[1][3]).toMatchObject({ frameIdx: 40 })
    // 「占位让位」跟着入库一起做完 —— 少这一步，卡片上会留一个已经填上的空槽
    expect(removeAsset).toHaveBeenCalledWith('slot-2')
  })

  it('没有 bind 的一跑不入库也不打勾（产物归发起它的组件收）', async () => {
    list.value = [{ ...baseJob, status: 'done', outputs: [out('')] }]
    await hub.poll()
    await new Promise((r) => setTimeout(r, 0))
    expect(writeAsset).not.toHaveBeenCalled()
    expect(applied.value).toEqual([])
  })

  it('场景总图换底：新的存好就把这一场旧的那张腾掉', async () => {
    plateFor.mockImplementation(() => ({ id: 'old-plate' }))
    list.value = [
      {
        ...baseJob,
        status: 'done',
        outputs: [out('s1')],
        bind: { one: { to: 'generatedImage', kind: 'plate', refId: 's1' } }
      }
    ]
    await hub.poll()
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    expect(removeAsset).toHaveBeenCalledWith('old-plate')
  })

  it('入库失败要说出来，还要留着能重试 —— 字节已经在盘上了', async () => {
    writeAsset.mockRejectedValueOnce(new Error('这一格找不到对应的片段'))
    list.value = [
      {
        ...baseJob,
        status: 'done',
        outputs: [out('b1#0')],
        bind: { one: { to: 'keyframe', beatId: 'b1' } }
      }
    ]
    await hub.poll()
    await vi.waitFor(() => expect(hub.applyErrors['j1']).toBeTruthy())
    expect(applied.value).toEqual([])
    // 「重新入库」再走一次就补上
    writeAsset.mockResolvedValueOnce({ id: 'a2' } as any)
    await hub.retryApply('j1')
    expect(applied.value).toEqual(['j1'])
    expect(hub.applyErrors['j1']).toBeUndefined()
  })
})

describe('音色任务的收尾（配音 / 设计 / 固化）', () => {
  function audioOut(key: string) {
    return {
      key,
      kind: 'audio' as const,
      filename: `hub-j1-${key}.wav`,
      mime: 'audio/wav',
      bytes: 4,
      url: `/api/projects/p1/assets/hub-j1-${key}.wav`
    }
  }

  it('配音落地后交给 voiceover.attach：占位让位与旧配音让位那一套只有一份', async () => {
    list.value = [
      {
        ...baseJob,
        kind: 'voice',
        status: 'done',
        outputs: [audioOut('')],
        bind: { one: { to: 'voiceover', beatId: 'b1', voiceId: 'vp1', frameIdx: 0, label: '台词配音' } }
      }
    ]
    await hub.poll()
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    expect(attachVoice).toHaveBeenCalledTimes(1)
    const [pid, beatId, file, opts] = attachVoice.mock.calls[0]
    expect(pid).toBe('p1')
    expect(beatId).toBe('b1')
    expect(file).toBeInstanceOf(File)
    expect(opts).toMatchObject({ voiceId: 'vp1', frameIdx: 0, label: '台词配音' })
  })

  it('固化音色的产物是任务行里的 result，没有文件也照样写回主体', async () => {
    list.value = [
      {
        ...baseJob,
        kind: 'voice-fix',
        status: 'done',
        label: '固化音色 · 阿澈',
        outputs: [],
        result: {
          id: 'pack-1',
          desc: '低沉',
          seed: 42,
          sample: 'cand-1',
          text: '你好',
          fixedAt: 123,
          bytes: 1,
          cached: false
        },
        bind: { one: { to: 'voicePack', entityId: 'e1' } }
      }
    ]
    await hub.poll()
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    expect(updateEntity).toHaveBeenCalledWith('e1', {
      voicePack: { id: 'pack-1', desc: '低沉', seed: 42, sample: 'cand-1', text: '你好', fixedAt: 123 }
    })
  })

  it('设计音色的结果不写回主体：候选只躺在任务行里等人试听', async () => {
    list.value = [
      {
        ...baseJob,
        kind: 'voice-design',
        status: 'done',
        result: { name: 'cand-1', seed: 42, desc: 'd', text: 't', seconds: 2, bytes: 1, cached: false },
        bind: { one: { to: 'voiceDesign', entityId: 'e1', seed: 42 } }
      }
    ]
    await hub.poll()
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    expect(writeAsset).not.toHaveBeenCalled()
    expect(updateEntity).not.toHaveBeenCalled()
  })

  it('候选只取最近一批：换一批之后上一批不再挂在面板下面', async () => {
    const cand = (name: string, seed: number, submittedAt: number): HubJob => ({
      ...baseJob,
      id: `j-${name}`,
      kind: 'voice-design',
      status: 'done',
      submittedAt,
      result: { name, seed, desc: 'd', text: 't', seconds: 1, bytes: 1, cached: false },
      bind: { one: { to: 'voiceDesign', entityId: 'e1', seed } }
    })
    list.value = [
      cand('old-1', 11, 1000),
      cand('old-2', 42, 1010),
      cand('new-1', 7, 60000),
      cand('new-2', 8, 60010)
    ]
    await hub.poll()
    expect(hub.voiceCandidates('e1').map((c) => c.name)).toEqual(['new-1', 'new-2'])
    expect(hub.voiceCandidates('e2')).toEqual([])
  })

  it('固定过音色后，那一批候选就不再挂着（重新设计才会出现新的一批）', async () => {
    const cand = (name: string, seed: number, submittedAt: number): HubJob => ({
      ...baseJob,
      id: `j-${name}`,
      kind: 'voice-design',
      status: 'done',
      submittedAt,
      result: { name, seed, desc: 'd', text: 't', seconds: 1, bytes: 1, cached: false },
      bind: { one: { to: 'voiceDesign', entityId: 'e1', seed } }
    })
    const fix: HubJob = {
      ...baseJob,
      id: 'j-fix',
      kind: 'voice-fix',
      status: 'done',
      submittedAt: 90000,
      result: { id: 'pack-1', desc: 'd', seed: 42, sample: 'cand-42', text: 't', bytes: 1, fixedAt: 1, cached: false },
      bind: { one: { to: 'voicePack', entityId: 'e1' } }
    }
    list.value = [cand('cand-42', 42, 60000), fix]
    await hub.poll()
    expect(hub.voiceCandidates('e1')).toEqual([])
    // 再设计一批（提交时间比固化晚）就该重新出现
    list.value = [cand('cand-42', 42, 60000), fix, cand('cand-7', 7, 120000)]
    await hub.poll()
    expect(hub.voiceCandidates('e1').map((c) => c.name)).toEqual(['cand-7'])
  })
})

describe('等待的时机', () => {
  it('带 bind 的任务要等产物真的进库了才唤醒等待方', async () => {
    list.value = [{ ...baseJob, status: 'done', outputs: [out('b1#0')], applied: false }]
    const bind = { one: { to: 'keyframe' as const, beatId: 'b1' } }
    list.value[0].bind = bind
    const seen: string[] = []
    const p = hub.wait('j1').then((j) => {
      seen.push(`唤醒时库里已有 ${writeAsset.mock.calls.length} 张 / 打勾 ${applied.value.join(',')}`)
      return j
    })
    await hub.poll()
    await p
    expect(seen).toEqual(['唤醒时库里已有 1 张 / 打勾 j1'])
  })

  it('入库彻底失败时照样唤醒：宁可报"跑完了没登记上"，不能永远说"正在生成"', async () => {
    list.value = [{ ...baseJob, status: 'done', outputs: [out('b1#0')], applied: false }]
    list.value[0].bind = { one: { to: 'keyframe', beatId: 'b1' } }
    // 只让这一格失败：mockRejectedValue 会把实现永久改掉，后面的用例全跟着挂
    writeAsset.mockRejectedValueOnce(new Error('素材库写不进去'))
    const p = hub.wait('j1')
    await hub.poll()
    await expect(p).resolves.toMatchObject({ id: 'j1', status: 'done' })
  })

  it('没有 bind 的任务跑完就叫人，不等（ImageGenModal 那种要先预览再点采用）', async () => {
    list.value = [{ ...baseJob, status: 'done', outputs: [out('')] }]
    const p = hub.wait('j1')
    await hub.poll()
    await expect(p).resolves.toMatchObject({ status: 'done' })
    expect(writeAsset).not.toHaveBeenCalled()
  })
})

describe('行内那句话', () => {
  it('排在第几就写第几；开跑了换成后端那句阶段话术', async () => {
    list.value = [
      { ...baseJob, id: 'a', status: 'queued', queuePosition: 2, bind: { one: { to: 'keyframe', beatId: 'b1' } } },
      { ...baseJob, id: 'b', status: 'queued', queuePosition: 1, bind: { one: { to: 'keyframe', beatId: 'b2' } } }
    ]
    await hub.poll()
    expect(hub.phaseForBeat('b1')).toBe('排队中 · 第 2 位')
    expect(hub.phaseForBeat('b2')).toBe('排队中 · 第 1 位')
    expect(hub.phaseForBeat('b3')).toBe('')
    list.value = [
      {
        ...baseJob,
        id: 'a',
        status: 'running',
        startedAt: 1000,
        progress: { phaseLabel: '正在装模型', updatedAt: 1 },
        bind: { one: { to: 'keyframe', beatId: 'b1' } }
      }
    ]
    await hub.poll()
    expect(hub.phaseForBeat('b1')).toBe('正在装模型')
  })

  it('批量任务里只要有一格属于这一段就算这段在跑（byKey 也要查到）', async () => {
    list.value = [
      {
        ...baseJob,
        status: 'running',
        startedAt: 1,
        bind: { byKey: { 'b7#0': { to: 'keyframe', beatId: 'b7' } } }
      }
    ]
    await hub.poll()
    expect(hub.phaseForBeat('b7')).toBe('正在生成')
  })
})

describe('设定图单张出图：队列直接写回槽位', () => {
  function sheetJob(bind: HubJob['bind']): HubJob {
    return { ...baseJob, status: 'done', kind: 'image', outputs: [out('')], bind }
  }
  const viewBind = (extra: Record<string, unknown> = {}) => ({
    one: {
      to: 'sheetSlot' as const,
      entityId: 'ent1',
      slot: 'view' as const,
      groupId: 'g1',
      label: '三视图',
      ...extra
    }
  })

  it('新三视图：登记素材 + 挂进这一组 + 自动拼成参考图', async () => {
    list.value = [sheetJob(viewBind())]
    await hub.poll()
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    expect(writeAsset).toHaveBeenCalledTimes(1)
    expect(sheetEntity.value.refSheet.groups[0].viewIds).toEqual(['v1', 'a1'])
    expect(composeRef).toHaveBeenCalledWith('p1', 'ent1', 'g1', 'a1')
  })

  it('改提示词重出：位置不变、pickedViewId 跟着换、旧素材让位', async () => {
    list.value = [sheetJob(viewBind({ replaceAssetId: 'v1' }))]
    await hub.poll()
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    const g = sheetEntity.value.refSheet.groups[0]
    expect(g.viewIds).toEqual(['a1'])
    expect(g.pickedViewId).toBe('a1')
    expect(removeAsset).toHaveBeenCalledWith('v1')
  })

  it('重复入库（打卡超时后重试）：旧 id 已不在就不再造第二张素材', async () => {
    sheetEntity.value.refSheet.groups[0].viewIds = ['a1']
    sheetEntity.value.refSheet.groups[0].pickedViewId = 'a1'
    list.value = [sheetJob(viewBind({ replaceAssetId: 'v1' }))]
    await hub.poll()
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    expect(writeAsset).not.toHaveBeenCalled()
    expect(setRefSheet).not.toHaveBeenCalled()
  })

  it('基模头重出：换 masterId，旧图不再被引用就删掉', async () => {
    list.value = [
      sheetJob({
        one: {
          to: 'sheetSlot',
          entityId: 'ent1',
          slot: 'master',
          replaceAssetId: 'm1',
          label: '基模头'
        }
      })
    ]
    await hub.poll()
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    expect(sheetEntity.value.refSheet.masterId).toBe('a1')
    expect(removeAsset).toHaveBeenCalledWith('m1')
  })

  it('组头新建一组：variant 一并写进去', async () => {
    list.value = [
      sheetJob({
        one: { to: 'sheetSlot', entityId: 'ent1', slot: 'head', variant: '冬装', label: '组头' }
      })
    ]
    await hub.poll()
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    const groups = sheetEntity.value.refSheet.groups
    expect(groups).toHaveLength(2)
    expect(groups[1]).toMatchObject({ headId: 'a1', viewIds: [], variant: '冬装' })
  })

  it('空 bind（后端默认 {}）不算有落点：不假打卡、不写素材', async () => {
    const job = sheetJob({})
    expect(needsApply(job)).toBe(false)
    list.value = [job]
    await hub.poll()
    await new Promise((r) => setTimeout(r, 0))
    expect(writeAsset).not.toHaveBeenCalled()
    expect(applied.value).toEqual([])
  })
})

describe('登记进度由后台单点维护', () => {
  const keyframeBind = { one: { to: 'keyframe' as const, beatId: 'b1' } }

  it('手动「重新入库」对空 bind 也不空跑：不能一个没写却显示已登记', async () => {
    list.value = [{ ...baseJob, status: 'done', outputs: [out('')], bind: {} }]
    await hub.poll()
    await hub.retryApply('j1')
    expect(writeAsset).not.toHaveBeenCalled()
    expect(applied.value).toEqual([])
    expect(hub.applyErrors['j1']).toBeUndefined()
  })

  it('未知 / 废弃落点会报错而不是静默打卡', async () => {
    list.value = [
      {
        ...baseJob,
        status: 'done',
        outputs: [out('')],
        bind: { one: { to: 'sheetImage', entityId: 'ent1' } as any }
      }
    ]
    await hub.poll()
    await vi.waitFor(() => expect(hub.applyErrors['j1']).toBeTruthy())
    expect(hub.applyErrors['j1']).toContain('sheetSlot')
    expect(applied.value).toEqual([])
  })

  it('批量里一张失败：只打卡成功的那张，重试时不重写已登记的', async () => {
    const a = out('a')
    const b = out('b')
    list.value = [
      { ...baseJob, status: 'done', outputs: [a, b], bind: keyframeBind }
    ]
    writeAsset.mockImplementation(async (_pid: string, _beat: string, file: File) => {
      if (file.name === b.filename) throw new Error('这一格找不到对应的片段')
      return { id: 'a1' }
    })
    await hub.poll()
    await vi.waitFor(() => expect(hub.applyErrors['j1']).toBeTruthy())
    expect(applied.value).toEqual([])
    expect(writeAsset).toHaveBeenCalledTimes(2)
    expect(list.value[0].appliedFiles).toEqual([a.filename])

    writeAsset.mockResolvedValue({ id: 'a2' } as any)
    await hub.retryApply('j1')
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    // 只补 b，a 不再重写 —— 素材库里不会多出一张重复的
    expect(writeAsset).toHaveBeenCalledTimes(3)
    expect(hub.applyErrors['j1']).toBeUndefined()
  })

  it('后台说已经登记过的产物不再写第二遍', async () => {
    const a = out('a')
    const b = out('b')
    list.value = [
      {
        ...baseJob,
        status: 'done',
        outputs: [a, b],
        appliedFiles: [a.filename],
        bind: keyframeBind
      }
    ]
    await hub.poll()
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    expect(writeAsset).toHaveBeenCalledTimes(1)
  })

  it('同一份产物已进过素材库（打卡丢过）：只补打卡，不造第二张', async () => {
    const a = out('a')
    registryAssets.value = [{ originalName: a.filename }]
    list.value = [{ ...baseJob, status: 'done', outputs: [a], bind: keyframeBind }]
    await hub.poll()
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    expect(writeAsset).not.toHaveBeenCalled()
  })

  it('切到别的项目时不拿错项目的上下文落库，切回来自动补上', async () => {
    projectCurrentId.value = 'p2'
    list.value = [
      {
        ...baseJob,
        projectId: 'p1',
        status: 'done',
        outputs: [out('')],
        bind: { one: { to: 'generatedImage', kind: 'scene', refId: 'b1' } }
      }
    ]
    await hub.poll()
    await new Promise((r) => setTimeout(r, 0))
    expect(writeAsset).not.toHaveBeenCalled()
    expect(applied.value).toEqual([])

    projectCurrentId.value = 'p1'
    await hub.poll()
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    expect(writeAsset).toHaveBeenCalledTimes(1)
  })

  it('项目层（series）出图：currentId 停在某一集，也按 registry 载入的项目落库', async () => {
    // 母版页载入的是 series，project.currentId 仍指向上次打开的那一集
    registryLoadedProjectId.value = 'p1'
    projectCurrentId.value = 'e1'
    list.value = [
      {
        ...baseJob,
        projectId: 'p1',
        status: 'done',
        outputs: [out('')],
        bind: { one: { to: 'generatedImage', kind: 'scene', refId: 'b1' } }
      }
    ]
    await hub.poll()
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    expect(writeAsset).toHaveBeenCalledTimes(1)
  })

  it('场景图重新生成：新图入库后把这一段的旧图腾掉', async () => {
    scenePrev.value = { id: 'old-scene' }
    list.value = [
      {
        ...baseJob,
        status: 'done',
        outputs: [out('')],
        bind: { one: { to: 'generatedImage', kind: 'scene', refId: 'b1' } }
      }
    ]
    await hub.poll()
    await vi.waitFor(() => expect(applied.value).toEqual(['j1']))
    expect(removeAsset).toHaveBeenCalledWith('old-scene')
  })
})
