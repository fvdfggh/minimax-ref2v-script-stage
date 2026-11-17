import { afterEach, describe, expect, it, vi } from 'vitest'
import { comfyBreakerOpen, comfyPing, comfyProxy, proxyFrontTimeoutMs } from './comfy'

afterEach(() => {
  vi.unstubAllGlobals()
})

/**
 * 转发是两条独立超时：后端 urllib 的 socket 超时（秒）和前端 AbortController
 * 的硬截止（毫秒）。前端必须盖住后端 + 余量，否则后端还在跑，浏览器先报超时。
 */
describe('转发的前端预算', () => {
  it('没给后端秒数时按后端默认 30s 算', () => {
    expect(proxyFrontTimeoutMs()).toBe(35000)
    expect(proxyFrontTimeoutMs(0)).toBe(35000)
    expect(proxyFrontTimeoutMs(-5)).toBe(35000)
  })

  it('短请求不会缩到 15s 以下（探活 6s 仍给足建连余量）', () => {
    expect(proxyFrontTimeoutMs(6)).toBe(15000)
    expect(proxyFrontTimeoutMs(10)).toBe(15000)
  })

  it('长请求按秒数放大并留 5s 余量', () => {
    expect(proxyFrontTimeoutMs(30)).toBe(35000)
    expect(proxyFrontTimeoutMs(60)).toBe(65000)
    // 分段导出：19 段解码重编码实测 47s，后端给 300s
    expect(proxyFrontTimeoutMs(300)).toBe(305000)
    // 音色固化：后端 360s
    expect(proxyFrontTimeoutMs(360)).toBe(365000)
  })

  it('永远大于后端那条，不会出现前端先掐断', () => {
    for (const sec of [6, 10, 15, 20, 25, 30, 60, 120, 300, 360]) {
      expect(proxyFrontTimeoutMs(sec)).toBeGreaterThan(sec * 1000)
    }
  })
})

/**
 * 「连不上 ComfyUI」时的熔断。
 *
 * 锁的是**页面为什么会被卡死**这条因果链：死机器上每多发一条转发请求，就多占
 * 一格浏览器的并发连接（同一个 origin 只有 6 条），普通接口跟着排队。所以失败
 * 之后必须短时间内不再往那台打；而用户点「探活」要能真的再试一次。
 */
const dead = 'http://10.9.9.1:8188'
const back = 'http://10.9.9.2:8188'
const picky = 'http://10.9.9.3:8188'

function stubFetch(impl: (url: string) => Promise<unknown>) {
  const spy = vi.fn((url: string) => impl(String(url)))
  vi.stubGlobal('fetch', spy)
  return spy
}

describe('连不上时的熔断', () => {
  it('失败一次之后不再重复打请求，立刻给结论', async () => {
    const spy = stubFetch(async () => {
      throw new Error('boom')
    })

    await expect(comfyProxy(dead, 'GET', '/system_stats')).rejects.toThrow('连不上剧本台后端')
    expect(spy).toHaveBeenCalledTimes(1)
    expect(comfyBreakerOpen(dead)).toBe(true)

    // 第二次：直接抛，连 fetch 都不发 —— 这才叫"不占连接"
    await expect(comfyProxy(dead, 'GET', '/queue')).rejects.toThrow('刚才那次没通')
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('探活在熔断窗口里仍然真打一次，恢复后自动解除', async () => {
    let up = false
    const spy = stubFetch(async () => {
      if (!up) throw new Error('boom')
      return {
        ok: true,
        json: async () => ({ status: 200, ok: true, json: { devices: [] }, text: '' })
      }
    })

    await expect(comfyProxy(back, 'GET', '/system_stats')).rejects.toThrow()
    expect(comfyBreakerOpen(back)).toBe(true)

    // 机器其实已经起来了：点探活必须探得到，否则界面永远停在「连不上」
    up = true
    const ping = await comfyPing(back)
    expect(ping.ok).toBe(true)
    expect(comfyBreakerOpen(back)).toBe(false)
    expect(spy).toHaveBeenCalledTimes(2)
  })

  it('对面答了（哪怕 400）不算连不上，不进熔断', async () => {
    stubFetch(async () => ({
      ok: true,
      json: async () => ({ status: 400, ok: false, text: 'bad prompt', json: null })
    }))

    const res = await comfyProxy(picky, 'POST', '/prompt')
    expect(res.ok).toBe(false)
    expect(res.status).toBe(400)
    expect(comfyBreakerOpen(picky)).toBe(false)

    // 还能继续问，不会被自家的熔断挡住
    const again = await comfyProxy(picky, 'GET', '/queue')
    expect(again.status).toBe(400)
  })
})
