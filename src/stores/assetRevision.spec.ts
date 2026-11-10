/**
 * 主体重拼参考图 = 把新像素写回同一个 PictureN.png。
 *
 * 文件名没变，URL 没变，浏览器（和依赖 URL 相等判断的组件）就还拿旧图 ——
 * 界面上表现为「拼了新图，交付页 / 素材库 / 细节填充都还是老脸」，出图时
 * fetch 参考图也拿到旧像素，于是重出白跑。这里守住 assetUrl 的版本号：
 * 只有真的换了像素才换 URL，且所有引用处看到的是同一个新 URL。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { setDbImpl, setKvImpl } from '@/db'
import { createMemoryDb, createMemoryKv } from '@/db/memory'
import { useRegistryStore } from './registry'

const PID = 'p1'
const png = (tag: string) => new Blob([tag], { type: 'image/png' })
const file = (name: string) => new File([png(name)], name, { type: 'image/png' })

async function setup() {
  const registry = useRegistryStore()
  await registry.load(PID)
  return registry
}

beforeEach(() => {
  setActivePinia(createPinia())
  setDbImpl(createMemoryDb())
  setKvImpl(createMemoryKv())
})

describe('assetUrl：同名覆盖后必须换版本', () => {
  it('新建素材就带版本号（删了 P1 再建 P1 不会命中旧缓存）', async () => {
    const r = await setup()
    const a = await r.addAsset(PID, file('a.png'))
    expect(r.assetUrl(a)).toContain('?v=')
  })

  it('只改元数据不换 URL，别把全站图片都重拉一遍', async () => {
    const r = await setup()
    const a = await r.addAsset(PID, file('a.png'))
    const before = r.assetUrl(a)
    await r.updateAsset(a.id, { desc: '新造型' })
    expect(r.assetUrl(r.assets.find((x) => x.id === a.id)!)).toBe(before)
  })

  it('覆盖 blob 后 URL 变，且按 id 重新取素材的别处也是同一个新 URL', async () => {
    const r = await setup()
    const a = await r.addAsset(PID, file('a.png'))
    const before = r.assetUrl(a)
    await r.updateAsset(a.id, { blob: png('new') })

    const live = r.assets.find((x) => x.id === a.id)!
    const after = r.assetUrl(live)
    expect(after).not.toBe(before)
    // 交付页 picturesById 就是这样按 registry.assets 现算的
    expect(after).toContain('Picture1.png')
  })

  it('★ 重拼主路径：attachEntityImage 覆盖同一 PictureN 后，别处读到的 URL 跟着变', async () => {
    const r = await setup()
    const e = await r.addEntity(PID, { name: '阿岚' })
    await r.attachEntityImage(PID, e.id, png('first'), 'first.png')
    const first = r.assetUrl(r.subjectImageFor(e.id)!)

    // composeGroupAsReference 最终就是落到这一步（同名覆盖、编号不变）
    const replaced = await r.attachEntityImage(PID, e.id, png('recomposed'), 'sheet_ref_g1.png')
    expect(replaced?.pictureN).toBe(1)
    const second = r.assetUrl(r.subjectImageFor(e.id)!)
    expect(second).not.toBe(first)
    expect(r.assets.filter((a) => a.pictureN === 1)).toHaveLength(1)
  })

  it('只 bump 被改的那张，别的素材 URL 不动', async () => {
    const r = await setup()
    const a = await r.addAsset(PID, file('a.png'))
    const b = await r.addAsset(PID, file('b.png'))
    const other = r.assetUrl(r.assets.find((x) => x.id === b.id)!)
    await r.updateAsset(a.id, { blob: png('new') })
    expect(r.assetUrl(r.assets.find((x) => x.id === b.id)!)).toBe(other)
  })
})
