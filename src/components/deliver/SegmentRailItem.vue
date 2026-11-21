<script setup lang="ts">
/**
 * 段轨道里的一行。
 *
 * 从 StageDeliver.vue 里拆出来的：那段模板在一个 5000 行的组件里，284 段
 * 每段 3 个 naive-ui 复选框，任何一次响应式变化都要把整条列表的 vnode 重造
 * 一遍。拆成组件 + 定高之后，列表可以只挂视口里那十几行（见 SegmentRailList）。
 *
 * 这里刻意**不读任何 store**：所有状态由父层算好传进来（含产物文案 hint），
 * 这样行组件本身没有订阅，父层给的 props 不变就完全不重渲。
 */
import { computed } from 'vue'
import { NCheckbox } from 'naive-ui'
import { alignMiniMaxFrameCount } from '@/domain/pack'
import type { SegmentView } from '@/stores/assembly'

const props = defineProps<{
  view: SegmentView
  index: number
  /** 总段数（末段没有下一段可对齐） */
  total: number
  /** 正在编辑的那一段 */
  active: boolean
  /** 这次要跑/要导出 */
  picked: boolean
  /** 与上一段同属一条链（引用上段） */
  linked: boolean
  /** 产物状态文案（父层预计算，避免每行再线性查找一遍） */
  hint: { text: string; tone: string }
  /** 下一段是否已经出片（决定「对齐下段」的风险提示） */
  nextProduced: boolean
}>()

const emit = defineEmits<{
  activate: [index: number]
  pick: [index: number]
  refPrev: [index: number, value: boolean]
  alignNext: [index: number, value: boolean]
}>()

const pad2 = (n: number) => String(n).padStart(2, '0')

/** 导演包会按家族网格重新对齐帧数，这里跟着算一次（纯函数，很便宜） */
const packedFrames = computed(() => alignMiniMaxFrameCount(props.view.frames, props.view.refPrev))
const framesShifted = computed(() => packedFrames.value !== props.view.frames)

const framesTitle = computed(() => {
  const base = `${props.view.frames} 帧 · ${props.view.refPrev ? '17k（引用上段）' : '5+17k（独立段）'} 家族`
  return framesShifted.value
    ? `${base}；导演包按该网格重新对齐为 ${packedFrames.value} 帧`
    : `${base}；导演包导出帧长一致`
})

/** 没手动设过、但接缝自动判成顺接 ⇒ 勾选框走横线，别让人以为「没勾 = 不焊」 */
const alignAutoOn = computed(
  () => props.view.alignToNext === undefined && props.view.nextSeam?.continuityToNext === true
)

const errorCount = computed(() => props.view.issues.filter((x) => x.level === 'error').length)

/**
 * 「对齐下段」但下一段还没出片：首跑必然这样，勾了会让节点在 Phase 1 之前中止。
 *
 * 原来这行是段内独立的一行红字，会把行高撑高 —— 虚拟滚动要定高，改成一个
 * 胶囊挂在状态区，完整说明放 title。信息没丢，位置更紧。
 */
const alignRisk = computed(() => props.view.alignToNext === true && !props.nextProduced)
</script>

<template>
  <div
    class="panel seg-item"
    :class="{ on: active, picked }"
    @click="emit('activate', index)"
  >
    <div class="seg-main">
      <n-checkbox
        class="seg-cb"
        :checked="picked"
        size="small"
        @click.stop
        @update:checked="emit('pick', index)"
      />
      <span class="seg-no mono">seg{{ pad2(index + 1) }}</span>
      <span
        v-if="index > 0 && linked"
        class="seg-ref"
        :title="`引用上段：生成时用 seg${pad2(index)} 的末帧当参考，两段同属一条链`"
      >
        ↳
      </span>
      <span
        v-if="view.alignToNext === true"
        class="seg-align"
        title="对齐下段：本段尾帧焊接到下一段首帧（导演节点接缝锥形重绘）"
      >
        ⇥
      </span>
      <span class="seg-tags">
        <span v-if="view.over" class="tag-chip err">超限</span>
        <span
          v-else-if="view.nextSeam?.kind === 'transition'"
          class="tag-chip warn"
        >
          {{ view.nextSeam.blackFallback ? '黑屏' : '转场' }}
        </span>
        <span v-if="alignRisk" class="tag-chip warn" title="下一段还没出片：首跑请关掉「对齐下段」">
          未出片
        </span>
        <span v-if="errorCount" class="tag-chip seg-errc">{{ errorCount }} 错</span>
        <span class="tag-chip seg-prod" :class="hint.tone">{{ hint.text }}</span>
      </span>
      <!-- 帧长跟着家族即时重算；17k 家族导出会被 H3 向上对齐，这里也标出来 -->
      <span class="seg-frames mono" :title="framesTitle">
        {{ view.frames }}f<span v-if="framesShifted" class="seg-frames-shift">→{{ packedFrames }}</span>
      </span>
    </div>

    <!--
      挂在这一段的选段框下面：所有段常驻展示，改哪段就写哪段。
      两个连接选项竖排、各占一行并靠右对齐；帧长家族标签留在左侧，
      不跟选项抢位置。
    -->
    <div class="seg-opts" @click.stop>
      <span class="seg-opt-fam" :class="{ 'is-ref': view.refPrev }" :title="framesTitle">
        {{ view.refPrev ? '17k' : '5+17k' }}
      </span>
      <div class="seg-opt-stack">
        <n-checkbox
          size="small"
          :checked="view.refPrev"
          :disabled="index === 0"
          :title="index === 0 ? '首段没有上一段可引用' : '用上一段末帧起画，帧长落在 17k 家族'"
          @update:checked="(val: boolean) => emit('refPrev', index, val)"
        >
          <span class="seg-opt-lb">引用上段</span>
        </n-checkbox>
        <n-checkbox
          size="small"
          :checked="view.alignToNext === true"
          :indeterminate="alignAutoOn"
          :disabled="index === total - 1"
          :title="
            index === total - 1
              ? '末段没有下一段可对齐'
              : alignAutoOn
                ? '没手动设过：接缝自动判成顺接，焊接开启时会跟着对齐。勾一次再取消可明确关闭'
                : '把本段尾帧焊接到下一段首帧'
          "
          @update:checked="(val: boolean) => emit('alignNext', index, val)"
        >
          <span class="seg-opt-lb">对齐下段</span>
        </n-checkbox>
      </div>
    </div>
  </div>
</template>

<style scoped>
/*
 * 段行是定高的 —— 虚拟滚动按固定行高算偏移，行高一飘就会错位。
 * 所以这里不写死 height，而是让内容天然落在 68px 里：
 * 两行（main 18 + stack 37）+ padding 10 + gap 3 + 上下边框 2。
 * 真测出来有偏差时，列表那边会按第一行的 offsetHeight 校准一次。
 */
.seg-item {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 3px;
  min-width: 0;
  padding: 5px 7px;
  /* 行间距算进虚拟列表的行高里（measure() 会把它加上） */
  margin-bottom: 3px;
  border-radius: 6px;
  box-shadow: none;
  cursor: pointer;
  overflow: hidden;
  contain: layout paint;
  transition: background 0.12s, border-color 0.12s, box-shadow 0.12s;
}
/* 上行仍坚守一行：折行会让"紧凑"直接失效 */
.seg-main {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex-wrap: nowrap;
  overflow: hidden;
}
.seg-item:hover {
  border-color: var(--click-line);
  background: var(--click-bg);
}
/* 正在编辑的段：用本页的身份色（琥珀）标一条左边线 */
.seg-item.on {
  border-color: var(--stage, var(--accent));
  background: var(--stage-soft, var(--accent-soft));
  box-shadow: inset 2px 0 0 var(--stage, var(--accent));
}
/* 勾选是"这次要跑/要导出"的标记，和"正在编辑"要能一眼分开：给蓝条 */
.seg-item.picked {
  box-shadow: inset 3px 0 0 var(--accent);
  border-color: var(--accent);
}
.seg-item.on.picked {
  box-shadow: inset 3px 0 0 var(--accent);
}
.seg-cb {
  flex: 0 0 auto;
}
.seg-no {
  flex: 0 0 auto;
  font-size: var(--fs-base);
  font-weight: 700;
  letter-spacing: -0.2px;
  color: var(--text);
}
.seg-frames {
  flex: 0 0 auto;
  margin-left: auto;
  font-size: var(--fs-sm);
  color: var(--muted-2);
  white-space: nowrap;
}
/* 万一帧长不在本段家族的网格上：紧跟帧数标出对齐目标值，完整说明挂 title */
.seg-frames-shift {
  margin-left: 2px;
  color: var(--warn-ink);
  font-size: var(--fs-sm);
}
/* 状态胶囊一行排开，不折行；挤不下时先截断最右边的（段号/帧数永远看得见） */
.seg-tags {
  display: flex;
  align-items: center;
  gap: 3px;
  flex: 1 1 auto;
  flex-wrap: nowrap;
  min-width: 0;
  overflow: hidden;
}
/* 清单里的胶囊比正文小一档：一行要同时装下「超限 / 错 / 未渲染」 */
.seg-item .tag-chip {
  flex: 0 0 auto;
  padding: 0 4px;
  font-size: var(--fs-sm);
  line-height: 15px;
}
.seg-errc {
  background: var(--err-soft);
  color: var(--err-ink);
}
.seg-prod.success {
  background: var(--ok-soft);
  color: var(--ok-ink);
}
.seg-prod.warning {
  background: var(--warn-soft);
  color: var(--warn-ink);
}
.seg-prod.default {
  background: var(--panel-3);
  color: var(--label);
}
/* 引用上段：段名旁边一个箭头，说清"这一段要吃上一段的末帧"（完整解释挂 title） */
.seg-ref {
  flex: 0 0 auto;
  padding: 1px 3px;
  border-radius: 999px;
  background: var(--warn-soft);
  color: var(--warn-ink);
  font-size: var(--fs-sm);
  line-height: 1;
  white-space: nowrap;
}
/* 对齐下段：与 ↳ 并列，冷色区分「焊接下一段」而不是「引用上一段」 */
.seg-align {
  flex: 0 0 auto;
  padding: 1px 3px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-size: var(--fs-sm);
  line-height: 1;
  white-space: nowrap;
}

/* 下行：两个连接选项竖排、各占一行并靠右；家族 chip 留在左侧空位 */
.seg-opts {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
  flex-wrap: nowrap;
  padding-left: 1px;
}
/* 竖排两行：align-items:flex-end 让 checkbox 右缘对齐，文字长短不一也不参差 */
.seg-opt-stack {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
  margin-left: auto;
}
.seg-opt-stack :deep(.n-checkbox) {
  margin-right: 0;
  height: 18px;
}
.seg-opt-lb {
  font-size: var(--fs-sm);
  color: var(--text);
  white-space: nowrap;
}
.seg-opt-fam {
  flex: 0 0 auto;
  font-size: var(--fs-sm);
  padding: 0 4px;
  border-radius: 999px;
  background: var(--panel);
  border: 1px solid var(--line);
  color: var(--label);
  white-space: nowrap;
}
.seg-opt-fam.is-ref {
  background: var(--warn-soft);
  border-color: var(--warn-line);
  color: var(--warn-ink);
}
</style>
