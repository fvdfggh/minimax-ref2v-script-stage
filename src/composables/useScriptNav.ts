/**
 * 剧本台 ⇄ 运行台：记住剧本台切走时的位置。
 *
 * 顶部「剧本台」以前是写死的 `to="/"`，所以从运行台点回来一定落在项目列表 ——
 * 上一秒还在第 3 集「⑤ 交付」配模板，切去看一眼任务再回来，集和阶段全没了。
 * 现在把「最后一次停留在剧本台的地址」记下来，导航直接回那里。
 *
 * 边界：
 *   - 只记 library / series / workbench 三条路由；运行台（studio）不覆盖它，
 *     所以在运行台里怎么切列表、怎么点详情，都不会把记忆冲掉。
 *   - 阶段 tab / 项目页子视图是组件本地 ref，不进 URL，单独按 id 记会话快照。
 *     流水线阶段本来就写进 project.stage（后端持久化），但「主体登记 / 白模 /
 *     同步」三页刻意不进 stage，只有这份快照能留住。
 *   - 用 sessionStorage 兜住「人在运行台时刷新页面」。读不到（单测的 node 环境、
 *     隐私模式、配额满）就退回纯内存，功能不打折，只是刷新后回项目列表。
 *   - 弹窗、滚动位置、未提交草稿、选中的任务详情由 App.vue 的 KeepAlive 保住：
 *     组件实例根本不销毁，切回来原样。这份快照现在只负责实例确实重建的场合
 *     （刷新、缓存被 LRU 淘汰、换浏览器会话）。配套见 composables/keepAliveView.ts：
 *     失活实例的后端订阅、轮询、路由身份都按激活态停住，不会在后台串数据。
 */
import { ref } from 'vue'

export type SeriesPane = 'episodes' | 'subjects'

const SCRIPT_ROUTE_NAMES = new Set(['library', 'series', 'workbench'])
const KEY_PATH = 'script-stage:last-script-path'
const KEY_TABS = 'script-stage:workbench-tabs'
const KEY_PANES = 'script-stage:series-panes'

function readStore(key: string): string | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return null
    return window.sessionStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStore(key: string, value: string): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return
    window.sessionStorage.setItem(key, value)
  } catch {
    // 隐私模式 / 配额满：下面的内存 ref 仍然有效
  }
}

function readMap(key: string): Record<string, string> {
  const raw = readStore(key)
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, string>
  } catch {
    return {}
  }
}

/** 模块级单例：router 与各个视图 import 到的是同一份状态 */
const tabs = ref<Record<string, string>>(readMap(KEY_TABS))
const panes = ref<Record<string, SeriesPane>>(readMap(KEY_PANES) as Record<string, SeriesPane>)

/** 顶部「剧本台」链接的目标；初次进入（或记忆被清掉）仍是项目列表 */
export const lastScriptPath = ref(readStore(KEY_PATH) || '/')

/** 顶部一级导航的高亮口径：剧本台侧三条路由都算「剧本台」 */
export function isScriptRoute(name: unknown): boolean {
  return typeof name === 'string' && SCRIPT_ROUTE_NAMES.has(name)
}

/** router.afterEach 调用：只有剧本台侧的导航才更新记忆 */
export function rememberScriptRoute(route: { name: unknown; fullPath: string }): void {
  if (!isScriptRoute(route.name) || !route.fullPath) return
  lastScriptPath.value = route.fullPath
  writeStore(KEY_PATH, route.fullPath)
}

/** 每集最后停留的阶段 tab（含不进 project.stage 的三页） */
export function workbenchTabOf(episodeId: string): string | null {
  return tabs.value[episodeId] ?? null
}

export function rememberWorkbenchTab(episodeId: string, tab: string): void {
  if (!episodeId || tabs.value[episodeId] === tab) return
  tabs.value = { ...tabs.value, [episodeId]: tab }
  writeStore(KEY_TABS, JSON.stringify(tabs.value))
}

/** 每个项目页最后停留的子视图：各集 / 主体管理 */
export function seriesPaneOf(seriesId: string): SeriesPane {
  return panes.value[seriesId] ?? 'episodes'
}

export function rememberSeriesPane(seriesId: string, pane: SeriesPane): void {
  if (!seriesId || panes.value[seriesId] === pane) return
  panes.value = { ...panes.value, [seriesId]: pane }
  writeStore(KEY_PANES, JSON.stringify(panes.value))
}

/** 退出登录：别把上一个账号的集 id 带给下一个人 */
export function clearScriptNav(): void {
  lastScriptPath.value = '/'
  tabs.value = {}
  panes.value = {}
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return
    window.sessionStorage.removeItem(KEY_PATH)
    window.sessionStorage.removeItem(KEY_TABS)
    window.sessionStorage.removeItem(KEY_PANES)
  } catch {
    // 忽略：内存已经清干净了
  }
}
