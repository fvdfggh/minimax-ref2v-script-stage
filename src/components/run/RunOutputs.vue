<script setup lang="ts">
/**
 * 一条运行任务的产物：按类型画成能直接看 / 听的组件。
 *
 * 以前这一栏是「文件名 + 链接」一行行排下来：出的是图还是片子，得点开新标签才知道；
 * 连续核对十几条就是十几个标签页，看完回来还得重新找到刚才那一行。
 * 现在图有画框、片子有播放器、音频有播放条，点图就地放大，文件名和原文件入口
 * 留在下面那条细栏里 —— 「看」和「取」两件事互不挤占。
 *
 * 只认 url / kind / filename / bytes 这几个通用字段：
 * ComfyUI 任务（image|video，带 subfolder）和聚合模型任务（image|audio，带 key 与字节数）
 * 两边产物形状不同，标签和备注由调用方算好传进来，这里不猜业务含义。
 */
import { computed, ref } from 'vue'
import { NButton, NModal } from 'naive-ui'
import { posterUrl } from '@/domain/productDisplay'

interface RunOutputItem {
  /** 后端给的类型；缺省或认不出时按扩展名兜底 */
  kind?: string
  filename: string
  url: string
  /** 名字前的小标签：批量的那一格 key、或产物类型 */
  tag?: string
  /** 名字下方的备注：子目录、尺寸之类的调用方语义 */
  hint?: string
  bytes?: number
}

const props = withDefaults(defineProps<{ items: RunOutputItem[]; empty?: string }>(), {
  empty: '还没有产物'
})

type Kind = 'image' | 'video' | 'audio'

const EXT_KIND: Array<[RegExp, Kind]> = [
  [/\.(png|jpe?g|webp|gif|avif|bmp)$/i, 'image'],
  [/\.(mp4|webm|mov|m4v|mkv)$/i, 'video'],
  [/\.(wav|mp3|flac|ogg|m4a|aac)$/i, 'audio']
]

/** 不信任 kind 的理由：老任务里有把它写成 mime 的，也有干脆空着的 */
function kindOf(it: RunOutputItem): Kind {
  const declared = (it.kind ?? '').trim().toLowerCase()
  if (declared === 'image' || declared === 'video' || declared === 'audio') return declared
  const name = (it.filename || it.url || '').split('?')[0]
  return EXT_KIND.find(([re]) => re.test(name))?.[1] ?? 'image'
}

function prettyBytes(n?: number): string {
  const v = Number(n) || 0
  if (!v) return ''
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(0)} KB`
  return `${(v / 1024 / 1024).toFixed(1)} MB`
}

const rows = computed(() =>
  props.items.map((it) => ({ ...it, k: kindOf(it), size: prettyBytes(it.bytes) }))
)

const KIND_LABEL: Record<Kind, string> = { image: '图片', video: '视频', audio: '音频' }

/** 就地放大：图看细节、片子看全屏，不跳新标签 */
const preview = ref<{ k: Kind; url: string; filename: string } | null>(null)

function openPreview(o: { k: Kind; url: string; filename: string }) {
  if (!o.url) return
  preview.value = { k: o.k, url: o.url, filename: o.filename }
}

function closePreview() {
  preview.value = null
}
</script>

<template>
  <div class="outs" :class="{ 'is-solo': rows.length === 1 }">
    <div v-if="!rows.length" class="outs-empty muted">{{ props.empty }}</div>

    <div v-for="(o, i) in rows" :key="`${o.filename}-${i}`" class="out" :class="`is-${o.k}`">
      <!-- 音频没有画面可看，铺成一整行：名字、时长控制条各占一头 -->
      <div v-if="o.k === 'audio'" class="media is-audio">
        <span class="audio-icon">音</span>
        <div class="audio-main">
          <div class="audio-name" :title="o.filename">{{ o.filename }}</div>
          <div v-if="o.hint" class="audio-hint">{{ o.hint }}</div>
        </div>
        <audio :src="o.url" controls preload="metadata" />
      </div>

      <div v-else class="media">
        <!-- 视频直接给 controls：以前只有文件名，认不出是片子也点不到播放 -->
        <video
          v-if="o.k === 'video'"
          :src="posterUrl(o.url)"
          :title="o.filename"
          controls
          playsinline
          preload="metadata"
        />
        <img
          v-else
          :src="o.url"
          :alt="o.filename"
          :title="o.filename"
          loading="lazy"
          @click="openPreview(o)"
        />
        <button type="button" class="zoom" @click="openPreview(o)">放大</button>
        <span class="kind-badge">{{ KIND_LABEL[o.k] }}</span>
      </div>

      <div class="bar">
        <span v-if="o.tag" class="tag-chip">{{ o.tag }}</span>
        <span class="name" :title="o.filename">{{ o.filename }}</span>
        <span v-if="o.hint && o.k !== 'audio'" class="hint" :title="o.hint">{{ o.hint }}</span>
        <span v-if="o.size" class="size mono">{{ o.size }}</span>
        <a class="open" :href="o.url" target="_blank" rel="noreferrer" title="新标签打开原文件">打开</a>
      </div>
    </div>
  </div>

  <n-modal
    :show="!!preview"
    preset="card"
    :bordered="false"
    :style="{ width: 'min(92vw, 960px)' }"
    @update:show="(v: boolean) => !v && closePreview()"
  >
    <template #header>
      <div class="pv-head">
        <span class="kind-badge is-static">{{ preview ? KIND_LABEL[preview.k] : '' }}</span>
        <span class="pv-name" :title="preview?.filename">{{ preview?.filename }}</span>
      </div>
    </template>

    <div v-if="preview" class="pv-stage" :class="`is-${preview.k}`">
      <video v-if="preview.k === 'video'" :src="preview.url" controls autoplay playsinline />
      <img v-else :src="preview.url" :alt="preview.filename" />
    </div>

    <template #footer>
      <div class="pv-foot">
        <a v-if="preview" :href="preview.url" target="_blank" rel="noreferrer">在新标签打开</a>
        <n-button size="small" @click="closePreview">关闭</n-button>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.outs {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 10px;
}
.outs-empty {
  font-size: var(--fs-base);
}
.out {
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: 9px;
  overflow: hidden;
  background: var(--panel);
}
/* 音频铺一整行：260px 的格子里塞不下「名字 + 控制条」 */
.out.is-audio {
  grid-column: 1 / -1;
}
/* 只有一条产物时它就是主角：铺满栏宽、画框给高，不用在一排空格子里找它 */
.outs.is-solo {
  grid-template-columns: minmax(0, 1fr);
}
.outs.is-solo .media {
  height: 320px;
}
.outs.is-solo .media.is-audio {
  height: auto;
}

.media {
  position: relative;
  height: 190px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--panel-2);
}
.out.is-video .media {
  background: #000;
}
.media img {
  display: block;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  cursor: zoom-in;
}
.media video {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
}
.zoom {
  position: absolute;
  top: 6px;
  right: 6px;
  border: none;
  border-radius: 5px;
  padding: 2px 7px;
  font-size: var(--fs-base);
  font-weight: 500;
  color: #fff;
  background: rgb(0 0 0 / 55%);
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.12s;
}
.out:hover .zoom {
  opacity: 1;
}
.zoom:hover {
  background: rgb(0 0 0 / 75%);
}
.kind-badge {
  position: absolute;
  left: 6px;
  bottom: 6px;
  padding: 0 5px;
  border-radius: 4px;
  font-size: var(--fs-sm);
  line-height: 16px;
  color: #fff;
  background: rgb(0 0 0 / 52%);
}
.kind-badge.is-static {
  position: static;
  background: var(--panel-3);
  color: var(--text-2);
  line-height: 18px;
}

/* 音频：图标 + 名字占左边，控制条固定在右边，窄栏里也不换行 */
.media.is-audio {
  height: auto;
  justify-content: flex-start;
  gap: 9px;
  padding: 9px 11px;
  background: var(--panel-2);
}
.audio-icon {
  flex: none;
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 7px;
  background: var(--ok-line, var(--accent-soft));
  color: var(--ok-ink, var(--accent));
  font-size: var(--fs-base);
  font-weight: 600;
}
.audio-main {
  flex: 1 1 auto;
  min-width: 0;
}
.audio-name {
  font-size: var(--fs-base);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.audio-hint {
  margin-top: 1px;
  font-size: var(--fs-base);
  color: var(--muted);
}
.media.is-audio audio {
  flex: 0 0 auto;
  width: 240px;
  height: 30px;
}

.bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 9px 6px;
  border-top: 1px solid var(--line);
  font-size: var(--fs-base);
}
.bar .name {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bar .hint {
  flex: 0 1 auto;
  max-width: 34%;
  color: var(--muted-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bar .size {
  flex: 0 0 auto;
  color: var(--muted-2);
  font-size: var(--fs-sm);
}
.bar .open {
  flex: 0 0 auto;
  color: var(--accent);
  text-decoration: none;
}
.bar .open:hover {
  text-decoration: underline;
}

/* 放大：沿用素材预览那一套框，图不裁切、片子不高过窗口 */
.pv-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.pv-name {
  font-size: 13.5px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pv-stage {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 220px;
  border-radius: 10px;
  overflow: hidden;
  background: var(--panel-2);
}
.pv-stage.is-video {
  background: #000;
}
.pv-stage img {
  display: block;
  max-width: 100%;
  max-height: 68vh;
  object-fit: contain;
}
.pv-stage video {
  display: block;
  width: 100%;
  max-height: 68vh;
  background: #000;
}
.pv-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 12px;
}
.pv-foot a {
  font-size: var(--fs-base);
  color: var(--accent);
  text-decoration: none;
}
.pv-foot a:hover {
  text-decoration: underline;
}
</style>
