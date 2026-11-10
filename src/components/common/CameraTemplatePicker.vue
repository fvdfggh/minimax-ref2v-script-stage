<script setup lang="ts">
/**
 * 镜头模板库弹窗：从通用镜头指令库里挑一条，选中即填进「镜头描述」。
 *
 * 做成独立组件是为了能挂在任何「写镜头」的入口上：自己不管字段怎么存，只把
 * 选中的模板抛给调用方（@pick）。数据走动态 import，第一次打开才加载。
 *
 * 库里每一条都是一句完整、无占位符、不绑定任何人物/场景的摄影机指令，
 * 所以卡片直接把全文摊开（不折叠、不需要展开），点「选用这条」就能用。
 * 搜索是模糊的：多词 AND、中英同义（搜「环绕」也能找到 orbit）、短字段
 * 允许漏字 / 插字。具体规则在 domain/cameraTemplateSearch.ts，那里有单测。
 */
import { computed, ref, shallowRef, watch } from 'vue'
import { NButton, NEmpty, NInput, NModal, NSpin } from 'naive-ui'
import type { CameraTemplate } from '@/data/cameraTemplates'
import { searchCameraTemplates } from '@/domain/cameraTemplateSearch'

const props = withDefaults(
  defineProps<{
    show: boolean
    /** 弹窗标题：不同入口可以写「挑一句运镜」/「挑一个机位」 */
    title?: string
  }>(),
  { title: '镜头模板库' }
)

const emit = defineEmits<{
  'update:show': [boolean]
  pick: [CameraTemplate]
}>()

type Lib = typeof import('@/data/cameraTemplates')
const lib = shallowRef<Lib | null>(null)
const loading = ref(false)
const query = ref('')
const category = ref('全部')
const copied = ref<number | null>(null)

/** 卡片是纯文本，150 条一次铺完也不重；留余量，以后继续扩库不必先改这里 */
const PAGE = 240

watch(
  () => props.show,
  async (on) => {
    if (!on) return
    query.value = ''
    category.value = '全部'
    copied.value = null
    if (lib.value || loading.value) return
    loading.value = true
    try {
      lib.value = await import('@/data/cameraTemplates')
    } finally {
      loading.value = false
    }
  },
  { immediate: true }
)

const all = computed<CameraTemplate[]>(() => lib.value?.CAMERA_TEMPLATES ?? [])
const labels = computed<Record<string, string>>(() => lib.value?.CAMERA_CATEGORY_LABELS ?? {})
const categories = computed(() => (lib.value?.CAMERA_CATEGORIES ?? []).map((key) => ({
  key,
  label: labels.value[key] ?? key,
  count: all.value.filter((t) => t.c === key).length
})))

const filtered = computed(() =>
  searchCameraTemplates(all.value, query.value, category.value, labels.value)
)
const shown = computed(() => filtered.value.slice(0, PAGE))

watch([query, category], () => {
  copied.value = null
})

function close() {
  emit('update:show', false)
}

function use(t: CameraTemplate) {
  emit('pick', t)
  close()
}

async function copy(t: CameraTemplate, i: number) {
  const text = t.p
  const done = () => {
    copied.value = i
    setTimeout(() => {
      if (copied.value === i) copied.value = null
    }, 1400)
  }
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text)
    else throw new Error('no clipboard api')
    done()
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    try {
      document.execCommand('copy')
      done()
    } finally {
      document.body.removeChild(ta)
    }
  }
}

/** 搜索框里回车直接选第一条：关键词打准了就不用再挪鼠标。
 *  走 input-props 而不是组件上的 @keydown —— naive-ui 会把它透到内部 input，
 *  弹窗里 autofocus 之后按键才落得准。 */
function onSearchKey(e: KeyboardEvent) {
  if (e.key !== 'Enter') return
  e.preventDefault()
  if (shown.value.length) use(shown.value[0])
}
</script>

<template>
  <n-modal
    :show="props.show"
    preset="card"
    :bordered="false"
    :style="{ width: 'min(94vw, 1000px)' }"
    @update:show="(v: boolean) => emit('update:show', v)"
  >
    <template #header>
      <div class="ct-head">
        <span class="ct-title">{{ props.title }}</span>
        <span class="muted ct-sub">
          {{ all.length ? `${all.length} 条 · ${categories.length} 类` : '正在载入…' }}
          · 每条都是可直接使用的完整镜头描述，中英文都能搜
        </span>
      </div>
    </template>

    <div class="ct-toolbar">
      <n-input
        v-model:value="query"
        size="small"
        clearable
        autofocus
        placeholder="搜运镜 / 景别 / 机位 / 打斗，如：环绕、orbit、推近、dolly、固定、POV、抖动、落点、打斗、whip pan"
        :input-props="{ onKeydown: onSearchKey }"
      />
      <div class="ct-chips">
        <button
          type="button"
          class="ct-chip"
          :class="{ on: category === '全部' }"
          @click="category = '全部'"
        >
          全部 <span class="ct-n">{{ all.length }}</span>
        </button>
        <button
          v-for="c in categories"
          :key="c.key"
          type="button"
          class="ct-chip"
          :class="{ on: category === c.key }"
          :title="c.key"
          @click="category = c.key"
        >
          {{ c.label }} <span class="ct-n">{{ c.count }}</span>
        </button>
      </div>
    </div>

    <div class="ct-body">
      <div v-if="loading" class="ct-loading">
        <n-spin size="small" /> <span class="muted">正在载入镜头库…</span>
      </div>

      <n-empty
        v-else-if="all.length && !filtered.length"
        description="没有匹配的镜头：换个词，或把分类切回「全部」"
        style="padding: 40px 0"
      />

      <div v-else class="ct-list">
        <div v-for="(t, i) in shown" :key="`${t.c}-${i}-${t.t}`" class="ct-card">
          <div class="ct-card-head">
            <span class="ct-name">{{ t.t }}</span>
            <span class="ct-tag">{{ t.k }}</span>
            <span
              v-if="t.tag2"
              class="ct-tag ct-tag-2"
              :class="{ 'ct-risk': t.tag2.includes('高风险') }"
            >{{ t.tag2 }}</span>
          </div>
          <div class="ct-text">{{ t.p }}</div>
          <div class="ct-acts">
            <span class="ct-src">{{ labels[t.c] || t.c }} · {{ t.s }}</span>
            <button type="button" class="ct-link" @click="copy(t, i)">
              {{ copied === i ? '已复制 ✓' : '复制' }}
            </button>
            <n-button size="tiny" type="primary" class="ct-use" @click="use(t)">选用这条</n-button>
          </div>
        </div>

        <div v-if="filtered.length > shown.length" class="ct-more muted">
          还有 {{ filtered.length - shown.length }} 条没铺出来，再输几个词缩窄范围；回车可直接选第一条。
        </div>
      </div>
    </div>

    <template #footer>
      <div class="ct-foot">
        <span class="muted ct-foot-note">
          当前显示 {{ shown.length }} / {{ filtered.length }} 条 · 选中后直接填入镜头描述，可再编辑；标「高风险」的是激进或实测不稳的运镜
        </span>
        <n-button size="small" @click="close">取消</n-button>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.ct-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
}
.ct-title {
  font-size: 14px;
  font-weight: 600;
}
.ct-sub {
  font-size: 11.5px;
}
.ct-toolbar {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--line);
}
.ct-chips {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
  max-height: 68px;
  overflow-y: auto;
}
.ct-chip {
  border: 1px solid transparent;
  background: var(--panel-2);
  color: var(--muted);
  border-radius: 6px;
  padding: 3px 9px;
  font-size: 11.5px;
  cursor: pointer;
  white-space: nowrap;
}
.ct-chip:hover {
  color: var(--accent);
}
.ct-chip.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
.ct-n {
  margin-left: 3px;
  font-variant-numeric: tabular-nums;
  opacity: 0.7;
}
.ct-body {
  max-height: 58vh;
  overflow-y: auto;
  padding-top: 10px;
}
.ct-loading {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 40px 0;
  justify-content: center;
}
.ct-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 10px;
}
.ct-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
  padding: 11px 12px 9px;
}
.ct-card:hover {
  border-color: var(--accent);
}
.ct-card-head {
  display: flex;
  align-items: baseline;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 7px;
}
.ct-name {
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.4;
  flex: 1 1 120px;
  min-width: 0;
}
.ct-tag {
  flex: none;
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
.ct-tag-2 {
  background: var(--panel-2);
  color: var(--muted);
  font-weight: 400;
}
.ct-risk {
  background: rgba(194, 96, 63, 0.14);
  color: #c2603f;
}
.ct-text {
  background: var(--panel-2);
  border-radius: 7px;
  padding: 9px 10px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--ink-2, var(--muted));
  flex: 1;
}
.ct-acts {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 8px;
}
.ct-src {
  font-size: 10.5px;
  color: var(--muted-2);
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ct-link {
  flex: none;
  border: 0;
  background: none;
  padding: 0;
  font-size: 11px;
  color: var(--muted);
  cursor: pointer;
}
.ct-link:hover {
  color: var(--accent);
}
.ct-use {
  margin-left: auto;
}
.ct-more {
  grid-column: 1 / -1;
  padding: 10px 2px;
  font-size: 11.5px;
}
.ct-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  justify-content: space-between;
}
.ct-foot-note {
  font-size: 11.5px;
}
</style>
