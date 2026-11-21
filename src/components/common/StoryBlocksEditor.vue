<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NInput } from 'naive-ui'
import { useStoryBlocks, type StoryMediaRef } from '@/composables/useStoryBlocks'
import { referenceVideoOf, videosOf } from '@/domain/storyBlocks'
import type { ID, StoryBlock, StoryBlockMedia, StoryAssetKind } from '@/domain/types'

/**
 * 「故事原文」编辑器：若干条图文单元，每条 = 一段文字 + 一张可选图 + 多段可选视频。
 *
 * 拆解页和主体登记页挂的是同一个组件、同一份单例状态，所以两页看到的段序、
 * 素材、未保存状态完全一致。按顺序拼好的纯文本由 useStoryBlocks 写回
 * project.story，后面所有旧链路照旧。
 *
 * 每段可以指定**一个视频为参考**：拆解页会按段拆、把这一段的片段总帧数对齐
 * 参考视频时长，并把视频按时间片切进各片段的参考素材。
 * 素材由本模块自己管（就地上传 / 复用别段素材），没有全局素材库。
 * 不设固定高度，段多了由外层 scroll-pane 一起滚。
 */
const {
  blocks,
  dirty,
  busy,
  generating,
  progress,
  error,
  chars,
  imageCount,
  videoCount,
  mediaCount,
  referenceCount,
  mediaEpoch,
  otherMedia,
  setText,
  add,
  remove,
  move,
  appendText,
  previewOf,
  videoUrlOfMedia,
  videoPosterOfMedia,
  setReferenceVideo,
  setImageFromFile,
  setVideoFromFile,
  reuseMedia,
  clearImage,
  clearVideo,
  generateFromMedia,
  limits
} = useStoryBlocks()

const imageInput = ref<HTMLInputElement | null>(null)
const videoInput = ref<HTMLInputElement | null>(null)
const fileTarget = ref<ID | null>(null)
const pickerFor = ref<ID | null>(null)
/** `${blockId}:${fileName}` —— 一次只播一段视频 */
const playingKey = ref<string | null>(null)
/** fileName → 本地抽出的视频封面帧；抽不出来就退回 <video> 元素本身 */
const posters = ref<Record<string, string>>({})

watch(() => mediaEpoch.value, () => {
  posters.value = {}
})
watch(
  () => blocks.value.map((b) => videosOf(b).map((v) => v.fileName).join(',')).join('|'),
  async () => {
    for (const b of blocks.value) {
      for (const v of videosOf(b)) {
        if (posters.value[v.fileName] !== undefined) continue
        const url = await videoPosterOfMedia(v)
        posters.value = { ...posters.value, [v.fileName]: url }
      }
    }
  },
  { immediate: true }
)

function pickFile(id: ID, slot: StoryAssetKind) {
  fileTarget.value = id
  pickerFor.value = null
  ;(slot === 'image' ? imageInput.value : videoInput.value)?.click()
}

async function onFile(e: Event, slot: StoryAssetKind) {
  const input = e.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  const id = fileTarget.value
  input.value = ''
  fileTarget.value = null
  if (!id || !files.length) return
  // 图片只有一个槽，只取第一张；视频可以一次选多段，逐段追加
  if (slot === 'image') await setImageFromFile(id, files[0])
  else for (const f of files) await setVideoFromFile(id, f)
}

function togglePicker(id: ID) {
  pickerFor.value = pickerFor.value === id ? null : id
}

function playKeyOf(id: ID, fileName: string): string {
  return `${id}:${fileName}`
}
function togglePlay(id: ID, fileName: string) {
  const key = playKeyOf(id, fileName)
  playingKey.value = playingKey.value === key ? null : key
}

async function chooseReuse(id: ID, source: StoryMediaRef) {
  await reuseMedia(id, source, source.kind ?? 'image')
  pickerFor.value = null
}

function reusableFor(id: ID): StoryMediaRef[] {
  return otherMedia.value.filter((x) => x.blockId !== id)
}

async function writeFromMedia() {
  const text = await generateFromMedia()
  if (text) appendText(text)
}

function sizeText(bytes?: number): string {
  if (!bytes) return ''
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1048576).toFixed(1)} MB`
}

function mediaTitle(m?: StoryBlockMedia): string {
  if (!m) return ''
  const size = sizeText(m.size)
  const duration = m.duration ? ` · ${m.duration.toFixed(1)}s` : ''
  return `${m.name}${size ? ` · ${size}` : ''}${duration}${m.shared ? ' · 引用素材' : ''}`
}

/**
 * 缩略里的 <video> 加 media fragment，尽量让浏览器显示第一帧而不是黑底。
 * blob: URL 不能再挂 fragment（部分浏览器会因此解不开视频），只给后端 URL 加。
 */
function videoThumb(m: StoryBlockMedia): string {
  const url = videoUrlOfMedia(m)
  return url.startsWith('http') ? `${url}#t=0.1` : url
}

function isReference(b: StoryBlock, m: StoryBlockMedia): boolean {
  return b.referenceVideoFile === m.fileName
}

function referenceHint(b: StoryBlock): string {
  const ref = referenceVideoOf(b)
  if (!ref) return ''
  return ref.duration
    ? `参考视频「${ref.name}」· ${ref.duration.toFixed(1)}s：本段拆出的片段总长会对齐它，并按时间片切进各片段参考`
    : `参考视频「${ref.name}」：时长还没测出来，请重新上传一次（建议 mp4/H.264）`
}

const mediaNote = computed(() =>
  `按段序拼成完整原文；图片和视频只作该段画面参考（视频按时间抽帧），不会变成正文句子。` +
  `单段可挂 1 张图 + 最多 ${limits.maxVideosPerBlock} 段视频，其中一段可设为「参考」。` +
  `视频不超过 ${Math.round(limits.maxVideoBytes / 1048576)} MB，建议用 mp4(H.264)；` +
  `参考视频会在拆解时按时间片重新编码成切片，mov / m4v 可能录不了。`
)
</script>

<template>
  <section class="sb-editor">
    <div class="sb-bar">
      <span class="sb-count">{{ blocks.length }} 段</span>
      <span v-if="imageCount" class="sb-count is-media">{{ imageCount }} 张图</span>
      <span v-if="videoCount" class="sb-count is-media">{{ videoCount }} 段视频</span>
      <span v-if="referenceCount" class="sb-count is-ref">★ {{ referenceCount }} 段参考</span>
      <span class="sb-count">{{ chars }} 字</span>
      <span class="sb-sp" />
      <span class="sb-state" :class="{ pending: dirty }">{{ dirty ? '保存中…' : '已保存' }}</span>
      <button
        type="button"
        class="sb-ai"
        :disabled="!mediaCount || generating"
        :title="
          mediaCount
            ? '按本模块各段的图片 / 视频关键帧，结合「要求」写一版稿子，追加成新的一段'
            : '先给某一段加张图或一段视频'
        "
        @click="writeFromMedia"
      >
        {{ generating ? '写稿中…' : 'AI 按素材写稿' }}
      </button>
      <button type="button" class="sb-add" title="在最后新增一段" @click="add()">+ 新增一段</button>
    </div>

    <div v-if="error" class="sb-error">{{ error }}</div>
    <div v-else-if="progress" class="sb-progress">{{ progress }}</div>

    <div class="sb-list">
      <article v-for="(b, i) in blocks" :key="b.id" class="sb-item">
        <header class="sb-head">
          <span class="sb-idx">{{ i + 1 }}</span>
          <button type="button" class="sb-ico" :disabled="i === 0" title="上移" @click="move(b.id, -1)">↑</button>
          <button
            type="button"
            class="sb-ico"
            :disabled="i === blocks.length - 1"
            title="下移"
            @click="move(b.id, 1)"
          >
            ↓
          </button>
          <span class="sb-sp" />
          <span class="sb-len">{{ b.text.length }} 字</span>
          <button
            type="button"
            class="sb-ico is-danger"
            :title="blocks.length > 1 ? '删除这一段' : '清空这一段'"
            @click="remove(b.id)"
          >
            ×
          </button>
        </header>

        <div class="sb-body">
          <!-- 图片仍是单槽；视频改成下面一整行的多卡片列表 -->
          <div class="sb-media">
            <div class="sb-slot" :class="{ empty: !b.image }" :title="mediaTitle(b.image)">
              <img v-if="b.image" :src="previewOf(b)" :alt="b.image.name" />
              <span v-else class="sb-slot-ph">图</span>
              <button
                v-if="b.image"
                type="button"
                class="sb-slot-x"
                title="移除这一段的图片"
                @click="clearImage(b.id)"
              >
                ×
              </button>
            </div>
          </div>

          <div class="sb-text">
            <n-input
              :value="b.text"
              type="textarea"
              size="small"
              :placeholder="`第 ${i + 1} 段故事原文`"
              :autosize="{ minRows: 3, maxRows: 10 }"
              @update:value="(v: string) => setText(b.id, v)"
            />
            <div class="sb-tools">
              <button type="button" class="sb-tool" :disabled="busy" @click="pickFile(b.id, 'image')">
                {{ b.image ? '换图' : '加图' }}
              </button>
              <button
                type="button"
                class="sb-tool"
                :disabled="busy || videosOf(b).length >= limits.maxVideosPerBlock"
                :title="`可一次选多段视频，单段最多 ${limits.maxVideosPerBlock} 段`"
                @click="pickFile(b.id, 'video')"
              >
                + 加视频
              </button>
              <button type="button" class="sb-tool" @click="togglePicker(b.id)">用别段素材</button>
            </div>
            <div class="sb-names">
              <span class="sb-name" :class="{ 'is-mute': !b.image }" :title="mediaTitle(b.image)">
                图：{{ b.image?.name ?? '未添加' }}
              </span>
              <span class="sb-name" :class="{ 'is-mute': !videosOf(b).length }">
                视频：{{ videosOf(b).length }} 段
              </span>
            </div>

            <div v-if="pickerFor === b.id" class="sb-assets">
              <div v-if="!reusableFor(b.id).length" class="sb-assets-empty">
                其他段还没有素材。直接点「加图」或「+ 加视频」传一份，之后别的段就能复用它。
              </div>
              <template v-else>
                <button
                  v-for="a in reusableFor(b.id)"
                  :key="`${a.kind}:${a.fileName}`"
                  type="button"
                  class="sb-asset"
                  :title="a.name"
                  @click="chooseReuse(b.id, a)"
                >
                  <img
                    v-if="a.kind === 'image'"
                    :src="previewOf({ id: b.id, text: '', image: { fileName: a.fileName, name: a.name } })"
                    :alt="a.name"
                  />
                  <span v-else class="sb-asset-vid">▶ 视频</span>
                  <span>{{ a.name }}</span>
                </button>
              </template>
            </div>
          </div>
        </div>

        <!-- 多视频列表：每段可选一段设为参考 -->
        <div v-if="videosOf(b).length" class="sb-videos">
          <div
            v-for="v in videosOf(b)"
            :key="v.fileName"
            class="sb-vid"
            :class="{ 'is-ref': isReference(b, v) }"
          >
            <div class="sb-vid-thumb">
              <img v-if="posters[v.fileName]" :src="posters[v.fileName]" :alt="v.name" />
              <video v-else :src="videoThumb(v)" muted playsinline preload="metadata" />
              <span v-if="isReference(b, v)" class="sb-ref-badge">★ 参考</span>
            </div>
            <div class="sb-vid-name" :title="mediaTitle(v)">{{ v.name }}</div>
            <div class="sb-vid-tools">
              <button
                type="button"
                class="sb-tool"
                :class="{ 'is-ref': isReference(b, v) }"
                :title="isReference(b, v) ? '取消参考（不再按它对齐时长 / 切片）' : '把这段视频设为参考'"
                @click="setReferenceVideo(b.id, v.fileName)"
              >
                {{ isReference(b, v) ? '取消参考' : '设为参考' }}
              </button>
              <button type="button" class="sb-tool" @click="togglePlay(b.id, v.fileName)">预览</button>
              <button
                type="button"
                class="sb-tool is-danger"
                title="移除这一段视频"
                @click="clearVideo(b.id, v.fileName)"
              >
                ×
              </button>
            </div>
          </div>
        </div>
        <div v-if="referenceHint(b)" class="sb-ref-hint">{{ referenceHint(b) }}</div>

        <template v-for="v in videosOf(b)" :key="`player-${v.fileName}`">
          <div v-if="playingKey === playKeyOf(b.id, v.fileName)" class="sb-player">
            <video :src="videoUrlOfMedia(v)" controls playsinline preload="metadata" />
            <button type="button" class="sb-tool" @click="playingKey = null">收起预览</button>
          </div>
        </template>

        <button
          v-if="i < blocks.length - 1 && blocks.length < limits.maxBlocks"
          type="button"
          class="sb-insert"
          title="在这段后面插一段"
          @click="add(b.id)"
        >
          + 在下面插一段
        </button>
      </article>
    </div>

    <input ref="imageInput" type="file" accept="image/*" class="sb-file" @change="onFile($event, 'image')" />
    <input
      ref="videoInput"
      type="file"
      multiple
      accept="video/*,.mp4,.webm,.mov,.m4v"
      class="sb-file"
      @change="onFile($event, 'video')"
    />
    <div class="sb-note">{{ mediaNote }}</div>
  </section>
</template>

<style scoped>
.sb-editor {
  /* 有余量时铺满、段多了自然撑开由外层一起滚，不锁死高度 */
  flex: 1 0 auto;
  min-height: 170px;
  padding: 8px 10px 10px;
}
.sb-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
  flex-wrap: wrap;
}
.sb-count {
  padding: 1px 5px;
  border: 1px solid var(--line);
  border-radius: 4px;
  background: var(--panel-2);
  font-size: var(--fs-sm);
  white-space: nowrap;
  opacity: 0.85;
}
.sb-count.is-media {
  color: var(--accent, #4c8bf5);
}
.sb-count.is-ref {
  border-color: var(--warn-ink, #d08700);
  color: var(--warn-ink, #d08700);
  opacity: 1;
}
.sb-sp {
  flex: 1;
}
.sb-state {
  font-size: var(--fs-base);
  opacity: 0.6;
  white-space: nowrap;
}
.sb-state.pending {
  color: var(--warn-ink, #d08700);
  opacity: 1;
}
.sb-add {
  padding: 3px 8px;
  border: 1px solid var(--line);
  border-radius: 5px;
  background: var(--panel-2);
  color: inherit;
  font-size: var(--fs-base);
  cursor: pointer;
  white-space: nowrap;
}
.sb-add:hover {
  border-color: var(--accent, #4c8bf5);
  color: var(--accent, #4c8bf5);
}
.sb-ai {
  padding: 3px 9px;
  border: 1px solid var(--accent, #4c8bf5);
  border-radius: 5px;
  background: var(--accent-soft, var(--panel-2));
  color: var(--accent-ink, #4c8bf5);
  font-size: var(--fs-base);
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.sb-ai:hover:not(:disabled) {
  background: rgba(76, 139, 245, 0.18);
  color: var(--accent, #4c8bf5);
}
.sb-ai:disabled {
  opacity: 0.4;
  cursor: default;
}
.sb-progress {
  margin-bottom: 8px;
  font-size: var(--fs-base);
  opacity: 0.75;
}
.sb-error {
  margin-bottom: 8px;
  padding: 6px 8px;
  border-radius: 5px;
  background: rgba(208, 48, 80, 0.1);
  color: #d03050;
  font-size: var(--fs-base);
  line-height: 1.6;
}
.sb-list {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.sb-item {
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--panel-2);
  padding: 7px;
}
.sb-head {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-bottom: 6px;
}
.sb-idx {
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border-radius: 4px;
  background: var(--accent, #4c8bf5);
  color: #fff;
  font-size: var(--fs-sm);
  line-height: 18px;
  text-align: center;
}
.sb-ico {
  width: 18px;
  height: 18px;
  padding: 0;
  border: 1px solid var(--click-line);
  border-radius: 4px;
  background: var(--click-bg);
  color: var(--click-ink);
  font-size: var(--fs-base);
  font-weight: 600;
  line-height: 16px;
  cursor: pointer;
  opacity: 0.85;
}
.sb-ico:hover:not(:disabled) {
  opacity: 1;
  border-color: var(--accent, #4c8bf5);
  color: var(--accent, #4c8bf5);
}
.sb-ico:disabled {
  opacity: 0.25;
  cursor: default;
}
.sb-ico.is-danger:hover {
  color: #d03050;
  border-color: #d03050;
}
.sb-len {
  font-size: var(--fs-sm);
  opacity: 0.55;
  white-space: nowrap;
}
.sb-body {
  display: flex;
  gap: 7px;
  align-items: flex-start;
}
.sb-media {
  flex: 0 0 84px;
  width: 84px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.sb-slot {
  position: relative;
  width: 84px;
  height: 62px;
  border: 1px solid var(--line);
  border-radius: 5px;
  overflow: hidden;
  background: #101216;
}
.sb-slot.empty {
  border-style: dashed;
  background: transparent;
}
.sb-slot img,
.sb-slot video {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  background: #101216;
}
.sb-slot-ph {
  display: block;
  height: 100%;
  line-height: 60px;
  text-align: center;
  font-size: var(--fs-base);
  opacity: 0.35;
}
.sb-slot-x {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 17px;
  height: 17px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.62);
  color: #fff;
  font-size: 13px;
  line-height: 17px;
  cursor: pointer;
}
.sb-slot-x:hover {
  background: #d03050;
}
.sb-text {
  flex: 1;
  min-width: 0;
}
.sb-tools {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 5px;
  min-width: 0;
  flex-wrap: wrap;
}
.sb-tool {
  flex: 0 0 auto;
  padding: 2px 8px;
  border: 1px solid var(--click-line);
  border-radius: 4px;
  background: var(--click-bg);
  color: var(--click-ink);
  font-size: var(--fs-sm);
  font-weight: 500;
  cursor: pointer;
}
.sb-tool:hover:not(:disabled) {
  border-color: var(--accent, #4c8bf5);
  color: var(--accent, #4c8bf5);
  background: var(--accent-soft, var(--click-bg));
}
.sb-tool:disabled {
  opacity: 0.35;
  cursor: default;
}
.sb-tool.is-ref {
  border-color: var(--warn-ink, #d08700);
  color: var(--warn-ink, #d08700);
  opacity: 1;
}
.sb-tool.is-danger:hover {
  border-color: #d03050;
  color: #d03050;
}
.sb-names {
  display: flex;
  gap: 8px;
  margin-top: 4px;
  min-width: 0;
}
.sb-name {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-sm);
  opacity: 0.7;
}
.sb-name.is-mute {
  opacity: 0.4;
}
.sb-assets {
  margin-top: 6px;
  padding: 6px;
  border: 1px solid var(--line);
  border-radius: 5px;
  background: var(--panel);
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.sb-assets-empty {
  font-size: var(--fs-base);
  line-height: 1.6;
  opacity: 0.65;
}
.sb-asset {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  width: 74px;
  padding: 3px;
  border: 1px solid var(--click-line);
  border-radius: 5px;
  background: var(--click-bg);
  color: var(--click-ink);
  cursor: pointer;
}
.sb-asset:hover {
  border-color: var(--accent, #4c8bf5);
}
.sb-asset img,
.sb-asset .sb-asset-vid {
  width: 100%;
  height: 46px;
  object-fit: cover;
  border-radius: 3px;
}
.sb-asset .sb-asset-vid {
  display: flex;
  align-items: center;
  justify-content: center;
  background: #101216;
  color: #fff;
  font-size: var(--fs-sm);
}
.sb-asset span:last-child {
  width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-sm);
  text-align: center;
}
.sb-videos {
  display: flex;
  gap: 6px;
  margin-top: 7px;
  flex-wrap: wrap;
}
.sb-vid {
  width: 104px;
  padding: 4px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--panel);
}
.sb-vid.is-ref {
  border-color: var(--warn-ink, #d08700);
  box-shadow: 0 0 0 1px rgba(208, 135, 0, 0.25);
}
.sb-vid-thumb {
  position: relative;
  width: 100%;
  height: 62px;
  border-radius: 4px;
  overflow: hidden;
  background: #101216;
}
.sb-vid-thumb img,
.sb-vid-thumb video {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.sb-ref-badge {
  position: absolute;
  bottom: 3px;
  left: 3px;
  padding: 0 4px;
  border-radius: 3px;
  background: rgba(0, 0, 0, 0.68);
  color: #ffd166;
  font-size: var(--fs-xs);
  line-height: 15px;
}
.sb-vid-name {
  margin-top: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-sm);
  opacity: 0.75;
}
.sb-vid-tools {
  display: flex;
  gap: 3px;
  margin-top: 4px;
  flex-wrap: wrap;
}
.sb-vid-tools .sb-tool {
  padding: 1px 4px;
  font-size: var(--fs-xs);
}
.sb-ref-hint {
  margin-top: 6px;
  padding: 4px 6px;
  border-radius: 4px;
  background: rgba(208, 135, 0, 0.09);
  color: var(--warn-ink, #d08700);
  font-size: var(--fs-sm);
  line-height: 1.5;
}
.sb-player {
  margin-top: 7px;
  padding: 6px;
  border: 1px solid var(--line);
  border-radius: 5px;
  background: var(--panel);
}
.sb-player video {
  display: block;
  width: 100%;
  max-height: 240px;
  border-radius: 4px;
  background: #101216;
}
.sb-player .sb-tool {
  margin-top: 5px;
}
.sb-insert {
  margin-top: 6px;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--label);
  font-size: var(--fs-sm);
  font-weight: 500;
  opacity: 0.75;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.sb-insert:hover {
  opacity: 1;
  color: var(--accent, #4c8bf5);
}
.sb-file {
  display: none;
}
.sb-note {
  margin-top: 8px;
  font-size: var(--fs-sm);
  line-height: 1.6;
  opacity: 0.6;
}
</style>
