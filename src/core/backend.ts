/* ------------------------------------------------------------------ *
 * 后端存储适配器
 *
 * 把 REST 接口包装成 Dexie 表的外观，让 src/stores/* 里的
 * `db.beats.where('projectId').equals(pid).toArray()` 这类写法一行都不用改。
 *
 * 两个地方是"故意不透明"的，别当成 bug：
 *
 * 1. 项目 id 上下文。删除只给 id，不给 projectId，所以适配器自己记：
 *    `where('projectId').equals(v)` 顺手记下 v（store 一定先 load 再改），
 *    另外提供 setBackendProject() 供显式指定。
 * 2. 素材本体不进 JSON。Asset.blob 是二进制，PUT 之前先单独 POST 到
 *    /assets，行里只留文件名。
 * ------------------------------------------------------------------ */

import type { Assembly, Asset, Beat, Entity, Project, Provider } from '@/domain/types'
import type { RunJob, RunWatchStatus } from '@/domain/runJob'
import type { HubJob, HubSubmitBody, HubWatchStatus } from '@/domain/hubJob'

export type BackendTable = 'projects' | 'entities' | 'beats' | 'assemblies' | 'assets' | 'providers'

/** 会带 projectId 一起存的表 */
const SCOPED: BackendTable[] = ['entities', 'beats', 'assemblies', 'assets']
/** 存在项目 meta.json 里的 kv 前缀 */
const META_PREFIXES = ['pairs', 'overrides', 'summaries', 'segmeta', 'previs']

/**
 * 后端地址。
 *
 * 浏览器里默认**同源**（空串）：`npm run build` 之后由 Python 后端在同一个
 * 端口把 dist/ 一起托管，`npm run dev` 时由 vite 把 /api 代理到后端 ——
 * 两条路都是同源，素材的 `<img src>` / `<video src>` 才能带着会话 cookie
 * 直接加载（跨源的话浏览器不给带 cookie，图片会整片 401）。
 *
 * node 环境（vitest）没有 location，退回绝对地址；集成测试本来就会用
 * setBackendBase() 指向自己起的隔离后端。
 */
const DEFAULT_BASE = typeof location === 'undefined' ? 'http://127.0.0.1:8787' : ''
let base = DEFAULT_BASE
let currentProject = ''

export function setBackendBase(url: string): void {
  base = String(url || '').trim().replace(/\/+$/, '')
}

export function getBackendBase(): string {
  return base
}

/** 401 的统一出口：登录过期时由 main.ts 监听并跳登录页 */
export const UNAUTHORIZED_EVENT = 'scriptstage:unauthorized'

function signalUnauthorized(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT))
  }
}

export function setBackendProject(projectId: string): void {
  currentProject = String(projectId || '')
}

export function getBackendProject(): string {
  return currentProject
}

/**
 * 发一个请求并把错误翻成人话。
 *
 * 抽出来是因为**不是所有接口都回 JSON**：设定图拼接直接回 PNG 字节，
 * 走 `api()` 会在 `res.json()` 上炸掉，而且只会在真的点了「拼成参考图」
 * 时才炸 —— 那种"平时都好好的、一用就报错"的 bug 最难查。
 */
async function request(path: string, init?: RequestInit, timeoutMs = 8000): Promise<Response> {
  // 后端没起时 fetch 会一直挂着，首屏不能陪着等 —— 探活用一个更短的超时
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  let res: Response
  try {
    res = await fetch(`${base}/api/${path}`, {
      ...init,
      // 会话是 cookie：不写 include 的话跨端口开发时 fetch 不会带 cookie
      credentials: 'include',
      signal: ctrl.signal
    })
  } catch (err) {
    const aborted = err instanceof DOMException && err.name === 'AbortError'
    if (aborted) throw new Error(`后端 ${timeoutMs}ms 没响应（${base || '同源'}）`)
    throw new Error(`连不上后端（${base || '同源'}）。后端没起，或地址不对。`)
  } finally {
    clearTimeout(timer)
  }
  if (res.status === 401) {
    // 先把详情读出来再抛，消息里带上后端原话（"密码不对"/"未登录或登录已过期"）
    let detail = ''
    try {
      const body = await res.json()
      detail = typeof body?.error === 'string' ? body.error : ''
    } catch {
      detail = ''
    }
    signalUnauthorized()
    throw new Error(`后端 401${detail ? `：${detail}` : ''}`)
  }
  if (!res.ok) {
    let detail = ''
    try {
      const body = await res.json()
      detail = typeof body?.error === 'string' ? body.error : ''
    } catch {
      detail = ''
    }
    throw new Error(`后端 ${res.status}${detail ? `：${detail}` : ''}`)
  }
  return res
}

async function api<T>(path: string, init?: RequestInit, timeoutMs = 8000): Promise<T> {
  const res = await request(path, init, timeoutMs)
  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

/** 二进制接口（目前只有设定图拼接）。超时给得宽：拼一张要几百毫秒到几秒。 */
async function apiBlob(path: string, init?: RequestInit, timeoutMs = 30000): Promise<Blob> {
  const res = await request(path, init, timeoutMs)
  return await res.blob()
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body)
  }
}

/* --------------------------- 后端能力 --------------------------- */

export interface BackendHealth {
  ok: boolean
  /** 未登录时后端不返回数据目录（避免匿名探测磁盘路径） */
  dataDir?: string
  authRequired?: boolean
  authenticated?: boolean
  user?: AuthUser
}

export async function backendHealth(): Promise<BackendHealth | null> {
  try {
    return await api<BackendHealth>('health', undefined, 2500)
  } catch {
    return null
  }
}

/* ---------------------------- 登录 / 账号 ---------------------------- */

export interface AuthUser {
  username: string
  displayName: string
  createdAt?: number
  lastLoginAt?: number
}

export async function authMe(): Promise<AuthUser | null> {
  const res = await api<{ user: AuthUser | null }>('auth/me', undefined, 4000)
  return res.user ?? null
}

export async function authLogin(username: string, password: string): Promise<AuthUser> {
  const res = await api<{ user: AuthUser }>(
    'auth/login',
    jsonInit('POST', { username, password }),
    10000
  )
  return res.user
}

export async function authLogout(): Promise<void> {
  await api('auth/logout', jsonInit('POST', {}), 5000)
}

export async function authChangePassword(
  oldPassword: string,
  newPassword: string
): Promise<void> {
  await api('auth/password', jsonInit('POST', { oldPassword, newPassword }), 10000)
}

export async function backendSetDataDir(dataDir: string): Promise<string> {
  const res = await api<{ dataDir: string }>('config', jsonInit('PUT', { dataDir }))
  return res.dataDir
}

export async function backendConfig(): Promise<{ dataDir: string; default: string }> {
  return api<{ dataDir: string; default: string }>('config')
}

export interface FsEntry {
  name: string
  path: string
}

export async function backendRoots(): Promise<FsEntry[]> {
  const res = await api<{ roots: FsEntry[] }>('fs/roots')
  return res.roots ?? []
}

export async function backendChildren(path: string): Promise<{ path: string; parent: string | null; dirs: FsEntry[] }> {
  return api<{ path: string; parent: string | null; dirs: FsEntry[] }>(
    `fs/children?path=${encodeURIComponent(path)}`
  )
}

/** 素材文件名列表（区别于 assets 集合本身） */
export async function backendListAssetFiles(projectId: string): Promise<string[]> {
  const res = await api<{ files: string[] }>(
    `projects/${encodeURIComponent(projectId)}/files`
  )
  return res.files ?? []
}

export function backendAssetUrl(projectId: string, fileName: string): string {
  return `${base}/api/projects/${encodeURIComponent(projectId)}/assets/${encodeURIComponent(fileName)}`
}

export async function backendUploadAsset(
  projectId: string,
  fileName: string,
  blob: Blob
): Promise<string> {
  const res = await api<{ fileName: string }>(
    `projects/${encodeURIComponent(projectId)}/assets?filename=${encodeURIComponent(fileName)}`,
    { method: 'POST', body: blob }
  )
  return res.fileName
}

/* ------------------------------------------------------------------ *
 * 模板资产
 *
 * 镜头模板是跨项目的知识：测试班子的参考图、试拍产物都不能挂进某一集，
 * 否则那一集被删掉，班子就空了。所以后端单开 `<数据目录>/templates/assets/`，
 * 前端只记文件名，URL 由 base 现拼。
 * ------------------------------------------------------------------ */

export function backendTemplateAssetUrl(fileName: string): string {
  return `${base}/api/templates/assets/${encodeURIComponent(fileName)}`
}

/**
 * 白模预演录像的卡片动图：同名 `.gif`。
 *
 * 录像落在 assets 下，可能是 mp4 也可能是 webm（浏览器录屏）—— 两种后缀都
 * 换成 `.gif` 交给后端现压。传进来的可以是文件名，也可以是已经拼好的资产 URL。
 */
export function backendTemplateAssetGifUrl(urlOrName: string): string {
  const marker = '/api/templates/assets/'
  const at = urlOrName.indexOf(marker)
  const name =
    at >= 0
      ? decodeURIComponent(urlOrName.slice(at + marker.length).split(/[?#]/)[0])
      : urlOrName
  if (!/\.(mp4|webm|mov|m4v)$/i.test(name)) return urlOrName
  return backendTemplateAssetUrl(name.replace(/\.(mp4|webm|mov|m4v)$/i, '.gif'))
}

export async function backendListTemplateAssets(): Promise<string[]> {
  const res = await api<{ files: string[] }>('templates/assets')
  return res.files ?? []
}

export async function backendUploadTemplateAsset(fileName: string, blob: Blob): Promise<string> {
  const res = await api<{ fileName: string }>(
    `templates/assets?filename=${encodeURIComponent(fileName)}`,
    { method: 'POST', body: blob }
  )
  return res.fileName
}

export async function backendDeleteTemplateAsset(fileName: string): Promise<void> {
  await api(`templates/assets/${encodeURIComponent(fileName)}`, { method: 'DELETE' })
}

/* ------------------------- 模板试拍产物留档 ------------------------- */

/**
 * 试拍产物：后端从 h3svc 收一份进 `<数据目录>/templates/clips/`。
 *
 * 为什么不是「记一个 h3svc 上的坐标」：那段片归 h3svc 管，清一次缓存、
 * 重装一次服务、换台机器打开项目，试次就只剩 404。试次是实验记录，它指向
 * 的必须是**剧本台自己磁盘上的文件**。
 *
 * 为什么不让前端下载再上传：这段虽然只有几秒，但也是几 MB 到几十 MB，
 * 在浏览器里转一手等于多搬一遍、还要占内存。后端流式收，先写 `.part`
 * 再改名，收完还验一下是不是真 mp4。
 *
 * `id` 是试次 id，后端据此定文件名 —— 前端不给路径。同一条试次重收即
 * 覆盖；出处没变且文件还在时后端直接跳过（进页面重扫靠这条不重复搬）。
 */
export interface TemplateClipSource {
  /** 试次 id：产物与试次一对一的身份 */
  id: string
  base: string
  /** runwatch 任务 id（后端据此在任务表里定位这一跑） */
  jobId?: string
  /** h3svc 任务 id：任务表被清档后仍能按 base + 任务取片 */
  h3JobId?: string
  /** 段号（0 起）；不给文件名时后端按它在这次任务的产物里找 */
  index?: number | string
  /** 已知的 h3svc 文件名；给了就省掉一次反查 */
  filename?: string
  /** `1st` / `2nd`（原生任务每段只有一份最终片，仅作备注） */
  variant?: string
  episodeId?: string
}

export async function backendArchiveTemplateClips(
  items: TemplateClipSource[],
  force = false
): Promise<{
  /** `id` 是试次 id 原样带回：文件名经过清洗，前端反推不可靠 */
  saved: Array<{ id: string; fileName: string; bytes: number; at: number }>
  failed: Array<{ id: string; key: string; reason: string }>
  /**
   * 后端判定「这份已经收过」而跳过的。**也要带 id + 文件名**：
   * 前端那边可能刚好丢了 `video`（换浏览器、清了 localStorage），
   * 只回一串文件名的话，这条试次会永远停在「还没收」。
   */
  unchanged: Array<{ id: string; fileName: string }>
}> {
  if (!items.length) return { saved: [], failed: [], unchanged: [] }
  return await api(
    'templates/clips',
    jsonInit('POST', { items, force }),
    600000
  )
}

export function backendTemplateClipUrl(fileName: string): string {
  return `${base}/api/templates/clips/${encodeURIComponent(fileName)}`
}

/**
 * 卡片预览用的动图：同一条留档的 `.gif` 版本。
 *
 * 后端按需从 mp4 现压一张（同名、落在 mp4 旁边），所以前端不需要知道
 * 「有没有压过」——直接把 `<img src>` 指过来，第一次慢一点，之后走缓存。
 * 这条路是给卡片看的；要点开看全片仍然走 `backendTemplateClipUrl`。
 */
export function backendTemplateGifUrl(fileName: string): string {
  const stem = fileName.replace(/\.mp4$/i, '')
  return `${base}/api/templates/clips/${encodeURIComponent(`${stem}.gif`)}`
}

export async function backendListTemplateClips(): Promise<string[]> {
  const res = await api<{ files: string[] }>('templates/clips')
  return res.files ?? []
}

export async function backendDeleteTemplateClip(fileName: string): Promise<void> {
  await api(`templates/clips/${encodeURIComponent(fileName)}`, { method: 'DELETE' })
}


/**
 * 设定图拼接：组头 + 一张三视图 → 指定版式的 PNG。
 *
 * 只传**文件名**不传图：素材本来就在后端磁盘上，再 base64 传一遍是白搬
 * 几 MB。拼接规则（槽位、contain、补缝色）全在 `server/sheet.py` 一处，
 * 前端不重复实现 —— 两张图分别缩放的取整差一像素，接缝就会露出白线。
 *
 * `layout` 由 `sheetComposeLayout()` 算好传进来：成品宽高 + 头/三视图各自占哪个槽位
 * （横向切 X、竖向切 Y），后端只负责按给的槽位等比贴。
 */
export async function backendComposeSheet(
  projectId: string,
  head: string,
  views: string[],
  layout: SheetComposeLayout
): Promise<Blob> {
  return await apiBlob(
    'sheet/compose',
    jsonInit('POST', { projectId, head, views, layout }),
    // 1376×768 的 LANCZOS 重采样 + PNG 编码，慢机器上要 1~3 s
    30000
  )
}

/** 拼接版式槽位：成品宽高 + 头/三视图各自占哪个 box（`[x, y, w, h]`） */
export interface SheetComposeLayout {
  width: number
  height: number
  head: [number, number, number, number]
  view: [number, number, number, number]
}

/** 版式常量。只用于自检 —— 前端的权威值在 `domain/refSheet.ts` 里。 */
export interface SheetLayoutInfo {
  width: number
  height: number
  aspect: string
  head: { x: number; y: number; width: number; height: number }
  view: { x: number; y: number; width: number; height: number }
}

export async function backendSheetLayout(): Promise<SheetLayoutInfo> {
  return await api<SheetLayoutInfo>('sheet/layout')
}

/**
 * 把已存盘的素材读回 Blob：刷新之后内存里的 File 没了，抽帧要靠它。
 * 走 request() 而不是裸 fetch，才能带上会话 cookie 和统一的 401 处理；
 * 视频可能几十 MB，超时给到 60s。
 */
export async function backendAssetBlob(projectId: string, fileName: string): Promise<Blob> {
  const res = await request(
    `projects/${encodeURIComponent(projectId)}/assets/${encodeURIComponent(fileName)}`,
    undefined,
    60000
  )
  return await res.blob()
}

export async function backendDeleteAsset(projectId: string, fileName: string): Promise<void> {
  await api(`projects/${encodeURIComponent(projectId)}/assets/${encodeURIComponent(fileName)}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  })
}

/* --------------------------- 成片留档 --------------------------- */

/**
 * 一条留档：剧本台自己磁盘上的**一份**成片。
 *
 * 为什么要有它：h3svc 的缓存与输出目录都不归剧本台管。清一次缓存、重装一次
 * 服务、或者只是改了段时间线重跑，那些 mp4 就被顶成 stale 乃至删掉 —— 而
 * "这一集的成片"是这一集的交付物，在剧本台里不能只是一个指向别人磁盘的链接。
 *
 * 键（key）是稳定身份：`seg01` 这种按段、`full` 是整片。同一个键再留一次就
 * 覆盖旧文件，等于"保留一份最新的"，不会越导越多。
 */
export interface ArchivedClip {
  key: string
  /** 人看的名字（段名或"整片"） */
  label: string
  kind: 'segment' | 'full' | string
  /** 落盘文件名（在项目的 assets/ 下） */
  filename: string
  bytes: number
  at: number
  note?: string
  /** 当初从 h3svc 哪个任务、哪个文件来的，方便回头找原件 */
  source?: { base: string; job: string; filename: string }
}

/**
 * 要留档的一个来源：h3svc 上的一次任务 + 一段产物。
 *
 * 原生链路下每段产物只有一个最终文件，身份是 `(base, h3JobId, filename)`。
 * `jobId` 是 runwatch 的任务 id，后端靠它在任务表里找到这一跑 —— 只给
 * `h3JobId` 也能取（任务表清档后按 base + 任务取片）。
 */
export interface ClipSource {
  key: string
  label?: string
  kind?: 'segment' | 'full'
  base: string
  jobId?: string
  h3JobId?: string
  filename?: string
  /**
   * 取片目录：默认任务产物（`/files/`）；`export` = h3svc 导出片
   * （`/exports/`，文件名带 uuid，只在导出目录里）。
   */
  origin?: 'output' | 'export'
  note?: string
}

export async function backendListClips(projectId: string): Promise<ArchivedClip[]> {
  const res = await api<{ items: ArchivedClip[] }>(`projects/${encodeURIComponent(projectId)}/clips`)
  return res.items ?? []
}

/**
 * 把 h3svc 上的若干产物拉一份到本机。
 *
 * 超时按**体积**给：整片几百兆在机械盘上要几十秒，8 秒的默认值必然超时，
 * 而超时后前端会以为失败、用户会再点一次，白搬两遍。这里给 10 分钟，
 * 并且后端是先写 `.part` 再改名 —— 中途断了不会留下半截文件冒充成片。
 *
 * `force` 给「用户显式点的留档 / 导出」用：后端默认对同一来源做幂等跳过
 * （自动留档会反复扫历史任务），只有显式重留才绕过它。
 */
export async function backendArchiveClips(
  projectId: string,
  items: ClipSource[],
  force = false
): Promise<{
  saved: ArchivedClip[]
  failed: Array<{ key: string; reason: string }>
  /** 后端判定「这份没变过」而跳过的 key；老版本后端没有这个字段 */
  unchanged?: string[]
  items: ArchivedClip[]
}> {
  if (!items.length) return { saved: [], failed: [], unchanged: [], items: [] }
  return await api(
    `projects/${encodeURIComponent(projectId)}/clips`,
    jsonInit('POST', { items, force }),
    600000
  )
}

export function backendClipUrl(projectId: string, key: string): string {
  return `${base}/api/projects/${encodeURIComponent(projectId)}/clips/${encodeURIComponent(key)}`
}

export async function backendDeleteClip(projectId: string, key: string): Promise<ArchivedClip[]> {
  const res = await api<{ items: ArchivedClip[] }>(
    `projects/${encodeURIComponent(projectId)}/clips/${encodeURIComponent(key)}`,
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }
  )
  return res.items ?? []
}

export async function backendExportProjectZip(projectId: string): Promise<Blob> {
  const res = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/export`)
  if (!res.ok) throw new Error(`导出失败：${res.status}`)
  return await res.blob()
}

export async function backendExportAllZip(): Promise<Blob> {
  const res = await fetch(`${base}/api/export-all`)
  if (!res.ok) throw new Error(`导出失败：${res.status}`)
  return await res.blob()
}

/** 音色包落地情况：restored=这次写进去的，kept=目标机已有一模一样的，conflict=同名但内容不同（保留旧的） */
export interface VoicePackReport {
  restored: string[]
  kept: string[]
  conflict: string[]
  dir?: string
  error?: string
}

/** 包里引用了、但导出时本机就没有的音色包 —— 到对面会变成"有音色描述但合成不了" */
export interface MissingPack {
  id: string
  entity: string
  entityId?: string
  projectId?: string
  projectName?: string
}

export interface ImportResult {
  projectId?: string
  name?: string
  assets?: number
  projects?: number
  episodes?: number
  voicePacks?: VoicePackReport
  missingPacks?: MissingPack[]
  /** 导出时就算出来的缺失清单（导入端直接沿用，不用再算一遍） */
  missing?: { voicePacks?: MissingPack[] }
}

export async function backendImportZip(blob: Blob, mode: 'new' | 'replace' = 'new'): Promise<ImportResult> {
  return api<ImportResult>(`import?mode=${mode}`, { method: 'POST', body: blob })
}

/* --------------------------- 变更指纹 --------------------------- */

/**
 * 每个数据文件的内容指纹。
 *
 * 同一份数据前后端各存一份「看起来的样子」是万恶之源 —— 前端只能靠轮询
 * 后端问「盘上的东西还是不是我上次读到的那个」，所以后端只回指纹
 * （mtime_ns:size），前端存一份基线，比出差异再去 reload 对应表。
 */
export async function backendProjectRevs(
  projectId: string,
  timeoutMs = 4000
): Promise<Record<string, string> | null> {
  if (!projectId) return null
  try {
    return await api<Record<string, string>>(
      `projects/${encodeURIComponent(projectId)}/revs`,
      undefined,
      timeoutMs
    )
  } catch {
    // 轮询失败不打扰用户：后端短暂不可用不该弹错误，下一轮自己会补上
    return null
  }
}

/** 一次写库的通知（谁、哪张表、哪些 id） */
export interface BackendWrite {
  table: BackendTable
  ids: string[]
  kind: 'put' | 'delete'
  projectId: string
}

/**
 * 写库广播。
 *
 * 全站写入都过 HttpTable，所以只要在这里发一次信号，
 * 「某个模块改了数据」这件事就不需要每个调用点自己记得上报。
 * 用回调而不是 EventTarget：core 层不假设运行在浏览器里（vitest 下没有 window）。
 */
let writeSink: ((write: BackendWrite) => void) | null = null

export function setBackendWriteSink(fn: ((write: BackendWrite) => void) | null): void {
  writeSink = fn
}

function reportWrite(table: BackendTable, ids: string[], kind: 'put' | 'delete', projectId: string): void {
  if (!writeSink || !ids.length) return
  try {
    writeSink({ table, ids, kind, projectId })
  } catch {
    // 广播失败绝不能影响已经成功的写库
  }
}

/* --------------------------- 表接口 --------------------------- */

export interface WhereClause<T> {
  equals(value: string): {
    toArray(): Promise<T[]>
    sortBy(field: string): Promise<T[]>
    delete(): Promise<number>
  }
}

export interface DataTable<T> {
  toArray(): Promise<T[]>
  get(key: string): Promise<T | undefined>
  put(row: T): Promise<unknown>
  bulkPut(rows: T[]): Promise<unknown>
  delete(key: string): Promise<void>
  bulkDelete(keys: string[]): Promise<unknown>
  count(): Promise<number>
  where(field: string): WhereClause<T>
  orderBy(field: string): { reverse(): { toArray(): Promise<T[]> } }
}

type Row = Record<string, unknown>

function idOf(row: unknown): string {
  return String((row as Row)?.id ?? '')
}

function projectOf(row: unknown): string {
  return String((row as Row)?.projectId ?? '') || currentProject
}

function sortRows<T>(rows: T[], field: string, desc = false): T[] {
  const out = [...rows]
  out.sort((a, b) => {
    const av = (a as Row)?.[field]
    const bv = (b as Row)?.[field]
    if (av === bv) return 0
    if (av == null) return 1
    if (bv == null) return -1
    return av > bv ? 1 : -1
  })
  return desc ? out.reverse() : out
}

class HttpTable<T> implements DataTable<T> {
  /**
   * 行 id → 所属 projectId。
   *
   * 为什么需要这张表：**写入**按行里的 projectId 走（下面的 bulkPut），但**删除**
   * 原来只认模块级的 currentProject。而 currentProject 是"最近一次按 projectId
   * 查过谁"，跨项目读（系列页读各集、主体取用/推送）会把它切走 ——
   * 于是一旦在集页里删素材，请求可能发到系列项目上，静默地"删了个空"。
   *
   * 所以把见过的行记下来，删的时候按行自己的 projectId 走。
   */
  private readonly projectById = new Map<string, string>()

  constructor(private readonly name: BackendTable) {}

  private remember(rows: T[]): void {
    if (!this.scoped) return
    for (const row of rows) {
      const id = idOf(row)
      const pid = String((row as Row)?.projectId ?? '')
      if (id && pid) this.projectById.set(id, pid)
    }
  }

  /** 删除时这一行属于哪个项目：优先用见过的行，其次才退回 currentProject */
  private ownerOf(key: string): string {
    return this.projectById.get(key) || currentProject
  }

  private get scoped(): boolean {
    return SCOPED.includes(this.name)
  }

  async toArray(): Promise<T[]> {
    if (this.name === 'projects') return await api<T[]>('projects')
    if (this.name === 'providers') return await api<T[]>('providers')
    const rows = await api<T[]>(`all/${this.name}`)
    this.remember(rows)
    return rows
  }

  async get(key: string): Promise<T | undefined> {
    if (this.name === 'projects') {
      try {
        return await api<T>(`projects/${encodeURIComponent(key)}`)
      } catch {
        return undefined
      }
    }
    const rows = await this.toArray()
    return rows.find((r) => idOf(r) === key)
  }

  async put(row: T): Promise<unknown> {
    return await this.bulkPut([row])
  }

  async bulkPut(rows: T[]): Promise<unknown> {
    if (!rows.length) return undefined
    if (this.name === 'projects') {
      for (const row of rows) {
        await api('projects', jsonInit('PUT', { row }))
      }
      reportWrite(this.name, rows.map(idOf).filter(Boolean), 'put', '')
      return undefined
    }
    if (this.name === 'providers') {
      const current = await this.toArray()
      const byId = new Map(current.map((r) => [idOf(r), r]))
      for (const row of rows) byId.set(idOf(row), row)
      const out = await api('providers', jsonInit('PUT', { rows: [...byId.values()] }))
      reportWrite(this.name, rows.map(idOf).filter(Boolean), 'put', '')
      return out
    }
    const pid = projectOf(rows[0])
    if (!pid) throw new Error(`写入 ${this.name} 时拿不到 projectId`)
    this.remember(rows)
    const payload: Row[] = []
    for (const raw of rows) {
      let row = raw as Row
      // 素材本体走单独的文件接口，不塞进 JSON
      if (this.name === 'assets') {
        const blob = row.blob as Blob | undefined
        const fileName = String(row.fileName ?? '')
        if (blob instanceof Blob && fileName) {
          await backendUploadAsset(String(row.projectId ?? pid), fileName, blob)
        }
        if (blob !== undefined) {
          const { blob: _drop, ...rest } = row
          row = rest
        }
      }
      payload.push(row)
    }
    const out = await api(
      `projects/${encodeURIComponent(pid)}/${this.name}`,
      jsonInit('PUT', { rows: payload })
    )
    reportWrite(this.name, rows.map(idOf).filter(Boolean), 'put', pid)
    return out
  }

  async delete(key: string): Promise<void> {
    if (this.name === 'projects') {
      await api('projects', jsonInit('DELETE', { ids: [key] }))
      reportWrite(this.name, [key], 'delete', '')
      return
    }
    if (this.name === 'providers') {
      const kept = (await this.toArray()).filter((r) => idOf(r) !== key)
      await api('providers', jsonInit('PUT', { rows: kept }))
      reportWrite(this.name, [key], 'delete', '')
      return
    }
    const pid = this.ownerOf(key)
    if (!pid) throw new Error(`删除 ${this.name} 时拿不到 projectId`)
    await api(`projects/${encodeURIComponent(pid)}/${this.name}`, jsonInit('DELETE', { ids: [key] }))
    this.projectById.delete(key)
    reportWrite(this.name, [key], 'delete', pid)
  }

  async bulkDelete(keys: string[]): Promise<unknown> {
    if (!keys.length) return undefined
    if (this.name === 'providers') {
      const drop = new Set(keys)
      const kept = (await this.toArray()).filter((r) => !drop.has(idOf(r)))
      const out = await api('providers', jsonInit('PUT', { rows: kept }))
      reportWrite(this.name, keys, 'delete', '')
      return out
    }
    if (this.name === 'projects') {
      const out = await api('projects', jsonInit('DELETE', { ids: keys }))
      reportWrite(this.name, keys, 'delete', '')
      return out
    }
    // 一批 id 可能跨项目（系列/集同时被选中时），按项目分批发；
    // 全发到 currentProject 的话，别的项目那几条会"删了个空"却没有任何提示
    const groups = new Map<string, string[]>()
    for (const key of keys) {
      const pid = this.ownerOf(key)
      if (!pid) throw new Error(`删除 ${this.name} 时拿不到 projectId`)
      const list = groups.get(pid) ?? []
      list.push(key)
      groups.set(pid, list)
    }
    for (const [pid, ids] of groups) {
      await api(`projects/${encodeURIComponent(pid)}/${this.name}`, jsonInit('DELETE', { ids }))
      for (const id of ids) this.projectById.delete(id)
      reportWrite(this.name, ids, 'delete', pid)
    }
    return undefined
  }

  async count(): Promise<number> {
    return (await this.toArray()).length
  }

  where(field: string): WhereClause<T> {
    const name = this.name
    const self = this
    return {
      equals(value: string) {
        // store 都是先按 projectId 查再改，这里顺手把上下文记住
        if (field === 'projectId' && value) currentProject = String(value)
        return {
          async toArray(): Promise<T[]> {
            if (field === 'projectId' && SCOPED.includes(name)) {
              const rows = await api<T[]>(`projects/${encodeURIComponent(String(value))}/${name}`)
              self.remember(rows)
              return rows
            }
            const rows = await self.toArray()
            return rows.filter((r) => String((r as Row)?.[field]) === String(value))
          },
          async sortBy(sortField: string): Promise<T[]> {
            const rows = await this.toArray()
            return sortRows(rows, sortField)
          },
          async delete(): Promise<number> {
            if (field === 'projectId' && SCOPED.includes(name)) {
              await api(
                `projects/${encodeURIComponent(String(value))}/${name}`,
                jsonInit('DELETE', {})
              )
              return 0
            }
            const rows = await this.toArray()
            const doomed = rows
              .filter((r) => String((r as Row)?.[field]) === String(value))
              .map((r) => idOf(r))
            await self.bulkDelete(doomed)
            return doomed.length
          }
        }
      }
    }
  }

  orderBy(field: string): { reverse(): { toArray(): Promise<T[]> } } {
    const self = this
    return {
      reverse() {
        return {
          async toArray(): Promise<T[]> {
            const rows = await self.toArray()
            return sortRows(rows, field, true)
          }
        }
      }
    }
  }
}

/* --------------------------- kv --------------------------- */

function splitMetaKey(key: string): { pid: string } | null {
  const idx = key.indexOf(':')
  if (idx <= 0) return null
  const prefix = key.slice(0, idx)
  if (!META_PREFIXES.includes(prefix)) return null
  const pid = key.slice(idx + 1)
  return pid ? { pid } : null
}

export const backendKv = {
  async get<T>(key: string): Promise<T | undefined> {
    const meta = splitMetaKey(key)
    if (meta) {
      const bag = await api<Record<string, unknown>>(
        `projects/${encodeURIComponent(meta.pid)}/meta`
      )
      return bag?.[key] as T | undefined
    }
    const res = await api<{ found: boolean; value: T | undefined }>(
      `kv/${encodeURIComponent(key)}`
    )
    return res.found ? res.value : undefined
  },
  async set(key: string, value: unknown): Promise<void> {
    const meta = splitMetaKey(key)
    if (meta) {
      await api(
        `projects/${encodeURIComponent(meta.pid)}/meta`,
        jsonInit('PUT', { patch: { [key]: value } })
      )
      // 字段覆盖值 / 摘要 / 段指纹都存在 meta.json，效果落在「段与字段」上。
      // 不广播的话，本页自己改完字段会被下一轮轮询当成"别处改的"。
      reportWrite('assemblies', ['*meta*'], 'put', meta.pid)
      return
    }
    await api(`kv/${encodeURIComponent(key)}`, jsonInit('PUT', { value }))
  },
  async delete(key: string): Promise<void> {
    const meta = splitMetaKey(key)
    if (meta) {
      await api(
        `projects/${encodeURIComponent(meta.pid)}/meta`,
        jsonInit('DELETE', { keys: [key] })
      )
      reportWrite('assemblies', ['*meta*'], 'delete', meta.pid)
      return
    }
    await api(`kv/${encodeURIComponent(key)}`, { method: 'DELETE' })
  }
}

export interface BackendDb {
  projects: DataTable<Project>
  entities: DataTable<Entity>
  assets: DataTable<Asset>
  beats: DataTable<Beat>
  assemblies: DataTable<Assembly>
  providers: DataTable<Provider>
}

export function createBackendDb(): BackendDb {
  return {
    projects: new HttpTable<Project>('projects'),
    entities: new HttpTable<Entity>('entities'),
    assets: new HttpTable<Asset>('assets'),
    beats: new HttpTable<Beat>('beats'),
    assemblies: new HttpTable<Assembly>('assemblies'),
    providers: new HttpTable<Provider>('providers')
  }
}

/* --------------------------- 运行任务（后端看守） --------------------------- */

/**
 * 运行任务的**唯一**入口。
 *
 * 下单也走这里而不是浏览器直连视频服务：任务表、进度、产物回收都归后端，
 * 页面关掉、刷新、换标签都不影响这一跑，浏览器退化成读者。
 *
 * 提交的是**原生输入**：打包时间线（pack v5）+ 运行配置，由后端翻译成
 * h3svc 的 series 请求体。以前那份编译好的 ComfyUI API 工作流不再出现。
 */
export interface RunSubmitBody {
  baseUrl: string
  /** 打包时间线（pack v5 的 timeline.json）；给了 body 时不需要 */
  timeline?: Record<string, unknown>
  /** 这一跑的运行配置（导演旋钮 + 二采三档），字段口径同 RunConfig */
  config?: Record<string, unknown>
  /** 素材包里已经落到 h3svc 的相对路径；没传上去的后端会剔掉 */
  uploaded?: string[]
  /** 预编译好的 series 请求体（沿用配方重跑时用）；给了就不再翻译 timeline */
  body?: Record<string, unknown>
  /**
   * 在 `body` 上改几样东西（沿用配方重跑）：
   * `{onlySegments?, inputs?, secondPass?, secondOnly?}`。翻译规则在后端
   * `h3svc.patch_series`，前端只负责点名改什么。
   */
  patch?: Record<string, unknown>
  /** 这一跑的种子（「随机种子」时由前端生成，便于复现） */
  seed?: number
  episodeId?: string
  episodeName?: string
  templateName?: string
  configName?: string
  workflowName?: string
  /** h3svc 没有导演节点；这里放占位串，供「这条任务产出的段」按任务回溯 */
  directorNodeId?: string
  onlySegments?: number[]
  segmentTotal?: number
  /** 沿用配方重跑时带上原任务的时间线指纹（body 里没有 timeline） */
  timelineHash?: string
  applied?: number
  skipped?: string[]
  /** 提交侧想留在日志里的话，逐条给文本 */
  logs?: string[]
}

/** 素材包落到 h3svc 的结果：`uploaded` 是真正落地的相对路径 */
export interface RunPackResult {
  ok: boolean
  base: string
  count: number
  uploaded: string[]
}

/**
 * 把 `.mmxpack.zip` 交给后端转传 h3svc。
 *
 * 只传原始 zip，不在浏览器里解包：包里是几 MB 到几百 MB 的参考图/关键帧，
 * 解包再逐个上传要多搬一遍，还得在 JS 里维护 h3svc 的上传目录结构。
 * 超时给 10 分钟 —— 整集的素材在机械盘上确实要这么久。
 */
export async function runStagePack(baseUrl: string, blob: Blob): Promise<RunPackResult> {
  const qs = baseUrl ? `?base=${encodeURIComponent(baseUrl)}` : ''
  return await api<RunPackResult>(`run/pack${qs}`, { method: 'POST', body: blob }, 600000)
}

/** h3svc 健康快照（原样透传；前端只挑它认识的字段） */
export interface H3Replica {
  device?: string
  waiting?: number
  load?: number
  current?: string | null
  claimed_by?: string | null
  models_loaded?: boolean
}

export interface H3Gpu {
  /** 副本号（= pipeline_cards 里的号） */
  replica?: number
  device?: string
  /** 物理卡号 */
  index?: number | null
  name?: string
  vramTotal?: number
  /** 此刻空闲显存（字节）；旧服务不报，undefined */
  vramFree?: number | null
  loaded?: boolean
}

export interface H3Health {
  ok: boolean
  service?: string
  version?: string
  uptime_s?: number
  queue?: { waiting?: number; current?: string | null }
  replicas?: H3Replica[]
  gpus?: H3Gpu[]
  cuda_devices?: Array<{ index?: number; name?: string; vramTotal?: number; vramFree?: number | null }>
  jobs?: Record<string, number>
  pipelines?: string[]
  paths?: Record<string, string>
  device?: string
  devices?: string[]
  dtype?: string
  models_loaded?: boolean
}

/** 探一台 h3svc：在线状态、副本（= 卡）、它自己的队列长度 */
export async function runHealth(baseUrl: string): Promise<H3Health> {
  const qs = baseUrl ? `?base=${encodeURIComponent(baseUrl)}` : ''
  return await api<H3Health>(`run/health${qs}`, undefined, 8000)
}

/** `/v1/models` 里的一条 LoRA 文件 */
export interface H3LoraFile {
  name: string
  bytes?: number
}

/**
 * 一台 h3svc 报告的运行能力：模型配置面板的候选全部来自这里。
 *
 * 多台服务各自装的东西不一样 —— 模型 / LoRA / Star7 加速 / 参数枚举都由
 * **当前这台**回答，前端不再扫本机磁盘、也不再问 ComfyUI。
 */
export interface H3Capabilities {
  /** 这台服务上报的 unet 文件名（模型文件下拉直接用它，不分种类） */
  model_files?: string[]
  attention_backends?: string[]
  vae?: string[]
  /** 文本编码器后端：native（原生 Qwen3-VL）/ pk（Qwen3.5 donor + Plato's Key） */
  te_backends?: string[]
  samplers?: string[]
  schedulers?: string[]
  upscale_modes?: string[]
  defaults?: Record<string, unknown>
  limits?: Record<string, unknown>
}

export interface H3Models {
  ok: boolean
  models_dir?: string
  loras?: H3LoraFile[]
  capabilities?: H3Capabilities
  checkpoints?: Record<string, unknown>
  generation_ready?: boolean
  missing_required?: string[]
}

/** 读这台 h3svc 的模型 / LoRA / 参数清单 */
export async function runModels(baseUrl: string): Promise<H3Models> {
  const qs = baseUrl ? `?base=${encodeURIComponent(baseUrl)}` : ''
  return await api<H3Models>(`run/models${qs}`, undefined, 30000)
}

export interface RunGpuInfo {
  index: number
  name: string
  memoryTotal: number
  memoryUsed: number
  util: number
}

export interface RunGpuCard {
  /** 物理卡号（目标机自己的编号） */
  index: number
  /** 副本号：选卡勾选写进 pipeline_cards 的就是它 */
  replica: number
  device: string
  name: string
  vramTotal: number
  /** 此刻空闲显存（字节）；目标服务不报时为 null */
  vramFree?: number | null
  loaded: boolean
}

export interface RunGpuView {
  online: boolean
  /** h3svc 暴露了几个副本（= 可选的卡数） */
  visible: number
  devices: RunGpuCard[]
  /** 目标机全部可见物理卡（比 devices 多 = 有卡没被服务用上） */
  physical: Array<{ index: number; name: string; vramTotal: number; vramFree?: number | null }>
  exposed: number
}

export interface RunGpuSnapshot {
  ok: boolean
  reason: string
  gpus: RunGpuInfo[]
  h3: RunGpuView
  base: string
}

/**
 * 选卡面板的数据：本机物理卡（nvidia-smi）+ h3svc 此刻的副本。
 *
 * h3svc 的 /v1/health 只报设备串（cuda:0），没有显存与利用率 —— 那部分只能
 * 由本机 nvidia-smi 补；服务没起时也照样能看见本机插了几张。
 */
export async function runGpus(base: string): Promise<RunGpuSnapshot> {
  const qs = base ? `?base=${encodeURIComponent(base)}` : ''
  return await api<RunGpuSnapshot>(`run/gpus${qs}`, undefined, 12000)
}

/** 清 h3svc 的临时缓存（不动产物/段/已存 latent），和「提交前清缓存」对应 */
export async function runClearCache(base: string): Promise<{ cleared?: Record<string, unknown> }> {
  const qs = base ? `?base=${encodeURIComponent(base)}` : ''
  return await api<{ cleared?: Record<string, unknown> }>(
    `run/cache/clear${qs}`,
    jsonInit('POST', {}),
    120000
  )
}

/** 某次提交的「配方」：h3 任务里那份 series 请求体 */
export interface RunRecipe {
  baseUrl: string
  h3JobId: string
  params: Record<string, unknown>
}

/** 取配方；查不到返回 null（服务重启 / 任务被清理过，调用方要给退路） */
export async function runRecipe(id: string): Promise<RunRecipe | null> {
  try {
    return await api<RunRecipe>(`run/jobs/${encodeURIComponent(id)}/recipe`, undefined, 15000)
  } catch {
    return null
  }
}

export interface RunExportRequest {
  mode?: 'piecewise' | 'continuous' | string
  source?: string
  indices?: number[]
}

export interface RunExportFile {
  name: string
  url?: string
  bytes?: number
  segments?: number[]
}

export interface RunExportResult {
  files?: RunExportFile[]
  skipped?: Array<Record<string, unknown>>
  mode?: string
  source?: string
  export_dir?: string
}

/** 触发一次导出（h3svc 自己拼片）；产物 url 已换成本后端的取片地址 */
export async function runExport(id: string, req: RunExportRequest = {}): Promise<RunExportResult> {
  const res = await api<RunExportResult>(
    `run/jobs/${encodeURIComponent(id)}/export`,
    jsonInit('POST', req),
    300000
  )
  if (base) {
    for (const f of res.files ?? []) {
      if (f.url?.startsWith('/')) f.url = `${base}${f.url}`
    }
  }
  return res
}

export interface RunExportSegment {
  index: number
  hasClip: boolean
  hasFrames: boolean
  hasLatent: boolean
  frames: number
  clipSize: number
  clipMtime: number
  exportable: boolean
  stale: boolean
  reason?: string | null
}

export interface RunExportStatus {
  job_id: string
  kind: string
  segments: RunExportSegment[]
  exportable_count: number
  source?: string
  available_source?: string
  partial?: boolean
}

/** 分段可导出状态（交付页的段选择器靠它，不必自己探文件） */
export async function runExportStatus(
  id: string,
  opts: { source?: string; indices?: number[] } = {}
): Promise<RunExportStatus> {
  const qs = new URLSearchParams()
  if (opts.source) qs.set('source', opts.source)
  if (opts.indices?.length) qs.set('indices', opts.indices.join(','))
  const text = qs.toString()
  const tail = text ? `?${text}` : ''
  return await api<RunExportStatus>(
    `run/jobs/${encodeURIComponent(id)}/export/status${tail}`,
    undefined,
    60000
  )
}

export interface RunSecondSampleSegment {
  index: number
  hasLatent: boolean
  hasTextCond: boolean
  hasSecondLatent: boolean
  canSecondSample: boolean
  continuityFromPrev: boolean
}

export interface RunSecondSampleStatus {
  job_id: string
  kind: string
  segments: RunSecondSampleSegment[]
  sampleable_count: number
  partial?: boolean
}

/** 哪些段还能「仅二采」（要求一采 latent 还在盘上） */
export async function runSecondSampleStatus(
  id: string,
  opts: { indices?: number[] } = {}
): Promise<RunSecondSampleStatus> {
  const qs = opts.indices?.length ? `?indices=${encodeURIComponent(opts.indices.join(','))}` : ''
  return await api<RunSecondSampleStatus>(
    `run/jobs/${encodeURIComponent(id)}/second-sample${qs}`,
    undefined,
    60000
  )
}

/** 后端给的产物 url 是相对路径；开发态（前端 5173 / 后端 8787）要补上后端地址 */
function withJobBaseUrl(job: RunJob): RunJob {
  if (!base) return job
  for (const o of job.outputs ?? []) {
    if (o.url?.startsWith('/')) o.url = `${base}${o.url}`
  }
  return job
}

export async function runListJobs(episodeId = ''): Promise<RunJob[]> {
  const qs = episodeId ? `?episode=${encodeURIComponent(episodeId)}` : ''
  const res = await api<{ jobs?: RunJob[] }>(`run/jobs${qs}`, undefined, 10000)
  return (res.jobs ?? []).map(withJobBaseUrl)
}

export async function runSubmitJob(body: RunSubmitBody): Promise<RunJob> {
  const job = await api<RunJob>('run/jobs', jsonInit('POST', body), 30000)
  return withJobBaseUrl(job)
}

export async function runJobAction(id: string, action: 'interrupt' | 'refresh'): Promise<RunJob> {
  const job = await api<RunJob>(
    `run/jobs/${encodeURIComponent(id)}/${action}`,
    jsonInit('POST', {}),
    action === 'refresh' ? 30000 : 10000
  )
  return withJobBaseUrl(job)
}

export async function runForgetJob(id: string): Promise<void> {
  await api(`run/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function runClearFinished(): Promise<number> {
  const res = await api<{ removed?: number }>('run/clear-finished', jsonInit('POST', {}))
  return Number(res.removed ?? 0)
}

export async function runWatchStatus(): Promise<RunWatchStatus | null> {
  try {
    return await api<RunWatchStatus>('run/watch', undefined, 6000)
  } catch {
    return null
  }
}

/* ------------------------- 段产物台账（后台同步的真相源） ------------------------- *
 * 结果不在浏览器里探：后台把多台 ComfyUI 的分段状态同步进自己的台账，前端只
 * 登记「这一集问哪份时间线、哪几台机器」，然后按 revision 读变化。
 * ------------------------------------------------------------------ */

export interface ProductPassState {
  hasClip: boolean
  hasFrames: boolean
  hasLatent: boolean
  stale: boolean
  /** 取片地址（已换成本后端的 `/api/run/file`）；没有片子时为空 */
  url?: string
  /** h3svc 上的文件名 */
  filename?: string
  bytes?: number
  /** 这一遍出自哪次任务（分组导出 / 留档要靠它） */
  jobId?: string
  h3JobId?: string
  base?: string
}

export interface ProductSegmentState {
  index: number
  first: ProductPassState
  second: ProductPassState
  sample: { hasLatent: boolean; hasSecondLatent: boolean; canSecondSample: boolean }
  /** 这一段最近一次产物所属的 runwatch 任务 / h3svc 任务 / 机器 */
  jobId: string
  h3JobId: string
  base: string
  /** 这一跑实际走的二采档（off / pair / direct） */
  secondStage?: string
}

export interface ProductScope {
  key: string
  episodeId: string
  baseUrl: string
  bases: string[]
  workflowName: string
  nodeId: string
  timelineHash: string
  /** 这份时间线一共几段（任务与台账按它对齐） */
  segmentTotal: number
  segments: ProductSegmentState[]
  revision: number
  syncedAt: number
  changedAt: number
  servedBase: string
  pending: boolean
  retryAfter: number
  errors: Record<string, string>
  probeError: string
}

export interface ProductsSnapshot {
  changed: boolean
  revision: number
  syncedAt: number
  syncing: boolean
  scopes?: ProductScope[]
}

export interface ProductsRegisterBody {
  episodeId: string
  baseUrl: string
  /** 所有可连的 ComfyUI 后端（服务清单 + 绑定 + 上次任务），后台逐台检测 */
  bases: string[]
  workflowName: string
  nodeId: string
  timeline: string
}

/** 登记/更新这一集的缓存目录；返回后台此刻的快照（可能还没同步完） */
export function productsRegister(body: ProductsRegisterBody): Promise<ProductScope> {
  return api<ProductScope>('segment-products/register', jsonInit('POST', body), 10000)
}

/** 读台账；since 是上次看到的 revision，没变化只回 changed=false */
export function productsSnapshot(
  episodeId: string,
  since = -1,
  key = ''
): Promise<ProductsSnapshot> {
  const qs = new URLSearchParams({ episode: episodeId, since: String(since) })
  if (key) qs.set('key', key)
  return api<ProductsSnapshot>(`segment-products?${qs.toString()}`, undefined, 10000)
}

/** 手动「重新探测」：把同步排进后台队列，不在浏览器里干等 ComfyUI */
export function productsSync(body: { key?: string; episodeId?: string }): Promise<{ queued: number }> {
  return api<{ queued: number }>('segment-products/sync', jsonInit('POST', body), 10000)
}

/* --------------------------- 聚合模型队列（后端串行跑） --------------------------- */

/**
 * 出图 / 配音 / 写文本的唯一入口。
 *
 * 原来这三件事是浏览器直连 8790 的一个长请求：切页面、刷新、关标签就把请求
 * 掐了 —— 卡上明明还在跑，结果却没人收，界面只能一直转「正在出图」。交给后端
 * 之后浏览器只下单和读状态；一次只让一条占卡也是在这里保证的（单卡装卸权重
 * 比采样还贵，并发提交只会互相挤下去）。
 */
function withHubBaseUrl(job: HubJob): HubJob {
  if (!base) return job
  for (const o of job.outputs ?? []) {
    if (o.url?.startsWith('/')) o.url = `${base}${o.url}`
  }
  return job
}

export async function hubListJobs(episodeId = ''): Promise<HubJob[]> {
  const qs = episodeId ? `?episode=${encodeURIComponent(episodeId)}` : ''
  const res = await api<{ jobs?: HubJob[] }>(`hub/jobs${qs}`, undefined, 10000)
  return (res.jobs ?? []).map(withHubBaseUrl)
}

export async function hubGetJob(id: string): Promise<HubJob | null> {
  try {
    return withHubBaseUrl(await api<HubJob>(`hub/jobs/${encodeURIComponent(id)}`, undefined, 10000))
  } catch {
    return null
  }
}

export async function hubSubmit(body: HubSubmitBody): Promise<HubJob> {
  // 参考图是几兆的 base64，下单这一发不能按首屏那 8 秒的超时算
  const job = await api<HubJob>('hub/jobs', jsonInit('POST', body), 120000)
  return withHubBaseUrl(job)
}

export async function hubCancelJob(id: string): Promise<HubJob> {
  const job = await api<HubJob>(`hub/jobs/${encodeURIComponent(id)}/cancel`, jsonInit('POST', {}), 10000)
  return withHubBaseUrl(job)
}

/** 产物已经登记成素材，回来打勾（同一张图不该进素材库两次） */
/** 每成功登记一份产物就打一次勾；后端累计到整条完成才置 applied */
export async function hubMarkApplied(
  id: string,
  files?: string[],
  result?: boolean
): Promise<void> {
  await api(
    `hub/jobs/${encodeURIComponent(id)}/applied`,
    jsonInit('POST', { ...(files ? { files } : {}), ...(result ? { result: true } : {}) }),
    10000
  )
}

export async function hubForgetJob(id: string): Promise<void> {
  await api(`hub/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function hubClearFinished(): Promise<number> {
  const res = await api<{ removed?: number }>('hub/clear-finished', jsonInit('POST', {}))
  return Number(res.removed ?? 0)
}

export async function hubWatchStatus(): Promise<HubWatchStatus | null> {
  try {
    return await api<HubWatchStatus>('hub/watch', undefined, 6000)
  } catch {
    return null
  }
}

/**
 * 本机聚合服务有哪些模型 —— 由后端去 GET `/models`。
 *
 * Key 随请求带上但不落盘：它可能只存在这一次会话里（sessionOnly），
 * 后端查 providers.json 是查不到的；本地服务一般不校验，带上只是兼容。
 */
export async function hubListModels(baseUrl: string, apiKey: string): Promise<string[]> {
  const res = await api<{ models?: string[] }>(
    'llm/models',
    jsonInit('POST', { baseUrl, apiKey }),
    30000
  )
  return res.models ?? []
}

/**
 * 取一份队列产物的字节。
 *
 * 只有两种时候真要取：界面上要放预览/试听，以及音频要测时长。
 * 落库不再把字节传回后端 —— 文件本来就在项目素材目录里。
 */
export async function hubOutputBlob(url: string): Promise<Blob> {
  if (!url) throw new Error('产物没有地址')
  const full = /^https?:/i.test(url) ? url : `${base}${url}`
  const res = await fetch(full, { credentials: 'include' })
  if (!res.ok) throw new Error(`取不到产物：HTTP ${res.status}`)
  return await res.blob()
}
