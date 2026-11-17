/**
 * 节点参数总表（schema）。
 *
 * 存在的理由：工作流控制台原本只认"导入的 API 工作流"，没导入就一个参数都
 * 配不了 —— 而用户手里几十份工作流全是界面格式，导不进来。参数定义其实一直
 * 都在磁盘上（`/object_info` 或者节点包源码），不该被"有没有导入"卡住。
 *
 * 两条来源：
 *   1. ComfyUI `/object_info` —— 权威、完整，但要进程活着
 *   2. `?kind=nodes` 静态扫源码 —— 随时可用，但动态构造的 INPUT_TYPES 会漏
 * 在线那份覆盖离线那份，离线只用来补空。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { kvGet, kvSet } from '@/db'
import { getBackendBase } from '@/core/backend'
import { comfyProxy } from '@/core/comfy'
import { DEFAULT_COMFY_URL } from '@/domain/run'
import { normalizeBaseUrl } from '@/domain/cacheBind'
import { mergeSchemas, normalizeObjectInfo, normalizeSourceScan } from '@/domain/schema'
import type { NodeSchema } from '@/domain/schema'
import { useLocalStore } from './local'

const KV_ONLINE = 'comfyObjectInfo'

/**
 * 节点表是**按 ComfyUI 服务**算的，不是按剧本台算的。
 *
 * 一个人可能同时开着两台（本机 8188 跑老工作流、局域网那台跑新节点），不同集
 * 连不同服务 —— 两台的节点、枚举候选、显存档位都不一样。只留一份表，
 * 切到另一台的集就会拿上一台的枚举去套参数：界面上看着是个正常下拉，
 * 提交过去是个那台机器不存在的选项。
 *
 * 所以内存里按地址分桶。**磁盘只持久化最近用过的那一台**：一台的
 * `/object_info` 归一化后就有 2MB，N 台全塞进 kv 会把后端目录和首读都拖垮，
 * 而切回旧服务时重拉一次只要一两秒，代价远小于每次进页解析 10MB。
 */
export const useSchemaStore = defineStore('schema', () => {
  const online = ref<NodeSchema[]>([])
  const offline = ref<NodeSchema[]>([])
  const loading = ref(false)
  const error = ref('')
  /** 在线那份是什么时候拉的、从哪个地址拉的 —— 用户要能判断它还新不新 */
  const onlineAt = ref(0)
  const onlineBase = ref('')
  /** 地址 → 这一台的节点表；切换服务时在这里取，取不到才回源 */
  const byBase = new Map<string, { at: number; nodes: NodeSchema[] }>()

  const all = computed(() => mergeSchemas(online.value, offline.value))

  const hasOnline = computed(() => online.value.length > 0)
  const source = computed(() => (hasOnline.value ? 'object_info' : offline.value.length ? 'source' : 'none'))

  /** 按类型取；在线优先（mergeSchemas 已经保证） */
  function nodeOf(type: string): NodeSchema | null {
    return all.value.find((n) => n.type === type) ?? null
  }

  /* ------------------------------ 在线 ------------------------------ */

  /**
   * 失败后的冷却窗口。
   *
   * `/object_info` 归一化前有几 MB，而「这一台的节点表在不在位」是进页、
   * 换集、换服务都会问一次的：没缓存时 `online` 永远是空的，于是每次问都会
   * 回源。ComfyUI 没起的时候，这就变成每隔一两秒往死机器上再挂一条长请求 ——
   * 浏览器每 origin 只给 6 条连接，普通接口跟着一起排队，页面看起来就卡死了。
   *
   * 30 秒内同一台不再自动回源；用户显式点「刷新」走 force，不受这条限制。
   */
  const FAIL_COOL_MS = 30_000
  let failKey = ''
  let failAt = 0

  function inFailWindow(key: string): boolean {
    return key === failKey && Date.now() - failAt < FAIL_COOL_MS
  }

  /**
   * 拉 /object_info。响应经常好几 MB，所以存的是**归一化之后**的精简结构，
   * 不是原始响应 —— 原始响应塞进 kv 会把后端目录撑大且毫无用处。
   */
  async function fetchOnline(base: string, opts: { cache?: boolean; force?: boolean } = {}) {
    const key = normalizeBaseUrl(base)
    if (!key) return
    if (!opts.force && inFailWindow(key)) {
      error.value = `连不上 ${key}：30 秒内不再自动重拉节点表（可点「刷新」重试）`
      return
    }
    loading.value = true
    error.value = ''
    try {
      const res = await comfyProxy<unknown>(key, 'GET', '/object_info', undefined, 60)
      if (!res.ok) {
        error.value = `ComfyUI 返回 HTTP ${res.status}`
        failKey = key
        failAt = Date.now()
        return
      }
      const list = normalizeObjectInfo(res.json)
      if (!list.length) {
        error.value = '/object_info 里没有可用节点'
        failKey = key
        failAt = Date.now()
        return
      }
      failKey = ''
      failAt = 0
      online.value = list
      onlineAt.value = Date.now()
      onlineBase.value = key
      byBase.set(key, { at: onlineAt.value, nodes: list })
      if (opts.cache !== false) {
        await kvSet(KV_ONLINE, { at: onlineAt.value, base: key, nodes: list })
      }
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err)
      failKey = key
      failAt = Date.now()
    } finally {
      loading.value = false
    }
  }

  /**
   * 确保「这一台」的节点表在位。切集 / 换服务时调它。
   *
   * - 已经在位：什么都不做（同集反复进页不会重拉 2MB）
   * - 这台之前拉过：直接换指针，不发请求
   * - 没拉过：**先把旧表清掉再回源**。清掉是因为旧表是另一台服务的，
   *   留着只会让 `refineParamsWithSchema` 拿错的枚举去套 —— 宁可退化到手写
   *   规格（前端本来就能用），也别拿 A 的选项喂给 B。
   */
  async function ensureFor(base: string) {
    const key = normalizeBaseUrl(base)
    if (!key) return
    if (onlineBase.value === key && online.value.length) return
    const hit = byBase.get(key)
    if (hit?.nodes?.length) {
      online.value = hit.nodes
      onlineAt.value = hit.at
      onlineBase.value = key
      return
    }
    online.value = []
    onlineAt.value = 0
    onlineBase.value = ''
    await fetchOnline(key)
  }

  /* ------------------------------ 离线 ------------------------------ */

  async function scanOffline(root: string) {
    loading.value = true
    try {
      const qs = new URLSearchParams({ kind: 'nodes', root })
      const res = await fetch(`${getBackendBase()}/api/comfy/local?${qs.toString()}`)
      if (!res.ok) {
        error.value = `源码扫描失败（HTTP ${res.status}）`
        return
      }
      const doc = (await res.json()) as { ok?: boolean; nodes?: unknown; stats?: unknown }
      offline.value = normalizeSourceScan(doc)
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err)
    } finally {
      loading.value = false
    }
  }

  async function load() {
    const cached = await kvGet<{ at: number; base: string; nodes: NodeSchema[] } | null>(
      KV_ONLINE,
      null
    )
    if (!cached?.nodes?.length) return
    const key = normalizeBaseUrl(cached.base ?? '')
    if (key) byBase.set(key, { at: cached.at ?? 0, nodes: cached.nodes })
    // 只在当前没有表时才顶上来：切集时 `ensureFor` 会按当前地址决定用哪份，
    // 这里抢先占位会把另一台的表当成这台的。
    if (!online.value.length) {
      online.value = cached.nodes
      onlineAt.value = cached.at ?? 0
      onlineBase.value = key
    }
  }

  /** 一键两条都来：先在线，失败就退回离线。用户显式点的「刷新」走这里，跳过冷却 */
  async function refresh(base = DEFAULT_COMFY_URL) {
    const local = useLocalStore()
    await fetchOnline(base, { force: true })
    if (!online.value.length) await scanOffline(local.root)
  }

  return {
    online,
    offline,
    all,
    loading,
    error,
    onlineAt,
    onlineBase,
    hasOnline,
    source,
    nodeOf,
    load,
    refresh,
    fetchOnline,
    ensureFor,
    scanOffline
  }
})
