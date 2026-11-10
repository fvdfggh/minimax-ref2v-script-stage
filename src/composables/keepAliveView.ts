/**
 * 路由视图保活的配套件（App.vue 的 <KeepAlive> 用它）。
 *
 * 为什么不能只套一层 KeepAlive 就完事：
 *
 *  1. `useRoute()` 是**全局**注入的响应式对象，被缓存（失活）的实例也一样跟着
 *     当前地址变。工作台里 `watch(route.params.id)` 会在人在运行台时触发，
 *     拿一个空 id 或别的集 id 重跑 boot，把缓存实例的数据冲掉，甚至把
 *     project.stage 写到错的集上。所以缓存视图必须「冻结自己的身份」。
 *  2. onMounted 只跑一次、onUnmounted 不再跑，定时器 / 后端订阅 / 全局忙碌
 *     遮罩会在切走之后继续跑。这些必须改成随 onActivated / onDeactivated 启停。
 *  3. 缓存 key 只认路由名：运行台用 `?view=` 切两个列表是同一页内部的视图切换；
 *     集 id 也不能进 key，因为阶段组件读的是全局 `project.current`，按集各存
 *     一份实例会让失活那份把草稿写到当前集上（见 routeCacheKey 的说明）。
 *
 * 这里不碰业务：组件实例、DOM、ref、草稿、滚动位置都原样留着，只管「什么时候
 * 该跑后台活」。非 KeepAlive 环境（单测、将来某个页面单独挂载）初始态就是激活，
 * 行为跟改造前一致。
 */
import {
  computed,
  onActivated,
  onDeactivated,
  onMounted,
  onUnmounted,
  ref,
  watch,
  type Ref
} from 'vue'
import { useRoute } from 'vue-router'

/** 供 routeCacheKey 使用的最小路由形状（完整 RouteLocation 天然兼容） */
export interface CacheRouteLike {
  name?: unknown
  path?: string
  params?: Record<string, unknown>
  meta?: Record<string, unknown>
  /** 保留这个字段只为类型兼容真实 RouteLocation；key 计算刻意不读它 */
  query?: unknown
}

/**
 * 缓存键：只认路由名，故意不含 params / query / hash。
 *
 * 不含 query 是显然的：运行台用 `?view=` 切两个列表，那是页内切换。
 * 不含 id 是有意的：工作台各阶段组件都从**全局 project.current** 取集 id
 * （useSegmentProducts 的 episodeId 就是 project.current?.id），给每一集各缓存
 * 一份实例的话，失活那份在切走时存草稿会写到当前激活的集上 —— 数据串台。
 * 所以 /p/:id 全程只有一个工作台实例，换集时由 useViewRouteId 更新 id 并
 * 重新 boot，行为和改造前 Vue Router 复用组件时一致。
 *
 * 保活针对的是「剧本台 ⇄ 运行台」这类跨工作面切换：同一个集回来时实例、
 * DOM、草稿、滚动、展开态全在。
 */
export function routeCacheKey(route: CacheRouteLike): string {
  return String(route.name ?? route.path ?? '')
}

/** 登录页不进缓存：登出时这条分支会卸掉整个 KeepAlive，顺手清空上一个账号的实例 */
export function shouldCacheRoute(route: CacheRouteLike): boolean {
  return route.meta?.keepAlive !== false
}

/**
 * 失活时忽略地址栏的参数变化；重新激活时只认自己那份 key 对应的 id。
 * 抽成纯函数是为了能单测「切到别的集不会改写缓存实例」这条口径。
 */
export function nextRouteId(current: string, incoming: string, active: boolean): string {
  if (!active || !incoming) return current
  return incoming
}

/** 当前组件实例是否处于激活状态（挂载即激活；缓存失活时置 false） */
export function useViewActive(): Ref<boolean> {
  const active = ref(true)
  onActivated(() => {
    active.value = true
  })
  onDeactivated(() => {
    active.value = false
  })
  return active
}

/**
 * 缓存视图专用的路由 id：只在实例激活时跟随地址栏。
 * 返回的是普通 ref，不再是一个跟着全局 route 飘的 computed。
 */
export function useViewRouteId(param = 'id'): Ref<string> {
  const route = useRoute()
  const active = useViewActive()
  const id = ref(String(route.params[param] ?? ''))
  watch(
    [() => String(route.params[param] ?? ''), active],
    ([incoming]) => {
      id.value = nextRouteId(id.value, incoming, active.value)
    }
  )
  // 从别的页面直接跳到 /p/另一集 时，路由参数变化会早于 onActivated 到达：
  // watch 那一刻 active 还是 false，会被上面的守卫略过。激活时再对齐一次，
  // 否则页面会显示上一集的数据。
  onActivated(() => {
    id.value = nextRouteId(id.value, String(route.params[param] ?? ''), true)
  })
  return id
}

/**
 * 「现在该不该跑后台活」——激活 且 该视图自己可见。
 * 运行台两张列表是 v-show 常驻的，靠 enabled 区分当前是哪一张；
 * 整个运行台失活时外层 activated 会让两张一起停下。
 */
export function shouldPoll(active: boolean, enabled: boolean): boolean {
  return active && enabled
}

/**
 * 受激活态约束的秒级时钟（列表里「跑了多久 / 几秒前」用）。
 * 失活立刻 clearInterval，回来再起并补一次当前时间；卸载时兜底清理。
 */
export function useViewClock(enabled?: Ref<boolean>, ms = 1000): Ref<number> {
  const now = ref(Date.now())
  const active = useViewActive()
  const gate = computed(() => shouldPoll(active.value, enabled?.value ?? true))
  let timer: ReturnType<typeof setInterval> | null = null

  function sync(): void {
    if (gate.value) {
      now.value = Date.now()
      if (!timer) timer = setInterval(() => (now.value = Date.now()), ms)
    } else if (timer) {
      clearInterval(timer)
      timer = null
    }
  }

  watch(gate, sync)
  onMounted(sync)
  onUnmounted(() => {
    if (timer) clearInterval(timer)
    timer = null
  })
  return now
}
