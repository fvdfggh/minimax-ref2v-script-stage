<script setup lang="ts">
import { computed, ref } from 'vue'
import { NButton, NModal, NTag, useMessage } from 'naive-ui'
import { useAssemblyStore } from '@/stores/assembly'
import { useRefVideoMerge } from '@/composables/useRefVideoMerge'
import type { Asset, ID } from '@/domain/types'
import InfoTip from '@/components/common/InfoTip.vue'

/**
 * ③ 组合与缝合：参考视频合并工具条。
 *
 * ① 拆解把故事原文里指定的参考视频按拍切成碎片；这里按**视频段**把它们
 * 重新拼成一条连续参考视频，段与段之间再按缝合顺序串成整片。
 * 导演包在有段级合并结果时用那一条替代零散的 refVideos。
 *
 * 逐段状态是按「段 id + 切片 id 顺序」实时算的：重新组合、切段、并段、
 * 插空、重拆换了切片，旧的合并视频立刻变「需重做」，不会拿旧画面配新段。
 */
const assembly = useAssemblyStore()
const message = useMessage()
const {
  plans,
  hasRefClips,
  counts,
  fullStatus,
  fullAsset,
  fullSourceCount,
  busy,
  phase,
  error,
  statusOf,
  mergedOf,
  previewOf,
  downloadOf,
  mergeSegment,
  mergeAllSegments,
  mergeFull,
  clearAllMerges
} = useRefVideoMerge()

const expanded = ref(true)
const showPreview = ref(false)
const previewAsset = ref<Asset | null>(null)
const previewTitle = ref('')

function segNo(groupId: ID): string {
  const i = assembly.current?.groups.findIndex((g) => g.id === groupId) ?? -1
  return i >= 0 ? `seg${String(i + 1).padStart(2, '0')}` : '—'
}

const STATUS_TEXT: Record<string, string> = {
  none: '无切片',
  fresh: '已合并',
  missing: '未合并',
  stale: '需重做'
}

function openPreview(asset: Asset | undefined, title: string) {
  if (!asset) return
  previewAsset.value = asset
  previewTitle.value = title
  showPreview.value = true
}

async function doMergeAll() {
  const n = await mergeAllSegments()
  if (n) message.success(`已合并 ${n} 段参考视频，导演包会用合并后的那一条`)
  else if (!error.value) message.info('各段参考视频都已是最新')
  else message.error(error.value)
}

async function doMergeFull() {
  const ok = await mergeFull()
  if (ok) message.success('已按缝合顺序拼成整片参考视频')
  else message.error(error.value || '整片合并失败')
}

async function doSegment(groupId: ID) {
  const ok = await mergeSegment(groupId)
  if (ok) message.success(`${segNo(groupId)} 参考视频已合并`)
  else message.error(error.value || '这一段合并失败')
}

async function doClear() {
  await clearAllMerges()
  message.info('已清掉自动合并的参考视频，原始切片保留')
}

const fullStatusText = computed(() => STATUS_TEXT[fullStatus.value] ?? '—')
</script>

<template>
  <div v-if="hasRefClips" class="rmb">
    <div class="rmb-head">
      <button
        type="button"
        class="rmb-toggle"
        :class="{ open: expanded }"
        :aria-expanded="expanded"
        @click="expanded = !expanded"
      >
        <span class="fold-caret" :class="{ open: expanded }">▶</span>
        <b>参考视频合并</b>
        <span class="disclosure-hint">{{ expanded ? '收起' : '展开' }}</span>
      </button>
      <n-tag size="small" :bordered="false">{{ counts.segments }} 段 / {{ counts.clips }} 片</n-tag>
      <n-tag v-if="counts.fresh" size="small" type="success" :bordered="false">
        {{ counts.fresh }} 段已合并
      </n-tag>
      <n-tag v-if="counts.pending" size="small" type="warning" :bordered="false">
        {{ counts.pending }} 段待处理
      </n-tag>
      <InfoTip
        :width="400"
        text="① 拆解把故事原文的参考视频按拍切成碎片。这里按视频段重新拼成一条连续参考视频，导演包就用这一条替代零散切片；段间再按缝合顺序串成整片供对照。&#10;合并是浏览器实时录制，耗时约等于视频总时长、重编码有损（建议 mp4/H.264）。重新组合 / 切段 / 并段后会自动标成「需重做」；没合并或过期时打包仍按原碎片走，不会让一段失去参考。&#10;只处理自动切出来的碎片，你自己上传的参考视频不会被卷进来。"
      />
      <span class="rmb-spacer" />
      <n-button
        size="tiny"
        type="primary"
        :disabled="busy || !counts.pending"
        :loading="busy"
        @click="doMergeAll"
      >
        合并各段
      </n-button>
      <n-button size="tiny" :disabled="busy" @click="doMergeFull">
        合并成整片
      </n-button>
      <n-button
        v-if="fullAsset"
        size="tiny"
        quaternary
        @click="openPreview(fullAsset, '整片参考视频')"
      >
        预览整片
      </n-button>
      <n-button v-if="fullAsset" size="tiny" quaternary @click="downloadOf(fullAsset)">
        下载整片
      </n-button>
    </div>

    <div v-if="busy || error" class="rmb-msg" :class="{ 'is-err': !!error }">
      {{ error || phase }}
    </div>

    <div v-if="expanded" class="rmb-list">
      <div v-for="p in plans" :key="p.groupId" class="rmb-row">
        <span class="mono rmb-seg">{{ segNo(p.groupId) }}</span>
        <span class="rmb-clips">{{ p.clips.length }} 片</span>
        <span class="rmb-state" :class="'is-' + statusOf(p.groupId)">
          {{ STATUS_TEXT[statusOf(p.groupId)] }}
        </span>
        <span class="rmb-note">
          {{
            statusOf(p.groupId) === 'fresh'
              ? '导演包用这一条覆盖整段'
              : statusOf(p.groupId) === 'stale'
                ? '段结构或切片变了，需要重做'
                : '打包仍按各拍碎片走'
          }}
        </span>
        <span class="rmb-spacer" />
        <n-button
          size="tiny"
          quaternary
          :disabled="busy"
          @click="doSegment(p.groupId)"
        >
          {{ statusOf(p.groupId) === 'fresh' ? '重做' : '合并' }}
        </n-button>
        <n-button
          v-if="mergedOf(p.groupId)"
          size="tiny"
          quaternary
          @click="openPreview(mergedOf(p.groupId), `${segNo(p.groupId)} 合并参考视频`)"
        >
          预览
        </n-button>
        <n-button
          v-if="mergedOf(p.groupId)"
          size="tiny"
          quaternary
          @click="downloadOf(mergedOf(p.groupId))"
        >
          下载
        </n-button>
      </div>
      <div class="rmb-foot">
        <span>
          整片：<b>{{ fullStatusText }}</b>
          <span v-if="fullSourceCount"> · 按缝合顺序串 {{ fullSourceCount }} 段素材</span>
        </span>
        <span class="rmb-spacer" />
        <button type="button" class="rmb-clear" :disabled="busy" @click="doClear">
          清空合并产物
        </button>
      </div>
    </div>
  </div>

  <n-modal
    v-model:show="showPreview"
    preset="card"
    :title="previewTitle"
    style="max-width: 720px"
  >
    <video
      v-if="previewAsset"
      :src="previewOf(previewAsset)"
      controls
      playsinline
      style="width: 100%; max-height: 60vh; background: #000"
    />
    <template #footer>
      <div style="display: flex; justify-content: flex-end">
        <n-button size="small" @click="downloadOf(previewAsset ?? undefined)">下载</n-button>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.rmb {
  padding: 8px 16px 10px;
  background: var(--panel);
  border-bottom: 1px solid var(--line);
}
.rmb-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
/*
 * 折叠开关从"纯文字 + 小三角"改成一颗胶囊：底色 + 描边 + 方形徽标。
 * 这一条是整段参考视频的入口，压在白底上原来和旁边的 n-tag 完全同级，
 * 用户找不到"点哪里展开"。展开态转主色浅底，和下面的列表连成一块。
 */
.rmb-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px 2px 5px;
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  background: var(--panel-3);
  border: 1px solid var(--line-strong);
  border-radius: var(--r-pill);
  cursor: pointer;
  transition: background 0.12s, border-color 0.12s, color 0.12s;
}
.rmb-toggle:hover {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent-ink);
}
.rmb-toggle.open {
  background: var(--accent-soft);
  border-color: var(--accent-line);
  color: var(--accent-ink);
}
.rmb-toggle .disclosure-hint {
  font-weight: 400;
}
.rmb-spacer {
  flex: 1 1 0;
  min-width: 0;
}
.rmb-msg {
  margin-top: 6px;
  font-size: var(--fs-base);
  color: var(--accent-ink);
}
.rmb-msg.is-err {
  color: var(--err-ink);
}
.rmb-list {
  margin-top: 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  overflow: hidden;
}
.rmb-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 10px;
  font-size: var(--fs-base);
  border-bottom: 1px solid var(--line);
}
.rmb-row:last-of-type {
  border-bottom: 0;
}
.rmb-seg {
  flex: none;
  width: 52px;
  color: var(--text);
}
.rmb-clips {
  flex: none;
  width: 38px;
  color: var(--muted);
}
.rmb-state {
  flex: none;
  padding: 0 6px;
  font-size: var(--fs-sm);
  line-height: 17px;
  border-radius: 4px;
  color: var(--muted);
  background: var(--panel-3);
}
.rmb-state.is-fresh {
  color: var(--ok-ink);
  background: var(--ok-soft);
}
.rmb-state.is-missing {
  color: var(--warn-ink);
  background: var(--warn-soft);
}
.rmb-state.is-stale {
  color: var(--err-ink);
  background: var(--err-soft);
}
.rmb-note {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--muted);
}
.rmb-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  font-size: var(--fs-base);
  color: var(--muted);
  background: var(--panel-2);
}
.rmb-clear {
  padding: 0;
  font: inherit;
  font-size: var(--fs-sm);
  font-weight: 500;
  color: var(--label);
  background: none;
  border: 0;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.rmb-clear:hover {
  color: var(--err-ink);
}
</style>
