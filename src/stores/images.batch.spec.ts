/**
 * 出图只有一条路：当前供应商（模型聚合服务）。
 *
 * 这里守两件事，都不是实现细节：
 *   1. **批量必须一次提交**（N 条提示词进同一个请求的 items）。单卡上装不下两套
 *      加载器，逐张调用等于每张都把编码器/UNet 卸了再装（采样 21s，装卸 70s）——
 *      退化成循环还能出图，只是慢，而且没人会注意到。
 *   2. **参考图与底图要真的跟着请求出去**（body.images，底图排第一）。以前「云端」
 *      这一路会把勾上的图静默丢掉，出来的就不是照着人画的那张。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { setDbImpl, setKvImpl } from '@/db'
import { createMemoryDb, createMemoryKv } from '@/db/memory'
import { useImageStore, type ImageRef } from './images'
import { useProjectStore } from './project'
import { useBeatStore } from './beats'
import { useProviderStore } from './provider'
import { useHubStore } from './hub'
import { useRegistryStore } from './registry'

const { chatCalls, chatReply } = vi.hoisted(() => ({
  chatCalls: [] as any[],
  chatReply: { value: null as any }
}))

// AI 排布走的是文本模型通道；把它替换掉，才能断言"只出建议、不出图"
vi.mock('@/core/llm/openai', async (importOriginal) => {
  const mod = await importOriginal<Record<string, any>>()
  return {
    ...mod,
    chatJson: vi.fn(async (_p: any, messages: any[]) => {
      chatCalls.push(messages)
      return chatReply.value
    })
  }
})

/** 发出去的每个 /images/generations 请求体 */
let sent: any[] = []
/** 被读过的素材文件 url（用来验参考图缓存有没有生效） */
let assetFetches: string[] = []
/** 素材文件此刻的「磁盘像素」：重拼覆盖同名文件后由测试换掉 */
let assetBytes = ''
/** 打开它 = 服务不认 items，用来验退回逐张这条路还走得通 */
let rejectBatch = false

const B64 = btoa('IMG')
const REF_B64 = btoa('REFERENCE-PNG')

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body)
  } as unknown as Response
}

function errorResponse(status: number, text: string) {
  return {
    ok: false,
    status,
    json: async () => ({ error: text }),
    text: async () => text
  } as unknown as Response
}

beforeEach(async () => {
  setActivePinia(createPinia())
  setDbImpl(createMemoryDb())
  setKvImpl(createMemoryKv())
  chatCalls.length = 0
  chatReply.value = { shots: [] }
  sent = []
  assetFetches = []
  assetBytes = REF_B64
  rejectBatch = false

  const provider = useProviderStore()
  const prov = await provider.create({
    name: '模型聚合服务',
    // 非回环地址：这份测试量的是出图/排帧请求的形状，直连那条腿由 fetch 桩接住。
    // 回环地址现在一律由后端发起，见 provider.routing.spec.ts。
    baseUrl: 'http://hub.test/v1',
    apiKey: 'k',
    model: 'llama-qwen',
    sessionOnly: false
  })
  await provider.select(prov.id)
  // 图片模型是单独一个字段（create 不收，得 update 进来）：出图发的必须是它
  await provider.update(prov.id, { imageModel: 'comfy-image' })

  vi.stubGlobal(
    'fetch',
    vi.fn(async (rawUrl: any, init: any = {}) => {
      const url = String(rawUrl)
      if (url.includes('/assets/')) {
        assetFetches.push(url)
        return {
          ok: true,
          status: 200,
          blob: async () => new Blob([Uint8Array.from(atob(assetBytes), (c) => c.charCodeAt(0))], { type: 'image/png' })
        } as unknown as Response
      }
      if (/\/images\/generations(\?|$)/.test(url)) {
        const body = JSON.parse(String(init.body))
        sent.push(body)
        if (body.items) {
          if (rejectBatch) return errorResponse(400, '没有这个字段：items')
          return jsonResponse({
            data: body.items.map((it: any) => ({ key: it.key, b64_json: B64, mime: 'image/png' }))
          })
        }
        return jsonResponse({ data: [{ b64_json: B64 }] })
      }
      throw new Error(`测试桩没有这条路由：${url}`)
    })
  )
})

const ref = (fileName: string): ImageRef => ({ projectId: 'p1', fileName })

describe('images.generate：一条请求带齐提示词与图', () => {
  it('底图排第一、勾上的参考图跟在后面，全按 base64 出去', async () => {
    const s = useImageStore()
    const blob = await s.generate({
      prompt: '按这一场的总图换个机位',
      size: '1280x720',
      baseImage: 'data:image/png;base64,AAAA',
      refs: [ref('plate.png'), ref('face.png')]
    })

    expect(blob.size).toBeGreaterThan(0)
    expect(sent).toHaveLength(1)
    // 只有一条 /images/generations：没有第二路（edits 那条路由服务侧根本没有）
    expect(sent[0].images).toHaveLength(3)
    expect(sent[0].images[0]).toBe('data:image/png;base64,AAAA')
    expect(sent[0].images[1]).toBe(`data:image/png;base64,${REF_B64}`)
    expect(sent[0].model).toBe('comfy-image')
    expect(sent[0].response_format).toBe('b64_json')
    expect(assetFetches).toHaveLength(2)
  })

  it('不勾参考图也不给底图：body 里不带 images，就是纯文生图', async () => {
    const s = useImageStore()
    await s.generate({ prompt: '雨夜巷口' })
    expect(sent[0].images).toBeUndefined()
    expect(assetFetches).toHaveLength(0)
  })
})

/**
 * 重拼主体参考图 = 同名覆盖 PictureN.png。
 *
 * 出图（含「重出」）把参考图转 base64 交给聚合模型服务（ModelHub :8790）的
 * body.images。以前这份 base64 按 projectId/fileName 缓存在内存里、永不失效，
 * 于是重拼之后每次重出发给服务的还是旧像素 —— 怎么点都还是老造型。
 */
describe('重拼参考图后重出：发给聚合模型服务的必须是新像素', () => {
  it('同一版本仍命中缓存；同名覆盖后换版本并重取，body.images 跟着变', async () => {
    const registry = useRegistryStore()
    await registry.load('p1')
    const a = await registry.addAsset(
      'p1',
      new File([new Uint8Array([1])], 'ref.png', { type: 'image/png' })
    )
    const one = ref(a.fileName)
    assetBytes = btoa('OLD-FACE')
    const s = useImageStore()

    await s.generate({ prompt: '照这张重出', refs: [one] })
    await s.generate({ prompt: '再出一张', refs: [one] })
    expect(sent[0].images[0]).toBe(`data:image/png;base64,${btoa('OLD-FACE')}`)
    expect(sent[1].images[0]).toBe(`data:image/png;base64,${btoa('OLD-FACE')}`)
    // 同一版本：批量/连出的共用参考图只下载一次
    expect(assetFetches).toHaveLength(1)

    // 重拼：新像素写回同一个文件名（attachEntityImage / composeGroupAsReference 的落点）
    assetBytes = btoa('NEW-FACE')
    await registry.updateAsset(a.id, {
      blob: new Blob([new Uint8Array([2])], { type: 'image/png' })
    })

    await s.generate({ prompt: '重拼后再重出', refs: [one] })
    expect(assetFetches).toHaveLength(2)
    expect(assetFetches[1]).not.toBe(assetFetches[0])
    expect(assetFetches[1]).toContain('?v=')
    expect(sent[2].images[0]).toBe(`data:image/png;base64,${btoa('NEW-FACE')}`)
  })
})

describe('images.generateBatch', () => {
  it('N 条提示词一次提交，每条自带种子与参考图', async () => {
    const s = useImageStore()
    const out = await s.generateBatch(
      [
        { key: 'a', prompt: 'p1', refs: [ref('plate.png')] },
        { key: 'b', prompt: 'p2', refs: [ref('plate.png'), ref('face.png')] }
      ],
      { size: '768x448' }
    )

    expect(sent).toHaveLength(1)
    expect(sent[0].items.map((i: any) => i.key)).toEqual(['a', 'b'])
    expect(sent[0].items.map((i: any) => i.prompt)).toEqual(['p1', 'p2'])
    expect(sent[0].size).toBe('768x448')
    // 每条都要有种子：同一句提示词连出两张不该长一样
    expect(sent[0].items.every((i: any) => Number.isInteger(i.seed))).toBe(true)
    // ★ 两张共用同一张总图：文件只该读一次
    expect(assetFetches.filter((u) => u.endsWith('plate.png'))).toHaveLength(1)
    expect(out.map((o) => o.key)).toEqual(['a', 'b'])
    expect(out.every((o) => !!o.blob)).toBe(true)
    expect(s.batchRunning).toBe(false)
  })

  it('服务不认 items：退回逐张，一条失败不带走其他条', async () => {
    rejectBatch = true
    const s = useImageStore()
    const out = await s.generateBatch([
      { key: 'a', prompt: 'p1' },
      { key: 'b', prompt: 'p2' }
    ])
    // 先试一次批量，被拒不认账后逐张补上这两条
    expect(sent[0].items).toHaveLength(2)
    const singles = sent.filter((b) => !b.items)
    expect(singles.map((b) => b.prompt)).toEqual(['p1', 'p2'])
    expect(out.map((o) => o.key)).toEqual(['a', 'b'])
    expect(out.every((o) => !!o.blob)).toBe(true)
  })

  it('空列表直接返回，不发请求', async () => {
    const s = useImageStore()
    expect(await s.generateBatch([])).toEqual([])
    expect(sent).toHaveLength(0)
  })
})

describe('批量落库：只认后台逐份进度', () => {
  it('服务给了图、但有一张没写回素材库：那一张记失败，不假装成功', async () => {
    // 回环地址才会交给后端队列（见 hubTargetFor），这里要量的是队列那条腿
    const provider = useProviderStore()
    const prov = await provider.create({
      name: '本机聚合',
      baseUrl: 'http://127.0.0.1:8790/v1',
      apiKey: 'k',
      model: 'llama-qwen',
      sessionOnly: false
    })
    await provider.select(prov.id)
    await provider.update(prov.id, { imageModel: 'comfy-image' })
    const project = useProjectStore()
    const prj = await project.create('批量落库')

    const hub = useHubStore()
    vi.spyOn(hub, 'submitAndWait').mockResolvedValue({
      id: 'j1',
      projectId: prj.id,
      kind: 'image-batch',
      status: 'done',
      // 只落了 a 这一张：b 的字节在盘上，但没写回主体
      applied: false,
      appliedFiles: ['hub-j1-a.png'],
      outputs: [
        { key: 'a', filename: 'hub-j1-a.png', url: '/api/assets/hub-j1-a.png', mime: 'image/png' },
        { key: 'b', filename: 'hub-j1-b.png', url: '/api/assets/hub-j1-b.png', mime: 'image/png' }
      ],
      bind: { byKey: { a: {}, b: {} } }
    } as any)

    const s = useImageStore()
    const out = await s.generateBatch(
      [
        { key: 'a', prompt: 'p1' },
        { key: 'b', prompt: 'p2' }
      ],
      {
        task: {
          byKey: {
            a: { to: 'generatedImage', kind: 'plate', refId: 'b1' },
            b: { to: 'generatedImage', kind: 'plate', refId: 'b1' }
          }
        }
      }
    )

    expect(out.find((o) => o.key === 'a')?.applied).toBe(true)
    const b = out.find((o) => o.key === 'b')
    expect(b?.applied).toBe(false)
    expect(b?.error).toContain('重新入库')
  })
})

describe('images.planKeyframes：AI 只排建议，不出图', () => {
  async function seedBeat() {
    const project = useProjectStore()
    const beats = useBeatStore()
    const p = await project.create('测试项目')
    await beats.replaceAll(p.id, [{ title: '林晚擦收银台', kind: 'dialogue', dialogue: '又是你。' }])
    const beat = beats.ordered[0]
    return { beat }
  }

  it('把分镜交给模型，拿回"第几帧、画什么"，全程不碰出图', async () => {
    const s = useImageStore()
    const { beat } = await seedBeat()
    chatReply.value = {
      shots: [
        { beat: 1, frame: 0, prompt: 'opening frame of the counter', reason: '开场' },
        { beat: 1, frame: 12, prompt: 'she looks up at the door', reason: '台词落到抬头' }
      ]
    }

    const rows = await s.planKeyframes([beat.id])

    expect(chatCalls).toHaveLength(1)
    expect(chatCalls[0][1].content).toContain('林晚擦收银台')
    expect(rows).toHaveLength(1)
    expect(rows[0].beatId).toBe(beat.id)
    expect(rows[0].shots.map((x) => [x.frame, x.prompt])).toEqual([
      [0, 'opening frame of the counter'],
      [12, 'she looks up at the door']
    ])
    expect(s.planNote).toContain('2 张')
    expect(s.planBusy).toBe(false)
    // ★ 关键：排布阶段绝不能自己出图
    expect(sent).toHaveLength(0)
  })

  it('模型给了看不懂的东西：返回空表 + 一句提示，不抛错', async () => {
    const s = useImageStore()
    const { beat } = await seedBeat()
    chatReply.value = { nonsense: true }
    const rows = await s.planKeyframes([beat.id])
    expect(rows).toEqual([])
    expect(s.planNote).toContain('没有给出可用建议')
  })
})
