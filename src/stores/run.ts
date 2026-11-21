/**
 * 运行 store：运行配置的持久化 + 把这一跑交给后端 + 读后端任务表。
 *
 * 和控制台 store 的关系：控制台管"参数长什么样"，这里管"这一跑怎么发"。
 * 提交时两者合并 —— 先套模板（节点参数），再套运行配置（导演旋钮），
 * 顺序不能反：运行配置里有个 workflow_name，模板不会碰它。
 *
 * **进度、产物、对账都不归这里管了**：下单、轮询 h3svc 的任务、收产物、
 * 判失联，全在后端 `server/runwatch.py` 那条线程里。这里只把
 * `GET /api/run/jobs` 读回来显示。于是关页面、刷新、换标签都不影响这一跑
 * —— 以前浏览器一关，进度与产出那条唯一的路就断了，对面明明出了片，
 * 剧本台却永远停在最后一眼。
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { kvGet, kvSet } from '@/db'
import { now, uid } from '@/core/id'
import { uniqueName, dedupeBatch } from '@/core/naming'
import { deepClone } from '@/core/plain'
import {
  runClearCache,
  runClearFinished,
  runForgetJob,
  runGpus,
  runHealth,
  runJobAction,
  runListJobs,
  runRecipe,
  runStagePack,
  runSubmitJob,
  runWatchStatus,
  type RunGpuSnapshot
} from '@/core/backend'
import {
  emptyLive,
  enabledServers as enabledOf,
  groupJobsByServer,
  makeServer,
  normalizeServerUrl,
  normalizeServers,
  serverById,
  serversFromConfigs,
  resolveConfigBase,
  type ComfyServer,
  type ServerLive,
  type ServerQueueRow
} from '@/domain/comfyServer'
import {
  defaultRunConfig,
  DEFAULT_H3_URL,
  resolveWorkflowNameWithBound,
  runConfigFromApi,
  secondStageOf,
  validateRunConfig,
  type RunConfig
} from '@/domain/run'
import {
  applyRunSelection,
  timelineSegmentCount,
  withEpisodeId
} from '@/domain/segmentOps'
import type { ApiWorkflow } from '@/domain/workflow'
import { type RunJob, type RunWatchStatus } from '@/domain/runJob'
import { isActiveStatus } from '@/domain/runStatus'
import { useCacheBindStore } from '@/stores/cacheBind'

export type { JobStatus, LogLine, RunJob, RunOutput, RunProgress } from '@/domain/runJob'

const KV_CONFIGS = 'runConfigs'
const KV_ACTIVE = 'runConfigActive'
const KV_EPISODE_BIND = 'runConfigByEpisode'
/** 服务清单：这台剧本台能用哪几台 ComfyUI */
const KV_SERVERS = 'comfyServers'
/** 上次「用哪台出片」，下次开运行台默认还是它 */
const KV_TARGET_SERVER = 'comfyServerTarget'

/** 没有活跃任务时也读一次，间隔给宽：这一跑的死活是后端在管，这里只是显示 */
const POLL_ACTIVE_MS = 2000
const POLL_IDLE_MS = 20000

function randomSeed(): number {
  return Math.floor(Math.random() * 0xffffffff)
}

/**
 * 探活顺手带回来的显卡明细。
 *
 * 形状刻意保留 ComfyUI 时代那一套（`devices[].vram_total`，字节），因为设置
 * 抽屉和配置页都按它渲染；数据现在来自本机 nvidia-smi，不再是 ComfyUI 的
 * `/system_stats`。
 */
export interface GpuStats {
  devices: Array<{ name: string; vram_total: number; memory_used?: number }>
}

export interface SubmitInput {
  episodeId: string
  episodeName: string
  templateName: string
  /** 剧本台打包出来的 timeline（h3svc 原生链路只认这一份） */
  timeline: Record<string, unknown>
  /** `.mmxpack.zip`：素材本体由后端转传到 h3svc，没传上去的会被剔掉 */
  packBlob?: Blob | null
  config?: RunConfig | null
  /**
   * 这一跑打到哪台机器（服务清单里的 id）。
   *
   * 只影响落点，不动参数：同一套配置可以在 A 机跑一次、在 B 机再跑一次。
   * 不传就用配置自己的 `serverId`，再退回它自己的 `baseUrl` —— 交付页那条
   * 链路自己解析过地址（绑定/上次任务/配置），不该被这里的默认值抢走。
   */
  serverId?: string | null
  /**
   * 只跑这几段（索引，0 起）。空/不传 = 全跑。
   *
   * 落点是时间线 JSON 上的 `runSelectEnabled` / `runSelection` —— 导演节点
   * 自己的「选择运行」开关，不是剧本台发明的字段。缓存槽仍按完整时间线的
   * 位置编号，所以未选中的段缓存不会被动。
   */
  onlySegments?: number[]
}

export const useRunStore = defineStore('run', () => {
  const configs = ref<RunConfig[]>([])
  const activeId = ref<string | null>(null)
  const episodeBind = ref<Record<string, string>>({})
  const jobs = ref<RunJob[]>([])
  const loaded = ref(false)
  const saving = ref(false)

  /** h3svc 探活结果，配置页顶部那盏灯 */
  const online = ref<boolean | null>(null)
  const onlineDetail = ref('')
  /** 每次探活顺手带回来的本机显卡明细，按地址存（配置页要列显卡名和显存） */
  const statsByBase = ref<Record<string, GpuStats | null>>({})
  const stats = computed<GpuStats | null>(() => statsByBase.value[probeBase.value] ?? null)
  const probing = ref(false)
  /**
   * 每台「看得见几张卡」。
   *
   * 必须按地址分开：几台机器的 `--cuda-device` 常常不一样（一台 1 卡、一台 4 卡），
   * 拿 A 的卡数去校验要打到 B 的选卡，会得出「选了看不见的卡」这种假错误 ——
   * 或者更糟：放过一个 B 上根本不存在的卡号。
   */
  const cardsByBase = ref<Record<string, number | null>>({})
  /** 上一次探活探的是哪台（配置页那盏灯跟着它走） */
  const probeBase = ref('')
  /** h3svc 能看见几张卡；连不上时为 null（此时不校验选卡范围，别误报） */
  const visibleCards = computed<number | null>(() => {
    const key = normalizeServerUrl(probeBase.value)
    if (!key) return null
    return cardsByBase.value[key] ?? null
  })

  /** 服务清单：地址的权威。运行配置只是指向这里的某一条 */
  const servers = ref<ComfyServer[]>([])
  /** 这一跑打算用哪台（运行时选择，不改配置） */
  const targetServerId = ref<string | null>(null)
  /** 每台的探活快照，键是归一化地址 */
  const live = ref<Record<string, ServerLive>>({})
  const probingAll = ref(false)

  /** 后端看守的自述：连了哪几台、client_id 是什么、最后一次错在哪 */
  const watch = ref<RunWatchStatus | null>(null)
  /** 读后端任务表本身的失败（后端没起 / 旧版没有 /api/run）—— 和 h3svc 探活是两件事 */
  const watchError = ref('')

  /** 轮询句柄；只在有活跃任务时读得勤 */
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let polling = false

  let saveTimer: ReturnType<typeof setTimeout> | null = null

  const active = computed(
    () => configs.value.find((c) => c.id === activeId.value) ?? configs.value[0] ?? null
  )

  const running = computed(() => jobs.value.filter((j) => isActiveStatus(j.status)))
  const hasActive = computed(() => running.value.length > 0)

  /* ------------------------------ 载入 ------------------------------ */

  /**
   * 正在进行的 load()。
   *
   * 为什么要它：全局浮窗、运行页、剧本台首页现在都可能同时触发 load()，
   * 而 `loaded` 要等整个读盘结束才置 true —— 三个调用会同时穿过那道检查，
   * 各自读一遍 kv，还会各自判一次"没有配置就新建"，最后写出两份空配置。
   * 让后到的调用直接等同一个 Promise 就够了。
   */
  let loading: Promise<void> | null = null

  async function load() {
    if (loaded.value) return
    if (loading) return loading
    loading = (async () => {
      configs.value = await kvGet<RunConfig[]>(KV_CONFIGS, [])
      const act = await kvGet<string | null>(KV_ACTIVE, null)
      activeId.value =
        act && configs.value.some((c) => c.id === act) ? act : (configs.value[0]?.id ?? null)
      episodeBind.value = await kvGet<Record<string, string>>(KV_EPISODE_BIND, {})
      const freshWorkspace = !configs.value.length
      if (freshWorkspace) {
        const c: RunConfig = { ...defaultRunConfig(), id: uid('runc') }
        configs.value = [c]
        activeId.value = c.id
      }
      /*
       * 服务清单：老数据里「一台机器」就长成「一套配置」，所以第一次读的时候
       * 把配置里出现过的地址都收进来，一台都不会漏。清单本身是独立的 kv，
       * 收进来之后配置怎么改都不影响它。
       */
      const stored = normalizeServers(await kvGet<unknown>(KV_SERVERS, []))
      const migrated = serversFromConfigs(stored, configs.value)
      const finalServers = migrated.servers.length
        ? migrated.servers
        : [makeServer(DEFAULT_H3_URL, { name: '本机 h3svc' })]
      const tgt = await kvGet<string | null>(KV_TARGET_SERVER, null)
      const nextTarget =
        tgt && finalServers.some((s) => s.id === tgt) ? tgt : (finalServers[0]?.id ?? null)
      // 只有清单真的变了才写盘：每次进页都写一遍等于白花几次整键写入
      const changed =
        nextTarget !== tgt || JSON.stringify(stored) !== JSON.stringify(finalServers)
      servers.value = finalServers
      targetServerId.value = nextTarget
      if (changed || freshWorkspace) await flush()
      loaded.value = true
      // 存量重名整理（历史上一口气攒过六个「e2e 双卡」）。只加序号，不动配置内容。
      tidyNames()
      // 任务表读后端的：这一跑可能是在另一个标签、甚至页面关掉之后跑完的
      await pollJobs()
      startWatch()
    })()
    try {
      await loading
    } finally {
      loading = null
    }
  }

  /**
   * 落盘。
   *
   * 两条硬规矩，都是踩过的坑：
   *
   * 1. **并发只排一次**。原来每调一次就串着写 5 个 key，5 个请求排成一列；
   *    弹窗里改个配置名（旧实现逐字符 flush）就是「每个字符 5 条请求」，
   *    一卡车的写请求堆在浏览器那 6 条连接上，界面看着就是死了。现在同一时刻
   *    只写一轮，期间来的调用只记一个「脏」标记，这轮写完再补一轮。
   * 2. **5 个 key 并行写**。它们互不依赖，串行只是把往返时间乘以 5；
   *    并行之后一次往返就能收工，`saving` 也不会挂几十秒。
   */
  let flushing: Promise<void> | null = null
  let flushDirty = false

  async function flush(): Promise<void> {
    if (flushing) {
      flushDirty = true
      return flushing
    }
    saving.value = true
    flushing = (async () => {
      try {
        do {
          flushDirty = false
          await Promise.all([
            kvSet(KV_CONFIGS, configs.value),
            kvSet(KV_ACTIVE, activeId.value),
            kvSet(KV_EPISODE_BIND, episodeBind.value),
            kvSet(KV_SERVERS, servers.value),
            kvSet(KV_TARGET_SERVER, targetServerId.value)
          ])
        } while (flushDirty)
      } finally {
        flushing = null
        saving.value = false
      }
    })()
    return flushing
  }

  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      void flush()
    }, 400)
  }

  /* ------------------------------ 配置 CRUD ------------------------------ */

  function select(id: string) {
    if (!configs.value.some((c) => c.id === id)) return
    activeId.value = id
    void flush()
  }

  function create(name: string, api: ApiWorkflow | null = null): RunConfig {
    const base = runConfigFromApi(api, defaultRunConfig())
    const c: RunConfig = {
      ...base,
      id: uid('runc'),
      // 同模板列表：左栏只靠名字区分，重名等于没名字。
      name: uniqueName(name || '未命名运行配置', configs.value.map((x) => x.name)),
      createdAt: now(),
      updatedAt: now()
    }
    configs.value = [...configs.value, c]
    activeId.value = c.id
    void flush()
    return c
  }

  function duplicate(id: string): RunConfig | null {
    const src = configs.value.find((c) => c.id === id)
    if (!src) return null
    const c: RunConfig = {
      // src 取自 configs.value（响应式代理），必须剥代理再拷，否则 DataCloneError
      ...deepClone(src),
      id: uid('runc'),
      name: uniqueName(`${src.name} 副本`, configs.value.map((x) => x.name)),
      createdAt: now(),
      updatedAt: now()
    }
    configs.value = [...configs.value, c]
    activeId.value = c.id
    void flush()
    return c
  }

  function remove(id: string) {
    configs.value = configs.value.filter((c) => c.id !== id)
    for (const [ep, cid] of Object.entries(episodeBind.value)) {
      if (cid === id) delete episodeBind.value[ep]
    }
    if (activeId.value === id) activeId.value = configs.value[0]?.id ?? null
    void flush()
  }

  /**
   * 改名是**逐字符**进来的（弹窗里的输入框），所以只排一次延迟写。
   * 原来这里直接 flush：打 8 个字就是 8 轮 × 5 个 key 的写请求，
   * 后端一慢，输入框自己先卡住。
   */
  function rename(id: string, name: string) {
    const c = configs.value.find((x) => x.id === id)
    if (!c) return
    c.name = name || c.name
    c.updatedAt = now()
    scheduleSave()
  }

  /** 整理存量重名（历史遗留的六个「e2e 双卡」就是靠它收拾），返回改了几个 */
  function tidyNames(): number {
    const plan = dedupeBatch(configs.value)
    if (!plan.size) return 0
    const ts = now()
    for (const c of configs.value) {
      const next = plan.get(c.id)
      if (next) {
        c.name = next
        c.updatedAt = ts
      }
    }
    configs.value = [...configs.value]
    void flush()
    return plan.size
  }

  /** 改一个字段。表单项很多，逐个写方法不现实。 */
  function patch(id: string, changes: Partial<RunConfig>) {
    const c = configs.value.find((x) => x.id === id)
    if (!c) return
    Object.assign(c, changes, { updatedAt: now() })
    scheduleSave()
  }

  /** 用导入的工作流把配置刷成工作流里的真实值 */
  function syncFromApi(id: string, api: ApiWorkflow | null) {
    const c = configs.value.find((x) => x.id === id)
    if (!c) return
    Object.assign(c, runConfigFromApi(api, c), { updatedAt: now() })
    void flush()
  }

  function bindEpisode(episodeId: string, configId: string | null) {
    if (!configId) delete episodeBind.value[episodeId]
    else episodeBind.value[episodeId] = configId
    void flush()
  }

  function configForEpisode(episodeId: string): RunConfig | null {
    const cid = episodeBind.value[episodeId]
    if (!cid) return null
    return configs.value.find((c) => c.id === cid) ?? null
  }

  /**
   * 套用全局模板里的「统一运行参数」。
   *
   * 模板是全局共享的，运行配置是按集改的 —— 不能直接把模板值写进这一集
   * 当前那条配置（会把别的集的配置一起改掉）。所以一份模板对应一条自己的
   * 配置，切模板时复用它并绑定到当前集，跨集选择也不会互相污染。
   */
  function applyTemplateConfig(
    episodeId: string,
    templateId: string,
    templateName: string,
    cfg: Record<string, unknown> | null | undefined
  ) {
    if (!cfg || !episodeId) return
    let c = configs.value.find((x) => x.templateId === templateId)
    if (!c) {
      c = {
        ...defaultRunConfig(),
        id: uid('runc'),
        name: uniqueName(`${templateName} · 模板`, configs.value.map((x) => x.name)),
        templateId,
        createdAt: now(),
        updatedAt: now()
      }
      configs.value = [...configs.value, c]
    }
    Object.assign(c, cfg, { updatedAt: now() })
    activeId.value = c.id
    bindEpisode(episodeId, c.id)
    void flush()
  }

  /* ---------------------------- 服务清单 ---------------------------- */

  /** 清单里能用来出片的那些（停用的不列进「用哪台跑」） */
  const usableServers = computed(() => enabledOf(servers.value))

  const targetServer = computed(() => serverById(servers.value, targetServerId.value))

  /** 这一台现在什么样。没探过返回一份空壳，调用方不必判空 */
  function liveOf(base: string): ServerLive {
    const key = normalizeServerUrl(base)
    return (key && live.value[key]) || emptyLive()
  }

  /** 目标机器的地址（没选/停用了就退回第一台可用的） */
  const targetBase = computed(
    () => targetServer.value?.baseUrl || usableServers.value[0]?.baseUrl || ''
  )

  function cardsFor(base: string): number | null {
    const key = normalizeServerUrl(base)
    if (!key) return null
    return cardsByBase.value[key] ?? null
  }

  /**
   * 把一条配置落到某台机器上。
   *
   * 换机器不该动参数，所以这里只覆盖 `baseUrl` 与 `serverId` 两个字段 ——
   * 其余旋钮（卡数、步数、模型）原样保留，用户选的是「哪里跑」而不是「怎么跑」。
   */
  function configOnServer(cfg: RunConfig, serverId: string | null | undefined): RunConfig {
    const s = serverById(servers.value, serverId)
    if (!s) return cfg
    return { ...cfg, baseUrl: s.baseUrl, serverId: s.id }
  }

  function selectTarget(id: string | null) {
    targetServerId.value = id
    void flush()
  }

  function addServer(baseUrl: string, opts: { name?: string; note?: string } = {}): ComfyServer {
    const s = makeServer(baseUrl, { ...opts, taken: servers.value.map((x) => x.name) })
    servers.value = [...servers.value, s]
    void flush()
    return s
  }

  function patchServer(id: string, changes: Partial<ComfyServer>) {
    const s = servers.value.find((x) => x.id === id)
    if (!s) return
    const next: ComfyServer = { ...s, ...changes, updatedAt: now() }
    next.baseUrl = normalizeServerUrl(next.baseUrl)
    servers.value = servers.value.map((x) => (x.id === id ? next : x))
    // 地址改了就作废这台旧的探活结果：那是上一个地址的数据
    if (next.baseUrl !== s.baseUrl) {
      const bag = { ...live.value }
      delete bag[normalizeServerUrl(s.baseUrl)]
      live.value = bag
      const cards = { ...cardsByBase.value }
      delete cards[normalizeServerUrl(s.baseUrl)]
      cardsByBase.value = cards
    }
    void flush()
  }

  /**
   * 移出一台。
   *
   * 正在这台跑的任务不该跟着清单一起消失 —— 它们还在 ComfyUI 上跑着，
   * 任务表由后端维护，删服务不影响它。这里只把「有没有任务挂在上面」的
   * 实情回给调用方，让界面自己决定要不要拦一下。
   */
  function removeServer(id: string): number {
    const s = serverById(servers.value, id)
    if (!s) return 0
    const busy = jobs.value.filter(
      (j) => isActiveStatus(j.status) && normalizeServerUrl(j.baseUrl) === normalizeServerUrl(s.baseUrl)
    ).length
    servers.value = servers.value.filter((x) => x.id !== id)
    if (targetServerId.value === id) targetServerId.value = servers.value[0]?.id ?? null
    // 指向这台的配置回落成自己的 baseUrl（服务没了，清单不再是权威）
    configs.value = configs.value.map((c) =>
      c.serverId === id ? { ...c, serverId: undefined, baseUrl: s.baseUrl } : c
    )
    void flush()
    return busy
  }

  /* ------------------------------ 探活 ------------------------------ */

  /**
   * 探一台 h3svc：在线状态 + 本机显卡 + 服务自己的队列。
   *
   * 两个请求各自的失败互不牵连 —— 本机 `nvidia-smi` 读不出来（PATH 里没有、
   * 容器里没有）不该让「在线」变成「离线」，那两件事完全不同。
   *
   * **同一台只探一次**：进一次页面可能有三处同时要状态（服务清单、选卡的
   * 「重新读取」、弹窗里那行提示）。机器是死的时候，这几处各打两条请求就等于
   * 六格连接全被占住 —— 浏览器对同一个 origin 只给 6 条并发，普通接口会跟着
   * 一起排队，看起来就是「没连上，整页卡死」。in-flight 复用把它们并成一次。
   */
  const probeInflight = new Map<string, Promise<ServerLive>>()

  function probeServer(base: string): Promise<ServerLive> {
    const key = normalizeServerUrl(base)
    if (!key) return Promise.resolve(emptyLive())
    const running = probeInflight.get(key)
    if (running) return running
    const task = (async (): Promise<ServerLive> => {
      const [gpuRes, healthRes] = await Promise.allSettled([runGpus(key), runHealth(key)])
      const gpu: RunGpuSnapshot | null = gpuRes.status === 'fulfilled' ? gpuRes.value : null
      const health = healthRes.status === 'fulfilled' ? healthRes.value : null
      const rows = gpu?.gpus ?? []
      const devices = health?.devices ?? []
      // 可见卡数以 h3svc 自己报的副本数为准；读不到就退回本机物理卡
      const visible = gpu?.h3?.online ? gpu.h3.visible : devices.length
      const cards = visible > 0 ? visible : (rows.length || null)
      const gpuNames = rows.length ? rows.map((g) => g.name) : devices.map((d) => String(d))
      const ok = !!health?.ok
      const detail = ok
        ? ''
        : healthRes.status === 'rejected'
          ? reasonOf(healthRes.reason)
          : (gpu?.reason || 'h3svc 没响应')
      const snapshot: ServerLive = {
        ok,
        at: Date.now(),
        detail,
        cards,
        gpuNames,
        // 字节口径：nvidia-smi 报的是 MiB
        vramTotal: rows.reduce((s, g) => s + (g.memoryTotal || 0), 0) * 1024 * 1024,
        vramFree:
          rows.reduce(
            (s, g) => s + Math.max(0, (g.memoryTotal || 0) - (g.memoryUsed || 0)),
            0
          ) * 1024 * 1024,
        queueRunning: (health?.replicas ?? []).filter((r) => !!r?.current).length,
        queuePending: Number(health?.queue?.waiting ?? 0)
      }
      live.value = { ...live.value, [key]: snapshot }
      cardsByBase.value = { ...cardsByBase.value, [key]: cards }
      statsByBase.value = {
        ...statsByBase.value,
        [key]: rows.length
          ? {
              devices: rows.map((g) => ({
                name: g.name,
                vram_total: (g.memoryTotal || 0) * 1024 * 1024,
                memory_used: (g.memoryUsed || 0) * 1024 * 1024
              }))
            }
          : null
      }
      return snapshot
    })()
    probeInflight.set(key, task)
    return task.finally(() => {
      probeInflight.delete(key)
    })
  }

  function reasonOf(err: unknown): string {
    return err instanceof Error ? err.message : String(err ?? '')
  }

  /** 探一台，并把配置页那盏灯切到它上面 */
  async function probe(base = resolveConfigBase(active.value, servers.value)) {
    probing.value = true
    probeBase.value = normalizeServerUrl(base)
    try {
      const snap = await probeServer(base)
      online.value = snap.ok
      onlineDetail.value = snap.detail
      return snap.ok
    } finally {
      probing.value = false
    }
  }

  /**
   * 全员探活：并发，谁也不等谁 —— 但**最多三台同时**。
   *
   * 五台机器一起上就是十条挂着的请求，浏览器每 origin 只有 6 条连接，普通
   * 接口会被挤到十几秒才回。三台一组跑完再下一组，总耗时差不多，界面不卡。
   */
  async function probeAll(): Promise<void> {
    if (probingAll.value) return
    probingAll.value = true
    try {
      const queue = [...servers.value]
      const worker = async (): Promise<void> => {
        for (;;) {
          const next = queue.shift()
          if (!next) return
          await probeServer(next.baseUrl).catch(() => emptyLive())
        }
      }
      const lanes = Math.min(3, queue.length)
      await Promise.all(Array.from({ length: lanes }, worker))
    } finally {
      probingAll.value = false
    }
  }

  /* ------------------------------ 每台各自的队列 ------------------------------ */

  /** 按机器把任务分堆：跑几条、排几条、最近什么时候收工 */
  const serverQueues = computed<ServerQueueRow[]>(() =>
    groupJobsByServer(jobs.value, servers.value)
  )

  /** 这一台上有几条我们自己的任务在跑/在排 */
  function queueOf(base: string): ServerQueueRow | null {
    const key = normalizeServerUrl(base)
    return serverQueues.value.find((r) => normalizeServerUrl(r.baseUrl) === key) ?? null
  }


  /* ------------------------------ 读后端任务表 ------------------------------ */

  /**
   * 读一次后端任务表。
   *
   * 覆盖式赋值（不是合并）：后端是权威，它说有什么任务就是什么任务。
   * 提交那一刻本地先插一条，下一次读会被后端同一条（同 id）顶掉。
   */
  async function pollJobs(): Promise<void> {
    if (polling) return
    polling = true
    try {
      const list = await runListJobs()
      const st = await runWatchStatus()
      jobs.value = list
      watch.value = st
      watchError.value = ''
    } catch (err) {
      // 后端没起 / 正在重启 / 还是旧版没有 /api/run：保留上一次读到的样子，
      // 别把界面刷成空白，但要把"读不到"这件事本身留个可见的把柄。
      watchError.value = err instanceof Error ? err.message : String(err)
    } finally {
      polling = false
    }
    scheduleNext()
  }

  /** 有活着的任务读得勤，全静了就慢下来 —— 反正是后端在盯，这里只是显示 */
  function scheduleNext() {
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = setTimeout(() => {
      pollTimer = null
      void pollJobs()
    }, hasActive.value ? POLL_ACTIVE_MS : POLL_IDLE_MS)
  }

  /** 开始轮询。多次调用没事：已经有下一次在排就直接返回 */
  function startWatch() {
    if (pollTimer) return
    void pollJobs()
  }

  /* ------------------------------ 提交 ------------------------------ */

  async function submit(input: SubmitInput): Promise<RunJob> {
    const picked = input.config ?? active.value
    if (!picked) throw new Error('没有运行配置')
    /*
     * 落点：界面上选的那台 > 配置自己指向的那台 > 配置里写死的地址。
     * 这一步只换 baseUrl，参数一个字不动 —— 同一套配置可以在几台机器上各跑一次。
     */
    const cfg = configOnServer(picked, input.serverId ?? picked.serverId)

    /**
     * 这一集的缓存目录：**绑定了就钉死**。
     *
     * 目录名要跟着"集"走，而不是跟着"集名"走。用户把剧集改名之后，若还按集名
     * 重新 slug，就会指向另一个目录 —— 对面磁盘上的缓存明明还在，交付页却会说
     * 这一集从没出过片。绑定是第一次生成时自动落下的（见 cacheBind.autoBind），
     * 这里把它当成唯一真相；用户主动改过自定义目录则尊重他。
     */
    const cacheBind = useCacheBindStore()
    await cacheBind.load()
    const bound = input.episodeId ? cacheBind.forEpisode(input.episodeId) : null
    const dirName = resolveWorkflowNameWithBound(cfg, input.episodeName, bound?.workflowName ?? '')
    const cfgEff: RunConfig = { ...cfg, workflowNameExact: dirName }

    /*
     * 自检按**原生链路**的口径：没有 API 工作流、没有导演节点、也没有放大节点
     * —— ComfyUI 时代那三样在这里都不存在，拿它们拦提交只会每跑必拦。
     * 选卡/步数/画布这些真参数照样校验。
     */
    const problems = validateRunConfig(cfgEff, {
      native: true,
      hasApi: false,
      hasDirector: false,
      hasUpscaleNode: false,
      episodeName: input.episodeName,
      // 按**要打的那台**的卡数校验：几台机器可见卡数常常不同，拿别人的卡数
      // 校验出来的结论（放过或拦住）都是错的
      visibleCards: cardsFor(cfgEff.baseUrl) ?? undefined
    })
    if (problems.length) throw new Error(problems.join(' '))

    // h3svc 只按 24 fps 出片；帧率不对先去改配置，别等对面 400
    if (Number(cfgEff.frameRate) !== 24) {
      throw new Error(
        `h3svc 只按 24 fps 出片；当前帧率是 ${cfgEff.frameRate}。请把运行配置的帧率改成 24 再提交。`
      )
    }

    /**
     * 「选择运行」：把勾选的段写进时间线，再写剧集身份。
     *
     * h3svc 按 `scope` 分槽位表、按 `indices` 决定这次渲染哪几段。scope 必须
     * 每跑都写 —— 不写就等于让这一集去读"全剧共用"的那张槽位表，那正是
     * 「A 集读到 B 集一采二采」的成因。
     */
    let timeline = applyRunSelection(input.timeline, input.onlySegments ?? [])
    const onlySegments = Array.isArray(timeline.runSelection)
      ? (timeline.runSelection as number[])
      : []
    timeline = withEpisodeId(timeline, input.episodeId)
    const segmentTotal = timelineSegmentCount(timeline)
    const seed = cfgEff.randomSeed ? randomSeed() : cfgEff.seed

    /**
     * 素材包先落到 h3svc。
     *
     * 必须无条件传：时间线里的参考图/关键帧只是文件名，本体不在对面磁盘上就
     * 找不到。没传上去的素材由后端从请求体里剔掉（并记进 skipped），所以这里
     * 只记落地数量，不因为个别文件失败就拦下整跑。
     */
    let uploaded: string[] = []
    if (input.packBlob) {
      const staged = await runStagePack(cfgEff.baseUrl, input.packBlob)
      uploaded = Array.isArray(staged.uploaded) ? staged.uploaded : []
    }

    // 「提交前清缓存」：只清 h3svc 的瞬态（宿主编码 latent / 临时文件），
    // 产物、段与已存 latent 都是交付物，不能被顺手抹掉。
    if (cfgEff.clearCacheOnSubmit) {
      try {
        await runClearCache(cfgEff.baseUrl)
      } catch (err) {
        // 清缓存失败不该挡住出片：最坏是缓存没清，命中旧条目
        console.warn('清缓存失败', err)
      }
    }

    /**
     * 下单：交给后端。
     *
     * 不是"顺手绕一下"，是**必须**绕：浏览器一关，进度和产物就没人收了。
     * 后端下单、后端盯，任务表落在 run-jobs.json 里，关掉标签这一跑照样走完。
     */
    const stage = secondStageOf(cfgEff)
    const noteLines = [
      `已提交 · 模板「${input.templateName}」· 配置「${cfg.name}」`,
      `画布 ${cfgEff.width}×${cfgEff.height} · ${cfgEff.steps} 步 · 种子 ${seed} · 缓存目录 ${dirName}`,
      uploaded.length ? `素材包已落到 h3svc：${uploaded.length} 个文件` : '',
      stage === 'off' ? '只跑一采' : stage === 'pair' ? '一采 + 二采' : '二采直出（跳过一采）',
      onlySegments.length
        ? `只跑选中的 ${onlySegments.length}/${segmentTotal} 段（其余段的缓存不动）`
        : `全部 ${segmentTotal} 段`
    ].filter(Boolean)

    const job = await runSubmitJob({
      baseUrl: cfgEff.baseUrl,
      timeline,
      config: cfgEff as unknown as Record<string, unknown>,
      uploaded,
      seed,
      episodeId: input.episodeId,
      episodeName: input.episodeName,
      templateName: input.templateName,
      configName: cfgEff.name,
      workflowName: dirName,
      // h3svc 没有导演节点：占位串只用来标记"这条任务走的是原生链路"
      directorNodeId: 'h3svc',
      onlySegments,
      segmentTotal,
      logs: noteLines
    })
    /**
     * **生成即绑定**。
     *
     * 提交成功这一刻，"这一集的产物落在哪"已经确定了：地址、目录、那份时间线
     * 全在手上。顺手记下来，从此预览/导出都不需要用户再选一次目录；
     * 用户给剧集改名也不影响（目录名钉在这条记录里）。
     */
    if (input.episodeId) {
      cacheBind.autoBind(input.episodeId, {
        baseUrl: cfgEff.baseUrl,
        workflowName: dirName,
        nodeId: 'h3svc',
        promptId: job.promptId,
        segmentTotal,
        timeline
      })
    }
    // 先本地插一条让界面立刻有反应；下一次轮询会被后端同 id 的那条顶掉
    jobs.value = [job, ...jobs.value.filter((j) => j.id !== job.id)]
    startWatch()
    return job
  }

  /**
   * 沿用某次提交的**配方**重跑，可按段。
   *
   * 为什么要有这条路（而不是永远走 submit）：产物页看到的是缓存，缓存可能比
   * 本地段活得更久 —— 段被清空/重排之后，本地已经编不出当时那份导演包了。
   * 这时候唯一可靠的输入是后端记下的那份 series 请求体（模型/步数/种子/素材
   * 路径/段提示词全在里面），拿它改「选择运行」再提交，才是真的"就重跑这段"。
   *
   * 不做配置校验，也不重新翻时间线：这份请求体已经是当时提交的成品，再翻一遍
   * 等于拿今天的配置去改历史的参数，跑出来的东西和缓存对不上。改动全部交给
   * 后端 `h3svc.patch_series` 去做。
   */
  async function resubmit(
    source: RunJob,
    opts: {
      onlySegments?: number[]
      secondOnly?: boolean
      /**
       * 这一次点名要改的参数（seed / steps / cfg / 卡 / 切分…）。
       * 口径同 `pipelinePromptInputs`，落不到请求体上的键由后端静默忽略。
       */
      inputs?: Record<string, unknown>
      /**
       * 二采整档（阶段 + 种子 + 采样器 + 两个 sigmas + 放大规格）。
       * 它比 `inputs` / `secondOnly` 更权威 —— 后端按它一次性写全。
       */
      secondPass?: RunConfig
    } = {}
  ): Promise<RunJob> {
    const recipe = await runRecipe(source.id)
    if (!recipe || !recipe.params) {
      throw new Error(
        '这次提交的配方已经不在了（任务被清理过 / 后端重启过），没法沿用。' +
          '请到「运行」用当前段重新提交一次。'
      )
    }
    const params = recipe.params
    const patch: Record<string, unknown> = {}
    if (opts.onlySegments) patch.onlySegments = opts.onlySegments
    if (opts.secondOnly !== undefined) patch.secondOnly = opts.secondOnly
    if (opts.inputs && Object.keys(opts.inputs).length) patch.inputs = opts.inputs
    if (opts.secondPass) patch.secondPass = opts.secondPass

    const cacheBind = useCacheBindStore()
    await cacheBind.load()
    const bound = source.episodeId ? cacheBind.forEpisode(source.episodeId) : null
    const dirName = bound?.workflowName || source.workflowName || ''

    const segments = params.segments
    const segmentTotal = Array.isArray(segments) ? segments.length : (source.segmentTotal ?? 0)
    const picks = (opts.onlySegments?.length ? opts.onlySegments : (source.onlySegments ?? []))
      .filter(
        (n, i, arr) =>
          Number.isInteger(n) && n >= 0 && n < segmentTotal && arr.indexOf(n) === i
      )
      .sort((a, b) => a - b)

    const job = await runSubmitJob({
      baseUrl: recipe.baseUrl || source.baseUrl,
      body: params,
      patch,
      episodeId: source.episodeId,
      episodeName: source.episodeName,
      templateName: source.templateName,
      configName: source.configName,
      workflowName: dirName,
      directorNodeId: 'h3svc',
      onlySegments: picks,
      segmentTotal,
      timelineHash: source.timelineHash,
      logs: [
        `沿用 ${source.promptId.slice(0, 8)} 的配方重跑`,
        picks.length
          ? `只跑选中的 ${picks.length}/${segmentTotal} 段（其余段的缓存不动）`
          : `全部 ${segmentTotal} 段`,
        opts.secondPass ? `二采档位：${secondStageOf(opts.secondPass)}` : '',
        opts.inputs && Object.keys(opts.inputs).length
          ? `本次改参数：${Object.entries(opts.inputs)
              .filter(([, v]) => v !== undefined)
              .map(([k, v]) => `${k}=${String(v)}`)
              .join(' · ')}`
          : ''
      ].filter(Boolean)
    })
    // 重跑同样是一次生成：任务号换成新的，目录/时间线沿用这条集已有的绑定
    if (source.episodeId && bound?.timeline) {
      cacheBind.autoBind(source.episodeId, {
        baseUrl: recipe.baseUrl || source.baseUrl,
        workflowName: dirName,
        nodeId: bound.nodeId || 'h3svc',
        promptId: job.promptId,
        segmentTotal,
        timeline: bound.timeline
      })
    }
    jobs.value = [job, ...jobs.value.filter((j) => j.id !== job.id)]
    startWatch()
    return job
  }

  async function interrupt(jobId: string) {
    const job = await runJobAction(jobId, 'interrupt')
    jobs.value = jobs.value.map((j) => (j.id === job.id ? job : j))
  }

  async function refresh(jobId: string) {
    // 让后端去问 h3svc：它连着的正是那条任务，产物也是它收的
    const job = await runJobAction(jobId, 'refresh')
    jobs.value = jobs.value.map((j) => (j.id === job.id ? job : j))
    void pollJobs()
  }

  function clearFinished() {
    jobs.value = jobs.value.filter((j) => isActiveStatus(j.status))
    void runClearFinished()
  }

  /** 从列表里去掉一条（不碰 h3svc，队列里该跑还跑） */
  async function forget(jobId: string) {
    jobs.value = jobs.value.filter((j) => j.id !== jobId)
    await runForgetJob(jobId)
  }

  return {
    configs,
    activeId,
    active,
    episodeBind,
    jobs,
    running,
    hasActive,
    loaded,
    saving,
    online,
    onlineDetail,
    stats,
    visibleCards,
    probing,
    // 服务清单（一台 h3svc = 一条队列）
    servers,
    usableServers,
    targetServerId,
    targetServer,
    targetBase,
    live,
    liveOf,
    probingAll,
    cardsFor,
    configOnServer,
    selectTarget,
    addServer,
    patchServer,
    removeServer,
    probeServer,
    probeAll,
    serverQueues,
    queueOf,
    watch,
    watchError,
    load,
    flush,
    select,
    create,
    duplicate,
    remove,
    rename,
    tidyNames,
    patch,
    syncFromApi,
    bindEpisode,
    configForEpisode,
    applyTemplateConfig,
    probe,
    submit,
    resubmit,
    interrupt,
    refresh,
    forget,
    clearFinished,
    pollJobs
  }
})
