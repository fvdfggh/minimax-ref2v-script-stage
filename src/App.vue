<script setup lang="ts">
import { watch } from 'vue'
import { NConfigProvider, NDialogProvider, NMessageProvider, zhCN, dateZhCN } from 'naive-ui'
import type { GlobalThemeOverrides } from 'naive-ui'
import RunStatusDock from '@/components/run/RunStatusDock.vue'
import GlobalBusy from '@/components/common/GlobalBusy.vue'
import { useAuthStore } from '@/stores/auth'
import { useHubStore } from '@/stores/hub'
import { routeCacheKey, shouldCacheRoute } from '@/composables/keepAliveView'

/*
 * 聚合模型队列：登录之后就开始读。
 *
 * 挂在这里而不是某个页面，因为它管的是「后台在不在干活」：出图下单之后用户
 * 立刻切页、关掉弹窗，产物落地的那一刻得有人把它登记进素材库 —— 那个「有人」
 * 就是这个 store 的轮询，不能跟着哪个组件一起被卸载。
 * 未登录不读：必然 401，还会把「队列不可用」的错误显示出来。
 */
const auth = useAuthStore()
const hub = useHubStore()

watch(
  () => auth.isLoggedIn,
  (yes) => {
    if (!yes) return
    void hub.load()
  },
  { immediate: true }
)

/*
 * 关于 template 根节点上的 class="app-root"：
 *
 * naive-ui 的 ConfigProvider 会渲染一层 <div class="n-config-provider">，这层 div 没有高度。
 * 而 #app 是 height: 100%、页面组件也写 height: 100%，CSS 规定百分比高度遇到
 * 「高度由内容决定」的父级时会退化成 auto —— 高度链会在这里断掉：
 * 页面组件被内容撑高 → main 失去约束 → 整页变成 body 滚动（表头和左右两栏一起滚）。
 *
 * 修法是给这层 div 补上 height: 100%（见 styles/global.css 的 .app-root）。
 * 这里刻意不用 ConfigProvider 的 abstract 属性：abstract 会让它直接渲染 slot、
 * 不再产生 DOM，虽然文档上说只影响 render，但它动的是全局组件树，
 * 实测会连带影响样式挂载。补一行 CSS 更保守，效果一样，风险为零。
 *
 * 同理，注释不要写在 <template> 顶层 —— 那会让 SFC 从单根变成 Fragment 根。
 */
/*
 * Naive UI 主题覆盖 —— 和 styles/global.css 的令牌一一对应。
 *
 * 这里有三个"不许各写一套"的东西：主色、圆角、状态色。
 * 之前 n-button 是 naive 默认蓝、n-tag 一套色、自定义 CSS 又是另一套蓝，
 * 同一个页面里能出现四五种蓝。现在颜色只从下面这几个值来，
 * 改主题只改这里 + global.css 的 :root，别的地方不用动。
 */
const themeOverrides: GlobalThemeOverrides = {
  common: {
    // 主色
    primaryColor: '#3b6ef5',
    primaryColorHover: '#2f5cd6',
    primaryColorPressed: '#23448f',
    primaryColorSuppl: '#3b6ef5',
    // 状态色（对齐 --ok / --warn / --err）
    infoColor: '#3b6ef5',
    successColor: '#2f9e6f',
    warningColor: '#d89614',
    errorColor: '#d64545',
    // 圆角
    borderRadius: '8px',
    borderRadiusSmall: '6px',
    // 字
    fontSize: '14px',
    fontFamily:
      "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif",
    textColorBase: '#1f2430',
    textColor1: '#1f2430',
    textColor2: '#3d4555',
    textColor3: '#74808f',
    // 线 / hover 底
    borderColor: '#e5e7eb',
    dividerColor: '#e5e7eb',
    hoverColor: '#eef1f5',
    // 阴影分三档，和 --shadow-1/2/3 一致
    boxShadow1: '0 1px 2px rgba(16, 24, 40, 0.06)',
    boxShadow2: '0 1px 2px rgba(16, 24, 40, 0.06), 0 4px 12px rgba(16, 24, 40, 0.05)',
    boxShadow3: '0 8px 28px rgba(16, 24, 40, 0.12)'
  },
  /*
   * 按钮：三档必须一眼分得开。
   *
   * naive 的默认值有三个"隐形"：
   *   color:            '#0000'  ← 普通按钮全透明，只剩一根 #e5e7eb 的边
   *   colorQuaternary:  '#0000'  ← 130 多处行内操作连边都没有，纯文字
   *   colorTertiary:    浅到和 panel-2 同色
   * 它们压在白卡上就是"看不见可以点"。这里给每档一个真实底色：
   *
   *   primary     蓝填充（naive 自带，只补投影，见 global.css）
   *   普通按钮     近白底 + 明确的灰边 → hover 转浅蓝底 + 主色边
   *   quaternary  冷灰蓝底（#dde6f5），和 panel-2 差两档 → hover 加深
   *   text        仍然透明，只给真正的文字链接用
   *
   * 注意 quaternary 在 naive 里不渲染 border 节点（showBorder 为 false），
   * 所以它靠底色区分，不要指望描边 —— 底色就必须够深，不能用 #eef2f8。
   */
  Button: {
    borderRadiusTiny: '6px',
    borderRadiusSmall: '6px',
    borderRadiusMedium: '8px',
    fontWeight: '600',
    /* 2026-11-17：按钮文字整体上调半号、tiny 加高 2px。
       界面上 90% 的操作是 size="tiny"，原来 12px/22px 在同一行正文旁边
       读起来像注释而不像按钮。加高不会把工具条挤爆（都允许折行）。 */
    fontSizeTiny: '12px',
    fontSizeSmall: '12.5px',
    fontSizeMedium: '13.5px',
    heightTiny: '24px',
    heightSmall: '30px',

    /* 普通按钮（没有 type 的那些） */
    color: '#f6f8fc',
    colorHover: '#e7eefc',
    colorPressed: '#d8e4fa',
    colorFocus: '#f6f8fc',
    border: '1px solid #c6d2e4',
    borderHover: '1px solid #3b6ef5',
    borderPressed: '1px solid #2f5cd6',
    borderFocus: '1px solid #b6c6e6',
    textColor: '#232a38',
    textColorHover: '#1d3f9e',
    textColorPressed: '#173889',

    /* 行内小操作（quaternary / tertiary / secondary） */
    colorQuaternary: '#d8e3f9',
    colorQuaternaryHover: '#c3d6fa',
    colorQuaternaryPressed: '#b0c8f7',
    colorTertiary: '#d8e3f9',
    colorTertiaryHover: '#c3d6fa',
    colorTertiaryPressed: '#b0c8f7',
    colorSecondary: '#d8e3f9',
    colorSecondaryHover: '#c3d6fa',
    colorSecondaryPressed: '#b0c8f7',
    /* 这几档以前字色跟着 naive 默认走（接近正文黑），压在蓝灰底上分不出
       "这是一颗按钮"；统一收到 click-ink（#1d3f9e）。 */
    textColorQuaternary: '#1d3f9e',
    textColorQuaternaryHover: '#173889',
    textColorQuaternaryPressed: '#12306f',
    textColorTertiary: '#1d3f9e',
    textColorTertiaryHover: '#173889',
    textColorTertiaryPressed: '#12306f',
    textColorSecondary: '#1d3f9e',
    textColorSecondaryHover: '#173889',
    textColorSecondaryPressed: '#12306f'
  },
  Input: {
    borderRadius: '8px'
  },
  Select: {
    peers: {
      InternalSelection: { borderRadius: '8px' },
      InternalSelectMenu: { borderRadius: '10px' }
    }
  },
  Card: {
    borderRadius: '10px'
  },
  Dialog: {
    borderRadius: '12px'
  },
  Tag: {
    borderRadius: '6px'
  },
  Popover: {
    borderRadius: '8px'
  },
  Tooltip: {
    borderRadius: '6px'
  },
  Checkbox: {
    borderRadius: '4px'
  }
}
</script>

<template>
  <n-config-provider
    class="app-root"
    :theme-overrides="themeOverrides"
    :locale="zhCN"
    :date-locale="dateZhCN"
  >
    <n-message-provider>
      <n-dialog-provider>
        <!--
          视图保活：从运行台切回剧本台，不再把整个工作台连根卸载重建。
          阶段 tab、展开的面板、弹窗、滚动位置、没提交的草稿、选中的任务详情
          都留在实例里 —— 上一版只记了「地址 + 阶段」，那些内容还是会被销毁。

          key 只认路由名，连集 id 都不带：运行台 ?view= 是页内切换；而工作台
          各阶段组件读的是全局 project.current，按集各存一份实例会让失活那份
          把草稿写到当前集上。换集沿用同一实例重新读数据，详见 keepAliveView.ts。

          登录页走 v-if 那条不缓存的分支，切过去时 KeepAlive 自身被卸载，
          顺手清空所有缓存实例 —— 登出之后不会留下上一个账号的页面内容。
          代价与配套见 composables/keepAliveView.ts：onUnmounted 不再触发，
          各视图的定时器 / 后端订阅 / 路由身份都改成按激活态启停。
        -->
        <router-view v-slot="{ Component, route }">
          <component
            :is="Component"
            v-if="!shouldCacheRoute(route)"
            :key="routeCacheKey(route)"
          />
          <keep-alive v-else :max="12">
            <component :is="Component" :key="routeCacheKey(route)" />
          </keep-alive>
        </router-view>
        <!--
          全局运行状态浮窗：挂在路由之外，所以切页面也跟着走。
          它内部按路由自己决定显不显示（登录页和运行页不显示）。
        -->
        <RunStatusDock />
        <!--
          全局加载遮罩：和上面同一个理由挂在路由之外 —— 交付页在等异步字段、
          别处在跑模型的时候，切到哪个 tab 都该继续挡着，而不是切走就漏了。
        -->
        <GlobalBusy />
      </n-dialog-provider>
    </n-message-provider>
  </n-config-provider>
</template>
