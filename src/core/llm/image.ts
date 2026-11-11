import type { Provider } from '@/domain/types'
import { DEFAULT_SIZE } from '@/domain/imageSize'
import {
  LlmError,
  applyProxy,
  mapHttpError,
  normalizeBaseUrl
} from './types'

/* ------------------------------------------------------------------ *
 * OpenAI 兼容图片客户端
 *
 *   POST {base}/images/generations   （JSON）
 *
 * 一张图都不走第二条通道：参考图 / 底图直接以 base64 放进 body.images，
 * 由服务侧决定这是「文生图」还是「按图编辑」（聚合服务里两者是同一份权重的
 * 两条能力，来回切不重装模型）。原来的 multipart /images/edits 删掉了 ——
 * 那条路由服务侧根本没有，带上底图只会 404。
 *
 * 与 chat 完全同一套 baseUrl / apiKey / 代理前缀，复用 types.ts 的
 * URL 归一化和错误映射。输出优先请求 b64_json（浏览器零 CORS 二次请求），
 * 服务不支持时自动回退到 url 再下载成 Blob。
 * ------------------------------------------------------------------ */

export interface ImageGenOptions {
  prompt: string
  /** 覆盖模型名；不填则 provider.imageModel → provider.model */
  model?: string
  /** 形如 1280x720 / 960x960；不填用默认（92 万像素量级，见 domain/imageSize.ts） */
  size?: string
  n?: number
  signal?: AbortSignal
  /**
   * 参考图 / 底图，dataURL 或裸 base64，顺序就是 image_1、image_2……
   * 提示词里点名的顺序必须和这里一致，否则"<image1> 是她"会指到别人身上。
   */
  images?: string[]
  /** 随机种子：不填由服务侧自己取 */
  seed?: number
  negative?: string
}

/** 一次提交的多张：key 用来把结果对回原来的那一格 */
export interface ImageBatchItem {
  key: string
  prompt: string
  seed?: number
  images?: string[]
  /**
   * 这一张自己的版式。聚合服务一次批量里可以混尺寸：TE 仍是全部一起编、
   * DiT 仍是全部一起采，只有 EmptyLatentImage 按各自的宽高来。
   * 不填就用请求顶层的 size。
   */
  size?: string
}

export interface ImageBatchOptions {
  items: ImageBatchItem[]
  model?: string
  size?: string
  negative?: string
  signal?: AbortSignal
}

export interface ImageResult {
  blob: Blob
  url?: string
}

/** 服务侧不认 items（不是聚合服务，只是普通 OpenAI 兼容接口）时的信号 */
export class BatchUnsupported extends Error {
  readonly cause: unknown
  constructor(cause: unknown) {
    super(String((cause as Error)?.message ?? cause))
    this.name = 'BatchUnsupported'
    this.cause = cause
  }
}

function headersFor(provider: Provider): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${provider.apiKey}`
  }
}

/** 出图用哪个模型名：显式覆盖 → provider.imageModel → provider.model。队列下单也要按同一口径 */
export function resolveImageModel(provider: Provider, model?: string): string {
  return (model || provider.imageModel || provider.model || '').trim()
}

export function imageGenerationsUrl(provider: Provider): string {
  const base = normalizeBaseUrl(provider.baseUrl)
  if (!base) return ''
  let full: string
  if (/\/images\/generations$/.test(base)) full = base
  else if (/\/v\d+$/.test(base)) full = `${base}/images/generations`
  else full = `${base}/v1/images/generations`
  return applyProxy(full, provider.proxyPrefix)
}

/* --------------------------- 底层 fetch --------------------------- */

async function postJson(
  url: string,
  provider: Provider,
  body: Record<string, unknown>,
  signal?: AbortSignal
): Promise<any> {
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: headersFor(provider),
      body: JSON.stringify(body),
      signal
    })
  } catch (e) {
    throw new LlmError('network', String((e as Error)?.message ?? e), undefined, '网络失败或 CORS 拦截，试试代理前缀')
  }
  if (!res.ok) throw mapHttpError(res.status, await res.text().catch(() => ''))
  return await res.json()
}

/* --------------------------- 解码 / 下载 --------------------------- */

function b64ToBlob(input: string, fallbackMime = 'image/png'): Blob {
  let mime = fallbackMime
  let data = input
  const m = input.match(/^data:([^;,]+)[^,]*,/)
  if (m) {
    mime = m[1]
    data = input.slice(m[0].length)
  }
  const bin = atob(data.trim())
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type: mime })
}

async function urlToBlob(url: string, signal?: AbortSignal): Promise<Blob> {
  if (/^data:/i.test(url)) {
    const m = url.match(/^data:([^;,]+)[^,]*,(.*)$/)
    if (m && /base64/i.test(url.slice(0, m.index ?? 0)) === false && m[2]) {
      return new Blob([decodeURIComponent(m[2])], { type: m[1] })
    }
    if (m) return b64ToBlob(m[2], m[1])
  }
  let res: Response
  try {
    res = await fetch(url, { signal })
  } catch (e) {
    throw new LlmError('cors', String((e as Error)?.message ?? e), undefined, '下载生成的图片被 CORS 拦截，试试代理前缀或支持 b64 的供应商')
  }
  if (!res.ok) throw new LlmError('network', `下载图片失败：HTTP ${res.status}`)
  return await res.blob()
}

/** 从响应体里取出图片（兼容 b64_json / data 字段 / url） */
async function parseImagePayload(data: any, signal?: AbortSignal): Promise<ImageResult> {
  const item = Array.isArray(data?.data) ? data.data[0] : data?.data ?? data
  if (!item) throw new LlmError('parse', '图片接口没有返回数据')
  if (typeof item.b64_json === 'string') {
    const mime = [item.type, item.mime].find((x) => typeof x === 'string' && /^image\//.test(x))
    return { blob: b64ToBlob(item.b64_json, mime || 'image/png'), url: item.url }
  }
  if (typeof item.data === 'string' && item.data.length > 100) {
    return { blob: b64ToBlob(item.data, 'image/png'), url: item.url }
  }
  if (typeof item.url === 'string') {
    return { blob: await urlToBlob(item.url, signal), url: item.url }
  }
  throw new LlmError('parse', '无法从响应里取到图片（既无 b64_json 也无 url），可检查供应商的 images 接口')
}

/* --------------------------- 对外接口 --------------------------- */

/** Blob / dataURL / 图片 url → 服务侧要的 base64（聚合服务直接收 dataURL） */
export async function toImageBase64(src: Blob | string, signal?: AbortSignal): Promise<string> {
  if (typeof src === 'string') {
    if (src.startsWith('data:')) return src
    // 裸 base64 也会被认下来：省一趟下载（长串且不含 : 和 ,，不会是 url）
    if (/^[A-Za-z0-9+/=\s]{200,}$/.test(src)) return src
    return blobToDataUrl(await urlToBlob(src, signal))
  }
  return blobToDataUrl(src)
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return blob.arrayBuffer().then((buf) => {
    const bytes = new Uint8Array(buf)
    const parts: string[] = []
    // 一次 String.fromCharCode(...整张图) 会直接把调用栈撑爆，分块拼
    for (let i = 0; i < bytes.length; i += 0x8000) {
      parts.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)))
    }
    return `data:${blob.type || 'image/png'};base64,${btoa(parts.join(''))}`
  })
}

/** 先按 b64_json 请求，服务不支持（400/404/422）则去掉再试（多为 url）。 */
async function postGenerations(
  url: string,
  provider: Provider,
  base: Record<string, unknown>,
  signal?: AbortSignal
): Promise<any> {
  try {
    return await postJson(url, provider, { ...base, response_format: 'b64_json' }, signal)
  } catch (e) {
    if (e instanceof LlmError && (e.status === 400 || e.status === 404 || e.status === 422)) {
      return await postJson(url, provider, base, signal)
    }
    throw e
  }
}

/** 出图。带 images 就是按图编辑，服务侧自己切到编辑能力。 */
export async function generateImage(provider: Provider, opts: ImageGenOptions): Promise<ImageResult> {
  const url = imageGenerationsUrl(provider)
  if (!url) throw new LlmError('unknown', '未配置 baseUrl', undefined, '请到设置里填写接口地址')
  const model = resolveImageModel(provider, opts.model)
  if (!model) throw new LlmError('unknown', '未配置图片模型', undefined, '在模型设置里填一个图片模型名，或让它回退到主模型')

  const data = await postGenerations(
    url,
    provider,
    {
      model,
      prompt: opts.prompt,
      n: opts.n ?? 1,
      size: opts.size ?? DEFAULT_SIZE,
      images: opts.images?.length ? opts.images : undefined,
      seed: opts.seed,
      negative: opts.negative
    },
    opts.signal
  )
  return parseImagePayload(data, opts.signal)
}

/**
 * 一次提交多张。
 *
 * 「一次提交」不是风格：聚合服务上单卡只装得下一份权重，逐张调用等于每张都把
 * 编码器 / UNet 卸了再装回来（实测单张采样 21s，装卸各要 70s）。服务不认
 * items 时抛 BatchUnsupported，调用方退回逐张。
 */
export async function generateImageBatch(
  provider: Provider,
  opts: ImageBatchOptions
): Promise<{ key: string; blob: Blob }[]> {
  const url = imageGenerationsUrl(provider)
  if (!url) throw new LlmError('unknown', '未配置 baseUrl', undefined, '请到设置里填写接口地址')
  const model = resolveImageModel(provider, opts.model)
  if (!model) throw new LlmError('unknown', '未配置图片模型', undefined, '在模型设置里填一个图片模型名')

  // 批量这条路不做「去掉 response_format 再试一次」：一次请求挂着十几兆的参考图，
  // 重发一遍太贵。真不认 response_format 的服务会在下面的逐张退回里拿到第二次机会。
  let data: any
  try {
    data = await postJson(
      url,
      provider,
      {
        model,
        size: opts.size ?? DEFAULT_SIZE,
        negative: opts.negative,
        response_format: 'b64_json',
        items: opts.items.map((it) => ({
          key: it.key,
          prompt: it.prompt,
          seed: it.seed,
          images: it.images?.length ? it.images : undefined,
          size: it.size
        }))
      },
      opts.signal
    )
  } catch (e) {
    if (e instanceof LlmError && (e.status === 400 || e.status === 404 || e.status === 422)) {
      throw new BatchUnsupported(e)
    }
    throw e
  }

  const list = Array.isArray(data?.data) ? data.data : []
  if (!list.length) throw new LlmError('parse', '批量出图没有返回任何一张')
  const out: { key: string; blob: Blob }[] = []
  for (const [i, item] of list.entries()) {
    const parsed = await parseImagePayload({ data: [item] }, opts.signal)
    out.push({ key: String(item?.key ?? i), blob: parsed.blob })
  }
  return out
}
