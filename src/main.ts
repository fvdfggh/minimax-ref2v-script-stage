import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { createDiscreteApi } from 'naive-ui'
import App from './App.vue'
import router from './router'
import './styles/global.css'
import { setBackendWriteSink, UNAUTHORIZED_EVENT } from './core/backend'
import { useAuthStore } from './stores/auth'
import { useSyncStore } from './stores/sync'

/**
 * 兜底错误出口。
 * 之前组件事件里的异步错误只会变成一句空白的 "Uncaught (in promise)"，
 * 这里把真实错误名 + message + 触发位置吐出来，方便定位。
 *
 * `max: 3`：同时最多挂三条。naive 默认不限，出错风暴时（轮询、渲染循环各自报一次）
 * 能堆出几百条 toast，每条都参与布局 —— 页面就是被这些提示按住的。
 */
const { message } = createDiscreteApi(['message'], {
  messageProviderProps: { max: 3 }
})

/*
 * 弹之前先过两道闸：同一句话冷却 + 总量预算。
 *
 * 痛点是「ComfyUI 没连上」这类错：它会在探测、轮询、渲染里反复触发，文案里
 * 还带着变化的地址/耗时。只按"完全一样才算重复"是挡不住的 —— 结果是 toast
 * 越刷越多、连接越排越长，用户看到的就是整页卡死。这里改成按前缀去重 +
 * 每 10 秒最多 5 条，多出来的只进控制台。
 */
const TOAST_COOL_MS = 15_000
/** 「连不上 / 超时」是预期状态，界面上本来就有指示灯，弹得更克制 */
const TOAST_COOL_NET_MS = 60_000
const TOAST_BUDGET_MS = 10_000
const TOAST_BUDGET = 5
const NET_HINTS = ['连不上', '转发超时', '没返回', 'Failed to fetch']
const shownAt = new Map<string, number>()
let budgetStart = 0
let budgetUsed = 0
let suppressed = 0

function toastKey(where: string, text: string): string {
  // 地址、数字、id 这类会变的部分去掉，剩下的才是"同一件事"
  const rough = `${where}｜${text}`
    .replace(/https?:\/\/\S+/g, 'URL')
    .replace(/\d+(\.\d+)?/g, '#')
    .slice(0, 140)
  return rough
}

function describe(err: unknown): string {
  if (err == null) return '未知错误（值为 null / undefined）'
  if (err instanceof Error) {
    return `${err.name || 'Error'}: ${err.message || '(无 message)'}`
  }
  if (typeof err === 'object') {
    const e = err as { name?: string; message?: string; code?: number }
    const parts = [
      e.name,
      e.message,
      e.code != null ? `code=${e.code}` : ''
    ].filter((x): x is string => !!x)
    if (parts.length) return parts.join(' · ')
    try {
      return JSON.stringify(err)
    } catch {
      return String(err)
    }
  }
  return String(err)
}

function report(err: unknown, where: string): void {
  console.error(`[剧本台] ${where}`, err)
  const text = describe(err)
  const at = Date.now()

  const key = toastKey(where, text)
  const net = NET_HINTS.some((h) => text.includes(h))
  const cool = net ? TOAST_COOL_NET_MS : TOAST_COOL_MS
  if (at - (shownAt.get(key) ?? 0) < cool) return

  if (at - budgetStart > TOAST_BUDGET_MS) {
    budgetStart = at
    budgetUsed = 0
  }
  if (budgetUsed >= TOAST_BUDGET) {
    suppressed += 1
    return
  }

  if (shownAt.size > 200) {
    for (const [k, t] of shownAt) if (at - t > TOAST_COOL_NET_MS) shownAt.delete(k)
    if (shownAt.size > 400) shownAt.clear()
  }

  shownAt.set(key, at)
  budgetUsed += 1
  const tail = suppressed ? `（另有 ${suppressed} 条同类错误已折叠，见控制台）` : ''
  if (suppressed) suppressed = 0
  message.error(`${where} → ${text}${tail}`, { duration: 8000, closable: true })
}

const app = createApp(App)
const pinia = createPinia()
app.use(pinia)
app.use(router)

/**
 * 所有写库都从 HttpTable 走，这里挂一个全局出口：
 * 谁改了哪张表、哪几行，同步总线立刻知道。
 * 不挂的话，「数据变了」只能靠每个调用点自己记得上报 —— 迟早漏。
 */
setBackendWriteSink((write) => useSyncStore(pinia).noteLocal(write))

app.config.errorHandler = (err, _instance, info) => {
  report(err, `组件错误(${info})`)
}

window.addEventListener('unhandledrejection', (e) => {
  e.preventDefault()
  report(e.reason, '未处理的异步错误')
})

window.addEventListener('error', (e) => {
  if (e.error) report(e.error, '全局错误')
})

/**
 * 会话失效（后端回 401）→ 清登录态 + 回登录页。
 *
 * 为什么会过期：cookie 14 天到期、管理员改了密码/删了账号、或者后端换了台机器。
 * 不处理的话页面会挂着一堆「后端 401」的报错卡片，用户根本不知道该干什么。
 */
window.addEventListener(UNAUTHORIZED_EVENT, () => {
  const auth = useAuthStore()
  auth.markExpired()
  const current = router.currentRoute.value
  if (current.name === 'login') return
  void router.replace({
    name: 'login',
    query: current.fullPath && current.fullPath !== '/' ? { next: current.fullPath } : {}
  })
})

app.mount('#app')
