<script setup lang="ts">
import { computed, ref } from 'vue'
import { NButton, useMessage } from 'naive-ui'
import { useProjectStore } from '@/stores/project'
import { useRegistryStore } from '@/stores/registry'
import { useAssemblyStore, type SegmentView } from '@/stores/assembly'
import { usePipelineStore } from '@/stores/pipeline'
import { useProviderStore } from '@/stores/provider'
import FieldRow from '@/components/FieldRow.vue'
import StageAdvice from '@/components/StageAdvice.vue'
import InfoTip from '@/components/common/InfoTip.vue'
import { useSyncItems } from '@/composables/useSyncItems'
import { useIncrementalList } from '@/composables/useIncrementalList'
import { fieldLabel } from '@/domain/fieldLabels'
import {
  actionText,
  changedText,
  forceStep,
  itemActionText,
  planSyncRuns,
  syncLedger,
  type SyncAction,
  type SyncItem,
  type SyncKind,
  type SyncRun
} from '@/domain/fieldSync'
import type { ID } from '@/domain/types'

const project = useProjectStore()
const registry = useRegistryStore()
const assembly = useAssemblyStore()
const pipeline = usePipelineStore()
const provider = useProviderStore()
const message = useMessage()

const settings = computed(() => project.settings)
const schema = computed(() => project.fieldSchema)

// 清单与判定都在 domain/fieldSync，这里只拿结果
const { views, items, stats } = useSyncItems()

type FilterKey = 'all' | SyncKind
const filter = ref<FilterKey>('all')

const counts = computed<Record<FilterKey, number>>(() => ({
  all: stats.value.total,
  zh: stats.value.byChanged.zh,
  en: stats.value.byChanged.en,
  src: stats.value.byChanged.src,
  conflict: stats.value.byChanged.conflict
}))

const filters: Array<{ key: FilterKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'zh', label: '中文改了' },
  { key: 'en', label: '英文改了' },
  { key: 'src', label: '引用变了' },
  { key: 'conflict', label: '两份都改了' }
]

const shown = computed(() =>
  filter.value === 'all' ? items.value : items.value.filter((i) => i.kind === filter.value)
)

/** 按段分组：一次请求处理一段，列表也按段看 */
const groups = computed(() => {
  const map = new Map<ID, { segNo: number; items: SyncItem[] }>()
  for (const it of shown.value) {
    let g = map.get(it.groupId)
    if (!g) {
      g = { segNo: it.segNo, items: [] }
      map.set(it.groupId, g)
    }
    g.items.push(it)
  }
  return [...map.entries()]
    .map(([groupId, g]) => ({ groupId, ...g }))
    .sort((a, b) => a.segNo - b.segNo)
})

/**
 * 284 段同步项一次性全建出来，切进这一页要按住主线程好几秒。
 * 只切渲染条数：统计、筛选、自动对齐仍读全量 groups/items。
 */
const {
  items: shownGroups,
  more: moreGroups,
  showAll: showAllGroups,
  onScroll: onGroupsScroll
} = useIncrementalList(groups, 24)

const manualCount = computed(() => stats.value.manual)
const autoCount = computed(() => stats.value.total - stats.value.manual)

/* ------------------------------------------------------------------ *
 * 执行
 * ------------------------------------------------------------------ */

const workingAll = ref(false)
const busyIds = ref<Set<string>>(new Set())
const progress = ref('')

const busyAny = computed(() => workingAll.value || busyIds.value.size > 0)

function segLabel(n: number): string {
  return `seg${String(n).padStart(2, '0')}`
}

/** 中英译名对照表：中文名 → 英文名 */
function entityNameMap(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const e of registry.entities) {
    if (e.nameEn?.trim()) out[e.name] = e.nameEn.trim()
  }
  return out
}

/** summary 有独立存储位，必须单独写 */
async function writeSide(pid: ID, groupId: ID, fields: Record<string, string>, lang: 'zh' | 'en') {
  if (!Object.keys(fields).length) return
  const summary = fields.summary
  const rest: Record<string, string> = { ...fields }
  delete rest.summary
  if (summary) await assembly.setSummary(pid, groupId, summary, lang, 'ai')
  if (Object.keys(rest).length) await assembly.setFields(pid, groupId, rest, lang, 'ai')
}

/** 只留模型确实给了内容的字段：空串不能当成"已对齐" */
function pick(fields: Record<string, string>, keys: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of keys) if ((fields[k] ?? '').trim()) out[k] = fields[k]
  return out
}

/**
 * 跑一步：一段、一个方向、若干字段。
 *
 * 返回真正写进去的字段名。空结果不写、也不算对齐 —— 模型漏掉的字段
 * 必须留在清单里，不能让基线把它盖过去。
 */
async function execRun(
  pid: ID,
  v: SegmentView,
  run: SyncRun,
  freshZh: Map<ID, Record<string, string>>
): Promise<string[]> {
  const index = views.value.findIndex((x) => x.group.id === run.groupId)

  if (run.step === 'regen') {
    progress.value = `${segLabel(run.segNo)} 按新引用重生成中文…`
    const out = await pipeline.runSegmentFill(
      {
        schema: schema.value,
        groupBeats: v.beats,
        entities: registry.entities,
        seamFromPrev: v.seam,
        nextSeam: v.nextSeam,
        existing: { ...v.fields },
        segmentIndex: index,
        segmentTotal: views.value.length,
        frames: v.frames,
        language: 'zh'
      },
      settings.value
    )
    const picked = pick(out, run.keys)
    const keys = Object.keys(picked)
    if (!keys.length) return []
    await writeSide(pid, run.groupId, picked, 'zh')
    // 紧跟着的 translate 必须用新中文，不能再看旧快照
    freshZh.set(run.groupId, { ...v.fields, ...picked })

    /*
     * 只有整段的模型字段都重做过，才能把这段标成"按当前内容生成"。
     * 只补了一格就整段放行，其余字段的过期提示会被一起抹掉。
     */
    const contentKeys = schema.value
      .filter((f) => f.source === 'llm' && (v.fields[f.key] ?? '').trim())
      .map((f) => f.key)
    if (contentKeys.every((k) => keys.includes(k))) {
      await assembly.markGenerated(pid, run.groupId, v.beats, registry.entities, v.frames)
    }
    return keys
  }

  if (run.step === 'translate') {
    progress.value = `${segLabel(run.segNo)} 重译英文…`
    const out = await pipeline.runLocalizeOne(
      {
        id: run.groupId,
        schema: schema.value,
        beats: v.beats,
        entities: registry.entities,
        fields: { ...(freshZh.get(run.groupId) ?? v.fields) },
        index,
        total: views.value.length,
        frames: v.frames,
        direction: 'zh2en'
      },
      settings.value,
      entityNameMap()
    )
    const picked = pick(out, run.keys)
    const keys = Object.keys(picked)
    if (!keys.length) return []
    await writeSide(pid, run.groupId, picked, 'en')
    return keys
  }

  progress.value = `${segLabel(run.segNo)} 按英文回写中文…`
  const out = await pipeline.runLocalizeOne(
    {
      id: run.groupId,
      schema: schema.value,
      beats: v.beats,
      entities: registry.entities,
      fields: { ...v.fieldsEn },
      index,
      total: views.value.length,
      frames: v.frames,
      direction: 'en2zh'
    },
    settings.value,
    entityNameMap()
  )
  const picked = pick(out, run.keys)
  const keys = Object.keys(picked)
  if (!keys.length) return []
  await writeSide(pid, run.groupId, picked, 'zh')
  return keys
}

/**
 * 执行一份计划。
 *
 * 一项的所有步骤都写成功，才记「对齐」：重生成成功、重译失败时，
 * 基线不能把 zh-newer 抹成 both。
 */
async function execRuns(runs: SyncRun[]): Promise<{ done: number; total: number; failed: number }> {
  const pid = project.currentId
  if (!pid || !runs.length) return { done: 0, total: 0, failed: 0 }

  const ledger = syncLedger(runs)
  const freshZh = new Map<ID, Record<string, string>>()
  let failed = 0

  for (const run of runs) {
    const v = views.value.find((x) => x.group.id === run.groupId)
    if (!v) {
      failed++
      continue
    }
    try {
      const keys = await execRun(pid, v, run, freshZh)
      ledger.complete(run, keys)
    } catch (e) {
      failed++
      message.error(`${segLabel(run.segNo)} ${actionText(run.step)}失败：${(e as Error).message}`, {
        duration: 6000
      })
    }
  }
  progress.value = ''

  // 一项的所有步骤都写成功，才记「对齐」
  for (const [gid, keys] of ledger.settled()) {
    const v = views.value.find((x) => x.group.id === gid)
    if (v) await assembly.markSynced(pid, gid, v.hash, keys)
  }

  const { done, total } = ledger.stats()
  return { done, total, failed }
}

/**
 * 跑一组清单项；`all` 只影响按钮的 loading 归属。
 *
 * 返回是否真的发出了请求 —— 没配置供应商时不该再补一句"另有 N 项待你决定"，
 * 那会让人以为刚才那轮已经处理完了自动项。
 */
async function runPlan(list: SyncItem[], all = false): Promise<boolean> {
  if (busyAny.value) return false
  const auto = list.filter((i) => !i.needsManual)
  if (!auto.length) {
    message.info('这些项方向不唯一，先按行选一个方向')
    return false
  }
  if (!provider.ready) {
    message.warning('请先在模型设置里配置好供应商')
    return false
  }

  if (all) workingAll.value = true
  else busyIds.value = new Set(auto.map((i) => i.id))
  try {
    const res = await execRuns(planSyncRuns(auto))
    const rest = res.total - res.done
    if (!res.done && !res.failed) {
      message.warning('模型没有返回可用内容，清单没有变化')
    } else if (res.failed) {
      message.warning(`已完成 ${res.done} 项，${rest} 项没做完（${res.failed} 次请求失败）`)
    } else if (rest) {
      message.success(`已对齐 ${res.done} 项，${rest} 项还没写完`)
    } else {
      message.success(`已对齐 ${res.done} 项`)
    }
    return true
  } finally {
    workingAll.value = false
    busyIds.value = new Set()
    progress.value = ''
  }
}

/** 一键自动对齐：只跑不需要人定方向的部分 */
async function syncAll() {
  const auto = items.value.filter((i) => !i.needsManual)
  if (!auto.length) {
    message.info('没有可自动对齐的项：都要先选方向')
    return
  }
  if (!(await runPlan(auto, true))) return
  const rest = manualCount.value
  if (rest) message.info(`另有 ${rest} 项待你决定`)
}

/** 单行：默认方向，或用户指定的那一步 */
function act(item: SyncItem, step?: SyncAction) {
  void runPlan([step ? forceStep(item, step) : item])
}

/** 保留差异：记下此刻的三方快照，之后不再提醒，直到内容或引用再变 */
async function keep(item: SyncItem) {
  const pid = project.currentId
  const v = views.value.find((x) => x.group.id === item.groupId)
  if (!pid || !v) return
  await assembly.markKept(pid, item.groupId, v.hash, [item.fieldKey])
  message.success('已记下：这一项不再要求两份一致')
}

/** 重新校验：清掉对齐/保留记录，按写入时间重新判一遍（不改内容） */
async function recheck() {
  const pid = project.currentId
  if (!pid) return
  const changed = await assembly.recheckSync(pid)
  message.info(changed ? '已清掉对齐记录，按写入时间重新判定' : '本来就没有对齐记录，无需重置')
}

const autoOf = (list: SyncItem[]) => list.filter((i) => !i.needsManual)

/** 段头按钮：只处理能自动的部分 */
function groupAction(list: SyncItem[]): string {
  const n = autoOf(list).length
  return n ? `对齐本段 ${n} 项` : '先给每项选方向'
}

function groupHint(list: SyncItem[]): string {
  const auto = autoOf(list).length
  const manual = list.length - auto
  if (!auto) return `${manual} 项要你定方向`
  return manual ? `${auto} 项可自动 · ${manual} 项待定` : `${auto} 项可自动对齐`
}

/* ------------------------------------------------------------------ *
 * 行内对照
 * ------------------------------------------------------------------ */

const expanded = ref<Set<string>>(new Set())

function toggleExpand(id: string) {
  const next = new Set(expanded.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expanded.value = next
}

/* ------------------------------------------------------------------ *
 * 上游素材变了、字段还没生成的段
 * ------------------------------------------------------------------ */

const staleEmpty = computed(() => {
  const listed = new Set(items.value.map((i) => i.groupId))
  return views.value
    .map((v, i) => ({ v, segNo: i + 1 }))
    .filter(({ v }) => v.stale && !listed.has(v.group.id))
})

/** 这些段没有"两份对不上"，只有"还没生成"——按新素材整段做一次 */
async function generateStaleEmpty() {
  if (!provider.ready) {
    message.warning('请先在模型设置里配置好供应商')
    return
  }
  const targets = staleEmpty.value
  if (!targets.length || busyAny.value) return

  const list: SyncItem[] = []
  for (const { v, segNo } of targets) {
    for (const f of schema.value) {
      if (f.source !== 'llm') continue
      list.push({
        id: `${v.group.id}:${f.key}`,
        groupId: v.group.id,
        segNo,
        fieldKey: f.key,
        label: fieldLabel(f),
        kind: 'src',
        steps: ['regen', 'translate'],
        reason: '按新素材生成',
        needsManual: false,
        zh: '',
        en: '',
        canKeep: false
      })
    }
  }
  await runPlan(list, true)
}
</script>

<template>
  <div class="sync-page" @scroll.passive="onGroupsScroll">
    <!-- 页头：只留数量与动作。段数、字段数这些细节在列表里都能看到 -->
    <div class="sy-head">
      <span class="sy-title">同步</span>
      <span class="sy-fact">{{ stats.total }} 项待同步</span>
      <span v-if="stats.segments" class="sy-fact dim">{{ stats.segments }} 段</span>
      <span v-if="manualCount" class="sy-fact err">{{ manualCount }} 项要你定</span>
      <span class="sy-spacer" />
      <span v-if="progress" class="sy-progress">{{ progress }}</span>
      <n-button size="small" :disabled="busyAny" @click="recheck">重新校验</n-button>
      <n-button size="small" :disabled="!autoCount || busyAny" :loading="workingAll" @click="syncAll">
        自动对齐{{ autoCount ? `（${autoCount}）` : '' }}
      </n-button>
    </div>

    <!-- 一行说清这一页在做什么：不让用户猜"同步"是复制还是重写 -->
    <p class="sy-note">
      中文是工作稿，英文是终稿；一格里只改落后的一份
      <InfoTip
        size="sm"
        :width="420"
        text="每一项只给一个方向：中文改了就重译英文，英文改了就回写中文，两样都改了就把选择权交给你。&#10;引用（片段或主体）改过时两份都算旧稿：按新引用重做会先重生成中文、再用新中文重译。&#10;「保留差异」记下此刻的三份指纹，之后不再提醒；任何一侧或引用再变，它会重新回到清单。"
      />
    </p>

    <div class="sy-bar">
      <button
        v-for="f in filters"
        :key="f.key"
        class="sy-chip"
        :class="{ on: filter === f.key }"
        :disabled="!counts[f.key] && f.key !== 'all'"
        @click="filter = f.key"
      >
        {{ f.label }}<b>{{ counts[f.key] }}</b>
      </button>
    </div>

    <!-- 上游素材变了、字段还没生成的段：需要"生成"而非"同步" -->
    <div v-if="staleEmpty.length" class="sy-stale-bar">
      <span class="sy-stale-icon">⚠</span>
      <span class="sy-stale-text">
        {{ staleEmpty.length }} 段的上游素材（片段 / 主体）已改动，字段尚未生成
      </span>
      <n-button size="tiny" :loading="workingAll" :disabled="busyAny" @click="generateStaleEmpty">
        按新素材生成
      </n-button>
    </div>

    <div class="sy-body">
      <!-- 空状态：说明"没有"和"还没做"是两回事 -->
      <div v-if="!items.length && !staleEmpty.length" class="sy-empty">
        <b>两份内容是对齐的</b>
        <span>中文、英文、以及它们引用的片段与主体，都没有不一致的地方。</span>
      </div>

      <template v-else>
        <section v-for="g in shownGroups" :key="g.groupId" class="seg">
          <header class="seg-h">
            <span class="seg-no">{{ segLabel(g.segNo) }}</span>
            <span class="seg-count">{{ g.items.length }} 项</span>
            <span class="seg-todo">{{ groupHint(g.items) }}</span>
            <span class="sy-spacer" />
            <n-button
              size="tiny"
              :disabled="!autoOf(g.items).length || busyAny"
              :loading="busyIds.size > 0 && autoOf(g.items).some((i) => busyIds.has(i.id))"
              @click="runPlan(g.items)"
            >
              {{ groupAction(g.items) }}
            </n-button>
          </header>

          <FieldRow
            v-for="it in g.items"
            :key="it.id"
            class="item"
            :label="it.label"
            :field-key="it.fieldKey"
            :tone="it.needsManual ? 'warn' : 'plain'"
          >
            <div class="it-main">
              <span class="it-tag" :class="`k-${it.kind}`">{{ changedText(it) }}</span>
              <span class="it-why">{{ it.reason }}</span>
            </div>

            <!-- 两份并排：光看"谁落后"没用，得先看见两边到底差在哪 -->
            <div
              class="it-pair"
              :class="{ open: expanded.has(it.id) }"
              title="点一下展开 / 收起全文"
              @click="toggleExpand(it.id)"
            >
              <div class="it-side">
                <em>中</em>
                <span class="it-text">{{ it.zh || '（空）' }}</span>
              </div>
              <div class="it-side">
                <em>英</em>
                <span class="it-text">{{ it.en || '（空）' }}</span>
              </div>
            </div>

            <div class="it-acts">
              <!-- 待人工：两份都改过，方向只能人来定 -->
              <template v-if="it.kind === 'conflict'">
                <n-button size="tiny" :disabled="busyAny" @click="act(it, 'translate')">
                  以中文为准
                </n-button>
                <n-button size="tiny" :disabled="busyAny" @click="act(it, 'backtranslate')">
                  以英文为准
                </n-button>
              </template>

              <n-button
                v-else
                size="tiny"
                :disabled="busyAny"
                :loading="busyIds.has(it.id)"
                @click="act(it)"
              >
                {{ itemActionText(it) }}
              </n-button>

              <!-- 引用变了：默认整段重做，但也允许只重译或干脆维持现状 -->
              <n-button
                v-if="it.kind === 'src' && it.zh"
                size="tiny"
                :disabled="busyAny"
                :loading="busyIds.has(it.id)"
                @click="act(it, 'translate')"
              >
                只重译英文
              </n-button>

              <n-button v-if="it.canKeep" size="tiny" :disabled="busyAny" @click="keep(it)">
                保留差异
              </n-button>
            </div>
          </FieldRow>
        </section>

        <p v-if="manualCount" class="sy-foot">
          标「两份都改了」的项没有唯一的变化点；自动选哪边都会丢掉一边的改动，所以只把方向摆出来
          <InfoTip
            size="sm"
            :width="360"
            text="定完方向之后，它就和普通项一样进入自动对齐；下一轮「自动对齐」会一起处理。"
          />
        </p>
      </template>

      <!-- 按需铺开：滚到底自动续；通读 / Ctrl+F 时可一次铺完 -->
      <div
        v-if="moreGroups"
        style="display: flex; align-items: center; justify-content: center; gap: 8px; padding: 14px 0 8px"
      >
        <span class="muted" style="font-size: 12.5px">
          已显示 {{ shownGroups.length }} / {{ groups.length }} 段（滚到底自动续）
        </span>
        <n-button size="tiny" quaternary @click="showAllGroups">全部展开</n-button>
      </div>
    </div>

    <!-- 同步页只改段字段，且补丁自带 lang：写中文还是英文由每条意见自己说 -->
    <StageAdvice
      stage="sync"
      :presets="[
        '英文还是旧直译，按改过的中文重译一遍',
        '有几段只有英文有内容，帮我回写中文',
        '中文和英文说的不是同一件事，帮我判断以哪边为准'
      ]"
    />
  </div>
</template>

<style scoped>
/* 同一个视觉规则：一层边界（段间横线）、一种警示色、其余靠留白 */
.sync-page {
  height: 100%;
  overflow: auto;
  padding: 0 0 40px;
}

.sy-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 20px 10px;
}

.sy-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
}

.sy-fact {
  font-size: var(--fs-base);
  color: var(--label);
}

.sy-fact.dim {
  color: var(--muted);
}

.sy-fact.err {
  color: var(--err);
}

.sy-spacer {
  flex: 1 1 auto;
}

.sy-progress {
  font-size: var(--fs-base);
  color: var(--muted);
}

.sy-note {
  margin: 0;
  padding: 0 20px 10px;
  font-size: var(--fs-base);
  line-height: 1.75;
  color: var(--muted);
}

.sy-bar {
  display: flex;
  gap: 6px;
  padding: 0 20px 10px;
}

.sy-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 23px;
  padding: 0 10px;
  border: 1px solid var(--click-line);
  border-radius: 11px;
  background: var(--click-bg);
  color: var(--click-ink);
  font-size: var(--fs-base);
  font-weight: 500;
  cursor: pointer;
  transition: background 0.12s, border-color 0.12s, color 0.12s;
}

.sy-chip b {
  font-weight: 600;
  font-size: var(--fs-base);
  color: var(--label);
}

.sy-chip:hover {
  border-color: var(--accent);
  color: var(--accent-ink);
  background: var(--click-bg-hover);
}

.sy-chip.on {
  border-color: var(--accent);
  color: var(--accent-ink);
  background: var(--accent-soft);
  font-weight: 600;
}

.sy-chip.on b {
  color: var(--accent-ink);
}

.sy-chip:disabled {
  opacity: 0.4;
  cursor: default;
}

.sy-stale-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 20px;
  padding: 8px 12px;
  border: 1px solid var(--warn, #b8860b);
  border-radius: 6px;
  background: var(--warn-soft, rgba(184, 134, 11, 0.08));
  font-size: var(--fs-base);
  color: var(--text);
}

.sy-stale-icon {
  font-size: 14px;
  flex-shrink: 0;
}

.sy-stale-text {
  flex: 1;
  line-height: 1.5;
}

.sy-body {
  padding: 0 20px;
}

.sy-empty {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 40px 2px;
  font-size: 13px;
  color: var(--muted);
}

.sy-empty b {
  font-size: 14px;
  color: var(--text);
}

.seg {
  padding: 14px 0 6px;
  border-top: 1px solid var(--line);
}

.seg-todo {
  font-size: var(--fs-base);
  color: var(--muted);
}

.seg-h {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-bottom: 4px;
}

.seg-no {
  font-family: var(--mono, monospace);
  font-size: var(--fs-base);
  color: var(--muted);
}

.seg-count {
  font-size: var(--fs-base);
  color: var(--muted);
}

/* 一条同步项：徽章上是字段名，条内先「改了什么」，再两份对照，最后是方向 */
.item {
  padding: 4px 0;
}

.it-main {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 8px;
}

.it-tag {
  font-size: var(--fs-base);
  padding: 0 5px;
  border-radius: 3px;
  line-height: 16px;
}

.k-zh {
  color: var(--accent);
  background: var(--accent-soft);
}

.k-en {
  color: var(--warn, #b8860b);
  background: var(--warn-soft, rgba(184, 134, 11, 0.12));
}

.k-src,
.k-conflict {
  color: var(--err);
  background: var(--err-soft);
}

.it-why {
  font-size: var(--fs-base);
  color: var(--muted);
}

.it-pair {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0 12px;
  margin: 4px 0 2px;
  padding: 4px 6px;
  border-radius: 4px;
  background: var(--panel-2, rgba(0, 0, 0, 0.025));
  cursor: pointer;
  transition: background 0.12s, color 0.12s;
}

.it-pair:hover {
  background: var(--click-bg);
  color: var(--click-ink);
}

.it-side {
  display: flex;
  gap: 5px;
  min-width: 0;
}

.it-side em {
  flex: 0 0 auto;
  font-style: normal;
  font-size: var(--fs-sm);
  color: var(--muted);
  line-height: 18px;
}

.it-text {
  min-width: 0;
  font-size: var(--fs-base);
  line-height: 18px;
  color: var(--text);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}

.it-pair.open .it-text {
  display: block;
  -webkit-line-clamp: unset;
  overflow: visible;
}

.it-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 4px;
}

.sy-foot {
  margin: 10px 0 0;
  font-size: var(--fs-base);
  line-height: 1.7;
  color: var(--muted);
}
</style>
