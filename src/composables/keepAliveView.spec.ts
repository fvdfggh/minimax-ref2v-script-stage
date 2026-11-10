import { describe, expect, it } from 'vitest'
import {
  nextRouteId,
  routeCacheKey,
  shouldCacheRoute,
  shouldPoll
} from './keepAliveView'

describe('routeCacheKey —— 缓存实例的身份', () => {
  it('同一路由的 query 变化复用同一个实例（运行台两个列表是页内切换）', () => {
    const a = routeCacheKey({ name: 'studio', params: {}, query: { view: 'comfy' } })
    const b = routeCacheKey({ name: 'studio', params: {}, query: { view: 'hub' } })
    expect(a).toBe(b)
    expect(a).toBe('studio')
  })

  it('同一路由的不同集也共用一个实例：阶段组件读的是全局 project.current', () => {
    expect(routeCacheKey({ name: 'workbench', params: { id: 'ep-1' } })).toBe(
      routeCacheKey({ name: 'workbench', params: { id: 'ep-2' } })
    )
    expect(routeCacheKey({ name: 'series', params: { id: 's-1' } })).not.toBe(
      routeCacheKey({ name: 'workbench', params: { id: 's-1' } })
    )
  })

  it('没有 name 时退回 path，路由名不同当然各存一份', () => {
    expect(routeCacheKey({ path: '/studio' })).toBe('/studio')
    expect(routeCacheKey({ name: 'library' })).not.toBe(routeCacheKey({ name: 'studio' }))
  })

  it('登录页不缓存，其它路由都缓存', () => {
    expect(shouldCacheRoute({ name: 'login', meta: { keepAlive: false } })).toBe(false)
    expect(shouldCacheRoute({ name: 'library' })).toBe(true)
    expect(shouldCacheRoute({ name: 'studio', meta: {} })).toBe(true)
  })
})

describe('nextRouteId —— 失活实例不被地址栏牵着走', () => {
  it('失活时路由变成别的集，仍守住自己那份 id', () => {
    expect(nextRouteId('ep-1', 'ep-2', false)).toBe('ep-1')
    expect(nextRouteId('ep-1', '', false)).toBe('ep-1')
  })

  it('激活时认自己那份；空 id 不把身份清掉', () => {
    expect(nextRouteId('ep-1', 'ep-1', true)).toBe('ep-1')
    expect(nextRouteId('ep-1', 'ep-2', true)).toBe('ep-2')
    expect(nextRouteId('ep-1', '', true)).toBe('ep-1')
  })
})

describe('shouldPoll —— 两个队列各跑各的', () => {
  it('只有「整页激活」且「自己这张列表可见」才轮询', () => {
    expect(shouldPoll(true, true)).toBe(true)
    expect(shouldPoll(true, false)).toBe(false)
    expect(shouldPoll(false, true)).toBe(false)
    expect(shouldPoll(false, false)).toBe(false)
  })
})
