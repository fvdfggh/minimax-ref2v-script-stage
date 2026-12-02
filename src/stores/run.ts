/**
 * 运行 store：服务清单的持久化 + 把这一跑交给后端 + 读后端任务表。
 *
 * 和控制台 store 的关系：参数归全局模板（`workflow` store），这里管"这一跑
 * 怎么发"、打到哪台机器。提交时调用方把模板叠加出来的完整 `RunConfig` 传进来。
 * 早先那一级独立的「运行配置」清单已经删了 —— 参数只存在模板里。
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
import { now } from '@/core/id'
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
  type ComfyServer,
  type ServerLive,
  type ServerLiveCard,
  type ServerQueueRow
} from '@/domain/comfyServer'
import {
  DEFAULT_H3_URL,
  migrateLegacyComfyBase,
  resolveWorkflowNameWithBound,
  secondStageOf,
  validateRunConfig,
  type RunConfig
} from '@/domain/run'
import { applyRunSelection, withEpisodeId } from '@/domain/segmentOps'
import { missingServiceAssets } from '@/domain/modelConfig'
import { type RunJob, type RunWatchStatus } from '@/domain/runJob'
import { isActiveStatus } from '@/domain/runStatus'
import { useCacheBindStore } from '@/stores/cacheBind'
import { useServiceModelsStore } from '@/stores/serviceModels'

export type { JobStatus, LogLine, RunJob, RunOutput, RunProgress } from '@/domain/runJob'

/**
 * 旧版「运行配置」清单 —— 只读，用来把老工作区出现过的机器收进服务清单。
 * 这一级已经删了：参数存在全局模板里，这里不再写回。
 */
const KV_LEGACY_CONFIGS = 'runConfigs'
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

  /** 服务清单：地址的权威。参数指向这里选中的某一台 */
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

  const running = computed(() => jobs.value.filter((j) => isActiveStatus(j.status)))
  const hasActive = computed(() => running.value.length > 0)

  /* ------------------------------ 载入 ------------------------------ */

  /**
   * 正在进行的 load()。
   *
   * 为什么要它：全局浮窗、运行页、剧本台首页现在都可能同时触发 load()，
   * 而 `loaded` 要等整个读盘结束才置 true —— 三个调用会同时穿过那道检查，
   * 各自读一遍 kv，还会各自把一份空服务清单写出去。让后到的调用直接等同一个
   * Promise 就够了。
   */
  let loading: Promise<void> | null = null

  async function load() {
    if (loaded.value) return
    if (loading) return loading
    loading = (async () => {
      /*
       * 服务清单：老数据里「一台机器」就长成「一套运行配置」，所以第一次读的时候
       * 把旧配置里出现过的地址都收进来，一台都不会漏。运行配置这一级已经删了，
       * 这里只读旧键做迁移，不再写回。
       */
      const legacy = await kvGet<RunConfig[]>(KV_LEGACY_CONFIGS, [])
      const stored = normalizeServers(await kvGet<unknown>(KV_SERVERS, []))
      const migrated = serversFromConfigs(
        stored,
        legacy.map((c) => ({ name: c.name, baseUrl: migrateLegacyComfyBase(c.baseUrl) }))
      )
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
      if (changed) await flush()
      loaded.value = true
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
      const localRows = gpu?.gpus ?? []
      /*
       * 选卡的卡数只能来自**目标机**：本机 nvidia-smi 说的是剧本台后端那台，
       * 多机部署时未必就是 h3svc 那台。后端会把目标服务的副本明细透传过来
       * （每个副本的物理卡号 + 卡名）；旧后端没有明细时退回裸设备串。
       */
      const h3 = gpu?.h3
      const targetRows: ServerLiveCard[] = h3?.online
        ? (h3.devices.length ? h3.devices : []).map((d, i) => ({
            index: d.index,
            replica: d.replica ?? i,
            device: d.device || `cuda:${d.index}`,
            name: d.name || d.device || `cuda:${d.index}`,
            vramTotal: d.vramTotal || 0,
            vramFree: typeof d.vramFree === 'number' ? d.vramFree : null,
            loaded: !!d.loaded
          }))
        : []
      const healthRows: ServerLiveCard[] = (health?.gpus ?? []).map((g, i) => ({
        index: typeof g.index === 'number' ? g.index : i,
        replica: g.replica ?? i,
        device: String(g.device || `cuda:${i}`),
        name: String(g.name || g.device || `cuda:${i}`),
        vramTotal: Number(g.vramTotal || 0),
        vramFree: typeof g.vramFree === 'number' ? g.vramFree : null,
        loaded: !!g.loaded
      }))
      const devices = targetRows.length ? targetRows : healthRows
      const physical = h3?.physical?.length
        ? h3.physical
        : (health?.cuda_devices ?? []).map((d, i) => ({
            index: typeof d.index === 'number' ? d.index : i,
            name: String(d.name || `cuda:${i}`),
            vramTotal: Number(d.vramTotal || 0),
            vramFree: typeof d.vramFree === 'number' ? d.vramFree : null
          }))
      const visible = h3?.online ? h3.visible : devices.length
      // 目标服务没报副本时不要拿本机物理卡数当勾选上限：那会放过目标机上不存在的号
      const cards = h3?.online && visible > 0 ? visible : devices.length ? devices.length : null
      const gpuNames = devices.length
        ? devices.map((d) => d.name)
        : localRows.length
          ? localRows.map((g) => g.name)
          : []
      const ok = !!health?.ok
      const detail = ok
        ? ''
        : healthRes.status === 'rejected'
          ? reasonOf(healthRes.reason)
          : (gpu?.reason || 'h3svc 没响应')
      /*
       * 显存读数按**目标服务**：本机 nvidia-smi 读的是剧本台后端那台，多机
       * 部署时并不是出片那台，拿它显示会张冠李戴。按物理卡算总和；目标机每张
       * 卡都报了空闲才算得出占用 —— 少一张就报「未知」，不拿本机数字顶上去。
       */
      const vramBasis = physical.length ? physical : devices
      const freeKnown =
        vramBasis.length > 0 && vramBasis.every((c) => typeof c.vramFree === 'number')
      const vramTotal = freeKnown
        ? vramBasis.reduce((s, c) => s + (c.vramTotal || 0), 0)
        : 0
      const vramFree = freeKnown
        ? vramBasis.reduce((s, c) => s + Math.max(0, c.vramFree || 0), 0)
        : 0
      const snapshot: ServerLive = {
        ok,
        at: Date.now(),
        detail,
        cards,
        gpuNames,
        devices,
        physical,
        cardsSource: devices.length ? 'h3svc' : localRows.length ? 'local' : 'none',
        vramTotal,
        vramFree,
        queueRunning: (health?.replicas ?? []).filter((r) => !!r?.current).length,
        queuePending: Number(health?.queue?.waiting ?? 0)
      }
      live.value = { ...live.value, [key]: snapshot }
      cardsByBase.value = { ...cardsByBase.value, [key]: cards }
      // 显卡明细也按目标机报的物理卡来（设置抽屉显示的就是这一台插了什么），
      // 不再拿本机 nvidia-smi 充数；目标没报就是空，界面如实留白。
      statsByBase.value = {
        ...statsByBase.value,
        [key]: physical.length
          ? {
              devices: physical.map((c) => ({
                name: c.name,
                vram_total: c.vramTotal || 0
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
  async function probe(base = targetBase.value) {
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
      /*
       * 任务表里也留着 ComfyUI 年代的地址。这些任务不会再去探（都收工了），
       * 但交付页拿"最近一次任务"的地址去找产物 —— 还是那个 8188 的话，
       * 明明在 h3svc 上的片也会被说成"没探到"。只换成迁移后的这一个地址。
       */
      jobs.value = list.map((j) => {
        const baseUrl = migrateLegacyComfyBase(j.baseUrl)
        return baseUrl === j.baseUrl ? j : { ...j, baseUrl }
      })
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
    const picked = input.config
    if (!picked) throw new Error('没有运行参数')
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
        `h3svc 只按 24 fps 出片；当前帧率是 ${cfgEff.frameRate}。请把模板参数里的帧率改成 24 再提交。`
      )
    }

    /**
     * 提交前核对权重：这套配置点名的 checkpoint / LoRA / Star7 加速，在**要打
     * 的那台**上到底有没有。
     *
     * 以前不查，素材传完、对面当场校验 LoRA 才 400；现在先在本地拦下，把缺什么
     * 连同服务上可选的写清楚。清单拿不到（服务没起 / 老版没 capabilities）就
     * 放行 —— 那种情况本来也提交不出去，不该再叠一层误拦。
     */
    const serviceModels = useServiceModelsStore()
    await serviceModels.ensure(cfgEff.baseUrl)
    if (serviceModels.dataOf(cfgEff.baseUrl)) {
      const missing = missingServiceAssets(
        cfgEff,
        {
          modelFiles: serviceModels.modelFilesOf(cfgEff.baseUrl),
          loras: serviceModels.lorasOf(cfgEff.baseUrl),
          backends: serviceModels.backendsOf(cfgEff.baseUrl),
          teBackends: serviceModels.teBackendsOf(cfgEff.baseUrl)
        },
        secondStageOf(cfgEff) !== 'off'
      )
      if (missing.length) {
        throw new Error(
          `这套配置点名的权重在目标服务（${cfgEff.baseUrl}）上没有：${missing.join('；')}`
        )
      }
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
    const segmentTotal = Array.isArray(timeline.segments) ? timeline.segments.length : 0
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
