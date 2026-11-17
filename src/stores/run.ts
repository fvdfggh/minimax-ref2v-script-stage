/**
 * 运行 store：运行配置的持久化 + 把这一跑交给后端 + 读后端任务表。
 *
 * 和控制台 store 的关系：控制台管"参数长什么样"，这里管"这一跑怎么发"。
 * 提交时两者合并 —— 先套模板（节点参数），再套运行配置（导演旋钮），
 * 顺序不能反：运行配置里有个 workflow_name，模板不会碰它。
 *
 * **进度、产物、对账都不归这里管了**：下单、连 ComfyUI 的 /ws、收产物、
 * 判失联，全在后端 `server/runwatch.py` 那条线程里。这里只把
 * `GET /api/run/jobs` 读回来显示。于是关页面、刷新、换标签都不影响这一跑
 * —— 以前浏览器一关，「executed → /history → 回收产物」这条唯一的路就断了，
 * ComfyUI 明明出了片，剧本台却永远停在最后一眼。
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { kvGet, kvSet } from '@/db'
import { now, uid } from '@/core/id'
import { uniqueName, dedupeBatch } from '@/core/naming'
import { deepClone } from '@/core/plain'
import {
  runClearFinished,
  runForgetJob,
  runJobAction,
  runListJobs,
  runSubmitJob,
  runWatchStatus,
  type RunSubmitBody
} from '@/core/backend'
import {
  comfyClearCache,
  comfyImportPack,
  comfyPing,
  comfyHasNodeType,
  comfyPromptApi,
  comfyPromptTimeline,
  comfyQueueCounts,
  type ComfyStats
} from '@/core/comfy'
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
  applyRunConfigToApi,
  defaultRunConfig,
  DEFAULT_COMFY_URL,
  directorNodeId,
  resolveWorkflowNameWithBound,
  runConfigFromApi,
  secondStageOf,
  validateRunConfig,
  type RunConfig
} from '@/domain/run'
import {
  applySecondSample,
  applySigmasText,
  applyUpscaleToApi,
  secondSampleFor
} from '@/domain/secondPass'
import {
  applyTemplateToApi,
  disableDirectorLivePreview,
  upgradeUint8CreateVideo,
  UINT8_CREATE_VIDEO
} from '@/domain/workflow'
import {
  applyRunSelection,
  patchPromptInputs,
  patchPromptTimeline,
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

export interface SubmitInput {
  episodeId: string
  episodeName: string
  templateName: string
  /** 模板里的 API 基线 */
  api: ApiWorkflow
  values: Record<string, string | number | boolean>
  /** 剧本台自己生成的 timeline（pack 导入失败或关闭时用它） */
  timeline: Record<string, unknown>
  packBlob?: Blob | null
  packFilename?: string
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

  /** ComfyUI 探活结果，配置页顶部那盏灯 */
  const online = ref<boolean | null>(null)
  const onlineDetail = ref('')
  /** 每次探活顺手带回来的显卡明细，按地址存（配置页要列显卡名和显存） */
  const statsByBase = ref<Record<string, ComfyStats | null>>({})
  const stats = computed<ComfyStats | null>(() => statsByBase.value[probeBase.value] ?? null)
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
  /** ComfyUI 能看见几张卡；连不上时为 null（此时不校验选卡范围，别误报） */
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
  /** 读后端任务表本身的失败（后端没起 / 旧版没有 /api/run）—— 和 ComfyUI 探活是两件事 */
  const watchError = ref('')

  /** 轮询句柄；只在有活跃任务时读得勤 */
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let polling = false
  /** 上一次读到的「任务 id → 状态」，用来认出"这条刚刚结束"，好去刷缓存绑定 */
  let lastSeenStatus = new Map<string, string>()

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
        : [makeServer(DEFAULT_COMFY_URL, { name: '本机 ComfyUI' })]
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
   * 探一台：在线状态 + 显卡 + ComfyUI 自己的队列长度。
   *
   * 三个请求各自的失败互不牵连 —— 队列读不出来不该让「在线」变成「离线」，
   * 那两件事完全不同（一个说明机器活着但接口老，一个是根本连不上）。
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
      const [ping, queue] = await Promise.all([
        comfyPing(key),
        comfyQueueCounts(key).catch(() => null)
      ])
      const devs = (ping.stats as ComfyStats | null)?.devices
      const gpuNames = Array.isArray(devs) ? devs.map((d) => d.name) : []
      const vramTotal = Array.isArray(devs) ? devs.reduce((s, d) => s + (d.vram_total || 0), 0) : 0
      const vramFree = Array.isArray(devs) ? devs.reduce((s, d) => s + (d.vram_free || 0), 0) : 0
      const cards = Array.isArray(devs) && devs.length ? devs.length : null
      const snapshot: ServerLive = {
        ok: ping.ok,
        at: Date.now(),
        detail: ping.detail || (queue ? '' : '队列读不到（节点可能不是标准 ComfyUI）'),
        cards,
        gpuNames,
        vramFree,
        vramTotal,
        queueRunning: queue?.running ?? 0,
        queuePending: queue?.pending ?? 0
      }
      live.value = { ...live.value, [key]: snapshot }
      cardsByBase.value = { ...cardsByBase.value, [key]: cards }
      statsByBase.value = { ...statsByBase.value, [key]: ping.stats ?? null }
      return snapshot
    })()
    probeInflight.set(key, task)
    return task.finally(() => {
      probeInflight.delete(key)
    })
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
      // 观测到"活着 → 结束"的迁移才刷绑定：每次轮询都刷一遍等于白跑一次 /history
      for (const j of list) {
        const prev = lastSeenStatus.get(j.id)
        if (prev && isActiveStatus(prev) && !isActiveStatus(j.status)) void bindAfterDone(j)
      }
      lastSeenStatus = new Map(list.map((j) => [j.id, j.status]))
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

  /**
   * 任务跑完后，把绑定刷成这一次的时间线。
   *
   * 提交时已经绑过一次（那一刻只知道"要写进哪个目录"），但那次可能被中断；
   * 真正落盘的缓存属于**成功完成**的这一份时间线，段位也以它为准。
   */
  async function bindAfterDone(job: RunJob) {
    if (!job.episodeId || !job.directorNodeId) return
    try {
      const cacheBind = useCacheBindStore()
      await cacheBind.load()
      // 用户手动改绑到别的目录：那是明确意图，别抢
      const prev = cacheBind.forEpisode(job.episodeId)
      if (prev?.source === 'manual' && prev.workflowName !== job.workflowName) return
      const tl = await comfyPromptTimeline(job.baseUrl, job.promptId, job.directorNodeId)
      if (!tl) return
      cacheBind.autoBind(job.episodeId, {
        baseUrl: job.baseUrl,
        workflowName: job.workflowName ?? '',
        nodeId: job.directorNodeId,
        promptId: job.promptId,
        segmentTotal: timelineSegmentCount(tl),
        timeline: tl
      })
    } catch {
      // 刷绑定失败不影响任务本身：下一次提交/打开交付页还会再对齐一次
    }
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

    const hasDirector = !!directorNodeId(input.api)
    const hasUpscale = Object.values(input.api).some(
      (n) => n?.class_type === 'MiniMaxH3LatentUpscaleModelOpt'
    )
    const problems = validateRunConfig(cfgEff, {
      hasApi: true,
      hasDirector,
      hasUpscaleNode: hasUpscale,
      episodeName: input.episodeName,
      // 按**要打的那台**的卡数校验：几台机器可见卡数常常不同，拿别人的卡数
      // 校验出来的结论（放过或拦住）都是错的
      visibleCards: cardsFor(cfgEff.baseUrl) ?? undefined
    })
    if (problems.length) throw new Error(problems.join(' '))

    // 1) 模板（节点参数）→ 2) 运行配置（导演旋钮）。顺序不可颠倒
    const withTemplate = applyTemplateToApi(input.api, input.values)

    // 2.5) 时间线：优先用 ComfyUI 解出来的那份（参考图路径是它落盘的）
    let timeline = input.timeline
    if (cfgEff.usePackImport && input.packBlob) {
      const imported = await comfyImportPack(cfgEff.baseUrl, input.packBlob, input.packFilename || 'pack.zip')
      if (imported.timeline && typeof imported.timeline === 'object') {
        timeline = imported.timeline as Record<string, unknown>
      } else if (imported.missing?.length) {
        throw new Error(`pack 导入后缺素材：${imported.missing.join('、')}`)
      }
    }

    /**
     * 2.6) 「选择运行」：把勾选的段写进时间线。
     *
     * 必须在 pack 导入**之后**：import_pack 会用它自己解出来的 timeline 覆盖
     * 我们这份（并且把 runSelectEnabled 重置成 false），在导入前打标记等于白写。
     * 也必须在 `frames` 之前/之后都不影响总量 —— 这里刻意放在算帧数之前，
     * 但改的是选择开关而不是 segments，所以总帧数不变。
     */
    timeline = applyRunSelection(timeline, input.onlySegments ?? [])
    const onlySegments = Array.isArray(timeline.runSelection)
      ? (timeline.runSelection as number[])
      : []
    const segmentTotal = timelineSegmentCount(timeline)

    /**
     * 2.65) 「二采直出」：时间线里的 `secondSample` 是**一次性触发块** ——
     * 节点看到它就跳过一采，直接对已有缓存 latent 放大 + 重采样。
     *
     * 三档里只有 `direct` 需要它；另两档必须**显式清掉**：导入的包、绑定的
     * 时间线都可能带着上一次留下的这一块，不清就等于每次都偷偷跳过一采。
     */
    const stage = secondStageOf(cfgEff)
    timeline = applySecondSample(
      timeline,
      secondSampleFor(stage, onlySegments, segmentTotal)
    )

    /**
     * 2.66) 剧集身份：节点按它给段缓存槽位表分文件。
     *
     * 只有 timeline_data 会到节点手里（运行时没有别的上下文），所以必须在这里
     * 写进去；不写就等于让这一集去读"全剧共用"的那张槽位表 —— 那正是
     * 「A 集读到 B 集一采二采」的成因。
     */
    timeline = withEpisodeId(timeline, input.episodeId)

    const frames = Number((timeline as Record<string, unknown>)?.totalFrames ?? 0) || 0
    const runRes = applyRunConfigToApi(withTemplate.api, cfgEff, {
      episodeName: input.episodeName,
      timelineFrames: frames,
      seedOverride: cfgEff.randomSeed ? randomSeed() : undefined
    })

    const nodeId = directorNodeId(runRes.api)
    if (nodeId) {
      const inputs = runRes.api[nodeId].inputs ?? (runRes.api[nodeId].inputs = {})
      inputs.timeline_data = JSON.stringify(timeline)
    }

    /**
     * 2.65) 关掉采样实时预览。
     *
     * 那一路每步都要 TAE 解一张 x0 小图推给界面，而剧本台从来不看它 —— 从
     * 这里提交的每一跑都在为一块没人看的画面付采样时间。写死成 false，只影响
     * 这次提交（模板和 ComfyUI 里的界面状态都不动）。
     */
    const previewOff = disableDirectorLivePreview(runRes.api) > 0

    /**
     * 2.7) 建视频节点：原生 `CreateVideo` 拿到导演节点的 uint8 帧会整数溢出，
     * 整片变成**负片**（段片段正常、合成完全对不上）。换成 H3 包自带的 U8 版
     * 才能逐位一致；探测不到这个节点就保持原样，不让提交直接失败。
     */
    let submitApi: ApiWorkflow = runRes.api
    let uint8Note = ''
    if (await comfyHasNodeType(cfgEff.baseUrl, UINT8_CREATE_VIDEO)) {
      const up = upgradeUint8CreateVideo(submitApi)
      submitApi = up.api
      if (up.upgraded) {
        uint8Note = `建视频用 ${UINT8_CREATE_VIDEO}（原生 CreateVideo 会把 uint8 帧写成负片）`
      }
    }

    // 3) 清缓存（换 TE kernel / 量化之后必须清，否则旧条件继续命中）
    if (cfgEff.clearCacheOnSubmit) {
      try {
        await comfyClearCache(cfgEff.baseUrl, {
          workflow_name: dirName,
          clear_all: false
        })
      } catch (err) {
        // 清缓存失败不该挡住出片：最坏是缓存没清，命中旧条目
        console.warn('清缓存失败', err)
      }
    }

    /**
     * 4) 下单：交给后端。
     *
     * 不是"顺手绕一下"，是**必须**绕：ComfyUI 只把进度推给下单时的 client_id。
     * 浏览器下单就只有浏览器听得见，页面一关这条任务再没人收（产物也永远取不回来）。
     * 后端下单、后端听，任务表落在 run-jobs.json 里，关掉标签这一跑照样走完。
     */
    const skipped = [...withTemplate.skipped, ...runRes.skipped]
    const noteLines = [
      `已提交 · 模板「${input.templateName}」· 配置「${cfg.name}」`,
      `参数命中 ${withTemplate.applied + runRes.applied} 项，缓存目录 ${runRes.workflowName}`,
      uint8Note,
      previewOff ? '已关闭采样实时预览（它只给 ComfyUI 界面看，剧本台不消费）' : '',
      onlySegments.length
        ? `只跑选中的 ${onlySegments.length}/${segmentTotal} 段（其余段的缓存不动）`
        : '',
      skipped.length ? `${skipped.length} 个参数没找到落点：${skipped.slice(0, 6).join('、')}` : ''
    ].filter(Boolean)

    const job = await runSubmitJob({
      baseUrl: cfgEff.baseUrl,
      prompt: submitApi,
      episodeId: input.episodeId,
      episodeName: input.episodeName,
      templateName: input.templateName,
      configName: cfgEff.name,
      workflowName: runRes.workflowName,
      directorNodeId: nodeId ?? '',
      onlySegments,
      segmentTotal,
      applied: withTemplate.applied + runRes.applied,
      skipped,
      logs: noteLines
    })
    /**
     * 4.5) **生成即绑定**。
     *
     * 提交成功这一刻，"这一集的产物落在哪"已经确定了：地址、目录、节点、那份
     * 时间线全在手上。顺手记下来，从此预览/导出都不需要用户再选一次目录；
     * 用户给剧集改名也不影响（目录名钉在这条记录里）。
     */
    if (input.episodeId && nodeId) {
      cacheBind.autoBind(input.episodeId, {
        baseUrl: cfgEff.baseUrl,
        workflowName: runRes.workflowName,
        nodeId,
        promptId: job.promptId,
        segmentTotal,
        timeline
      })
    }
    // 先本地插一条让界面立刻有反应；下一次轮询会被后端同 id 的那条顶掉
    jobs.value = [job, ...jobs.value.filter((j) => j.id !== job.id)]
    lastSeenStatus.set(job.id, job.status)
    startWatch()
    return job
  }

  /**
   * 沿用某次提交的**配方**重跑，可按段。
   *
   * 为什么要有这条路（而不是永远走 submit）：产物页看到的是缓存，缓存可能比
   * 本地段活得更久 —— 段被清空/重排之后，本地已经编不出当时那份导演包了。
   * 这时候唯一可靠的输入是 history 里那份 prompt 原文（模型/步数/种子/参考图
   * 路径/时间线全在里面），拿它改「选择运行」再提交，才是真的"就重跑这段"。
   *
   * 不做配置校验，也不套模板：这份 prompt 已经是当时提交的成品，再套一遍
   * 等于拿今天的配置去改历史的参数，跑出来的东西和缓存对不上。
   */
  async function resubmit(
    source: RunJob,
    opts: {
      onlySegments?: number[]
      secondOnly?: boolean
      /**
       * 这一次要改的导演节点输入（seed / steps / cfg / pipeline_cards…）。
       *
       * 交付页想在"沿用配方"时也能调参数 —— 但绝不能拿今天的整份配置去覆盖
       * 历史的 prompt（模型、参考图、时间线都会跟着变）。所以只允许点名改几个键，
       * 其余一律照旧。
       */
      inputs?: Record<string, unknown>
      /**
       * 二采那一套（阶段 + 放大分辨率 + 两个 sigmas）。
       *
       * 这几样**不在导演节点上**：分辨率在放大节点、sigmas 在 ManualSigmas，
       * 所以走不了 `inputs`（那个只会写导演节点的、且只写本来就有的键）。
       * 传整份配置进来，由本函数按图去改对应节点。
       */
      secondPass?: RunConfig
    } = {}
  ): Promise<RunJob> {
    const api = await comfyPromptApi(source.baseUrl, source.promptId)
    if (!api) {
      throw new Error(
        'ComfyUI 的 history 里已经没有这次提交的原始请求了（重启或被清理过），没法沿用它的配方。' +
          '请到「运行」用当前段重新提交一次。'
      )
    }
    const nodeId =
      source.directorNodeId || directorNodeId(api as unknown as ApiWorkflow) || ''
    if (!nodeId) throw new Error('这份提交里没有导演节点，不能按段重跑')
    let patched = patchPromptTimeline(api, nodeId, opts.onlySegments ?? [])
    // 「二采只出」是节点上的一个开关，不是时间线字段：沿用配方时也得能改它
    if (opts.secondOnly !== undefined) {
      patched = patchPromptInputs(patched, nodeId, { second_only: opts.secondOnly })
    }
    // 参数只写"这份 prompt 里本来就有"的键：旧版本节点可能没有某个输入，
    // 凭空加一个等于给节点塞未知字段，行为未定义。
    let appliedParams: Record<string, unknown> = {}
    if (opts.inputs) {
      const exist = (patched[nodeId] as { inputs?: Record<string, unknown> }).inputs ?? {}
      const safe: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(opts.inputs)) {
        if (k in exist && v !== undefined) safe[k] = v
      }
      if (Object.keys(safe).length) {
        patched = patchPromptInputs(patched, nodeId, safe)
        appliedParams = safe
      }
    }
    const inputs = (patched[nodeId] as { inputs?: Record<string, unknown> }).inputs ?? {}
    // 老 prompt 的时间线里没有剧集 id —— 补上，否则沿用配方重跑会把产物写进
    // 「全剧共用」那张槽位表，下一集探测时又会读到这一集的段。
    const tl = withEpisodeId(
      JSON.parse(String(inputs.timeline_data ?? '{}')) as Record<string, unknown>,
      source.episodeId
    )
    if (source.episodeId) {
      patched = patchPromptInputs(patched, nodeId, { timeline_data: JSON.stringify(tl) })
    }
    const onlySegments = Array.isArray(tl.runSelection) ? (tl.runSelection as number[]) : []
    const segmentTotal = timelineSegmentCount(tl)

    /**
     * 二采：沿用配方时同样要能选三档、改分辨率、改 sigmas。
     *
     * 顺序有讲究 —— 先把 `second_only`（导演节点）写掉，再改放大节点与
     * ManualSigmas，最后把 `secondSample` 打进时间线（它会被写回 timeline_data）。
     */
    if (opts.secondPass) {
      const sp = opts.secondPass
      const stage = secondStageOf(sp)
      const graph = patched as unknown as Record<
        string,
        { class_type?: string; inputs?: Record<string, unknown> }
      >
      if (opts.secondOnly === undefined) {
        patched = patchPromptInputs(patched, nodeId, { second_only: stage === 'pair' })
      }
      if (stage !== 'off') {
        applyUpscaleToApi(
          graph,
          {
            mode: sp.secondUpscaleMode,
            megapixels: sp.secondMegapixels,
            p: sp.secondPTier,
            scale: sp.secondScale,
            width: sp.secondWidth,
            height: sp.secondHeight,
            align: sp.secondAlign
          },
          nodeId
        )
      }
      applySigmasText(graph, nodeId, 'sigmas', sp.sigmas)
      applySigmasText(graph, nodeId, 'second_sigmas', sp.secondSigmas)
      const nextTl = applySecondSample(tl, secondSampleFor(stage, onlySegments, segmentTotal))
      patched = patchPromptInputs(patched, nodeId, { timeline_data: JSON.stringify(nextTl) })
    }

    /**
     * 沿用配方也要写回**这一集自己的目录**。
     *
     * 源 prompt 里的 workflow_name 是那次提交的目录，本来通常就等于绑定目录；
     * 但用户手动改绑过的话就不一样了 —— 这时候还按源 prompt 写，等于把缓存
     * 灌进另一个目录，回来又说"这些段没成片"。
     */
    const cacheBind = useCacheBindStore()
    await cacheBind.load()
    const bound = source.episodeId ? cacheBind.forEpisode(source.episodeId) : null
    const dirName = bound?.workflowName
      ? bound.workflowName
      : String(inputs.workflow_name ?? '')
    if (bound?.workflowName && inputs.workflow_name !== bound.workflowName) {
      patched = patchPromptInputs(patched, nodeId, { workflow_name: bound.workflowName })
    }

    // 同一处负片修复：老 prompt 里写的是原生 `CreateVideo`，沿用配方重跑
    // 会再产出一条负片。这里按节点是否存在再换一次（幂等）。
    if (await comfyHasNodeType(source.baseUrl, UINT8_CREATE_VIDEO)) {
      patched = upgradeUint8CreateVideo(patched as unknown as ApiWorkflow)
        .api as unknown as Record<string, unknown>
    }

    // 沿用配方 = 把上次那份 prompt 整份再提交一次，里面还带着
    // ``liveTaePreview: true``。跟新起一跑同一条规矩：剧本台不看预览，关掉。
    const previewOff = disableDirectorLivePreview(patched as unknown as ApiWorkflow) > 0

    const job = await runSubmitJob({
      baseUrl: source.baseUrl,
      prompt: patched,
      episodeId: source.episodeId,
      episodeName: source.episodeName,
      templateName: source.templateName,
      configName: source.configName,
      workflowName: dirName,
      directorNodeId: nodeId,
      onlySegments,
      segmentTotal,
      logs: [
        `沿用 ${source.promptId.slice(0, 8)} 的配方重跑`,
        onlySegments.length
          ? `只跑选中的 ${onlySegments.length}/${segmentTotal} 段（其余段的缓存不动）`
          : `全部 ${segmentTotal} 段`,
        previewOff ? '已关闭采样实时预览' : '',
        Object.keys(appliedParams).length
          ? `本次改参数：${Object.entries(appliedParams)
              .map(([k, v]) => `${k}=${String(v)}`)
              .join(' · ')}`
          : ''
      ].filter(Boolean)
    })
    // 重跑同样是一次生成：目录/时间线可能比上次更准（例如段被改过），跟着更新
    if (source.episodeId) {
      cacheBind.autoBind(source.episodeId, {
        baseUrl: source.baseUrl,
        workflowName: dirName,
        nodeId,
        promptId: job.promptId,
        segmentTotal,
        timeline: tl
      })
    }
    jobs.value = [job, ...jobs.value.filter((j) => j.id !== job.id)]
    lastSeenStatus.set(job.id, job.status)
    startWatch()
    return job
  }

  /**
   * 只读：取某次提交里导演节点的 inputs。
   *
   * 产物页要拿它把「二采只出」开关初始化成**那次提交真实的值** —— 沿用配方
   * 却把开关盖成今天配置里的值，等于悄悄改了这次重跑的口径。
   */
  async function sourceInputs(source: RunJob): Promise<Record<string, unknown>> {
    const api = await comfyPromptApi(source.baseUrl, source.promptId)
    if (!api) return {}
    const nodeId =
      source.directorNodeId || directorNodeId(api as unknown as ApiWorkflow) || ''
    const inputs = (api[nodeId] as { inputs?: Record<string, unknown> } | undefined)?.inputs
    return inputs ?? {}
  }

  async function interrupt(jobId: string) {
    const job = await runJobAction(jobId, 'interrupt')
    jobs.value = jobs.value.map((j) => (j.id === job.id ? job : j))
  }

  async function refresh(jobId: string) {
    // 让后端去拉 history：它连着的正是那条任务，产物也是它收的
    const job = await runJobAction(jobId, 'refresh')
    jobs.value = jobs.value.map((j) => (j.id === job.id ? job : j))
    void pollJobs()
  }

  function clearFinished() {
    jobs.value = jobs.value.filter((j) => isActiveStatus(j.status))
    void runClearFinished()
  }

  /** 从列表里去掉一条（不碰 ComfyUI，队列里该跑还跑） */
  async function forget(jobId: string) {
    jobs.value = jobs.value.filter((j) => j.id !== jobId)
    lastSeenStatus.delete(jobId)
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
    // 服务清单（一台 ComfyUI = 一条队列）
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
    sourceInputs,
    interrupt,
    refresh,
    forget,
    clearFinished,
    pollJobs
  }
})
