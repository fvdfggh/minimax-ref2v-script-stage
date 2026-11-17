<script setup lang="ts">
/**
 * 模板库左栏 —— 只做筛选，不画卡片。
 *
 * 三栏布局里它是最窄的一列：区（模板/验证中）+ 搜索 + 表达 + 人数。
 * 算出「当前该看哪些」后通过 `shown` 抛给中间卡片墙，自己只管胶囊与计数。
 *
 * 计数跟着「另一个筛选」走：选了人数，表达胶囊上的数字就是这一档下的条数；
 * 选了表达，人数胶囊上的数字就是这一类下的条数。数字对不上实际结果，
 * 人才会怀疑筛选坏了 —— 所以每个胶囊都必须能点进去数出这个数。
 */
import { computed, ref, watch } from 'vue'
import { NInput, NPopover } from 'naive-ui'
import {
  CAST_LABEL,
  CAST_ORDER,
  TEMPLATE_KINDS,
  type ShotTemplate,
  type TemplateCastKind,
  type TemplateKind
} from '@/domain/shotTemplate'

const props = defineProps<{ items: ShotTemplate[] }>()
const emit = defineEmits<{
  /** 当前筛选下要展示的模板（中间卡片墙消费） */
  shown: [list: ShotTemplate[]]
  create: [kind: TemplateKind, cast: TemplateCastKind]
}>()

type ZoneKey = 'shelf' | 'pool'
const zone = ref<ZoneKey>(props.items.some((t) => t.listed) ? 'shelf' : 'pool')
const q = ref('')
const kindFilter = ref<'all' | TemplateKind>('all')
const castFilter = ref<'all' | TemplateCastKind>('all')

const KINDS: TemplateKind[] = ['white', 'prompt']

const counts = computed(() => ({
  shelf: props.items.filter((t) => !!t.listed).length,
  pool: props.items.filter((t) => !t.listed).length
}))

const zoneItems = computed(() => props.items.filter((t) => (zone.value === 'shelf' ? !!t.listed : !t.listed)))

function textHit(tpl: ShotTemplate): boolean {
  const needle = q.value.trim().toLowerCase()
  if (!needle) return true
  return [tpl.name, tpl.line, tpl.cat, ...tpl.tags].join(' ').toLowerCase().includes(needle)
}

/*
 * 人数只有五档（单人/双人/三人/四人/多人），互斥：一条模板只属于一档。
 * 筛选就是这一维的过滤，不做任何「兼容另一档」的放行。
 */
function match(tpl: ShotTemplate): boolean {
  if (kindFilter.value !== 'all' && tpl.kind !== kindFilter.value) return false
  if (castFilter.value !== 'all' && tpl.cast !== castFilter.value) return false
  return textHit(tpl)
}

const castCounts = computed<Record<string, number>>(() => {
  const list = zoneItems.value.filter((t) => (kindFilter.value === 'all' || t.kind === kindFilter.value) && textHit(t))
  const out: Record<string, number> = { all: list.length }
  for (const c of CAST_ORDER) out[String(c)] = list.filter((t) => t.cast === c).length
  return out
})

/** 表达计数按「当前区 + 当前人数」算：模板区里没有白模就别显示 15 */
const kindCounts = computed<Record<TemplateKind, number>>(() => {
  const list = zoneItems.value.filter((t) => (castFilter.value === 'all' || t.cast === castFilter.value) && textHit(t))
  return {
    white: list.filter((t) => t.kind === 'white').length,
    prompt: list.filter((t) => t.kind === 'prompt').length
  }
})

const shown = computed(() =>
  zoneItems.value
    .filter(match)
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
)

watch(shown, (list) => emit('shown', list), { immediate: true })

/* ── 新建 ─────────────────────────────────────────────────────────── */

const showCreate = ref(false)
const newKind = ref<TemplateKind>('prompt')
const newCast = ref<TemplateCastKind>(1)

function create(): void {
  showCreate.value = false
  emit('create', newKind.value, newCast.value)
}
</script>

<template>
  <aside class="filter">
    <div class="f-head">
      <div class="seg">
        <button class="seg-btn" :class="{ on: zone === 'shelf' }" @click="zone = 'shelf'">
          模板<span class="seg-n">{{ counts.shelf }}</span>
        </button>
        <button class="seg-btn" :class="{ on: zone === 'pool' }" @click="zone = 'pool'">
          验证中<span class="seg-n">{{ counts.pool }}</span>
        </button>
      </div>

      <n-popover v-model:show="showCreate" trigger="click" placement="bottom-end" :show-arrow="false">
        <template #trigger>
          <button class="add" title="新建模板">+</button>
        </template>
        <div class="create">
          <div class="create-label">表达方式</div>
          <div class="seg wide">
            <button
              v-for="k in KINDS"
              :key="k"
              class="seg-btn"
              :class="{ on: newKind === k }"
              @click="newKind = k"
            >
              {{ TEMPLATE_KINDS[k].mark }} · {{ TEMPLATE_KINDS[k].short }}
            </button>
          </div>
          <p class="create-hint">
            {{ TEMPLATE_KINDS[newKind].canvas }} —— {{ TEMPLATE_KINDS[newKind].how }}
          </p>
          <div class="create-label">人数</div>
          <div class="seg wrap">
            <button
              v-for="c in CAST_ORDER"
              :key="String(c)"
              class="seg-btn"
              :class="{ on: newCast === c }"
              @click="newCast = c"
            >
              {{ CAST_LABEL[String(c)] }}
            </button>
          </div>
          <button class="create-go" @click="create">创建</button>
        </div>
      </n-popover>
    </div>

    <n-input v-model:value="q" size="small" placeholder="搜名字 / 指令 / 分类" clearable class="f-search" />

    <div class="f-row">
      <span class="f-row-label">表达</span>
      <button class="chip" :class="{ on: kindFilter === 'all' }" @click="kindFilter = 'all'">
        全部<span class="chip-n">{{ kindCounts.white + kindCounts.prompt }}</span>
      </button>
      <button
        v-for="k in KINDS"
        :key="k"
        class="chip"
        :class="[`ck-${k}`, { on: kindFilter === k }]"
        :title="TEMPLATE_KINDS[k].label"
        @click="kindFilter = k"
      >
        {{ TEMPLATE_KINDS[k].short }}<span class="chip-n">{{ kindCounts[k] }}</span>
      </button>
    </div>

    <div class="f-row">
      <span class="f-row-label">人数</span>
      <button class="chip" :class="{ on: castFilter === 'all' }" @click="castFilter = 'all'">
        全部<span class="chip-n">{{ castCounts.all }}</span>
      </button>
      <button
        v-for="c in CAST_ORDER"
        :key="String(c)"
        class="chip"
        :class="{ on: castFilter === c, zero: !castCounts[String(c)] }"
        @click="castFilter = c"
      >
        {{ CAST_LABEL[String(c)] }}<span class="chip-n">{{ castCounts[String(c)] }}</span>
      </button>
    </div>

    <div class="f-total">共 {{ shown.length }} 条</div>
  </aside>
</template>

<style scoped>
.filter {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  height: 100%;
  padding-right: 12px;
  border-right: 1px solid var(--line);
}
.f-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}
.seg {
  display: inline-flex;
  padding: 2px;
  border-radius: 7px;
  background: var(--panel-3);
  gap: 2px;
}
.seg.wide {
  width: 100%;
}
.seg.wrap {
  flex-wrap: wrap;
}
.seg-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: none;
  background: transparent;
  color: var(--muted);
  font-size: 11.5px;
  padding: 3px 9px;
  border-radius: 5px;
  cursor: pointer;
  white-space: nowrap;
}
.seg-btn.on {
  background: var(--panel);
  color: var(--text);
  box-shadow: var(--shadow-1);
}
.seg-n {
  font-size: 10px;
  color: var(--muted-3);
  font-variant-numeric: tabular-nums;
}
.f-search {
  width: 100%;
}
.add {
  margin-left: auto;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: var(--panel);
  color: var(--muted);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
}
.add:hover {
  border-color: var(--accent-line);
  color: var(--accent);
}
.f-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 3px;
  flex: 0 0 auto;
}
.f-row-label {
  flex: 0 0 auto;
  width: 20px;
  font-size: 9.5px;
  color: var(--muted-3);
}
.chip {
  border: none;
  background: transparent;
  color: var(--muted-2);
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  cursor: pointer;
  transition: background 0.12s, color 0.12s;
}
.chip:hover {
  background: var(--hover);
  color: var(--text-2);
}
.chip.on {
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-weight: 500;
}
.chip-n {
  margin-left: 3px;
  font-size: 9.5px;
  color: var(--muted-3);
  font-variant-numeric: tabular-nums;
}
.chip.on .chip-n {
  color: inherit;
  opacity: 0.7;
}
/* 0 条：点进去只有一句空话，压暗让人先看见再点 */
.chip.zero:not(.on) {
  opacity: 0.45;
}
/* 表达用色区分于人数：白模暖、提示词蓝，和卡片角标同一套颜色 */
.chip.ck-white.on {
  background: var(--warn-soft);
  color: var(--warn-ink);
}
.f-total {
  margin-top: auto;
  font-size: 10.5px;
  color: var(--muted-3);
  font-variant-numeric: tabular-nums;
}
.create {
  display: flex;
  flex-direction: column;
  gap: 7px;
  width: 244px;
  padding: 2px;
}
.create-label {
  font-size: 10.5px;
  color: var(--muted-2);
}
.create-hint {
  margin: 0;
  font-size: 10px;
  line-height: 1.6;
  color: var(--muted-3);
}
.create-go {
  border: none;
  background: var(--accent);
  color: #fff;
  font-size: 12px;
  padding: 5px 0;
  border-radius: 6px;
  cursor: pointer;
}
</style>
