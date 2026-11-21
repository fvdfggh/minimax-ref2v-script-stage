<script setup lang="ts">
/**
 * 模板卡墙 —— 中间主区。
 *
 * 左栏筛选出哪些要展示，这里把它们铺成卡片网格。每张卡：
 *   封面 = 收进本机的成片 gif（`backendTemplateGifUrl`）→ 白模整镜预演的
 *          动图（`backendTemplateAssetGifUrl`）→ 首帧静图 → 占位底。
 *   信息 = 名字 + 表达角标（模/词）+ 人数档 + 时长 + 验收进度。
 *
 * 白模模板以前在卡上永远是一块空白：它证明「这一镜怎么走」的产物是
 * 预演录像（`whiteClip`），而封面只认 `video`（AI 成片）与 `cover`（静帧）。
 * 现在录像也压成 gif 当封面 —— 与 AI 成片同一副形态，卡墙扫过去是一致的；
 * 压不出来（本机没 ffmpeg）再退回静帧，不假装能动。
 *
 * 网格不分组：左栏已经按表达/人数筛过了，这里再分段头是重复信息，
 * 卡片自己带角标和人数，扫一眼就够。
 */
import { ref } from 'vue'
import { NButton } from 'naive-ui'
import {
  CAST_LABEL,
  TEMPLATE_KINDS,
  catLabel,
  checksFor,
  type ShotTemplate
} from '@/domain/shotTemplate'
import { backendTemplateAssetGifUrl, backendTemplateGifUrl } from '@/core/backend'

const props = defineProps<{
  items: ShotTemplate[]
  activeId: string
  /** 已勾选的 id 列表（多选） */
  selectedIds: string[]
  /** 批量看板开着时关掉勾选：那一批已经定了，卡上再勾没有去处 */
  selectable?: boolean
}>()
const emit = defineEmits<{
  open: [id: string]
  'toggle-select': [id: string]
  'start-batch': []
  'clear-selection': []
}>()

function isSelected(id: string): boolean {
  return props.selectedIds.includes(id)
}

type CoverKind = 'gif' | 'img' | 'video'

/**
 * 封面：成片 gif → 白模预演动图 → 首帧静图。
 *
 * 三种产物各在一个字段里（见 domain/shotTemplate 的 TemplateTrial），
 * 以前只看前两个，白模模板录了整镜预演，卡上仍是一片空白。
 */
function coverOf(tpl: ShotTemplate): { src: string; kind: CoverKind | '' } {
  const video = tpl.trials.find((t) => t.video)
  if (video?.video) return { src: backendTemplateGifUrl(video.video), kind: 'gif' }
  const white = tpl.trials.find((t) => t.whiteClip)
  if (white?.whiteClip) return { src: backendTemplateAssetGifUrl(white.whiteClip), kind: 'gif' }
  const still = tpl.trials.find((t) => t.cover)
  if (still?.cover) return { src: still.cover, kind: 'img' }
  return { src: '', kind: '' }
}

function subline(tpl: ShotTemplate): string {
  if (tpl.kind === 'prompt') return tpl.line || '（还没有指令）'
  return catLabel(tpl.cat)
}

function checkText(tpl: ShotTemplate): string {
  const all = checksFor(tpl.kind)
  return `${all.filter((c) => tpl.checks[c.key]).length}/${all.length}`
}

function fullChecks(tpl: ShotTemplate): boolean {
  return checksFor(tpl.kind).every((c) => tpl.checks[c.key])
}

/** 动图 / 录像加载失败（本机没 ffmpeg、文件被删）就退回首帧静图，不假装能动 */
const failed = ref<Record<string, true>>({})
function mediaOf(tpl: ShotTemplate): { src: string; kind: CoverKind | '' } {
  const c = coverOf(tpl)
  if (c.kind !== 'video' && c.kind !== 'gif') return c
  if (!failed.value[tpl.id]) return c
  // 动图压不出来 / 录像打不开：退回首帧静图（同一条试次链上的第一张 cover）
  const img = tpl.trials.find((t) => t.cover)?.cover ?? ''
  if (img) return { src: img, kind: 'img' }
  // 白模的 gif 压不出来时，原录像本身通常还在 —— 让它直接播，别退回空白
  if (c.kind === 'gif') {
    const white = tpl.trials.find((t) => t.whiteClip)?.whiteClip ?? ''
    if (white) return { src: white, kind: 'video' }
  }
  return { src: '', kind: '' }
}
function onMediaError(id: string): void {
  failed.value[id] = true
}
function onCheck(id: string, checked: boolean): void {
  if (checked !== isSelected(id)) emit('toggle-select', id)
}
</script>

<template>
  <div class="cards-wrap">
  <div class="cards">
    <p v-if="!props.items.length" class="cards-empty">这个筛选下没有模板。</p>

    <article
      v-for="tpl in props.items"
      :key="tpl.id"
      class="card"
      :class="[`k-${tpl.kind}`, { on: tpl.id === activeId, live: tpl.listed, sel: isSelected(tpl.id) }]"
      @click="emit('open', tpl.id)"
    >
      <!-- 勾选框：点它只切换选中，不触发卡片打开。批量看板开着时整块收起 -->
      <label v-if="props.selectable !== false" class="card-check" @click.stop>
        <input
          type="checkbox"
          :checked="isSelected(tpl.id)"
          @change="onCheck(tpl.id, ($event.target as HTMLInputElement).checked)"
        />
      </label>
      <div class="card-cover">
        <video
          v-if="mediaOf(tpl).kind === 'video'"
          :src="mediaOf(tpl).src"
          muted
          loop
          autoplay
          playsinline
          preload="metadata"
          @error="onMediaError(tpl.id)"
        />
        <img
          v-else-if="mediaOf(tpl).src"
          :src="mediaOf(tpl).src"
          alt=""
          loading="lazy"
          @error="onMediaError(tpl.id)"
        />
        <span v-else class="cover-blank" :class="`k-${tpl.kind}`">{{ TEMPLATE_KINDS[tpl.kind].mark }}</span>
        <span class="card-kind" :class="`k-${tpl.kind}`">{{ TEMPLATE_KINDS[tpl.kind].mark }}</span>
        <span v-if="tpl.listed" class="card-live">已收录</span>
      </div>

      <div class="card-body">
        <div class="card-name" :title="tpl.name">{{ tpl.name }}</div>
        <div class="card-sub" :title="subline(tpl)">{{ subline(tpl) }}</div>
        <div class="card-meta">
          <span>{{ CAST_LABEL[String(tpl.cast)] }}</span>
          <span class="dot">·</span>
          <span>{{ tpl.stage.durationSec.toFixed(1) }}s</span>
          <span class="dot">·</span>
          <span class="check" :class="{ full: fullChecks(tpl) }">{{ checkText(tpl) }}</span>
        </div>
      </div>
    </article>
  </div>

  <!-- 多选操作条：勾了 2+ 条才浮出来（批量看板开着时勾选已收起，这条也跟着收起） -->
  <div v-if="props.selectable !== false && props.selectedIds.length >= 2" class="batch-bar">
    <span class="bb-count">{{ props.selectedIds.length }} 条已选</span>
    <n-button size="small" type="primary" @click="emit('start-batch')">
      开始批量
    </n-button>
    <n-button size="small" quaternary @click="emit('clear-selection')">清空</n-button>
  </div>
  </div>
</template>

<style scoped>
/* 外层 flex 列：卡墙占满、底部批量条浮出时把卡墙往上挤一点 */
.cards-wrap {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.cards {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 2px 2px 12px 2px;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(184px, 1fr));
  /* 隐式行按内容撑开。容器高度是确定的（flex 占满中栏），299 条铺成上百行时，
     默认 auto 行会被压扁到接近 0，卡片只剩 2px 边框 —— 必须给行一个不可压缩的下限 */
  grid-auto-rows: min-content;
  gap: 10px;
  align-content: start;
}
.cards-empty {
  grid-column: 1 / -1;
  margin: 24px 0 0;
  font-size: var(--fs-base);
  color: var(--muted-3);
}
.card {
  position: relative;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
  overflow: hidden;
  cursor: pointer;
  transition: border-color 0.14s, box-shadow 0.14s, transform 0.14s;
}
.card:hover {
  border-color: var(--accent-line);
  background: var(--click-bg);
  box-shadow: 0 6px 18px rgba(16, 24, 40, 0.12);
  transform: translateY(-2px);
}
.card.on {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft), var(--shadow-2);
}
/* 多选选中态：和「打开」(on) 区分开，用实色描边 + 左上勾选框点亮 */
.card.sel {
  border-color: var(--ok);
  box-shadow: 0 0 0 2px var(--ok-soft), var(--shadow-1);
}
/* 勾选框：常驻在卡片左上角，点它不触发卡片打开（@click.stop） */
.card-check {
  position: absolute;
  top: 5px;
  left: 5px;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.38);
  cursor: pointer;
}
.card-check:hover {
  background: rgba(0, 0, 0, 0.55);
}
.card-check input {
  margin: 0;
  width: 14px;
  height: 14px;
  accent-color: var(--ok);
  cursor: pointer;
}
/* 选中时勾选框点亮成实色 */
.card.sel .card-check {
  background: var(--ok);
}
.card.sel .card-check input {
  accent-color: #fff;
}
/* 封面：固定高，不靠 aspect-ratio —— 后者在 grid min-content 行里按上下文解析，
   不同浏览器/视口下会退化成 0 把卡片压扁。列宽 ~236px 时 132px 正好是 16:9 */
.card-cover {
  position: relative;
  height: 132px;
  background: var(--panel-2);
  overflow: hidden;
}
.card-cover img,
.card-cover video {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.cover-blank {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 22px;
  font-weight: 600;
  color: var(--muted-3);
  background: linear-gradient(135deg, var(--panel-2), var(--panel-3));
}
.cover-blank.k-white {
  color: var(--warn-ink);
  background: linear-gradient(135deg, var(--warn-soft), #fff);
}
.cover-blank.k-prompt {
  color: var(--accent-ink);
  background: linear-gradient(135deg, var(--accent-soft), #fbfdff);
}
/* 表达角标：白模暖、提示词蓝，和左栏筛选、右侧详情同一套色。
   放右下 —— 左上留给多选勾选框，避免重叠 */
.card-kind {
  position: absolute;
  top: auto;
  bottom: 5px;
  left: 5px;
  width: 20px;
  height: 20px;
  line-height: 20px;
  text-align: center;
  border-radius: 4px;
  font-size: var(--fs-base);
  font-weight: 600;
  background: rgba(0, 0, 0, 0.32);
  color: #fff;
}
.card-kind.k-white {
  background: var(--warn-ink);
}
.card-kind.k-prompt {
  background: var(--accent-ink);
}
.card-live {
  position: absolute;
  top: 5px;
  right: 5px;
  padding: 0 7px;
  line-height: 18px;
  border-radius: 999px;
  font-size: var(--fs-base);
  font-weight: 600;
  background: var(--ok-soft);
  color: var(--ok-ink);
}
.card-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 9px 10px 10px;
}
.card-name {
  font-size: var(--fs-lg);
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.card-sub {
  font-size: var(--fs-sm);
  color: var(--muted-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.card-meta {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 2px;
  font-size: var(--fs-xs);
  color: var(--label);
  font-variant-numeric: tabular-nums;
}
.card-meta .dot {
  opacity: 0.6;
}
.card-meta .check.full {
  color: var(--ok-ink);
}
/* 多选操作条：勾了 2+ 条浮在卡墙底部，不占 grid 行 */
.batch-bar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  padding: 7px 10px;
  border: 1px solid var(--ok-soft);
  border-radius: 8px;
  background: var(--ok-soft);
}
.bb-count {
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--ok-ink);
  font-variant-numeric: tabular-nums;
}
</style>
