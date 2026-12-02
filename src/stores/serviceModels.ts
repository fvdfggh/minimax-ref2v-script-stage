/**
 * 每台 h3svc 自己的「模型 / LoRA / 参数」清单。
 *
 * 剧本台要接多台服务，每台装了哪些 checkpoint、哪些 LoRA、能跑哪几种 Star7
 * 加速、采样器/调度器/VAE/放大模式有哪些 —— 这些**只由那台服务说得准**。
 * 以前面板是扫本机磁盘、问 ComfyUI 的 schema；换一台机器就全错（甚至空白），
 * 所以候选统一改成从当前选中的服务 `/v1/models` 读，按地址缓存。
 *
 * 缓存口径：
 * - 每台一份，键是归一化后的地址（和 `comfyServer.normalizeServerUrl` 一致）；
 * - 60s 内不重复拉；同一台的并发请求合并成一次（in-flight 复用）；
 * - 拉失败保留上一份数据，只把 error 记下来 —— 面板不该因为一次抖动就清空。
 */
import { ref } from 'vue'
import { defineStore } from 'pinia'
import { normalizeServerUrl } from '@/domain/comfyServer'
import { runModels } from '@/core/backend'
import type { H3Capabilities, H3Models } from '@/core/backend'

const TTL = 60_000

interface Entry {
  /** 上次成功拉到的时间戳（0 = 从没成功过） */
  at: number
  loading: boolean
  error: string
  data: H3Models | null
}

export const useServiceModelsStore = defineStore('serviceModels', () => {
  const byBase = ref<Record<string, Entry>>({})
  const inflight = new Map<string, Promise<void>>()

  function entryOf(base: string): Entry | undefined {
    return byBase.value[normalizeServerUrl(base)]
  }

  function dataOf(base: string): H3Models | null {
    return entryOf(base)?.data ?? null
  }

  function capsOf(base: string): H3Capabilities | null {
    return dataOf(base)?.capabilities ?? null
  }

  /** 这台能跑的 unet 文件名（模型文件下拉直接列这个；每台各不同） */
  function modelFilesOf(base: string): string[] {
    return (capsOf(base)?.model_files ?? []).map((name) => String(name).trim()).filter(Boolean)
  }

  /** 这台能加载的 LoRA 文件名 */
  function lorasOf(base: string): string[] {
    return (dataOf(base)?.loras ?? [])
      .map((row) => String(row?.name ?? '').trim())
      .filter((name) => !!name)
  }

  /** 这台支持的 Star7 加速类型 */
  function backendsOf(base: string): string[] {
    return capsOf(base)?.attention_backends ?? []
  }

  function samplersOf(base: string): string[] {
    return capsOf(base)?.samplers ?? []
  }

  function schedulersOf(base: string): string[] {
    return capsOf(base)?.schedulers ?? []
  }

  function vaeOf(base: string): string[] {
    return capsOf(base)?.vae ?? []
  }

  /** 这台支持的文本编码器后端（native / pk） */
  function teBackendsOf(base: string): string[] {
    return capsOf(base)?.te_backends ?? []
  }

  /** 这台默认的文本编码器后端（--te-backend） */
  function defaultTeBackendOf(base: string): string {
    const value = capsOf(base)?.defaults?.te_backend
    return typeof value === 'string' ? value.trim() : ''
  }

  function defaultsOf(base: string): Record<string, unknown> {
    return capsOf(base)?.defaults ?? {}
  }

  async function ensure(base: string, opts: { force?: boolean } = {}): Promise<void> {
    const key = normalizeServerUrl(base)
    if (!key) return
    const cur = byBase.value[key]
    if (!opts.force && cur?.data && Date.now() - cur.at < TTL) return
    const running = inflight.get(key)
    if (running) return running
    byBase.value = {
      ...byBase.value,
      [key]: { at: cur?.at ?? 0, loading: true, error: '', data: cur?.data ?? null }
    }
    const task = (async () => {
      try {
        const data = await runModels(key)
        byBase.value = {
          ...byBase.value,
          [key]: { at: Date.now(), loading: false, error: '', data }
        }
      } catch (err) {
        byBase.value = {
          ...byBase.value,
          [key]: {
            at: cur?.at ?? 0,
            loading: false,
            error: err instanceof Error ? err.message : String(err),
            data: cur?.data ?? null
          }
        }
      } finally {
        inflight.delete(key)
      }
    })()
    inflight.set(key, task)
    return task
  }

  return {
    byBase,
    entryOf,
    dataOf,
    capsOf,
    modelFilesOf,
    lorasOf,
    backendsOf,
    samplersOf,
    schedulersOf,
    vaeOf,
    teBackendsOf,
    defaultTeBackendOf,
    defaultsOf,
    ensure
  }
})
