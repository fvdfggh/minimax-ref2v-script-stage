<script setup lang="ts">
/**
 * 段轨道列表：只挂视口里那十几行。
 *
 * 为什么自己做而不是上库：只需要「等高的竖列表 + 一个滚动容器」，二十行代码
 * 的事；项目一直不引运行时依赖，为这个装 vue-virtual-scroller 不划算。
 *
 * 行高先按估计值算，第一行挂上去后按真实 offsetHeight 校准一次 —— 这样字体
 * 换了、胶囊多了几个，偏移也不会飘。真正要求行高一致的是段行自己（
 * SegmentRailItem 里把「未出片」提示从独立一行改成了胶囊，就是为了这个）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import SegmentRailItem from './SegmentRailItem.vue'
import { virtualWindow } from '@/domain/virtualWindow'
import type { SegmentView } from '@/stores/assembly'

const props = defineProps<{
  views: SegmentView[]
  activeIndex: number
  pickedSet: Set<number>
  /** 每段是否与上一段同链（长度与 views 一致） */
  linked: boolean[]
  /** 每段的产物状态文案（父层预计算，行内不再线性查找） */
  hints: Array<{ text: string; tone: string }>
  /** 每段的下一段是否已出片 */
  producedNext: boolean[]
  /** 交付页是否真的显示着：失活时整条列表不建，别让 284 行跟着别的 tab 一起 patch */
  enabled: boolean
}>()

const emit = defineEmits<{
  activate: [index: number]
  pick: [index: number]
  refPrev: [index: number, value: boolean]
  alignNext: [index: number, value: boolean]
}>()

/** 视口外多留几行，快速滚动时不会看见空白 */
const OVERSCAN = 4
/** 行高估计值（两行内容 + padding + 间距），挂载后按真实值校准 */
const EST_ROW = 72

const el = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
/** 先给个常见视口高度，等容器挂上再量 —— 不然首帧只渲染 overscan 那几行会闪一下 */
const viewportH = ref(640)
const rowH = ref(EST_ROW)

const total = computed(() => props.views.length)
const totalH = computed(() => total.value * rowH.value)

/** 只渲染视口 ± overscan 的那几行；上下用占位撑住总高度 */
const win = computed(() =>
  virtualWindow({
    scrollTop: scrollTop.value,
    viewportH: viewportH.value,
    rowH: rowH.value,
    total: total.value,
    overscan: OVERSCAN
  })
)
const start = computed(() => win.value.start)
const topPad = computed(() => win.value.topPad)
const botPad = computed(() => win.value.bottomPad)
const slice = computed(() => props.views.slice(win.value.start, win.value.end))

let rafId = 0
function onScroll(): void {
  if (rafId) return
  rafId = requestAnimationFrame(() => {
    rafId = 0
    scrollTop.value = el.value?.scrollTop ?? 0
  })
}

let ro: ResizeObserver | null = null

/** 按第一行的真实高度校准（含 margin-bottom，它也是间距的一部分） */
function measure(): void {
  const first = el.value?.querySelector('.seg-item') as HTMLElement | null
  if (!first) return
  const mb = parseFloat(getComputedStyle(first).marginBottom || '0') || 0
  const h = first.offsetHeight + mb
  if (h > 0 && Math.abs(h - rowH.value) > 0.5) rowH.value = h
}

/**
 * 容器是 v-if 的（失活时整条列表不建），所以观察器不能在 onMounted 里一次性挂：
 * 每次「建出来」都要重新接上，否则回来之后窗口缩放不再更新视口高度。
 */
function attach(): void {
  const box = el.value
  if (!box) return
  viewportH.value = box.clientHeight
  measure()
  ro?.disconnect()
  ro = new ResizeObserver(() => {
    viewportH.value = box.clientHeight
    measure()
  })
  ro.observe(box)
}

/** 保证第 i 段可见（切换激活段、从「过期段」跳过来时用） */
function scrollToIndex(i: number): void {
  const box = el.value
  if (!box || i < 0) return
  const top = i * rowH.value
  const bottom = top + rowH.value
  if (top < box.scrollTop) box.scrollTop = top
  else if (bottom > box.scrollTop + box.clientHeight) {
    box.scrollTop = bottom - box.clientHeight
    scrollTop.value = box.scrollTop
  }
}

onMounted(() => {
  attach()
})

onBeforeUnmount(() => {
  if (rafId) cancelAnimationFrame(rafId)
  ro?.disconnect()
  ro = null
})

// 行挂上去之后再量一次：首帧 offsetHeight 才是最终值
watch(
  () => props.enabled,
  async (on) => {
    if (!on) {
      ro?.disconnect()
      ro = null
      return
    }
    await nextTick()
    attach()
    scrollToIndex(props.activeIndex)
  }
)

watch(
  () => props.views.length,
  async () => {
    await nextTick()
    measure()
    // 段变少之后滚动位置可能越界：别停在空白处
    const box = el.value
    if (box && box.scrollTop > Math.max(0, totalH.value - box.clientHeight)) {
      box.scrollTop = Math.max(0, totalH.value - box.clientHeight)
      scrollTop.value = box.scrollTop
    }
  }
)

// 激活段被外部改掉（点过期段的段号跳转）时把它滚进来
watch(
  () => props.activeIndex,
  (i) => {
    const box = el.value
    if (!box) return
    const top = i * rowH.value
    if (top < box.scrollTop || top + rowH.value > box.scrollTop + box.clientHeight) {
      scrollToIndex(i)
    }
  }
)
</script>

<template>
  <div v-if="enabled" ref="el" class="seg-rail-list" @scroll.passive="onScroll">
    <div :style="{ height: `${topPad}px` }" />
    <SegmentRailItem
      v-for="(v, k) in slice"
      :key="v.group.id"
      :view="v"
      :index="start + k"
      :total="total"
      :active="start + k === activeIndex"
      :picked="pickedSet.has(start + k)"
      :linked="!!linked[start + k]"
      :hint="hints[start + k] ?? { text: '—', tone: 'default' }"
      :next-produced="!!producedNext[start + k]"
      @activate="(i: number) => emit('activate', i)"
      @pick="(i: number) => emit('pick', i)"
      @ref-prev="(i: number, val: boolean) => emit('refPrev', i, val)"
      @align-next="(i: number, val: boolean) => emit('alignNext', i, val)"
    />
    <div :style="{ height: `${botPad}px` }" />
    <div v-if="!total" class="rail-empty">还没有段</div>
  </div>
  <div v-else class="seg-rail-list" />
</template>

<style scoped>
.seg-rail-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 6px;
  /* 滚动时别把整页的布局也带着重排（不用 strict：会把尺寸也隔离掉，高度塌成 0） */
  contain: layout paint;
}
.rail-empty {
  font-size: var(--fs-base);
  color: var(--muted-2);
  padding: 8px 4px;
}
</style>
