<script setup lang="ts">
/**
 * 从项目里挑一张图（当底图 / 当参考图）。
 *
 * 出图弹窗原来只能用它所在的那一处「认识的」图：关键帧只看到本段出场主体，
 * 主体页一张参考图都看不到，设定图只看到自己那几个头。想"借另一张脸"就只能
 * 先切到别的页面存下来，再回来。这里把项目里已入库的图摊成一张清单，
 * 谁都能当图源 —— 但只读：选完回弹窗里用，不在这里改素材。
 */
import { computed, ref, watch } from 'vue'
import { NButton, NEmpty, NInput, NModal } from 'naive-ui'
import { useImageLibrary, type LibraryImage } from './imageLibrary'
import type { EntityType, ID } from '@/domain/types'

const props = withDefaults(
  defineProps<{
    show: boolean
    /** base：点一张就当选底图并关闭；refs：多选后确认 */
    mode?: 'base' | 'refs'
    /** refs 模式下已选的素材 id，打开时同步进来 */
    picked?: ID[]
    /** base 模式下当前底图的地址，用来标出"就是这张" */
    baseUrl?: string | null
  }>(),
  { mode: 'base', picked: () => [], baseUrl: null }
)

const emit = defineEmits<{
  'update:show': [boolean]
  selectBase: [LibraryImage]
  confirm: [LibraryImage[]]
}>()

const { groups, total } = useImageLibrary()

const query = ref('')
const type = ref<'all' | EntityType>('all')
const sel = ref<Set<ID>>(new Set())

watch(
  () => props.show,
  (on) => {
    if (!on) return
    // 每次打开都以调用方那一刻的勾选为准：弹窗里取消掉的，不该在下次打开时复活
    sel.value = new Set(props.picked)
    query.value = ''
    type.value = 'all'
  },
  { immediate: true }
)

const TYPE_TABS = ['all', 'character', 'scene', 'prop'] as const
const TYPE_LABEL: Record<'all' | EntityType, string> = {
  all: '全部',
  character: '人物',
  scene: '场景',
  prop: '道具'
}

function countOf(t: 'all' | EntityType): number {
  return t === 'all'
    ? total.value
    : groups.value.filter((g) => g.type === t).reduce((n, g) => n + g.images.length, 0)
}

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  return groups.value
    .filter((g) => type.value === 'all' || g.type === type.value)
    .map((g) => ({
      ...g,
      images: q
        ? g.images.filter(
            (i) => i.title.toLowerCase().includes(q) || i.hint.toLowerCase().includes(q)
          )
        : g.images
    }))
    .filter((g) => g.images.length)
})

/** 已选按**全部**图算，不看当前筛选：选了又切筛选，不能把选择弄丢 */
const selectedItems = computed(() =>
  groups.value.flatMap((g) => g.images).filter((i) => sel.value.has(i.assetId))
)

function isOn(img: LibraryImage): boolean {
  if (props.mode === 'base') return !!props.baseUrl && props.baseUrl === img.url
  return sel.value.has(img.assetId)
}

function toggle(img: LibraryImage) {
  const next = new Set(sel.value)
  if (next.has(img.assetId)) next.delete(img.assetId)
  else next.add(img.assetId)
  sel.value = next
}

function pick(img: LibraryImage) {
  if (props.mode === 'base') {
    emit('selectBase', img)
    close()
    return
  }
  toggle(img)
}

function clearSel() {
  sel.value = new Set()
}

function close() {
  emit('update:show', false)
}

function confirm() {
  if (!selectedItems.value.length) return
  emit('confirm', selectedItems.value)
  close()
}
</script>

<template>
  <n-modal
    :show="props.show"
    preset="card"
    :bordered="false"
    :style="{ width: 'min(94vw, 920px)' }"
    @update:show="(v: boolean) => emit('update:show', v)"
  >
    <template #header>
      <div class="lp-head">
        <span class="lp-title">{{ props.mode === 'base' ? '选一张当底图' : '选参考图' }}</span>
        <span class="muted lp-sub">
          主体参考图 / 设定图 / 场景总图都在这里；点一张自己看，再决定用不用
        </span>
      </div>
    </template>

    <div class="lp-toolbar">
      <n-input
        v-model:value="query"
        size="small"
        clearable
        placeholder="搜主体名"
        style="width: 180px"
      />
      <div class="lp-tabs">
        <button
          v-for="t in TYPE_TABS"
          :key="t"
          type="button"
          class="lp-tab"
          :class="{ on: type === t }"
          @click="type = t"
        >
          {{ TYPE_LABEL[t] }}
          <span class="lp-tab-n">{{ countOf(t) }}</span>
        </button>
      </div>
      <span class="muted lp-note">
        {{ props.mode === 'refs' ? `已选 ${selectedItems.length} 张` : '点一张即当选' }}
      </span>
    </div>

    <div class="lp-body">
      <n-empty
        v-if="!total"
        description="这个项目里还没有入库的图：先去主体登记里传一张，或回到弹窗用「上传」"
        style="padding: 40px 0"
      />

      <div v-for="g in filtered" :key="g.id" class="lp-group">
        <div class="lp-group-head">
          <span class="lp-group-name">{{ g.title }}</span>
          <span class="muted">{{ TYPE_LABEL[g.type] }} · {{ g.images.length }} 张</span>
        </div>
        <div class="lp-grid">
          <button
            v-for="img in g.images"
            :key="img.assetId"
            type="button"
            class="lp-tile"
            :class="{ on: isOn(img) }"
            :title="`${img.title} · ${img.hint}`"
            @click="pick(img)"
          >
            <img :src="img.url" :alt="img.title" loading="lazy" />
            <span class="lp-tile-hint">{{ img.hint }}</span>
            <span v-if="isOn(img)" class="lp-tile-mark">
              {{ props.mode === 'base' ? '底图' : '已选' }}
            </span>
            <span class="lp-tile-name">{{ img.title }}</span>
          </button>
        </div>
      </div>

      <div v-if="total && !filtered.length" class="muted lp-empty-filter">
        没有匹配的图：换个关键词，或把筛选切回「全部」。
      </div>
    </div>

    <template #footer>
      <div class="lp-foot">
        <span class="muted lp-foot-note">
          {{ props.mode === 'refs' ? '顺序按你点的先后进提示词' : '底图会被当作 image_1 交给模型' }}
        </span>
        <div class="row" style="gap: 8px">
          <template v-if="props.mode === 'refs'">
            <n-button size="small" quaternary :disabled="!sel.size" @click="clearSel">清空</n-button>
            <n-button size="small" @click="close">取消</n-button>
            <n-button size="small" type="primary" :disabled="!selectedItems.length" @click="confirm">
              加到参考图
            </n-button>
          </template>
          <n-button v-else size="small" @click="close">取消</n-button>
        </div>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.lp-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
}
.lp-title {
  font-size: 14px;
  font-weight: 600;
}
.lp-sub {
  font-size: var(--fs-base);
}
.lp-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--line);
}
.lp-tabs {
  display: flex;
  gap: 4px;
}
.lp-tab {
  border: 1px solid var(--click-line);
  background: var(--click-bg);
  color: var(--click-ink);
  border-radius: 6px;
  padding: 3px 9px;
  font-size: var(--fs-base);
  font-weight: 500;
  line-height: 18px;
  cursor: pointer;
  transition: background 0.12s, border-color 0.12s, color 0.12s;
}
.lp-tab:hover {
  background: var(--click-bg-hover);
  border-color: var(--accent-line);
  color: var(--accent-ink);
}
.lp-tab.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-weight: 600;
}
.lp-tab-n {
  margin-left: 4px;
  font-variant-numeric: tabular-nums;
  opacity: 0.75;
}
.lp-note {
  margin-left: auto;
  font-size: var(--fs-base);
}
.lp-body {
  max-height: 60vh;
  overflow-y: auto;
  padding-top: 10px;
}
.lp-group + .lp-group {
  margin-top: 14px;
}
.lp-group-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 6px;
}
.lp-group-name {
  font-size: 12.5px;
  font-weight: 600;
}
.lp-group-head .muted {
  font-size: var(--fs-base);
}
.lp-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(104px, 1fr));
  gap: 8px;
}
.lp-tile {
  position: relative;
  padding: 0 0 3px;
  border: 1px solid var(--click-line);
  border-radius: 8px;
  background: var(--panel);
  overflow: hidden;
  cursor: pointer;
  text-align: left;
  transition: background 0.12s, border-color 0.12s, box-shadow 0.12s;
}
.lp-tile:hover {
  border-color: var(--accent);
  background: var(--click-bg);
}
.lp-tile.on {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent) inset;
}
.lp-tile img {
  display: block;
  width: 100%;
  height: 86px;
  object-fit: cover;
  background: var(--panel-3);
}
.lp-tile-name {
  display: block;
  padding: 2px 5px 0;
  font-size: var(--fs-base);
  font-weight: 500;
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lp-tile.on .lp-tile-name {
  color: var(--accent-ink);
  font-weight: 600;
}
.lp-tile-hint {
  position: absolute;
  right: 4px;
  top: 4px;
  padding: 0 4px;
  border-radius: 4px;
  font-size: var(--fs-sm);
  line-height: 15px;
  color: #fff;
  background: rgb(0 0 0 / 52%);
}
.lp-tile-mark {
  position: absolute;
  left: 4px;
  top: 4px;
  padding: 0 5px;
  border-radius: 4px;
  font-size: var(--fs-sm);
  line-height: 16px;
  color: #fff;
  background: var(--accent);
}
.lp-empty-filter {
  padding: 24px 4px;
  font-size: var(--fs-base);
}
.lp-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.lp-foot-note {
  font-size: var(--fs-base);
}
</style>
