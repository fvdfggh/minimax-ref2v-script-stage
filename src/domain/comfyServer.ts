/**
 * 一台 ComfyUI 就是一条队列。
 *
 * 以前「机器」和「参数」是压在同一个 RunConfig 里的（配置上那个 `baseUrl`），
 * 于是换机器 = 复制一整套参数，几台机器就成了几套互相漂移的配置；而界面上
 * 也只能看见「当前这一台」，另一台在跑什么、排了几条，全都没有地方显示。
 *
 * 这里把「机器」单独立出来。服务清单只回答三件事：**有哪些地址、每台叫什么、
 * 哪些还启用**。参数仍归运行配置，只是多一个 `serverId` 指向其中一台 ——
 * 运行时想换台就不必动参数，改的只是这一跑的落点。
 *
 * 这个文件全是纯函数：不碰 kv、不碰网络，好测也好在组件外面用。
 */

import { now, uid } from '@/core/id'
import type { RunJob } from '@/domain/runJob'
import { isActiveStatus } from '@/domain/runStatus'
import { migrateLegacyComfyBase } from '@/domain/run'

/** 地址归一：只去空白和尾部斜杠，和 cacheBind 的口径一致 */
export function normalizeServerUrl(url: string): string {
  return String(url || '').trim().replace(/\/+$/, '')
}

/** `http://10.0.0.3:8188/` → `10.0.0.3:8188`：列表里够认人，又不占一行宽度 */
export function shortHost(url: string): string {
  const u = normalizeServerUrl(url)
  if (!u) return ''
  return u.replace(/^https?:\/\//i, '')
}

export interface ComfyServer {
  id: string
  name: string
  baseUrl: string
  /** 停用只是从「可选出片」里拿掉，历史任务照常显示 */
  enabled: boolean
  note: string
  createdAt: number
  updatedAt: number
}

export interface ServerLiveCard {
  /** 物理卡号（目标机的 nvidia-smi 编号） */
  index: number
  /** 副本号；勾选写进 pipeline_cards 的是它 */
  replica: number
  device: string
  name: string
  vramTotal: number
  /** 此刻空闲显存（字节）；目标服务不报时为 null */
  vramFree?: number | null
  loaded: boolean
}

export interface ServerLive {
  ok: boolean
  /** 这一份是多少时刻探到的（0 = 从没探过） */
  at: number
  detail: string
  /** 这台暴露了几张卡（= 副本数，勾选的上限）；null = 不知道，别拿它校验 */
  cards: number | null
  gpuNames: string[]
  /** 目标服务暴露的副本明细（勾选项就从这里来） */
  devices: ServerLiveCard[]
  /** 目标机全部可见物理卡；目标服务没报时为空，前端退回本机 nvidia-smi */
  physical: Array<{ index: number; name: string; vramTotal: number; vramFree?: number | null }>
  /** cards / devices 是从哪读来的：目标 h3svc 还是本机 nvidia-smi */
  cardsSource: 'h3svc' | 'local' | 'none'
  vramFree: number
  vramTotal: number
  /** h3svc 自己的队列条数：含剧本台之外提交的任务 */
  queueRunning: number
  queuePending: number
}

export function emptyLive(): ServerLive {
  return {
    ok: false,
    at: 0,
    detail: '',
    cards: null,
    gpuNames: [],
    devices: [],
    physical: [],
    cardsSource: 'none',
    vramFree: 0,
    vramTotal: 0,
    queueRunning: 0,
    queuePending: 0
  }
}

/** 显存占用比（0..1）；读不到返回 null —— 别把「不知道」画成 0% */
export function vramUsage(live: ServerLive | undefined): number | null {
  if (!live || !live.vramTotal) return null
  const used = Math.max(0, live.vramTotal - live.vramFree)
  return Math.min(1, used / live.vramTotal)
}

/** 同一台的两份记录（比如老配置里出现的地址和手填的服务）只留一份 */
function sameServer(a: ComfyServer, b: ComfyServer): boolean {
  if (a.id && b.id && a.id === b.id) return true
  return !!normalizeServerUrl(a.baseUrl) && normalizeServerUrl(a.baseUrl) === normalizeServerUrl(b.baseUrl)
}

/**
 * 把磁盘上读到的东西收成一份干净的清单。
 *
 * 容错优先：字段缺、类型错、地址为空、地址重复，都当成「手误」处理掉，
 * 而不是让整份清单读不出来 —— 服务清单读丢了，这一页就一台机器都没有了。
 */
export function normalizeServers(raw: unknown): ComfyServer[] {
  const list = Array.isArray(raw) ? raw : []
  const out: ComfyServer[] = []
  const t = now()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const baseUrl = normalizeServerUrl(migrateLegacyComfyBase(String(r.baseUrl ?? '')))
    if (!baseUrl) continue
    const server: ComfyServer = {
      id: String(r.id ?? '') || uid('srv'),
      name: String(r.name ?? '').trim() || shortHost(baseUrl),
      baseUrl,
      enabled: r.enabled !== false,
      note: String(r.note ?? ''),
      createdAt: Number(r.createdAt) || t,
      updatedAt: Number(r.updatedAt) || t
    }
    if (out.some((s) => sameServer(s, server))) continue
    out.push(server)
  }
  return out
}

/** 名字撞了就加序号；服务名是给人看的，重名比自动后缀更烦人 */
export function uniqueServerName(name: string, taken: readonly string[]): string {
  const base = name.trim() || '未命名服务'
  if (!taken.includes(base)) return base
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${base} (${i})`
    if (!taken.includes(candidate)) return candidate
  }
  return `${base} (${Date.now()})`
}

export function makeServer(
  baseUrl: string,
  opts: { name?: string; note?: string; enabled?: boolean; taken?: readonly string[] } = {}
): ComfyServer {
  const url = normalizeServerUrl(baseUrl)
  const t = now()
  return {
    id: uid('srv'),
    name: uniqueServerName(opts.name?.trim() || shortHost(url), opts.taken ?? []),
    baseUrl: url,
    enabled: opts.enabled !== false,
    note: opts.note ?? '',
    createdAt: t,
    updatedAt: t
  }
}

export function serverById(servers: readonly ComfyServer[], id: string | null | undefined): ComfyServer | null {
  if (!id) return null
  return servers.find((s) => s.id === id) ?? null
}

export function serverByUrl(servers: readonly ComfyServer[], url: string): ComfyServer | null {
  const u = normalizeServerUrl(url)
  if (!u) return null
  return servers.find((s) => normalizeServerUrl(s.baseUrl) === u) ?? null
}

/**
 * 存量迁移：运行配置里出现过的地址，都该在清单里有一台。
 *
 * 老数据里「一台机器」就是「一套配置」，所以这里用配置名当服务名最贴近用户
 * 心里的叫法（他多半就是照着机器起的名）。已经覆盖的地址不再动。
 */
export function serversFromConfigs(
  servers: readonly ComfyServer[],
  configs: readonly { name?: string; baseUrl?: string }[]
): { servers: ComfyServer[]; added: ComfyServer[] } {
  const out = [...servers]
  const added: ComfyServer[] = []
  for (const cfg of configs) {
    const url = normalizeServerUrl(cfg.baseUrl ?? '')
    if (!url) continue
    if (serverByUrl(out, url)) continue
    const s = makeServer(url, {
      name: cfg.name,
      taken: out.map((x) => x.name)
    })
    out.push(s)
    added.push(s)
  }
  return { servers: out, added }
}

/**
 * 这条配置该打到哪台机器上。
 *
 * `serverId` 优先：用户换了机器地址（比如那台 DHCP 换了 IP）只改服务清单，
 * 配置里的 `baseUrl` 会变成一个过期的旧值 —— 那时信配置就是打到不存在的机器。
 * 没有 `serverId` 的老配置仍按自己的 `baseUrl` 走，行为与原来一致。
 */
export function resolveConfigBase(
  cfg: { baseUrl?: string; serverId?: string | null } | null | undefined,
  servers: readonly ComfyServer[]
): string {
  if (!cfg) return ''
  const s = serverById(servers, cfg.serverId)
  if (s) return s.baseUrl
  return normalizeServerUrl(cfg.baseUrl ?? '')
}

/** 清单里可选出片的那些（停用的不参与「用哪台跑」） */
export function enabledServers(servers: readonly ComfyServer[]): ComfyServer[] {
  return servers.filter((s) => s.enabled)
}

/* ------------------------------ 队列 ------------------------------ */

export interface ServerQueueRow {
  /** 清单里没有这台时（地址改过、任务来自别的机器）为 '' */
  serverId: string
  name: string
  baseUrl: string
  enabled: boolean
  running: RunJob[]
  queued: RunJob[]
  /** running + queued + submitting */
  active: number
  /** 最近一条结束的任务时间，没有就是 0 */
  lastDoneAt: number
}

/**
 * 按机器把任务分堆。
 *
 * 「每台各自维护队列」在界面上就是这个：同一份任务表，按 `baseUrl` 切开。
 * 清单里的机器按清单顺序在前（哪怕现在一条任务都没有 —— 用户要能看见「这台
 * 空着」），任务里出现过但清单没有的地址跟在后面，不然那些任务会凭空消失。
 */
export function groupJobsByServer(
  jobs: readonly RunJob[],
  servers: readonly ComfyServer[]
): ServerQueueRow[] {
  const buckets = new Map<string, ServerQueueRow>()
  const keyOf = (url: string) => normalizeServerUrl(url)

  for (const s of servers) {
    const key = keyOf(s.baseUrl)
    if (!key || buckets.has(key)) continue
    buckets.set(key, {
      serverId: s.id,
      name: s.name,
      baseUrl: s.baseUrl,
      enabled: s.enabled,
      running: [],
      queued: [],
      active: 0,
      lastDoneAt: 0
    })
  }

  for (const job of jobs) {
    const key = keyOf(job.baseUrl ?? '')
    let row = buckets.get(key)
    if (!row) {
      row = {
        serverId: '',
        name: key ? shortHost(key) : '未知服务',
        baseUrl: key,
        enabled: false,
        running: [],
        queued: [],
        active: 0,
        lastDoneAt: 0
      }
      buckets.set(key, row)
    }
    if (isActiveStatus(job.status)) {
      if (job.status === 'running') row.running.push(job)
      else row.queued.push(job)
      row.active += 1
    } else {
      const ended = Number(job.endedAt ?? 0) || Number(job.submittedAt ?? 0)
      if (ended > row.lastDoneAt) row.lastDoneAt = ended
    }
  }

  return [...buckets.values()]
}
