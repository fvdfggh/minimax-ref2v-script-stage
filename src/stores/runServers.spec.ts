/**
 * 多台 ComfyUI 的回归测试。
 *
 * 这里锁的是「机器」和「参数」分开之后最容易退化的几件事：
 *   · 老工作区升级上来时，服务清单要从运行配置里长出来（否则一台都选不了）；
 *   · 换机器只换地址，不动参数；
 *   · 删一台不能把指向它的配置变成空地址；
 *   · 清单要落盘，重开还在。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { kvGet, kvSet, setDbImpl, setKvImpl } from '@/db'
import { createMemoryDb, createMemoryKv } from '@/db/memory'
import { useRunStore } from './run'
import { defaultRunConfig } from '@/domain/run'

const A = 'http://10.0.0.3:8188'
const B = 'http://10.0.0.4:8188'

describe('run store：多台 ComfyUI', () => {
  beforeEach(() => {
    setDbImpl(createMemoryDb())
    setKvImpl(createMemoryKv())
    setActivePinia(createPinia())
  })

  it('老工作区：配置里出现过的地址自动成为服务，用配置名命名', async () => {
    await kvSet('runConfigs', [
      { ...defaultRunConfig(), id: 'c1', name: '4090 单卡', baseUrl: A },
      { ...defaultRunConfig(), id: 'c2', name: 'A100 双卡', baseUrl: B }
    ])
    const run = useRunStore()
    await run.load()

    expect(run.servers.map((s) => s.name)).toEqual(['4090 单卡', 'A100 双卡'])
    expect(run.servers.map((s) => s.baseUrl)).toEqual([A, B])
    // 默认目标 = 第一台，并且落盘了
    expect(run.targetServerId).toBe(run.servers[0].id)
    const saved = await kvGet<unknown[]>('comfyServers', [])
    expect(saved).toHaveLength(2)
  })

  it('同一台机器上的两套参数只算一台服务', async () => {
    await kvSet('runConfigs', [
      { ...defaultRunConfig(), id: 'c1', name: '一采', baseUrl: A },
      { ...defaultRunConfig(), id: 'c2', name: '二采', baseUrl: `${A}/` }
    ])
    const run = useRunStore()
    await run.load()
    expect(run.servers).toHaveLength(1)
  })

  it('换机器只换地址，参数一个字不动', async () => {
    await kvSet('runConfigs', [
      { ...defaultRunConfig(), id: 'c1', name: '一套参数', baseUrl: A, steps: 33, cards: '0,1' }
    ])
    const run = useRunStore()
    await run.load()
    const b = run.addServer(B, { name: 'B 机' })
    const cfg = run.configs[0]

    const onB = run.configOnServer(cfg, b.id)
    expect(onB.baseUrl).toBe(B)
    expect(onB.serverId).toBe(b.id)
    expect(onB.steps).toBe(33)
    expect(onB.cards).toBe('0,1')
    // 原配置没被改
    expect(run.configs[0].baseUrl).toBe(A)
  })

  it('删一台：指向它的配置回落到自己的地址，并报出还在跑的任务数', async () => {
    await kvSet('runConfigs', [
      { ...defaultRunConfig(), id: 'c1', name: '配置', baseUrl: A, serverId: 'srv_x' }
    ])
    const run = useRunStore()
    await run.load()
    const s = run.servers[0]
    run.patch('c1', { serverId: s.id })

    expect(run.removeServer(s.id)).toBe(0)
    expect(run.servers).toHaveLength(0)
    expect(run.configs[0].serverId).toBeUndefined()
    expect(run.configs[0].baseUrl).toBe(A)
  })

  it('改地址会作废这一台旧的探活数据', async () => {
    const run = useRunStore()
    const s = run.addServer(A, { name: 'A' })
    expect(run.liveOf(A).at).toBe(0)
    run.patchServer(s.id, { baseUrl: B })
    // 旧地址没有快照可读，新地址也没被顶替成旧的
    expect(run.liveOf(A).at).toBe(0)
    expect(run.liveOf(B).at).toBe(0)
    expect(run.servers[0].baseUrl).toBe(B)
  })

  it('停用后不再出现在「可用来出片」的清单里', () => {
    const run = useRunStore()
    const a = run.addServer(A, { name: 'A' })
    const b = run.addServer(B, { name: 'B' })
    run.patchServer(b.id, { enabled: false })
    expect(run.usableServers.map((s) => s.id)).toEqual([a.id])
  })
})
