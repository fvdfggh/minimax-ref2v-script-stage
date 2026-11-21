<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  NAlert,
  NButton,
  NCheckbox,
  NInput,
  NModal,
  useMessage
} from 'naive-ui'
import { useAdviceStore } from '@/stores/advice'
import { useAssemblyStore } from '@/stores/assembly'
import { useBeatStore } from '@/stores/beats'
import { usePipelineStore } from '@/stores/pipeline'
import { useProjectStore } from '@/stores/project'
import { useProviderStore } from '@/stores/provider'
import { useRegistryStore } from '@/stores/registry'
import {
  ADVICE_BEAT_BLOCKS,
  ADVICE_BEAT_BLOCK_KEYS,
  ADVICE_STAGE_LABEL,
  limitAdviceToFocus
} from '@/core/llm/advice'
import type {
  AdviceBeatBlock,
  AdviceFocus,
  AdvicePrevisBrief,
  AdvicePrevisPatch,
  AdviceStage,
  AdviceInput,
  AdviceSegmentBrief,
  StageAdvice
} from '@/core/llm/advice'
import type { PrevisPatchRow } from '@/previs/advice'
import type { Beat, Entity } from '@/domain/types'
import DetailModal from './DetailModal.vue'
import InfoTip from './common/InfoTip.vue'

const props = defineProps<{
  stage: AdviceStage
  /** 收紧模型可改的范围 */
  scope?: AdviceInput['scope']
  placeholder?: string
  /** 直接给几句常用说法，省得每次从零组织语言 */
  presets?: string[]
  /**
   * 由页面自己摆位（摆进工具条）时传 true：入口不再 fixed 悬浮。
   *
   * 为什么要这个：③ 页里「组合」和「整段字段」现在是同一屏的两层，
   * 两个悬浮球会叠在右下角 —— 一个压着另一个，谁也点不准。
   */
  inline?: boolean
  /**
   * 白模预演阶段专用：预演记录不在库里，补丁由页面自己读写。
   * 清单给模型、explain 做预览、apply 落盘。
   */
  previs?: {
    brief: AdvicePrevisBrief
    explain: (patch: AdvicePrevisPatch) => PrevisPatchRow[]
    apply: (patch: AdvicePrevisPatch) => { applied: number; skipped: string[] }
  }
  /**
   * ② 细节填充的「分块选中」：调用方（勾选片段模式）传进来的一批 beat id 快照。
   * 只在用户切到「选中的 N 块」时才生效；不传 / 空 = 这个页面没有分块能力。
   */
  focusBeatIds?: string[]
  /** 是否显示「要改哪些字段块」chips：目前只有细节填充开 */
  blockPicker?: boolean
}>()

const emit = defineEmits<{ applied: [] }>()

const advice = useAdviceStore()
const project = useProjectStore()
const beats = useBeatStore()
const registry = useRegistryStore()
const assembly = useAssemblyStore()
const pipeline = usePipelineStore()
const provider = useProviderStore()
const message = useMessage()

const request = ref('')
/** 意见抽屉是否展开 */
const panelOpen = ref(false)
/** 改动审查弹窗是否展开 */
const open = ref(false)
const busy = ref(false)
const result = ref<StageAdvice | null>(null)
const picked = ref<Set<string>>(new Set())
const report = ref<string[]>([])

const ordered = computed(() => beats.ordered)
const settings = computed(() => project.settings)

/* --------------------------- 分块选中 --------------------------- */

/**
 * 「先选块，再提意见」。
 *
 * 只把选中的**片段**和**字段块**交给模型是不够的：提示词是"请"，模型偶尔会
 * 顺手改没勾的片段。所以 activeFocus 同时喂给提示词和 limitAdviceToFocus ——
 * 回来之后按同一份范围再裁一遍，预览里看到的就一定是能落盘的那几条。
 */
const focusOnly = ref(false)
const blocks = ref<Set<AdviceBeatBlock>>(new Set(ADVICE_BEAT_BLOCK_KEYS))

/** beat id → 全片清单序号（1 起）。清单是模型看到的编号口径，不是 id */
const focusIndexes = computed(() => {
  const ids = new Set(props.focusBeatIds ?? [])
  if (!ids.size) return []
  const out: number[] = []
  ordered.value.forEach((b, i) => {
    if (ids.has(b.id)) out.push(i + 1)
  })
  return out
})

const hasFocus = computed(() => focusOnly.value && focusIndexes.value.length > 0)

/** 悬在「选中的 N 块」上能看清到底是哪几块，不用回列表数描边 */
const focusTitles = computed(() =>
  focusIndexes.value
    .map((n) => `${n}. ${ordered.value[n - 1]?.title || '（无标题）'}`)
    .join('\n')
)

const activeFocus = computed<AdviceFocus | undefined>(() => {
  const beatIndexes = hasFocus.value ? focusIndexes.value : undefined
  const beatBlocks =
    props.blockPicker && blocks.value.size < ADVICE_BEAT_BLOCK_KEYS.length
      ? ADVICE_BEAT_BLOCK_KEYS.filter((k) => blocks.value.has(k))
      : undefined
  if (!beatIndexes?.length && !beatBlocks?.length) return undefined
  return { beatIndexes, beatBlocks }
})

const scopeText = computed(() => {
  const where = hasFocus.value ? `选中的 ${focusIndexes.value.length} 块` : '全片片段'
  const what =
    props.blockPicker && blocks.value.size < ADVICE_BEAT_BLOCK_KEYS.length
      ? ` · ${ADVICE_BEAT_BLOCKS.filter((b) => blocks.value.has(b.key))
          .map((b) => b.label)
          .join(' / ')}`
      : ''
  return where + what
})

function toggleBlock(key: AdviceBeatBlock) {
  const next = new Set(blocks.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  blocks.value = next
}

/** 从工具条的「提意见修改 N」进来：直接落在「选中的块」上 */
function openWithFocus() {
  focusOnly.value = true
  panelOpen.value = true
}

/** 右下角悬浮球进来：按全片打开，想收窄在抽屉里自己切 */
function openPanel() {
  focusOnly.value = false
  panelOpen.value = true
}

defineExpose({ openWithFocus })

/** 需要分组/段字段的阶段才算视图，主体登记与预演不碰段，没必要付这份开销 */
const withSegments = computed(
  () => !['split', 'enrich', 'subjects', 'previs'].includes(props.stage)
)

/** 非段类阶段直接空数组；其余复用 store 唯一的那一份段视图 */
const views = computed(() => (withSegments.value ? assembly.segmentViews : []))

const segmentBriefs = computed<AdviceSegmentBrief[]>(() =>
  views.value.map((v, i) => ({
    index: i + 1,
    beats: v.beats,
    // 同步页要同时看中英两侧才知道该改哪边；其它阶段仍按交付口径给一份
    fields: props.stage === 'sync' ? v.fields : v.delivery,
    fieldsEn: props.stage === 'sync' ? v.fieldsEn : undefined,
    stale: v.stale
  }))
)

const groupIds = computed(() => views.value.map((v) => v.group.id))

/* --------------------------- 变更预览 --------------------------- */

interface ChangeRow {
  key: string
  kind: '实体' | '片段' | '分段' | '字段' | '预演'
  op: string
  target: string
  changes: Array<{ label: string; before: string; after: string }>
  reason?: string
  /** 定位不到 / 参数非法：能看但不能勾 */
  blocked?: boolean
}

const OP_LABEL: Record<string, string> = {
  update: '修改',
  insert: '新增',
  delete: '删除',
  split: '切开',
  merge: '合并',
  refPrev: '引用上段',
  camera: '改机位',
  blocking: '改站位',
  'action-insert': '加动作',
  'action-update': '改动作',
  'action-delete': '删动作'
}

/**
 * 每个阶段只认自己那一类补丁。
 *
 * 模型偶尔会越界（在主体页回分镜补丁、在预演页回段字段），
 * 越界的一律不渲染也不应用 —— 各阶段的写入口本来就该分开。
 */
const allows = computed(() => {
  const stage = props.stage
  const structural = !['subjects', 'sync', 'previs'].includes(stage)
  return {
    entities: stage === 'subjects' || !['sync', 'previs'].includes(stage),
    beats: structural,
    groups: structural,
    fields: stage !== 'subjects' && stage !== 'previs',
    previs: stage === 'previs'
  }
})

function beatAt(n?: number): Beat | undefined {
  if (!n || n < 1) return undefined
  return ordered.value[n - 1]
}

function entityOf(name: string): Entity | undefined {
  return registry.entities.find((e) => e.name === name)
}

/**
 * 只渲染真正会变的字段。
 * after === null 表示「清空」，显示成（清空）；
 * after === undefined 表示「不改」，此时 after 收敛成 '' 与 before 相等，会被过滤掉。
 */
function diff(
  label: string,
  before: string | null | undefined,
  after: string | null | undefined
) {
  const b = (before ?? '').trim()
  const a = (after ?? '').trim()
  if (a === '' && b === '') return null
  if (b === a) return null
  return { label, before: b || '（空）', after: after === null ? '（清空）' : a || '（空）' }
}

/**
 * 拆解阶段只按已有主体引用，不在这里增删改主体 ——
 * 主体只从「主体登记」页控制。模型顺带给的主体补丁一律不渲染、不应用。
 */
const splitBlocksEntities = computed(() => props.stage === 'split')
const splitSkippedEntities = computed(() =>
  splitBlocksEntities.value ? (result.value?.entities ?? []).length : 0
)

const rows = computed<ChangeRow[]>(() => {
  const a = result.value
  if (!a) return []
  const out: ChangeRow[] = []

  if (allows.value.entities && !splitBlocksEntities.value) {
    ;(a.entities ?? []).forEach((p, i) => {
      const cur = entityOf(p.name)
      const changes = [
        diff('类型', cur?.type, p.type),
        diff('说话', cur?.kind, p.kind),
        diff('音色', cur?.voiceDesc ?? undefined, p.voiceDesc),
        diff('外观', cur?.textDesc ?? undefined, p.textDesc),
        diff('英文名', cur?.nameEn ?? undefined, p.nameEn),
        diff('英文音色', cur?.voiceDescEn ?? undefined, p.voiceDescEn),
        diff('英文外观', cur?.textDescEn ?? undefined, p.textDescEn)
      ].filter(Boolean)
      out.push({
        key: `e${i}`,
        kind: '实体',
        op: p.op,
        target: `${p.name}${cur ? '' : '（新建）'}`,
        changes: changes as ChangeRow['changes'],
        reason: p.reason
      })
    })
  }

  if (allows.value.beats) (a.beats ?? []).forEach((p, i) => {
    const cur = p.op === 'insert' ? undefined : beatAt(p.index)
    const label = p.op === 'insert' ? `插到 #${p.afterIndex ?? 0} 之后` : `#${p.index}`
    const changes = [
      diff('标题', cur?.title, p.title),
      diff('类型', cur?.kind, p.kind),
      diff('台词', cur?.dialogue ?? undefined, p.dialogue),
      diff('运镜', cur?.direction ?? undefined, p.direction),
      diff('画面', cur?.visualDesc ?? undefined, p.visualDesc),
      diff('场景', cur?.sceneId ? registry.entityById.get(cur.sceneId)?.name : undefined, p.scene),
      diff('说话人', cur?.speakerId ? registry.entityById.get(cur.speakerId)?.name : undefined, p.speaker),
      diff('聚焦', cur?.focusEntityId ? registry.entityById.get(cur.focusEntityId)?.name : undefined, p.focus),
      p.entities
        ? diff(
            '主体',
            (cur?.entities ?? []).map((id) => registry.entityById.get(id)?.name).filter(Boolean).join('+'),
            p.entities.join('+')
          )
        : null,
      diff('英文标题', cur?.titleEn, p.titleEn),
      diff('英文运镜', cur?.directionEn, p.directionEn),
      diff('英文画面', cur?.visualDescEn, p.visualDescEn)
    ].filter(Boolean)
    out.push({
      key: `b${i}`,
      kind: '片段',
      op: p.op,
      target: label,
      changes: changes as ChangeRow['changes'],
      reason: p.reason
    })
  })

  if (allows.value.groups) (a.groups ?? []).forEach((p, i) => {
    const target =
      p.op === 'split'
        ? `在片段 #${p.atBeatIndex} 之前切开`
        : p.op === 'merge'
          ? `第 ${p.fromSegment} ~ ${p.toSegment} 段合并`
          : `第 ${p.segment} 段`
    const changes =
      p.op === 'refPrev' ? [{ label: '引用上段', before: '—', after: p.refPrev ? '是' : '否' }] : []
    out.push({ key: `g${i}`, kind: '分段', op: p.op, target, changes, reason: p.reason })
  })

  if (allows.value.fields) (a.fields ?? []).forEach((p, i) => {
    const view = views.value[p.segment - 1]
    // 同步页按补丁自己说的那一侧取原值；其它阶段仍读交付口径
    const side = p.lang ?? (props.stage === 'deliver' ? 'en' : 'zh')
    const cur = (side === 'en' ? view?.fieldsEn[p.key] : view?.fields[p.key]) ?? ''
    const sideLabel = props.stage === 'sync' ? (side === 'en' ? '英文' : '中文') : ''
    out.push({
      key: `f${i}`,
      kind: '字段',
      op: 'update',
      target: `第 ${p.segment} 段 · ${p.key}${sideLabel ? ` · ${sideLabel}` : ''}`,
      changes: [{ label: p.key, before: cur.trim() || '（空）', after: p.value.trim() || '（空）' }],
      reason: p.reason
    })
  })

  if (allows.value.previs && props.previs) {
    ;(a.previs ?? []).forEach((p, i) => {
      const parts = props.previs!.explain(p)
      const blocked = parts.some((r) => !!r.warn)
      const notes = parts.map((r) => r.warn ?? r.note).filter((x): x is string => !!x)
      out.push({
        key: `p${i}`,
        kind: '预演',
        op: p.op,
        target: parts[0]?.label ?? `第 ${p.shot} 镜`,
        changes: parts.map((r, j) => ({
          label: j === 0 ? '现状' : '',
          before: r.before,
          after: r.after
        })),
        reason: [p.reason, ...notes].filter(Boolean).join('；') || undefined,
        blocked
      })
    })
  }

  return out
})

const skippedRows = computed(() =>
  rows.value.filter((r) => r.changes.length === 0 && r.kind !== '分段' && r.op !== 'delete')
)

/* --------------------------- 交互 --------------------------- */

async function ask() {
  const text = request.value.trim()
  if (!text) {
    message.warning('先说说你想改什么')
    return
  }
  if (!provider.ready) {
    message.warning('请先在模型设置里配置好供应商')
    return
  }
  if (props.stage === 'previs' && !props.previs) {
    message.warning('预演还没生成，先点「重新从分镜生成」')
    return
  }
  if (props.blockPicker && !blocks.value.size) {
    message.warning('先勾上这次要改的字段块')
    return
  }
  busy.value = true
  report.value = []
  try {
    const res = await pipeline.runAdvice({
      stage: props.stage,
      request: text,
      beats: ordered.value,
      entities: registry.entities,
      groups: assembly.current?.groups,
      segments: segmentBriefs.value.length ? segmentBriefs.value : undefined,
      schema: project.fieldSchema,
      previs: props.previs?.brief,
      scope: props.scope,
      focus: activeFocus.value
    })
    // 提示词之外再硬裁一遍：模型越界改了没勾的块，预览里就不该出现
    result.value = limitAdviceToFocus(res, activeFocus.value)
    // 默认全选"确实会改东西"的条目；定位不到的补丁看得出来但勾不上
    // 删除没有「字段前后值」，但它确实会改东西，默认也要勾上
    picked.value = new Set(
      rows.value
        .filter(
          (r) => !r.blocked && (r.changes.length > 0 || r.kind === '分段' || r.op === 'delete')
        )
        .map((r) => r.key)
    )
    // 抽屉让位给审查弹窗，免得两层浮层叠在一起
    panelOpen.value = false
    open.value = true
  } catch (e) {
    message.error((e as Error).message)
  } finally {
    busy.value = false
  }
}

function toggle(key: string) {
  if (rows.value.find((r) => r.key === key)?.blocked) return
  const next = new Set(picked.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  picked.value = next
}

/** 只把勾选的补丁交回去，其余丢掉 */
function filtered(): StageAdvice | null {
  const a = result.value
  if (!a) return null
  return {
    summary: a.summary,
    entities: allows.value.entities && !splitBlocksEntities.value
      ? (a.entities ?? []).filter((_, i) => picked.value.has(`e${i}`))
      : [],
    beats: allows.value.beats ? (a.beats ?? []).filter((_, i) => picked.value.has(`b${i}`)) : [],
    groups: allows.value.groups ? (a.groups ?? []).filter((_, i) => picked.value.has(`g${i}`)) : [],
    fields: allows.value.fields ? (a.fields ?? []).filter((_, i) => picked.value.has(`f${i}`)) : [],
    previs: allows.value.previs ? (a.previs ?? []).filter((_, i) => picked.value.has(`p${i}`)) : [],
    notes: a.notes
  }
}

async function confirm() {
  const a = filtered()
  if (!a) return
  if (!picked.value.size) {
    message.info('没有勾选任何改动')
    return
  }
  busy.value = true
  try {
    // 预演不在库里：补丁直接交给预演页落到 `previs:<pid>` 记录上
    if (props.stage === 'previs') {
      if (!props.previs) {
        message.warning('预演还没生成，先点「生成预演」')
        return
      }
      let applied = 0
      const skipped: string[] = []
      for (const p of a.previs ?? []) {
        const one = props.previs.apply(p)
        applied += one.applied
        skipped.push(...one.skipped)
      }
      open.value = false
      request.value = ''
      report.value = [`预演：应用 ${applied} 条`, ...skipped]
      message.success('已应用改动')
      emit('applied')
      return
    }

    // 交付页改的是英文终稿，其它阶段改中文工作稿
    const res = await advice.apply(a, groupIds.value, props.stage === 'deliver' ? 'en' : 'zh')
    open.value = false
    request.value = ''

    const lines: string[] = []
    if (res.entities.inserted || res.entities.updated || res.entities.deleted) {
      lines.push(
        `实体：新增 ${res.entities.inserted} · 修改 ${res.entities.updated} · 删除 ${res.entities.deleted}`
      )
    }
    if (res.beats.inserted || res.beats.updated || res.beats.deleted) {
      lines.push(
        `片段：新增 ${res.beats.inserted} · 修改 ${res.beats.updated} · 删除 ${res.beats.deleted}`
      )
    }
    if (res.groups.split || res.groups.merged || res.groups.refPrev) {
      lines.push(`分段：切开 ${res.groups.split} · 合并 ${res.groups.merged} · 引用上段 ${res.groups.refPrev}`)
    }
    if (res.fields.updated) lines.push(`段字段：修改 ${res.fields.updated}`)
    if (res.adopted) lines.push(`新增的 ${res.adopted} 个片段已自动并入相邻段`)
    if (res.dropped) lines.push(`${res.dropped} 个已删除片段的引用已从分段里清掉`)
    if (res.renumbered) lines.push(`重算了 ${res.renumbered} 个实体的编号`)

    report.value = [...lines, ...res.skipped]
    message.success('已应用改动')
    emit('applied')

    // 上游一变，后面的阶段就会过期，这里直接说清楚
    const dirty =
      res.beats.inserted +
      res.beats.updated +
      res.beats.deleted +
      res.entities.inserted +
      res.entities.updated +
      res.entities.deleted
    if (dirty && withSegments.value) {
      message.info('受影响的段字段已标记为需要重新生成，去「③ 组合与缝合」下面的字段补全处理', { duration: 5000 })
    }
  } catch (e) {
    message.error((e as Error).message)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <!--
    外壳本身不占布局：入口是 fixed 悬浮按钮，抽屉/弹窗都走 Teleport。
    所以放在页面哪个位置都行，各阶段不用再为它留版面。
  -->
  <div :class="{ 'is-inline': inline }">
    <button
      class="advice-fab"
      type="button"
      :title="`${ADVICE_STAGE_LABEL[stage]} · 提意见`"
      @click="openPanel"
    >
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M21 11.5a8.4 8.4 0 0 1-8.5 8.4H8l-4.5 3v-6.6A8.4 8.4 0 0 1 12 3.1a8.4 8.4 0 0 1 9 8.4Z" />
      </svg>
      提意见
      <span v-if="report.length" class="advice-fab-dot" />
    </button>

    <DetailModal v-model:show="panelOpen" title="提意见" :width="620">
      <div class="stack" style="gap: 12px">
          <div class="muted row" style="font-size: 12.5px; gap: 0; align-items: center">
            {{ ADVICE_STAGE_LABEL[stage] }}
            <InfoTip
              :width="340"
              text="模型只负责判断「哪些对象要改、改成什么」，输出结构化补丁；你逐条确认之后才会写进库。"
            />
          </div>

          <!--
            分块选中：先把这次意见的范围圈死，再写意见。
            片段块由调用方（② 勾选片段）传 id 快照；字段块在这里逐类勾。
            两块都不勾等价于全片全字段 —— 和原来的提意见完全一致。
          -->
          <div v-if="blockPicker || focusIndexes.length" class="advice-scope">
            <div class="advice-scope-head">
              <b>本次要改哪些块</b>
              <span class="muted">没勾的，模型一律不动</span>
            </div>

            <div class="row" style="gap: 6px; flex-wrap: wrap">
              <button
                type="button"
                class="advice-scope-chip"
                :class="{ on: !hasFocus }"
                @click="focusOnly = false"
              >
                全片
              </button>
              <button
                v-if="focusIndexes.length"
                type="button"
                class="advice-scope-chip"
                :class="{ on: hasFocus }"
                :title="focusTitles"
                @click="focusOnly = true"
              >
                选中的 {{ focusIndexes.length }} 块
              </button>
              <span v-else class="muted" style="font-size: var(--fs-base)">
                在「勾选片段」里挑几块，这里就能只改它们
              </span>
            </div>

            <template v-if="blockPicker">
              <div class="advice-scope-label">字段块</div>
              <div class="row" style="gap: 6px; flex-wrap: wrap">
                <button
                  v-for="b in ADVICE_BEAT_BLOCKS"
                  :key="b.key"
                  type="button"
                  class="advice-block-chip"
                  :class="{ on: blocks.has(b.key) }"
                  @click="toggleBlock(b.key)"
                >
                  {{ b.label }}
                </button>
              </div>
              <div class="row" style="gap: 4px; margin-top: 6px">
                <span class="muted" style="font-size: var(--fs-base)">
                  已勾 {{ blocks.size }} / {{ ADVICE_BEAT_BLOCKS.length }} 类
                </span>
                <n-button size="tiny" quaternary @click="blocks = new Set(ADVICE_BEAT_BLOCK_KEYS)">
                  全选
                </n-button>
                <n-button size="tiny" quaternary @click="blocks = new Set()">清空</n-button>
              </div>
            </template>
          </div>

          <n-input
            v-model:value="request"
            type="textarea"
            :rows="7"
            :placeholder="
              placeholder ?? '例如：第 3 到第 5 个片段其实是连续的一个长动作，帮我拆细一点'
            "
            @keydown.ctrl.enter="ask"
          />

          <div v-if="presets?.length" class="stack" style="gap: 6px">
            <div class="muted" style="font-size: var(--fs-base)">常用说法</div>
            <div class="row" style="gap: 6px; flex-wrap: wrap; align-items: flex-start">
              <button
                v-for="(p, i) in presets"
                :key="i"
                class="advice-preset"
                type="button"
                @click="request = p"
              >
                {{ p }}
              </button>
            </div>
          </div>

          <n-button
            type="primary"
            block
            :loading="busy || pipeline.running"
            :disabled="!provider.ready"
            @click="ask"
          >
            {{ pipeline.running ? pipeline.progress : '分析' }}
          </n-button>

          <n-alert v-if="!provider.ready" type="warning" :bordered="false">
            还没配置模型供应商，先去右上角「模型设置」。
          </n-alert>

          <div v-if="report.length" class="stack" style="gap: 4px">
            <div class="muted" style="font-size: var(--fs-base)">上次应用的结果</div>
            <div v-for="(line, i) in report" :key="i" class="issue info">{{ line }}</div>
          </div>
        </div>
    </DetailModal>

    <n-modal v-model:show="open" preset="card" title="确认改动" style="max-width: 880px">
      <div v-if="activeFocus" class="advice-scope-note">
        本次范围：{{ scopeText }} · 范围外的改动已剔除
      </div>
      <n-alert v-if="result?.summary" type="info" :bordered="false" style="margin-bottom: 10px">
        {{ result.summary }}
      </n-alert>

      <n-alert
        v-if="splitSkippedEntities"
        type="warning"
        :bordered="false"
        style="margin-bottom: 10px"
      >
        拆解阶段只按已有主体引用：这次建议里有 {{ splitSkippedEntities }} 条主体改动已跳过，
        主体请到「主体登记」页增删改。
      </n-alert>

      <div class="row-between" style="margin-bottom: 8px">
        <span class="muted row" style="font-size: 12.5px; gap: 0; align-items: center">
          勾选要应用的条目
          <InfoTip size="sm" :width="280" text="没被点到的对象模型不会动，也不会顺手润色。" />
        </span>
        <div class="row" style="gap: 6px">
          <n-button size="tiny" quaternary @click="picked = new Set(rows.map((r) => r.key))">
            全选
          </n-button>
          <n-button size="tiny" quaternary @click="picked = new Set()">全不选</n-button>
        </div>
      </div>

      <div v-if="!rows.length" class="empty" style="padding: 24px">
        <div>模型没有给出任何改动</div>
        <div class="muted" style="font-size: var(--fs-base); margin-top: 6px">
          {{
            activeFocus
              ? '选中的块里没有需要改的，或者模型给的改动落在范围外已被剔除'
              : '可能是你的意见本身不需要改结构，或者诉求它判断表达不了'
          }}
        </div>
      </div>

      <div class="scroll-pane" style="max-height: 52vh; padding-right: 4px">
        <div class="stack" style="gap: 8px">
          <div
            v-for="r in rows"
            :key="r.key"
            class="panel"
            :style="{
              padding: '9px 11px',
              opacity: picked.has(r.key) ? 1 : 0.5,
              borderColor: picked.has(r.key) ? 'var(--accent)' : 'var(--line)'
            }"
          >
            <div class="row" style="gap: 8px; align-items: center">
              <n-checkbox
                :checked="picked.has(r.key)"
                :disabled="r.blocked"
                @update:checked="() => toggle(r.key)"
              />
              <span class="tag-chip" style="background: var(--hover); color: var(--label)">{{ r.kind }}</span>
              <span class="tag-chip" :style="{ background: r.op.includes('delete') ? 'var(--err-soft)' : 'var(--ok-soft)', color: r.op.includes('delete') ? 'var(--err-ink)' : 'var(--ok-ink)' }">
                {{ OP_LABEL[r.op] ?? r.op }}
              </span>
              <span style="font-weight: 600; font-size: 13px">{{ r.target }}</span>
              <span v-if="r.blocked" class="tag-chip" style="background: var(--err-soft); color: var(--err-ink)">
                套用不了
              </span>
            </div>

            <div v-if="r.reason" class="muted" style="font-size: var(--fs-base); margin-top: 5px">
              {{ r.reason }}
            </div>

            <div v-if="r.changes.length" class="stack" style="gap: 3px; margin-top: 7px">
              <div
                v-for="(c, i) in r.changes"
                :key="i"
                class="row"
                style="gap: 8px; font-size: var(--fs-base); align-items: flex-start"
              >
                <span class="muted" style="width: 64px; flex: 0 0 64px">{{ c.label }}</span>
                <span
                  class="mono"
                  style="flex: 1; color: var(--err-ink); text-decoration: line-through; word-break: break-word"
                >
                  {{ c.before }}
                </span>
                <span class="muted">→</span>
                <span class="mono" style="flex: 1; color: var(--ok-ink); word-break: break-word">
                  {{ c.after }}
                </span>
              </div>
            </div>
            <div
              v-else-if="r.kind !== '分段' && r.op !== 'delete'"
              class="muted"
              style="font-size: var(--fs-base); margin-top: 5px"
            >
              没有实际变化，勾了也不会改
            </div>
          </div>
        </div>
      </div>

      <n-alert v-if="result?.notes" type="warning" :bordered="false" style="margin-top: 10px">
        {{ result.notes }}
      </n-alert>
      <div v-if="skippedRows.length" class="muted" style="font-size: var(--fs-base); margin-top: 8px">
        其中 {{ skippedRows.length }} 条没有实际变化
      </div>

      <template #footer>
        <div class="row-between">
          <span class="muted row" style="font-size: var(--fs-base); gap: 0; align-items: center">
            {{
              stage === 'previs'
                ? '预演改动直接写盘'
                : stage === 'subjects'
                  ? '主体改动会影响所有引用它的片段'
                  : stage === 'sync'
                    ? '只写勾选的那一侧'
                    : '应用后编号会重算'
            }}
            <InfoTip
              size="sm"
              :width="300"
              :text="
                stage === 'previs'
                  ? '只改这份预演记录里的机位、站位与动作，不改分镜文字。'
                  : stage === 'subjects'
                    ? '删除主体时已有引用会保留并标红，不会自动解绑。'
                    : stage === 'sync'
                      ? '中文补丁只写中文工作稿，英文补丁只写英文终稿，另一侧保持原样。'
                      : '新片段会并入相邻段，受影响的段字段会标记为需要重新生成。'
              "
            />
          </span>
          <div class="row" style="gap: 8px">
            <n-button @click="open = false">取消</n-button>
            <n-button type="primary" :loading="busy" :disabled="!picked.size" @click="confirm">
              应用选中（{{ picked.size }}）
            </n-button>
          </div>
        </div>
      </template>
    </n-modal>
  </div>
</template>

<style scoped>
/*
 * 悬浮入口：固定在右下角。
 * z-index 给 1500 —— 高于页面内的任何面板，低于 naive-ui 的浮层（2000 起），
 * 这样它不会被右侧滚动区盖住而点不到，也不会盖住抽屉和弹窗。
 * 这里刻意不写 :disabled 样式：这个入口永远可点，供应商没配好时
 * 在抽屉里提示，而不是把功能整个藏起来。
 */
.advice-fab {
  position: fixed;
  right: 22px;
  bottom: 22px;
  z-index: 1500;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 10px 16px;
  border: none;
  border-radius: 999px;
  background: var(--accent);
  color: #fff;
  font-family: inherit;
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  box-shadow: 0 6px 18px rgba(59, 110, 245, 0.34);
  transition: transform 0.15s, box-shadow 0.15s, opacity 0.15s;
}

.advice-fab:hover {
  transform: translateY(-1px);
  box-shadow: 0 9px 24px rgba(59, 110, 245, 0.42);
}

.advice-fab:active {
  transform: translateY(0);
}

/* 有上次结果时点一个小圆点，提示"抽屉里还有东西" */
.advice-fab-dot {
  position: absolute;
  top: 5px;
  right: 7px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 0 0 2px var(--accent);
}

/* 分块选中：范围圈定用的 chips，和下面的常用说法同款尺寸但不抢视觉 */
.advice-scope {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-2);
}
.advice-scope-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 12.5px;
}
.advice-scope-head b {
  font-weight: 600;
}
.advice-scope-head .muted,
.advice-scope-label {
  font-size: var(--fs-base);
}
.advice-scope-chip,
.advice-block-chip {
  padding: 3px 11px;
  border: 1px solid var(--click-line);
  border-radius: 999px;
  background: var(--click-bg);
  color: var(--click-ink);
  font-family: inherit;
  font-size: var(--fs-base);
  font-weight: 500;
  line-height: 18px;
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s, background 0.15s;
}
.advice-scope-chip:hover,
.advice-block-chip:hover {
  border-color: var(--accent);
  color: var(--accent-ink);
}
.advice-scope-chip.on,
.advice-block-chip.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-weight: 600;
}
.advice-scope-note {
  margin-bottom: 10px;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 12.5px;
}

.advice-preset {
  padding: 3px 11px;
  border: 1px solid var(--click-line);
  border-radius: 999px;
  background: var(--click-bg);
  color: var(--click-ink);
  font-family: inherit;
  font-size: var(--fs-base);
  font-weight: 500;
  line-height: 18px;
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s, background 0.15s;
}

.advice-preset:hover {
  border-color: var(--accent);
  color: var(--accent-ink);
  background: var(--accent-soft);
}

/* ------------------------------------------------------------------ *
 * 摆进工具条：不再是悬浮球
 *
 * 悬浮球是"这一页还有一个入口"，而 ③ 页里字段只是同一屏的一层。
 * 沉进工具条之后它和「全部展开 / 补全空缺」同级，不抢主按钮的位置。
 * ------------------------------------------------------------------ */
.is-inline {
  display: inline-flex;
  min-width: 0;
}

.is-inline .advice-fab {
  position: static;
  gap: 5px;
  padding: 0 8px;
  border: 1px solid var(--line);
  border-radius: 5px;
  background: var(--panel);
  color: var(--label);
  font-size: var(--fs-base);
  font-weight: 500;
  box-shadow: none;
}

.is-inline .advice-fab:hover {
  border-color: var(--accent-line);
  color: var(--accent);
}

.is-inline .advice-fab svg {
  width: 12px;
  height: 12px;
}
</style>
