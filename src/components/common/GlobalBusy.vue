<script setup lang="ts">
/**
 * 全局加载遮罩：有事在做的时候，把整屏挡住。
 *
 * 要解决的是一件事：交付页一进去字段是空的，得等三处异步（参考图 blob、
 * 工作流/运行/缓存绑定 + 三路缓存探测、留档清单）回来才填上。空壳期间人看不出
 * 「还没好」，点了生图 / 生音频，拿到的就是空字段 —— 跑完几十分钟才发现配错。
 * 按钮级 loading 挡不住这种坑，因为按钮和它要读的数据不是一回事。
 *
 * 汇总口径（谁在跑就读谁，不另存一份状态）：
 *   busy store   —— 交付页首次加载、打导演包、下单那几秒这类还在浏览器里等回来的活
 *   outputs.exporting —— 导出成片
 *
 * **出图与写文本不在这份口径里**（以前在）。它们现在交给后端的聚合模型队列
 * （`server/hubwatch.py`）：一次只让一条占卡，产物直接落盘，跑完由队列 store
 * 登记进素材库。既然关掉页面它照样走完，就没有理由为它把整个应用按住 ——
 * 原来锁全屏的代价是「出图十几分钟，谁都别想动」，现在行内写着「排队中 · 第 N 位 /
 * 正在生成」，进度看右下角浮窗或「运行状态」页。
 *
 * 仍然锁的：交付页首次读字段（`deliver-boot`）、打导演包、向 ComfyUI 下单那几秒
 * （`deliver-submit` / `deliver-redo`）—— 前两者是「数据还没齐」，后两者还没拿到
 * prompt_id，重复点会真下两单。
 *
 * 配音、音色设计 / 固化也**不再锁**：它们排进同一条聚合队列（音色在单卡上照样
 * 是一条占卡），试听也是。面板里只剩行内一句「排队中 · 第 N 位 / 正在设计」，
 * 关掉抽屉那三条候选照样跑完、写回主体。
 *
 * 登录页不挡：那边本来没数据在跑。
 */
import { computed, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { NSpin } from 'naive-ui'
import { useBusyStore } from '@/stores/busy'
import { useOutputsStore } from '@/stores/outputs'

const route = useRoute()
const busy = useBusyStore()
const outputs = useOutputsStore()

/** 正在等的东西，一条一句话 */
const items = computed(() => {
  const out: string[] = [...busy.list]
  if (outputs.exporting) out.push('正在导出成片')
  return out
})

const show = computed(() => items.value.length > 0 && route.name !== 'login')

/* 等了多久：超过 8 秒才显，免得一闪而过也跳个数字 */
const waited = ref(0)
let timer: ReturnType<typeof setInterval> | null = null
watch(show, (on) => {
  if (!on) {
    waited.value = 0
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    return
  }
  waited.value = 0
  timer = setInterval(() => {
    waited.value += 1
  }, 1000)
})
onUnmounted(() => {
  if (timer) clearInterval(timer)
})
</script>

<template>
  <div v-if="show" class="gb" role="status" aria-live="polite">
    <div class="gb-box">
      <n-spin size="large" />
      <div class="gb-main">{{ items[0] }}</div>
      <div v-if="items.length > 1" class="gb-more">还有 {{ items.length - 1 }} 项在等：{{ items.slice(1).join(' / ') }}</div>
      <div v-if="waited >= 8" class="gb-wait">已等 {{ waited }} 秒</div>
      <div class="gb-hint">这一步走完之前，页面里的操作都先停一停，免得改到一半的数据被覆盖。</div>
    </div>
  </div>
</template>

<style scoped>
/*
 * 3000：项目里自己写的最高层是 1500，naive 的抽屉 / 弹窗在 2000 上下 ——
 * 这层要盖住的正是它们，所以必须再高一层。
 */
.gb {
  position: fixed;
  inset: 0;
  z-index: 3000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(250, 251, 252, 0.78);
  backdrop-filter: blur(1.5px);
  cursor: progress;
}
.gb-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  max-width: 420px;
  padding: 20px 26px 18px;
  text-align: center;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--r-lg, 12px);
  box-shadow: var(--shadow-1, 0 8px 28px rgba(0, 0, 0, 0.12));
}
.gb-main {
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
}
.gb-more,
.gb-wait {
  font-size: var(--fs-base);
  color: var(--muted);
}
.gb-wait {
  font-variant-numeric: tabular-nums;
}
.gb-hint {
  font-size: var(--fs-base);
  line-height: 1.6;
  color: var(--muted-3);
}
</style>
