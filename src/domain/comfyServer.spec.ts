import { describe, expect, it } from 'vitest'
import {
  emptyLive,
  groupJobsByServer,
  makeServer,
  normalizeServers,
  normalizeServerUrl,
  resolveConfigBase,
  serverByUrl,
  serversFromConfigs,
  shortHost,
  vramUsage
} from '@/domain/comfyServer'
import type { RunJob } from '@/domain/runJob'

function job(patch: Partial<RunJob>): RunJob {
  return {
    id: 'j1',
    promptId: 'p1',
    episodeId: 'epi_1',
    episodeName: '第一集',
    templateName: 'tpl',
    configName: 'cfg',
    baseUrl: 'http://127.0.0.1:8188',
    workflowName: 'ep1',
    status: 'running',
    ...patch
  } as RunJob
}

describe('comfyServer：地址与命名', () => {
  it('归一只去空白和尾斜杠，不改协议和端口', () => {
    expect(normalizeServerUrl('  http://10.0.0.3:8188//  ')).toBe('http://10.0.0.3:8188')
    expect(normalizeServerUrl('')).toBe('')
    expect(shortHost('https://gpu.example.com:8188')).toBe('gpu.example.com:8188')
  })

  it('清单读盘容错：坏项丢掉、重复地址只留一条、名字缺失用地址', () => {
    const list = normalizeServers([
      { baseUrl: 'http://10.0.0.3:8188/' },
      { baseUrl: 'http://10.0.0.3:8188' },
      { baseUrl: '' },
      null,
      { name: 'B 机', baseUrl: 'http://10.0.0.4:8188', enabled: false },
      { name: '', baseUrl: 'http://10.0.0.5:8188' }
    ])
    expect(list).toHaveLength(3)
    expect(list[0].name).toBe('10.0.0.3:8188')
    expect(list[1].enabled).toBe(false)
    expect(list[2].name).toBe('10.0.0.5:8188')
    expect(serverByUrl(list, 'http://10.0.0.4:8188/')?.name).toBe('B 机')
  })

  it('新建时同名自动加序号', () => {
    const a = makeServer('http://10.0.0.3:8188', { name: '4090' })
    const b = makeServer('http://10.0.0.4:8188', { name: '4090', taken: [a.name] })
    expect(a.name).toBe('4090')
    expect(b.name).toBe('4090 (2)')
  })
})

describe('comfyServer：存量迁移', () => {
  it('老配置里的地址补进清单，用配置名当服务名', () => {
    const { servers, added } = serversFromConfigs(
      [],
      [
        { name: '4090 单卡', baseUrl: 'http://10.0.0.3:8188' },
        { name: 'A100 双卡', baseUrl: 'http://10.0.0.4:8188/' },
        // 同一台机器上的第二套参数：不该多出一台
        { name: '4090 二采', baseUrl: 'http://10.0.0.3:8188' }
      ]
    )
    expect(servers).toHaveLength(2)
    expect(added.map((s) => s.name)).toEqual(['4090 单卡', 'A100 双卡'])
  })

  it('已经在清单里的地址不再补，也不改已有的名字', () => {
    const exist = [makeServer('http://10.0.0.3:8188', { name: '我在用' })]
    const { servers, added } = serversFromConfigs(exist, [
      { name: '别的叫法', baseUrl: 'http://10.0.0.3:8188' }
    ])
    expect(added).toEqual([])
    expect(servers[0].name).toBe('我在用')
  })
})

describe('comfyServer：配置落到哪台', () => {
  const servers = [
    makeServer('http://10.0.0.3:8188', { name: 'A' }),
    makeServer('http://10.0.0.4:8188', { name: 'B' })
  ]

  it('有 serverId 就听清单的，配置里那个过期地址不参与', () => {
    const cfg = { serverId: servers[1].id, baseUrl: 'http://1.2.3.4:8188' }
    expect(resolveConfigBase(cfg, servers)).toBe('http://10.0.0.4:8188')
  })

  it('没有 serverId 的老配置仍按自己的 baseUrl 走', () => {
    expect(resolveConfigBase({ baseUrl: 'http://10.0.0.9:8188' }, servers)).toBe(
      'http://10.0.0.9:8188'
    )
  })

  it('指向的服务被删掉时回落到自己的地址，而不是变成空', () => {
    expect(resolveConfigBase({ serverId: 'srv_gone', baseUrl: 'http://10.0.0.9:8188' }, servers)).toBe(
      'http://10.0.0.9:8188'
    )
  })
})

describe('comfyServer：每台各自的队列', () => {
  const servers = [
    makeServer('http://10.0.0.3:8188', { name: 'A' }),
    makeServer('http://10.0.0.4:8188', { name: 'B' })
  ]

  it('按地址分堆，空着的机器也在列表里', () => {
    const rows = groupJobsByServer(
      [
        job({ id: 'j1', baseUrl: 'http://10.0.0.3:8188', status: 'running' }),
        job({ id: 'j2', baseUrl: 'http://10.0.0.3:8188/', status: 'queued' }),
        job({ id: 'j3', baseUrl: 'http://10.0.0.3:8188', status: 'done', endedAt: 100 })
      ],
      servers
    )
    expect(rows.map((r) => r.name)).toEqual(['A', 'B'])
    expect(rows[0].running.map((j) => j.id)).toEqual(['j1'])
    expect(rows[0].queued.map((j) => j.id)).toEqual(['j2'])
    expect(rows[0].active).toBe(2)
    expect(rows[0].lastDoneAt).toBe(100)
    // 这台一条任务都没有，也要出现在界面上（"空着"是个有用的信息）
    expect(rows[1].active).toBe(0)
    expect(rows[1].baseUrl).toBe('http://10.0.0.4:8188')
  })

  it('任务里出现过、清单里没有的地址追加在后面，不该凭空消失', () => {
    const rows = groupJobsByServer(
      [job({ id: 'jx', baseUrl: 'http://10.0.0.7:8188', status: 'running' })],
      servers
    )
    expect(rows).toHaveLength(3)
    expect(rows[2].serverId).toBe('')
    expect(rows[2].name).toBe('10.0.0.7:8188')
    expect(rows[2].active).toBe(1)
  })
})

describe('comfyServer：探活信息', () => {
  it('显存占用比，读不到总量时返回 null 而不是 0', () => {
    expect(vramUsage(emptyLive())).toBeNull()
    expect(vramUsage({ ...emptyLive(), vramTotal: 100, vramFree: 25 })).toBe(0.75)
    // 负数/异常不越界
    expect(vramUsage({ ...emptyLive(), vramTotal: 100, vramFree: 200 })).toBe(0)
  })
})
