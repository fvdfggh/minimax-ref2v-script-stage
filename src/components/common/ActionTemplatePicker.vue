<script setup lang="ts">
/**
 * 招式 / 动作分镜模板库弹窗：挑一条，选中即填进「画面描述」。
 *
 * 和镜头模板弹窗（CameraTemplatePicker）是**两个独立入口**：那个写摄影机怎么动，
 * 这个写画面里的人怎么动。两份数据、两张同义词表互不混用，选中后不会互相覆盖。
 *
 * 做成独立组件是为了能挂在任何「写动作 / 写画面」的入口上：自己不管字段怎么存，
 * 只把选中的模板抛给调用方（@pick）。数据走动态 import，第一次打开才加载。
 *
 * 库里每一条都是完整、无占位符、用中性指代的动作闭环，不绑定任何人物/场景，
 * 所以卡片直接把全文摊开，点「选用这条」就能用。搜索是模糊的：多词 AND、
 * 中英同义（搜「roundhouse」能找到鞭腿）、短字段漏字容错；「打斗」这类总括词
 * 当成「打开全库」而不是过滤条件。具体规则在 domain/actionTemplateSearch.ts。
 *
 * 库内有两批：写实武术 78 条（A 来源）与特效战斗 56 条（P 来源，分类名带「特效」）。
 * 特效批只收「经过别人实践」的写法：每条额外带 q（别人实际用过的 prompt 原文摘录）
 * 与 ev（那次实践的结果 / 翻车 / 参数结论），卡片上直接摊开，可逐条点开来源核对；
 * tag2 是证据等级（成品复盘 / 独立复测 / 作者实测 / 案例收录 / 实测高风险…）。
 * 正文中性锚点（光流 / 粒子 / 碎屑 …）不是最终效果，每条带 sw 可替换槽：
 * 卡片会摊开这行，并提供「复制改造指令」——生成一段带替换槽、实践结论与约束的
 * 中文指令，粘给 AI 按当前段落的主体设计改造外观，动作闭环与中性指代不动。
 * q / ev 只作证据展示与复制，绝不写进画面描述。写实批没有这些字段，不显示这些区块。
 */
import { computed, ref, shallowRef, watch } from 'vue'
import { NButton, NEmpty, NInput, NModal, NSpin } from 'naive-ui'
import type { ActionTemplate } from '@/data/actionTemplates'
import { searchActionTemplates } from '@/domain/actionTemplateSearch'

const props = withDefaults(
  defineProps<{
    show: boolean
    /** 弹窗标题：不同入口可以写「挑一个招式」/「挑一拍动作」 */
    title?: string
  }>(),
  { title: '动作分镜模板库' }
)

const emit = defineEmits<{
  'update:show': [boolean]
  pick: [ActionTemplate]
}>()

type Lib = typeof import('@/data/actionTemplates')
const lib = shallowRef<Lib | null>(null)
const loading = ref(false)
const query = ref('')
const category = ref('全部')
/** 一张卡有三种复制（正文 / 别人原文 / 改造指令），用 key 区分，避免按钮互相抢状态 */
const copied = ref<string | null>(null)

/** 卡片是纯文本，134 条一次铺完也不重；留余量，以后继续扩库不必先改这里 */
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
      lib.value = await import('@/data/actionTemplates')
    } finally {
      loading.value = false
    }
  },
  { immediate: true }
)

const all = computed<ActionTemplate[]>(() => lib.value?.ACTION_TEMPLATES ?? [])
const labels = computed<Record<string, string>>(() => lib.value?.ACTION_CATEGORY_LABELS ?? {})
const categories = computed(() => (lib.value?.ACTION_CATEGORIES ?? []).map((key) => ({
  key,
  label: labels.value[key] ?? key,
  count: all.value.filter((t) => t.c === key).length
})))

const filtered = computed(() =>
  searchActionTemplates(all.value, query.value, category.value, labels.value)
)
const shown = computed(() => filtered.value.slice(0, PAGE))

watch([query, category], () => {
  copied.value = null
})

function close() {
  emit('update:show', false)
}

function use(t: ActionTemplate) {
  emit('pick', t)
  close()
}

async function copyText(text: string, key: string) {
  const done = () => {
    copied.value = key
    setTimeout(() => {
      if (copied.value === key) copied.value = null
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

function copy(t: ActionTemplate, i: number) {
  return copyText(t.p, `${i}:p`)
}

function copyQuote(t: ActionTemplate, i: number) {
  return copyText(t.q ?? '', `${i}:q`)
}

/**
 * 给 AI 的改造指令：只让 AI 替换特效外观，动作闭环、双方互动、中性指代锁死。
 * 附带这条的实践结论 ev，让 AI 知道别人实测踩过什么坑（多人、连招、精确时序…），
 * 改造时别把已经翻车过的写法又加回来。
 * 这条指令不写进任何字段，只是复制到剪贴板，交给用户自己粘给 AI。
 */
function rewriteInstruction(t: ActionTemplate): string {
  return [
    '请把下面这句战斗画面描述改造成符合当前段落主体与风格的画面描述，只替换特效外观，不动动作闭环：',
    t.p,
    t.sw ? `可替换槽：${t.sw}（按当前段落的主体设计挑一个，同一段内保持一致）` : '',
    t.ev ? `这条的实践依据（改造时别把已知的坑加回来）：${t.ev}` : '',
    '要求：保持中性指代（一方 / 另一方 / 双方），只写画面里可见的动作与特效，不写具体人物、场景、镜头运镜、音效、时间戳；输出一句完整中文。'
  ].filter(Boolean).join('\n')
}

function copyRewrite(t: ActionTemplate, i: number) {
  return copyText(rewriteInstruction(t), `${i}:ai`)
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
          · 每条都是可直接使用的完整动作闭环；特效批逐条附别人实践过的原文与结果，可复制改造指令交给 AI
        </span>
      </div>
    </template>

    <div class="ct-toolbar">
      <n-input
        v-model:value="query"
        size="small"
        clearable
        autofocus
        placeholder="搜招式 / 攻防 / 特效 / 证据等级，如：直拳、鞭腿、摔投、冲击波、残影、vfx、复测、实测高风险、原文"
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
        <n-spin size="small" /> <span class="muted">正在载入动作库…</span>
      </div>

      <n-empty
        v-else-if="all.length && !filtered.length"
        description="没有匹配的招式：换个词，或把分类切回「全部」"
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
          <!-- 实践证据：q 是别人实际用过的原文，ev 是那次跑出来的结果 / 坑。
               q 里常有具体人物场景，那是出处、不是要填进画面描述的内容，所以单独一栏。 -->
          <div v-if="t.q || t.ev" class="ct-ev">
            <div v-if="t.q" class="ct-ev-row">
              <span class="ct-ev-k">别人用过的原文</span>
              <span class="ct-ev-q">{{ t.q }}</span>
            </div>
            <div v-if="t.ev" class="ct-ev-row">
              <span class="ct-ev-k">实践结果</span>{{ t.ev }}
            </div>
          </div>
          <div v-if="t.sw" class="ct-swap" :title="'可替换槽：按当前段落的主体与风格替换锚点'">
            <span class="ct-swap-k">可改造</span>{{ t.sw }}
          </div>
          <div class="ct-acts">
            <span class="ct-src">{{ labels[t.c] || t.c }} · {{ t.s }}</span>
            <button type="button" class="ct-link" @click="copy(t, i)">
              {{ copied === `${i}:p` ? '已复制 ✓' : '复制' }}
            </button>
            <button
              v-if="t.q"
              type="button"
              class="ct-link"
              :title="'复制别人实际用过的 prompt 原文，便于回查出处'"
              @click="copyQuote(t, i)"
            >
              {{ copied === `${i}:q` ? '已复制 ✓' : '复制原文' }}
            </button>
            <button
              v-if="t.sw"
              type="button"
              class="ct-link ct-link-ai"
              @click="copyRewrite(t, i)"
            >
              {{ copied === `${i}:ai` ? '已复制 ✓' : '复制改造指令' }}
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
          当前显示 {{ shown.length }} / {{ filtered.length }} 条 · 选中后直接填入画面描述；特效批卡片摊开的是别人实践过的原文与结果，「复制改造指令」把可替换槽连同已知踩坑一起交给 AI。标「实测高风险」的条目在实践结论里写清了翻车原因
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
  max-width: 190px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
.ct-ev {
  margin-top: 6px;
  padding: 7px 9px;
  border-radius: 6px;
  border-left: 2px solid var(--accent);
  background: var(--panel-2);
  font-size: 10.5px;
  line-height: 1.65;
  color: var(--muted);
}
.ct-ev-row + .ct-ev-row {
  margin-top: 4px;
  padding-top: 4px;
  border-top: 1px dashed var(--line);
}
.ct-ev-k {
  margin-right: 6px;
  color: var(--accent);
  font-weight: 600;
  white-space: nowrap;
}
.ct-ev-q {
  color: var(--ink-2, var(--muted));
  font-style: italic;
}
.ct-swap {
  margin-top: 6px;
  padding: 5px 8px;
  border-radius: 6px;
  background: var(--accent-soft);
  color: var(--muted);
  font-size: 10.5px;
  line-height: 1.6;
  word-break: break-all;
}
.ct-swap-k {
  margin-right: 6px;
  color: var(--accent);
  font-weight: 600;
  white-space: nowrap;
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
.ct-link-ai {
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
