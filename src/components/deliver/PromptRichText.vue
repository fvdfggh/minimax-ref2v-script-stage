<script setup lang="ts">
/**
 * 交付字段的「看得见」版本：把 `<Picture N>` 画成小缩略图，
 * 把 `… <Subject 1> says: <d>台词</d>` 画成「左边说话人头像 + 右边台词」。
 *
 * 只读展示：改字仍然回原文（textarea），提交给模型的也是原文。
 * 缩略图 / 头像只负责"被点了"，弹窗由外层统一开（AssetPreview），
 * 这样 Esc / 点遮罩就能回到原处，列表滚动位置也不丢。
 */
import { computed } from 'vue'
import { parsePromptLines } from '@/domain/promptMarkup'

const props = defineProps<{
  text: string
  /** Picture N → 参考图 */
  pictures: Map<number, { url: string | null; name: string }>
  /** Subject N → 说话人 */
  subjects: Map<number, { url: string | null; name: string }>
}>()

const emit = defineEmits<{
  /** kind + 编号交回外层，由它反查 Asset 并打开预览 */
  preview: [{ kind: 'picture' | 'subject'; n: number }]
}>()

const lines = computed(() => parsePromptLines(props.text))

function previewPicture(n: number) {
  emit('preview', { kind: 'picture', n })
}
function previewSubject(n: number) {
  emit('preview', { kind: 'subject', n })
}

function picUrl(n: number): string | null {
  return props.pictures.get(n)?.url ?? null
}
function picName(n: number): string {
  return props.pictures.get(n)?.name || `P${n}`
}
function subjUrl(n: number): string | null {
  return props.subjects.get(n)?.url ?? null
}
function subjName(n: number): string {
  return props.subjects.get(n)?.name || `Subject ${n}`
}
function initial(n: number): string {
  return subjName(n).slice(0, 1)
}
</script>

<template>
  <div class="prt">
    <template v-for="(ln, i) in lines" :key="i">
      <div v-if="ln.kind === 'dialogue'" class="prt-dlg">
        <span
          class="prt-ava is-clickable"
          :title="`${subjName(ln.subjectN)} · 点击预览参考图`"
          @click="previewSubject(ln.subjectN)"
        >
          <img v-if="subjUrl(ln.subjectN)" :src="subjUrl(ln.subjectN)!" alt="" loading="lazy" />
          <span v-else class="prt-ava-txt">{{ initial(ln.subjectN) }}</span>
        </span>
        <div class="prt-dlg-body">
          <div class="prt-dlg-head">
            <b>{{ subjName(ln.subjectN) }}</b>
            <span v-if="ln.lead.length" class="prt-meta">
              <template v-for="(t, j) in ln.lead" :key="j">
                <template v-if="t.type === 'text'">{{ t.text }}</template>
                <template v-else-if="t.type === 'picture'">P{{ t.n }}</template>
                <template v-else>S{{ t.n }}</template>
              </template>
            </span>
          </div>
          <div class="prt-dlg-text">{{ ln.dialogue }}</div>
          <div v-if="ln.tail" class="prt-meta">{{ ln.tail }}</div>
        </div>
      </div>

      <div v-else-if="ln.kind === 'markup'" class="prt-line">
        <template v-for="(t, j) in ln.tokens" :key="j">
          <img
            v-if="t.type === 'picture' && picUrl(t.n)"
            class="prt-pic is-clickable"
            :src="picUrl(t.n)!"
            :title="`P${t.n} · ${picName(t.n)} · 点击预览`"
            alt=""
            loading="lazy"
            @click="previewPicture(t.n)"
          />
          <span
            v-else-if="t.type === 'picture'"
            class="prt-badge is-clickable"
            :title="`P${t.n} · ${picName(t.n)} · 点击预览`"
            @click="previewPicture(t.n)"
          >
            P{{ t.n }}
          </span>
          <span
            v-else-if="t.type === 'subject'"
            class="prt-badge is-subj is-clickable"
            :title="`S${t.n} · 点击预览参考图`"
            @click="previewSubject(t.n)"
          >S{{ t.n }}</span>
          <span v-else>{{ t.text }}</span>
        </template>
      </div>

      <div v-else class="prt-line is-plain">{{ ln.text }}</div>
    </template>
  </div>
</template>

<style scoped>
.prt {
  /* 和 textarea 同一个高度上限：长字段自己滚，不把整页顶下去 */
  max-height: 56vh;
  overflow: auto;
  padding: 2px 2px 4px;
  font-size: var(--fs-base);
  line-height: 1.65;
  color: var(--text, #1f2329);
}

.prt-line {
  white-space: pre-wrap;
  word-break: break-word;
}
.prt-line.is-plain {
  min-height: 19px;
}
.prt-line + .prt-line,
.prt-line + .prt-dlg,
.prt-dlg + .prt-line,
.prt-dlg + .prt-dlg {
  margin-top: 4px;
}

/* 行内参考图：小到不打断读句子，但看得清是谁 */
.prt-pic {
  display: inline-block;
  height: 30px;
  width: auto;
  max-width: 60px;
  object-fit: cover;
  vertical-align: middle;
  margin: 0 3px;
  border: 1px solid var(--line);
  border-radius: 4px;
  background: var(--panel-3);
}
.prt-badge {
  display: inline-block;
  margin: 0 3px;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-size: var(--fs-sm);
  font-weight: 600;
  line-height: 16px;
  vertical-align: middle;
}
.prt-badge.is-subj {
  background: var(--panel-3);
  color: var(--text-2);
}

/* 说话人：头像钉在左边，台词是这一行的主角 */
.prt-dlg {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 3px 0;
}
.prt-ava {
  flex: 0 0 auto;
  width: 34px;
  height: 34px;
  border-radius: 6px;
  overflow: hidden;
  border: 1px solid var(--line);
  background: var(--panel-3);
  display: flex;
  align-items: center;
  justify-content: center;
}
.prt-ava img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.prt-ava-txt {
  font-size: 13px;
  font-weight: 600;
  color: var(--muted);
}

/* 可点预览：缩略图、占位 badge、说话人头像同一套提示 */
.prt-ava.is-clickable,
.prt-pic.is-clickable,
.prt-badge.is-clickable {
  cursor: zoom-in;
}
.prt-pic.is-clickable:hover,
.prt-ava.is-clickable:hover {
  border-color: var(--accent);
}
.prt-badge.is-clickable:hover {
  outline: 1px solid var(--accent);
}

.prt-dlg-body {
  min-width: 0;
  flex: 1;
}
.prt-dlg-head {
  display: flex;
  align-items: baseline;
  gap: 6px;
  flex-wrap: wrap;
}
.prt-dlg-head b {
  font-size: var(--fs-base);
  font-weight: 600;
}
.prt-dlg-text {
  margin-top: 1px;
  white-space: pre-wrap;
  word-break: break-word;
}
.prt-meta {
  font-size: var(--fs-sm);
  color: var(--muted);
  white-space: pre-wrap;
}
</style>
