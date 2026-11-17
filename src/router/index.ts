import { createRouter, createWebHashHistory } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { rememberScriptRoute } from '@/composables/useScriptNav'

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: '/login',
      name: 'login',
      component: () => import('@/views/LoginView.vue'),
      // keepAlive:false → App.vue 走不缓存分支；登出时借此清空所有已缓存的页面实例
      meta: { public: true, keepAlive: false }
    },
    {
      path: '/',
      name: 'library',
      component: () => import('@/views/LibraryView.vue')
    },
    {
      path: '/s/:id',
      name: 'series',
      component: () => import('@/views/SeriesView.vue'),
      props: true
    },
    {
      path: '/p/:id',
      name: 'workbench',
      component: () => import('@/views/WorkbenchView.vue'),
      props: true
    },
    /**
     * 镜头模板：与剧本台平级的工作面。
     *
     * 页内只有一个模块「模板」，所以不拆子路由 —— 试拍台走 ?t=<id>，人数档走 ?c=<n>。
     * 库里是**两类**模板：白模模板（站位+机位，不依赖模型）与提示词模板（一句话，
     * 交给模型执行，含库内 284 条）。两者不可互相折算，见 domain/shotTemplate 顶部。
     * KeepAlive 的 key 只认路由名（见 composables/keepAliveView），换 query 不重建
     * 实例，白模引擎、播放头、正在改的草稿都留着；代价是地址栏的 t 要自己跟着
     * 激活态对齐（见 TemplatesView）。
     */
    {
      path: '/templates',
      name: 'templates',
      component: () => import('@/views/TemplatesView.vue')
    },
    /**
     * 角色预演台：与「镜头模板」分开的独立台子 —— 台上**只有角色，没有场景**。
     *
     * 模板台的白模舞台摆的是模板班子（固定替身），换不到本段真人；剧本台的
     * 白模预演又必须带环境（它回答"这一拍在什么空间里发生"）。把模板机位套到
     * 本段主体上、抽干净的参考白模帧，需要这个中间工作面。
     */
    {
      path: '/previs',
      name: 'previs',
      component: () => import('@/views/PrevisView.vue')
    },
    /**
     * 运行台：ComfyUI 运行 / 聚合模型运行 两个并列任务列表，
     * 用 ?view= 指定当前块（见 views/StudioView.vue 顶部说明）。
     */
    {
      path: '/studio',
      name: 'studio',
      component: () => import('@/views/StudioView.vue')
    },
    // 旧入口全部保留：交付页、右下角浮窗、首页的历史跳转不用改语义。
    // 工作流控制台与运行状态页已撤掉，一律落到 ComfyUI 任务列表。
    { path: '/console', redirect: { name: 'studio', query: { view: 'comfy' } } },
    { path: '/run', redirect: { name: 'studio', query: { view: 'comfy' } } },
    { path: '/status', redirect: { name: 'studio', query: { view: 'comfy' } } },
    { path: '/:pathMatch(.*)*', redirect: '/' }
  ]
})

/**
 * 全局登录守卫。
 *
 * 第一次导航先问一次后端「我是谁」（会话在 HttpOnly cookie 里，前端读不到），
 * 之后 ready=true 就不再问 —— 否则每切一次 tab 都多一个请求。
 *
 * 未登录一律回 /login，并记下原本要去的地址，登录后原地返回。
 */
router.beforeEach(async (to) => {
  const auth = useAuthStore()
  if (!auth.ready) await auth.refresh()

  if (to.name === 'login') {
    return auth.isLoggedIn ? { path: '/' } : true
  }
  if (to.meta.public) return true
  if (!auth.isLoggedIn) {
    return {
      name: 'login',
      query: to.fullPath && to.fullPath !== '/' ? { next: to.fullPath } : {}
    }
  }
  return true
})

/**
 * 记住「最后一次停留在剧本台的地址」。
 *
 * 只记 library / series / workbench（判断在 useScriptNav 里），所以人在运行台时
 * 怎么切列表、点详情、改 ?view= 都不会把记忆冲掉。顶部「剧本台」链接读的就是
 * 它 —— 切走之前站在第 3 集「⑤ 交付」，切回剧本台还站在那儿。
 *
 * 用 afterEach 而不是某个组件里 watch route：组件会被卸载，挂在路由上才不会漏。
 * 重定向（/run → /studio?view=comfy）拿到的是最终路由，不是原始地址。
 */
router.afterEach((to) => {
  rememberScriptRoute(to)
})

export default router
