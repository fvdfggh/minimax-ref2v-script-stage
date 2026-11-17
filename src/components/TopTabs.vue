<script setup lang="ts">
/**
 * 顶层导航（剧本台 / 运行台）。
 *
 * ★ 2026-11-06：运行台页内现在是「ComfyUI 运行 / 聚合模型运行」两个并列
 *   列表 pill（见 StudioView.vue）。工作流控制台与运行状态两个旧入口已撤掉。
 *
 * 「在跑」的两个数字分开显示：视频任务由 server/runwatch.py 盯、聚合模型
 * 调用由 server/hubwatch.py 盯，是两条独立队列 —— 合成一个数字会让人误以为
 * 它们排在同一条队里。两条都归后端管，切页面、刷浏览器都照样跑。
 *
 * ★ 样式契约：
 *   1. 一级导航一律下划线 + 文字，页内子视图用 pill（n-radio-button）。
 *   2. ★ 所有视图切换控件（本组件、阶段 tab、页内 pill、任务筛选）一律从页面
 *      左侧起排；右侧只放动作按钮。以前项目页/工作台把本组件挂在右上角的按钮组
 *      里、运行台把两个列表 pill 放在右上角，而阶段 tab / 子视图切换在左下角，
 *      切个视图要在屏幕两头找。现在四个页面统一：品牌或返回 → 一级导航 →
 *      页内切换 →（留白）→ 动作按钮。
 */
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import UserMenu from './UserMenu.vue'
import { useRunStore } from '@/stores/run'
import { useHubStore } from '@/stores/hub'
import { isScriptRoute, lastScriptPath } from '@/composables/useScriptNav'

const route = useRoute()
const run = useRunStore()
const hub = useHubStore()

/** 两条队列各算各的，不合并成一个「在跑 N」 */
const comfyRunning = computed(() => run.running.length)
const hubRunning = computed(() => hub.active.length)

function active(path: string): boolean {
  // 项目列表 / 项目页 / 某一集的工作台都属于「剧本台」这一侧，全都要高亮。
  // 以前只认 library，回到 /p/xxx 时顶部两个 tab 都不亮。
  if (path === '/') return isScriptRoute(route.name)
  return route.path.startsWith(path)
}
</script>

<template>
  <nav class="top-tabs">
    <!--
      回剧本台 = 回切走时的那一处，而不是一律回项目列表。
      lastScriptPath 只被剧本台侧的导航更新，所以从运行台点回来落点稳定。
    -->
    <router-link :to="lastScriptPath" class="tt-item" :class="{ on: active('/') }">剧本台</router-link>
    <!--
      「镜头模板」夹在剧本台与运行台之间：它管的是"怎么拍"的知识 —— 白模模板
      与提示词模板两类，和剧本台（故事内容）、运行台（跑任务）是三个不同的工作面。
    -->
    <router-link to="/templates" class="tt-item" :class="{ on: active('/templates') }">
      镜头模板
    </router-link>
    <!--
      角色预演台：独立于模板 tab。台上只有角色、没有场景 —— 摆站位、套机位、
      抽干净的参考白模帧。它不属于"库"，所以不塞进 /templates 的页内视图。
    -->
    <router-link to="/previs" class="tt-item" :class="{ on: active('/previs') }">
      角色预演
    </router-link>
    <router-link to="/studio" class="tt-item" :class="{ on: active('/studio') }">
      运行台
      <span v-if="comfyRunning" class="tt-live" :title="`ComfyUI 在跑 ${comfyRunning} 条`">
        视频 {{ comfyRunning }}
      </span>
      <span v-if="hubRunning" class="tt-live tt-live-hub" :title="`聚合模型在跑 ${hubRunning} 条`">
        模型 {{ hubRunning }}
      </span>
    </router-link>
    <UserMenu />
  </nav>
</template>

<style scoped>
.top-tabs {
  display: flex;
  align-items: stretch;
  height: 100%;
  flex: 0 0 auto;
}
.tt-item {
  display: flex;
  align-items: center;
  padding: 0 13px;
  font-size: 13.5px;
  color: var(--muted);
  text-decoration: none;
  border-bottom: 2px solid transparent;
  transition: color 0.12s, border-color 0.12s;
  /* 工作台头部塞了 7 个阶段 tab，窄窗口会把这几个词折成两行 */
  white-space: nowrap;
}
.tt-item:hover {
  color: var(--text);
}
.tt-item.on {
  color: var(--text);
  font-weight: 500;
  border-bottom-color: var(--accent);
}
/* 在跑的数量：不抢下划线的位置，挂在文字右上角一点 */
.tt-live {
  margin-left: 4px;
  padding: 0 5px;
  font-size: 10.5px;
  line-height: 15px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-variant-numeric: tabular-nums;
}
/* 第二条队列用中性色，和视频那个蓝底一眼分开 */
.tt-live-hub {
  background: var(--hover);
  color: var(--text);
}
</style>
