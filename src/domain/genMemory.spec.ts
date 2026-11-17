import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readGenMemory, writeGenMemory } from './genMemory'

/**
 * 测试环境是 node，没有 localStorage：给一个够用的假货。
 * 只做到「存字符串 / 取字符串」，正是这一层真实用到的部分。
 */
class FakeStorage {
  private map = new Map<string, string>()
  getItem(k: string) {
    return this.map.has(k) ? this.map.get(k)! : null
  }
  setItem(k: string, v: string) {
    this.map.set(k, String(v))
  }
  removeItem(k: string) {
    this.map.delete(k)
  }
  clear() {
    this.map.clear()
  }
}

const storage = new FakeStorage()
vi.stubGlobal('localStorage', storage)

describe('genMemory：出图槽位的「上一次」记忆', () => {
  beforeEach(() => storage.clear())

  it('写进去的提示词 / 尺寸 / 参考图能原样读回来', () => {
    writeGenMemory('scene:b1', { prompt: '雨夜街头，他回头看', size: '1280x720', refIds: ['a1', 'a2'] })
    const mem = readGenMemory('scene:b1')
    expect(mem?.prompt).toBe('雨夜街头，他回头看')
    expect(mem?.size).toBe('1280x720')
    expect(mem?.refIds).toEqual(['a1', 'a2'])
  })

  it('同一个槽位重跑一次就覆盖成新的', () => {
    writeGenMemory('k:1', { prompt: '第一版' })
    writeGenMemory('k:1', { prompt: '第二版' })
    expect(readGenMemory('k:1')?.prompt).toBe('第二版')
  })

  it('没记过的槽位 / 空键 → null（不能给个空记忆把模板盖掉）', () => {
    expect(readGenMemory('nope')).toBeNull()
    expect(readGenMemory('')).toBeNull()
  })

  it('存坏了当没记过：解析失败不能把出图带崩', () => {
    storage.setItem('scriptstage.genMemory.v1', '{ 不是 json')
    expect(readGenMemory('any')).toBeNull()
    // 而且还能继续正常写
    writeGenMemory('any', { prompt: 'ok' })
    expect(readGenMemory('any')?.prompt).toBe('ok')
  })

  it('条目超过上限时淘汰最旧的，新的留得住', () => {
    // 上限 400：写 402 条，最早那两条应该被挤掉。
    // 时间戳要一条比一条新，否则同一毫秒内的顺序不确定，淘汰谁就成了随机的。
    let clock = 1_700_000_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock++)
    for (let i = 0; i < 402; i++) writeGenMemory(`slot:${i}`, { prompt: `p${i}` })
    nowSpy.mockRestore()

    expect(readGenMemory('slot:0')).toBeNull()
    expect(readGenMemory('slot:1')).toBeNull()
    expect(readGenMemory('slot:2')?.prompt).toBe('p2')
    expect(readGenMemory('slot:401')?.prompt).toBe('p401')
  })
})
