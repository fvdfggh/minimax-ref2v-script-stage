<script setup lang="ts">
/**
 * 「本段产物」：挂在交付页每一段的详情顶部。
 *
 * 产物不是独立一摊东西，它属于**这一段** —— 所以这里只画这一段的一采/二采，
 * 两个操作（重跑这段 / 导出这段）就只作用于这一段：一采重跑单段是日常操作，
 * 勾选不扩链，上游没一起跑时这一段会沿用上一次留在缓存里的末帧作参考
 * （`useSegmentProducts.pickForRun`）。只有二采才按整条链补齐。
 */
import { computed } from 'vue'
import { NButton, NTag } from 'naive-ui'
import type { SegmentProduct } from '@/stores/outputs'
import { passLabelText, passToneOf, posterUrl } from '@/domain/productDisplay'
import type { ResultStatus } from '@/domain/insertion'

const props = defineProps<{
  row: SegmentProduct | null
  loading?: boolean
  /**
   * 这一轮探测到底问到了没有。
   *
   * false ⇒ 下面那两个「未渲染」是**假的**：不是"没有片"，是"没问到"
   * （典型场景：284 段一次探测要 60 秒，HTTP 先超时了）。
   * 把"没问到"画成"没有"，用户就会以为整集白跑 —— 这正是他截图里的样子。
   */
  probed?: boolean
  hint?: string
  /** 这一段在组合页那边的结果状态：已失效 / 待重跑时这里也要说一声 */
  result?: ResultStatus | null
}>()

defineEmits<{
  (e: 'run'): void
  (e: 'export'): void
}>()

const known = computed(() => props.probed !== false)
const firstLabel = computed(() =>
  props.row && known.value ? passLabelText(props.row.first, 'first') : '未探测'
)
const secondLabel = computed(() =>
  props.row && known.value ? passLabelText(props.row.second, 'second', props.row.canSecondSample) : '未探测'
)

/** 两个采样都还没有成片：这时候画两个 16:9 的空白框，只是在占屏 */
const hasAnyClip = computed(() => !!props.row && (props.row.first.hasClip || props.row.second.hasClip))
</script>

<template>
  <section class="prod-block">
    <div class="pb-head">
      <span class="pb-title">本段产物</span>
      <template v-if="row">
        <n-tag size="tiny" :type="passToneOf(row.first)" :bordered="false">
          一采 {{ firstLabel }}
        </n-tag>
        <n-tag size="tiny" :type="passToneOf(row.second)" :bordered="false">
          二采 {{ secondLabel }}
        </n-tag>
        <n-tag v-if="row.first.stale || row.second.stale" size="tiny" type="warning" :bordered="false">
          内容已改，缓存是旧渲染
        </n-tag>
        <n-tag
          v-if="result && (result.state === 'stale' || result.state === 'voided')"
          size="tiny"
          type="error"
          :bordered="false"
          :title="result.reason"
        >
          {{ result.state === 'voided' ? '成片已失效' : '待重跑' }}
        </n-tag>
        <!-- 还在探测时不能说"缓存里还没有成片"：那是把"还没问"说成"问过了没有" -->
        <span v-if="loading" class="pb-none-inline">正在读缓存…</span>
        <span v-else-if="row && !known" class="pb-none-inline">
          还没探到缓存（探测超时/失败）· 点上方「重新探测」
        </span>
        <span v-else-if="row && !hasAnyClip" class="pb-none-inline">
          缓存里还没有成片 · 先跑一采
        </span>
        <span class="muted mono" style="font-size: var(--fs-base)">
          {{ row.frames }}f · {{ row.seconds.toFixed(1) }}s
        </span>
      </template>
      <span v-else class="muted" style="font-size: var(--fs-base)">
        {{ loading ? '正在读缓存…' : hint || '这一段的缓存对不上当前段表' }}
      </span>
      <div class="row" style="gap: 4px; margin-left: auto">
        <n-button
          size="tiny"
          quaternary
          :disabled="!row"
          title="按交付页的「统一运行参数」重跑：只跑这一段；若它引用上段且上游这次不跑，会沿用上一次的末帧作参考"
          @click="$emit('run')"
        >
          重跑这段
        </n-button>
        <n-button
          size="tiny"
          quaternary
          :disabled="!row || loading"
          :title="
            loading
              ? '正在探测这一段的产物'
              : row
                ? '把这一个段的成片写到导出目录（只复制缓存，不重新渲染）'
                : '这一段现在没有成片：先跑一采，或检查缓存目录'
          "
          @click="$emit('export')"
        >
          导出这段
        </n-button>
      </div>
    </div>

    <!--
      都还没出片时，这里不再单开一行虚线框。
      头部的「一采 未渲染 / 二采 未渲染」已经把情况说完了，那句话唯一多出来的
      信息是"先跑一采"这个下一步 —— 并进头部当小字即可，省下的是一整行高度。
    -->
    <div v-if="row && hasAnyClip" class="pb-passes">
      <div class="pb-pass">
        <div class="pb-pass-head">
          <span>一采</span>
          <a v-if="row.first.hasClip" :href="row.firstUrl" target="_blank" rel="noreferrer">打开</a>
        </div>
        <video
          v-if="row.first.hasClip"
          :src="posterUrl(row.firstUrl)"
          controls
          playsinline
          preload="metadata"
        />
        <div v-else class="pb-empty">{{ firstLabel }}</div>
      </div>

      <div class="pb-pass">
        <div class="pb-pass-head">
          <span>二采</span>
          <a v-if="row.second.hasClip" :href="row.secondUrl" target="_blank" rel="noreferrer">打开</a>
        </div>
        <video
          v-if="row.second.hasClip"
          :src="posterUrl(row.secondUrl)"
          controls
          playsinline
          preload="metadata"
        />
        <div v-else class="pb-empty">{{ secondLabel }}</div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.prod-block {
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel-2, var(--panel-2));
  padding: 4px 9px 5px;
  margin-bottom: 8px;
}
.pb-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 6px;
}
.pb-title {
  font-size: 12.5px;
  font-weight: 600;
}
/* 没成片时头部就是全部内容：底部不留空 */
.pb-head:last-child {
  margin-bottom: 0;
}
.pb-none-inline {
  font-size: var(--fs-base);
  color: var(--muted);
  white-space: nowrap;
}
/* 窄窗里头部已经排满（两个 tag + 帧数 + 两个按钮）：这句是锦上添花，先让它退场 */
@media (max-width: 1300px) {
  .pb-none-inline {
    display: none;
  }
}
.pb-passes {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 10px;
}
.pb-pass {
  min-width: 0;
}
.pb-pass-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: var(--fs-base);
  color: var(--muted);
  margin-bottom: 4px;
}
.pb-pass-head a {
  color: var(--accent);
  text-decoration: none;
}
.pb-pass video {
  /* 按自身比例缩，不硬框成扁盒子（否则左右留黑边，像被压窄了） */
  display: block;
  width: 100%;
  height: auto;
  max-height: 220px;
  margin: 0 auto;
  object-fit: contain;
  background: #000;
  border: 1px solid var(--line);
  border-radius: 6px;
}
.pb-empty {
  width: 100%;
  aspect-ratio: 16 / 9;
  max-height: 200px;
  min-height: 88px;
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 0 10px;
  font-size: var(--fs-base);
  color: var(--muted);
  border: 1px dashed var(--line);
  border-radius: 6px;
  background: var(--panel);
}
</style>
