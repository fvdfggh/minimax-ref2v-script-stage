import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { db, kvGet, kvSet, saveOne } from '@/db'
import { uid, now } from '@/core/id'
import { hubListModels } from '@/core/backend'
import {
  chat,
  chatJson,
  chatJsonWith,
  extractJson,
  listModels,
  type ChatOptions,
  type TextCall
} from '@/core/llm/openai'
import { hubTargetFor } from '@/domain/hubJob'
import type { AnyChatMessage } from '@/core/llm/types'
import type { Provider } from '@/domain/types'
import { useHubStore } from './hub'
import { useProjectStore } from './project'

export const useProviderStore = defineStore('provider', () => {
  /**
   * 「仅本次会话使用 Key」的明文 Key 只留在内存里，不落库。
   *
   * 用 ref（而不是裸 Map）是有意为之：provider.ready 依赖它，
   * 裸 Map 不可响应，Key 从无到有时 ready 不会重算 ——
   * 表现就是勾了「仅本次会话」之后，Key 明明填好了，按钮却一直是灰的、点不动。
   *
   * ★ 放在 store 内部而不是模块级：模块级状态是跨 pinia 实例的隐藏全局。
   * 刷新页面在真实浏览器里会重载模块、Key 自然丢失，但在测试或任何重建 pinia
   * 的场景下不会 —— 于是「刷新后会话 Key 真的丢了」这条最要紧的保证无法被验证。
   * store 的生命周期就等于「这一次会话」，语义也更准。
   */
  const sessionKeys = ref<Record<string, string>>({})

  const providers = ref<Provider[]>([])
  const currentId = ref<string | null>(null)
  const busy = ref(false)
  const lastError = ref<string | null>(null)
  const lastUsage = ref<{ prompt: number; completion: number; total: number } | null>(null)

  const current = computed(() => providers.value.find((p) => p.id === currentId.value) ?? null)

  /** 取实际可用的 Provider（含仅会话保存的 Key） */
  function resolved(): Provider | null {
    const p = current.value
    if (!p) return null
    const sessionKey = sessionKeys.value[p.id]
    return sessionKey ? { ...p, apiKey: sessionKey } : p
  }

  /**
   * ★ 必须用 resolved()，不能用 current.value。
   * 会话 Key 不落库，库里的 apiKey 是空串；
   * 用 current 判断会让「能正常调模型」和「按钮全灰」同时成立，非常难查。
   */
  const ready = computed(() => {
    const p = resolved()
    return !!p && !!p.baseUrl && !!p.apiKey && !!p.model
  })

  async function load() {
    providers.value = await db.providers.toArray()
    // 存下来的 currentId 可能指向一个已经被删掉的 provider（换机器、手工改过
    // providers.json 都会出现），不校验的话 current 是 undefined → ready 变 false，
    // 界面上一堆按钮全灰，看起来像"没配置"，其实列表里明明有可用的。
    const saved = await kvGet<string | null>('currentProviderId', null)
    const hit = saved && providers.value.some((p) => p.id === saved)
    currentId.value = hit ? saved : (providers.value[0]?.id ?? null)
    if (!providers.value.length) {
      await create({
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com',
        apiKey: '',
        model: 'deepseek-chat'
      })
    }
  }

  async function create(patch: Omit<Provider, 'id' | 'createdAt' | 'sessionOnly'> & { sessionOnly?: boolean }) {
    const provider: Provider = {
      id: uid('prv'),
      name: patch.name,
      baseUrl: patch.baseUrl,
      apiKey: patch.apiKey,
      model: patch.model,
      proxyPrefix: patch.proxyPrefix,
      sessionOnly: patch.sessionOnly ?? false,
      createdAt: now()
    }
    await save(provider)
    providers.value = [...providers.value, provider]
    if (!currentId.value) await select(provider.id)
    return provider
  }

  async function save(provider: Provider) {
    const persisted: Provider = provider.sessionOnly
      ? { ...provider, apiKey: '' }
      : provider
    await saveOne(db.providers, persisted)
    if (provider.sessionOnly && provider.apiKey) {
      sessionKeys.value = { ...sessionKeys.value, [provider.id]: provider.apiKey }
    }
  }

  async function update(id: string, patch: Partial<Provider>) {
    const idx = providers.value.findIndex((p) => p.id === id)
    if (idx < 0) return
    const next = { ...providers.value[idx], ...patch }
    await save(next)
    const copy = [...providers.value]
    copy[idx] = next
    providers.value = copy
  }

  async function remove(id: string) {
    await db.providers.delete(id)
    const next = { ...sessionKeys.value }
    delete next[id]
    sessionKeys.value = next
    providers.value = providers.value.filter((p) => p.id !== id)
    if (currentId.value === id) currentId.value = providers.value[0]?.id ?? null
  }

  async function select(id: string | null) {
    currentId.value = id
    await kvSet('currentProviderId', id)
  }

  async function probeModels(): Promise<string[]> {
    const p = resolved()
    if (!p) return []
    busy.value = true
    lastError.value = null
    try {
      // 聚合服务（本机回环）一律由后端去连：和真正的调用同一个出口，
      // 也不会出现"列表直连能拿到、一发请求就被 CORS 挡"的分裂。
      return hubTargetFor(p.baseUrl, 'chat')
        ? await hubListModels(p.baseUrl, p.apiKey)
        : await listModels(p)
    } catch (e) {
      lastError.value = (e as Error).message
      throw e
    } finally {
      busy.value = false
    }
  }

  /**
   * 能不能把这次文本调用挂进后端队列（`server/hubwatch.py`）。
   *
   * 只认本机回环上的聚合服务 —— 远端供应商（DeepSeek 之类）返回 null，
   * 由调用方直连，后端不替远端保管 Key。
   *
   * 回环服务**不看队列读没读通**：浏览器直连本机聚合服务这条路本身就该没有，
   * 读失败时该报错，不能悄悄绕过后端。由调用方决定任务名 —— 运行状态页上
   * 「写文本」这种标签没人看得懂是哪一步。
   */
  function hubCall(p: Provider, label: string): TextCall | null {
    const target = hubTargetFor(p.baseUrl, 'chat')
    if (!target) return null
    const hub = useHubStore()
    const project = useProjectStore()
    return async (messages, o: ChatOptions) =>
      await hub.submitForText(
        {
          kind: 'text',
          hubBase: target.hubBase,
          path: target.path,
          projectId: String(project.currentId ?? ''),
          label,
          // 和直连时一字不差的那份参数：后端不重新拼，免得两边口径对不上
          body: {
            model: p.model,
            messages,
            temperature: o.temperature ?? 0.7,
            top_p: o.top_p,
            max_tokens: o.max_tokens,
            seed: o.seed,
            stop: o.stop,
            response_format: o.response_format,
            stream: false
          }
        },
        o.signal
      )
  }

  /** 统一的 JSON 调用入口 */
  async function callJson<T = any>(
    messages: AnyChatMessage[],
    options: { temperature?: number; max_tokens?: number; label?: string } = {}
  ): Promise<T> {
    const p = resolved()
    if (!p) throw new Error('未配置模型供应商')
    busy.value = true
    lastError.value = null
    const params: ChatOptions = { temperature: options.temperature ?? 0.4, max_tokens: options.max_tokens }
    try {
      const call = hubCall(p, options.label ?? '写提示词')
      const result = call
        ? await chatJsonWith<T>(call, messages, params)
        : await chatJson<T>(p, messages, params)
      lastUsage.value = null
      return result
    } catch (e) {
      lastError.value = (e as Error).message
      throw e
    } finally {
      busy.value = false
    }
  }

  async function callText(
    messages: AnyChatMessage[],
    options: { temperature?: number; max_tokens?: number; label?: string } = {}
  ): Promise<string> {
    const p = resolved()
    if (!p) throw new Error('未配置模型供应商')
    const params: ChatOptions = { temperature: options.temperature ?? 0.6, max_tokens: options.max_tokens }
    const call = hubCall(p, options.label ?? '写文本')
    try {
      if (call) return await call(messages, params)
      const { text, usage } = await chat(p, messages, params)
      if (usage) lastUsage.value = usage
      return text
    } catch (e) {
      lastError.value = (e as Error).message
      throw e
    }
  }

  return {
    providers,
    currentId,
    current,
    ready,
    busy,
    lastError,
    lastUsage,
    load,
    create,
    update,
    remove,
    select,
    resolved,
    probeModels,
    callJson,
    callText,
    extractJson
  }
})
