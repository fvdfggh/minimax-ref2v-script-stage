/**
 * 全局忙碌登记处。
 *
 * 遮罩锁死的代价比不锁更大（整屏点不动，只能刷新），所以钉死两件事：
 * 同一个 key 反复 begin 只会换文案、不会叠成两层（少一次 end 就永久锁），
 * 以及 runExclusive 从异常里也必须把登记退掉。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useBusyStore } from './busy'

describe('全局忙碌登记', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('begin 的文案直接进 list，遮罩上要写得清在等什么', () => {
    const b = useBusyStore()
    b.begin('slot-gen', '正在批量出图（共 6 格）')
    expect(b.list).toEqual(['正在批量出图（共 6 格）'])
    expect(b.blocked).toBe(true)
  })

  it('同一个 key 再 begin 只换文案，不叠第二层', () => {
    const b = useBusyStore()
    b.begin('sheet-gen', '正在生成设定图')
    b.begin('sheet-gen', '正在拼接参考图')
    expect(b.list).toEqual(['正在拼接参考图'])
    b.end('sheet-gen')
    expect(b.blocked).toBe(false)
  })

  it('end 不存在的 key 是安全的（各组件卸载兜底会重复调）', () => {
    const b = useBusyStore()
    b.end('deliver-boot')
    expect(b.blocked).toBe(false)
  })

  it('runExclusive 即使抛错也退登记', async () => {
    const b = useBusyStore()
    await expect(
      b.runExclusive('pack-export', '正在打导演包', async () => {
        expect(b.blocked).toBe(true)
        throw new Error('后端断了')
      })
    ).rejects.toThrow('后端断了')
    expect(b.blocked).toBe(false)
  })
})
