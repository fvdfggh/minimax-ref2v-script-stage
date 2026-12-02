<script setup lang="ts">
import { computed, nextTick, onDeactivated, onMounted, ref } from 'vue'
import { NAlert, NButton, NInput, NProgress, NSelect, NTag, useMessage } from 'naive-ui'
import { useProjectStore } from '@/stores/project'
import { useBeatStore } from '@/stores/beats'
import { useRegistryStore } from '@/stores/registry'
import { useAssemblyStore, type SegmentView } from '@/stores/assembly'
import { usePipelineStore } from '@/stores/pipeline'
import { useProviderStore } from '@/stores/provider'
import { useGateStore } from '@/stores/gate'
import { useHubStore } from '@/stores/hub'
import SectionNav, { type SectionNavItem } from '@/components/SectionNav.vue'
import StageAdvice from '@/components/StageAdvice.vue'
import { hasCjkOutsideD } from '@/domain/lang'
import { isScenePerfNA } from '@/domain/perf'
import { fieldLabel } from '@/domain/fieldLabels'
import { localizeNeed, needLabel, type LocalizeNeed } from '@/domain/localizeFields'
import type { Beat, Entity, FieldSchema, ID } from '@/domain/types'
import InfoTip from '@/components/common/InfoTip.vue'

const project = useProjectStore()
const beats = useBeatStore()
const registry = useRegistryStore()
const assembly = useAssemblyStore()
const pipeline = usePipelineStore()
const provider = useProviderStore()
const gate = useGateStore()
const hub = useHubStore()
const message = useMessage()

/**
 * 队列有没有出事，一句话说清。
 *
 * 284 段是一条条串行过的，中途只要后端不推进，进度条就钉死在一个数字上 ——
 * 而界面上原本没有任何提示，人只会以为是自己机器坏了、或者把页面关掉重来。
 */
const queueTrouble = computed(() => {
  const w = hub.watch
  if (!w) return ''
  if (w.stalled) {
    const age = Math.round(w.runningAgeSec ?? 0)
    const limit = Math.round(w.runningTimeoutSec ?? 0)
    return `队列已 ${age} 秒没有推进（这一跑应在 ${limit} 秒内回来），正在等它自己收尾`
  }
  return w.lastError || ''
})

// 队列状态一开始就要读：等点了「一键本地化」再读，停摆那几秒里界面还是哑的
onMounted(() => hub.startWatch())

const busy = ref(false)
const showGlossary = ref(true)

const settings = computed(() => project.settings)
const schema = computed(() => project.fieldSchema)

const views = computed<SegmentView[]>(() => {
  const asm = assembly.current
  if (!asm) return []
  return assembly.buildSegmentViews(
    asm,
    beats.ordered,
    settings.value,
    registry.entityById,
    project.fieldSchema,
    registry.assets
  )
})

/* --------------------------- 段字段 --------------------------- */

/*
 * ③ 缝合完会把每段的模型字段补出来（summary / 声景 / 配乐…），
 * 这些字段是中文底稿，英文要在这里补 —— 以前这一页只有词条表，
 * 缝合后补出来的字段就卡在中文，得去 ⑤ 一格一格点「AI 写」。
 */

const llmFields = computed(() => schema.value.filter((f) => f.source === 'llm'))

interface SegRow {
  v: SegmentView
  segNo: number
  title: string
  rows: Array<{ f: FieldSchema; zh: string; en: string; need: LocalizeNeed }>
  /** 中文还没补的字段名（③ 的事） */
  missingZh: string[]
  /** 这一段还要翻几项 */
  todo: number
  /** 引用的片段/主体改过：英文算不上对齐，得去「同步」按新素材重做 */
  srcStale: boolean
}

const segRows = computed<SegRow[]>(() =>
  views.value.map((v, i) => {
    const rows = llmFields.value
      .map((f) => ({
        f,
        zh: (v.fields[f.key] ?? '').trim(),
        en: (v.fieldsEn[f.key] ?? '').trim(),
        need: localizeNeed(v.fields[f.key], v.fieldsEn[f.key], v.fieldSync[f.key])
      }))
      .filter((r) => r.zh)
    return {
      v,
      segNo: i + 1,
      title: v.narrativeBeats[0]?.title || v.beats[0]?.title || '（未命名）',
      rows,
      missingZh: llmFields.value
        .filter((f) => !(v.fields[f.key] ?? '').trim())
        .map((f) => fieldLabel(f)),
      todo: rows.filter((r) => r.need).length,
      // 有英文但引用变了：两侧都得按新素材重做，不归这一页管
      srcStale: rows.some((r) => r.en && v.fieldSync[r.f.key] === 'src-newer')
    }
  })
)

const segTodo = computed(() => segRows.value.filter((s) => s.todo))
const segTodoFields = computed(() => segTodo.value.reduce((n, s) => n + s.todo, 0))
const segWithZh = computed(() => segRows.value.filter((s) => s.rows.length).length)

/**
 * 段字段一次只铺这么多。
 *
 * 284 段 × 每段 5–6 个字段 ≈ 一千多个 textarea（每个还带 autosize 的测量与
 * ResizeObserver）。一次性全建出来，主线程要按住好几秒，之后每次滚动、每次输入
 * 都要在一千多个节点里 diff —— 这就是「这一段网页端哪儿都钝」的来源。
 *
 * 先铺 40 段，滚到底自动续 40；「全部展开」留给要 Ctrl+F 翻旧译文的场合。
 */
const SEG_PAGE = 40
const segShown = ref(SEG_PAGE)
const shownSegRows = computed(() => segRows.value.slice(0, segShown.value))
const segMore = computed(() => Math.max(0, segRows.value.length - shownSegRows.value.length))

/**
 * 片段词条同样不能全铺：284 拍 × 标题 / 运镜 / 画面最多 3 个 n-input，
 * 加起来又是八百多个输入框。它和段字段共用一个滚动容器，滚到底两处一起续一页。
 */
const BEAT_PAGE = 40
const beatShown = ref(BEAT_PAGE)
const shownBeatRows = computed(() => beats.ordered.slice(0, beatShown.value))
const beatMore = computed(() => Math.max(0, beats.ordered.length - shownBeatRows.value.length))

/** 快到底了就续一页，别让人真去点 */
function onListScroll(ev: Event) {
  if (!segMore.value && !beatMore.value) return
  const el = ev.target as HTMLElement
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 400) {
    if (segMore.value) segShown.value = Math.min(segRows.value.length, segShown.value + SEG_PAGE)
    if (beatMore.value) beatShown.value = Math.min(beats.ordered.length, beatShown.value + BEAT_PAGE)
  }
}


/** 勾选整段：模型按段调用，选段就是选那次请求 */
const pickedSegs = ref<Set<ID>>(new Set())
const pickedSegCount = computed(() => pickedSegs.value.size)

function toggleSegPick(id: ID, on: boolean) {
  const set = new Set(pickedSegs.value)
  if (on) set.add(id)
  else set.delete(id)
  pickedSegs.value = set
}

function pickSegTodo() {
  pickedSegs.value = new Set(segTodo.value.map((s) => s.v.group.id))
  if (!pickedSegCount.value) message.info('段字段都已经有英文了')
}

function clearSegPicks() {
  pickedSegs.value = new Set()
}

/** 中英译名对照表：中文名 → 英文名 */
function entityNameMap(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const e of registry.entities) {
    if (e.nameEn?.trim()) out[e.name] = e.nameEn.trim()
  }
  return out
}

/** 这一段还没翻的模型字段 */
function todoFieldsOf(v: SegmentView): FieldSchema[] {
  return llmFields.value.filter((f) => localizeNeed(v.fields[f.key], v.fieldsEn[f.key], v.fieldSync[f.key]))
}

/** summary 有独立写入位，和 StageSync 保持同一口径 */
async function writeEn(pid: ID, groupId: ID, fields: Record<string, string>) {
  const summary = fields.summary
  const rest: Record<string, string> = { ...fields }
  delete rest.summary
  if (summary) await assembly.setSummary(pid, groupId, summary, 'en', 'ai')
  if (Object.keys(rest).length) await assembly.setFields(pid, groupId, rest, 'en', 'ai')
}

function pickFilled(fields: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(fields)) if ((v ?? '').trim()) out[k] = v
  return out
}

/** 模型返回的英文落库，并记下"这一格已对齐"：否则同步页会把它当成英文单方面改过 */
async function applyTranslated(groupId: ID, fields: Record<string, string>): Promise<number> {
  const pid = project.currentId
  const v = views.value.find((x) => x.group.id === groupId)
  if (!pid || !v) return 0
  const got = pickFilled(fields)
  const keys = Object.keys(got)
  if (!keys.length) return 0
  await writeEn(pid, groupId, got)
  await assembly.markSynced(pid, groupId, v.hash, keys)
  return keys.length
}

/** 把若干段一次性交给模型；返回成功段数 / 失败段数 / 实际写入项数 */
async function runSegTasks(segs: SegRow[]) {
  const targets = segs.filter((s) => s.todo)
  if (!targets.length) return { ok: 0, failed: 0, written: 0 }
  let written = 0
  const tasks = targets.map((s) => ({
    id: s.v.group.id,
    // 只把这几个字段交给模型：已经有英文的字段不重写，免得洗掉手调过的译文
    schema: todoFieldsOf(s.v),
    beats: s.v.beats,
    entities: registry.entities,
    // 完整中文稿作为上下文，但输出只会收 schema 里那几个字段
    fields: { ...s.v.fields },
    index: s.segNo - 1,
    total: views.value.length,
    frames: s.v.frames,
    direction: 'zh2en' as const
  }))
  const res = await pipeline.localizeSegments(
    tasks,
    settings.value,
    entityNameMap(),
    async (id, fields) => {
      written += await applyTranslated(id, fields)
    }
  )
  return { ...res, written }
}

async function translateSegs(segs: SegRow[]) {
  await flushAllDrafts()
  if (!provider.ready) {
    message.warning('请先在模型设置里配置好供应商')
    return
  }
  if (!segs.some((s) => s.todo)) {
    message.info('所选段的字段都已经有英文了')
    return
  }
  busy.value = true
  try {
    const r = await runSegTasks(segs)
    if (r.failed) {
      message.warning(`成功 ${r.ok} 段、失败 ${r.failed} 段；已写入 ${r.written} 项字段`)
    } else {
      message.success(`已翻译 ${r.ok} 段，共 ${r.written} 项字段`)
    }
    clearSegPicks()
  } catch (e) {
    message.error((e as Error).message)
  } finally {
    busy.value = false
  }
}

function translateOneSeg(s: SegRow) {
  void translateSegs([s])
}

function translatePickedSegs() {
  const picked = segRows.value.filter((s) => pickedSegs.value.has(s.v.group.id))
  void translateSegs(picked)
}

/** 手改英文：先落库；失焦再记对齐，避免每敲一个字都写一次基线 */
function editSegEn(s: SegRow, key: string, value: string) {
  setEnDraft('seg', s.v.group.id, key, value)
}

async function commitSegEn(s: SegRow, key: string) {
  const pid = project.currentId
  if (!pid) return
  await flushEnDraft('seg', s.v.group.id, key, (value) =>
    assembly.setField(pid, s.v.group.id, key, value, 'en', 'user')
  )
  const v = views.value.find((x) => x.group.id === s.v.group.id)
  if (!v || !(v.fieldsEn[key] ?? '').trim()) return
  await assembly.markSynced(pid, s.v.group.id, v.hash, [key])
}

/* --------------------------- 词条进度 --------------------------- */

function beatNeeds(b: Beat): boolean {
  if (!b.titleEn) return true
  if (b.direction && !b.directionEn) return true
  if (b.visualDesc && !b.visualDescEn) return true
  return false
}

function entityNeeds(e: Entity): boolean {
  if (!e.nameEn) return true
  if (e.textDesc && !e.textDescEn) return true
  if (e.costumeDesc && !e.costumeDescEn) return true
  if (e.voiceDesc && !e.voiceDescEn) return true
  return false
}

/*
 * 全片场景总述：写的是中文、英文还空着（或英文里还残留中文）才算缺。
 * NA 不译 —— 它本身就是「没有变化」的标记。
 */
const sceneNeeds = computed(() => {
  const zh = (settings.value.scenePerf ?? '').trim()
  if (isScenePerfNA(zh)) return false
  const en = (settings.value.scenePerfEn ?? '').trim()
  return !en || hasCjkOutsideD(en)
})

const pendingBeats = computed(() => beats.ordered.filter(beatNeeds))
const pendingEntities = computed(() => registry.entities.filter(entityNeeds))

/**
 * 主体定义（subject_definitions）在交付时是**由上面的主体词条拼出来的**，
 * 段落里不再存一份副本，所以这一页不为它逐段翻 —— 它只有一个落点：
 * ① 词条 · 实体。这里只负责把「还有几个主体缺英文」指出来。
 */
const subjectDefPending = computed(() => registry.sortedEntities.filter((e) => !e.voiceOnly && entityNeeds(e)).length)

function jumpToEntities(): void {
  showGlossary.value = true
  void nextTick(() => document.getElementById('lo-g-ents')?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
}

/* --------------------------- 分批翻译 --------------------------- */

const GLOSSARY_BATCH_OPTIONS = [15, 20, 30, 50, 80].map((n) => ({ label: `${n} 条`, value: n }))

/** 词条表会被切成几批（实体批 + 片段批 + 场景总述单独一批） */
const glossaryBatches = computed(() => {
  const size = Math.max(1, settings.value.glossaryBatchSize)
  const total = pendingBeats.value.length + pendingEntities.value.length + (sceneNeeds.value ? 1 : 0)
  return total
    ? Math.ceil(pendingEntities.value.length / size) +
        Math.ceil(pendingBeats.value.length / size) +
        (sceneNeeds.value ? 1 : 0)
    : 0
})

async function setGlossaryBatch(v: number) {
  await project.updateSettings({ glossaryBatchSize: v })
}

const glossaryStats = computed(() => {
  // 场景总述也占一格：否则「全部翻完」时进度条停在 99%，人以为还漏了一条
  const hasScene = !isScenePerfNA(settings.value.scenePerf)
  const total = beats.ordered.length + registry.entities.length + (hasScene ? 1 : 0)
  const todo = pendingBeats.value.length + pendingEntities.value.length + (sceneNeeds.value ? 1 : 0)
  return { total, todo, done: total - todo }
})

const progressPercent = computed(() => {
  const total = glossaryStats.value.total
  if (!total) return 0
  return Math.round((glossaryStats.value.done / total) * 100)
})

/** 英文字段是否有问题：为空或残留中文 */
function enFieldIssue(val: string | null | undefined): boolean {
  if (!val?.trim()) return true
  if (hasCjkOutsideD(val)) return true
  return false
}

/** 侧边目录：词条表两大块 */
const navItems = computed<SectionNavItem[]>(() => {
  const out: SectionNavItem[] = []
  if (showGlossary.value) {
    const ents = pendingEntities.value.length
    const bts = pendingBeats.value.length
    out.push({ id: 'lo-g-ents', label: '词条 · 实体', hint: ents ? `${ents}待翻` : '完成', tone: ents ? 'warn' : 'ok' })
    out.push({ id: 'lo-g-beats', label: '词条 · 片段', hint: bts ? `${bts}待翻` : '完成', tone: bts ? 'warn' : 'ok' })
  } else {
    out.push({ id: 'lo-glossary', label: '词条表（已收起）' })
  }
  out.push({
    id: 'lo-segs',
    label: '段字段 · 中英',
    hint: segTodoFields.value ? `${segTodoFields.value} 待翻` : segWithZh.value ? '完成' : '无',
    tone: segTodoFields.value ? 'warn' : 'ok'
  })
  return out
})

/* --------------------------- 勾选翻译 --------------------------- */

/*
 * 词条是逐条落库的，所以也可以逐条翻：只把勾中的那几行发给模型。
 * 改一两个译名、补几条漏翻的，不必把整张表再跑一遍（那是一堆批次）。
 */
const pickedEntities = ref<Set<ID>>(new Set())
const pickedBeats = ref<Set<ID>>(new Set())
const pickedCount = computed(() => pickedEntities.value.size + pickedBeats.value.size)

function toggleEntityPick(id: ID, on: boolean) {
  const set = new Set(pickedEntities.value)
  if (on) set.add(id)
  else set.delete(id)
  pickedEntities.value = set
}

function toggleBeatPick(id: ID, on: boolean) {
  const set = new Set(pickedBeats.value)
  if (on) set.add(id)
  else set.delete(id)
  pickedBeats.value = set
}

/** 把还没翻的实体与片段一次勾上 */
function pickPending() {
  pickedEntities.value = new Set(pendingEntities.value.map((e) => e.id))
  pickedBeats.value = new Set(pendingBeats.value.map((b) => b.id))
  if (!pickedCount.value) message.info('所有词条都已翻译')
}

function clearPicks() {
  pickedEntities.value = new Set()
  pickedBeats.value = new Set()
}

/* --------------------------- 动作 --------------------------- */

/** 把模型返回的词条落库：整表翻译、单条翻译共用同一条写入路径 */
async function translate(bs: Beat[], es: Entity[]) {
  await flushAllDrafts()
  const res = await pipeline.runGlossary(
    bs,
    es,
    settings.value,
    sceneNeeds.value ? (settings.value.scenePerf ?? '') : undefined
  )
  if (res.beats.length) {
    await beats.patchBeats(
      res.beats.map((b) => ({
        id: b.id,
        patch: { titleEn: b.title || undefined, directionEn: b.direction || undefined, visualDescEn: b.visualDesc || undefined }
      }))
    )
  }
  if (res.entities.length) {
    await registry.patchEntities(
      res.entities.map((e) => ({
        id: e.id,
        patch: {
          nameEn: e.name || undefined,
          voiceDescEn: e.voiceDesc || undefined,
          textDescEn: e.textDesc || undefined,
          costumeDescEn: e.costumeDesc || undefined
        }
      }))
    )
  }
  const sceneDone = res.scene !== undefined
  if (sceneDone) await project.updateSettings({ scenePerfEn: res.scene })
  return { beats: res.beats.length, entities: res.entities.length, scene: sceneDone }
}

async function localizeGlossary() {
  if (!provider.ready) {
    message.warning('请先在模型设置里配置好供应商')
    return
  }
  if (!pendingBeats.value.length && !pendingEntities.value.length && !sceneNeeds.value) {
    message.info('所有词条都已翻译')
    return
  }
  busy.value = true
  try {
    const n = await translate(pendingBeats.value, pendingEntities.value)
    message.success(
      `词条已翻译：实体 ${n.entities} 条、片段 ${n.beats} 条${n.scene ? '、场景总述 1 条' : ''}`
    )
  } catch (e) {
    message.error((e as Error).message)
  } finally {
    busy.value = false
  }
}

/** 只翻勾中的行；做完清掉勾选，避免再点一次重复花钱 */
async function translateSelected() {
  if (!provider.ready) {
    message.warning('请先在模型设置里配置好供应商')
    return
  }
  const bs = beats.ordered.filter((b) => pickedBeats.value.has(b.id))
  const es = registry.sortedEntities.filter((e) => pickedEntities.value.has(e.id))
  if (!bs.length && !es.length && !sceneNeeds.value) {
    message.info('先勾选要翻译的词条')
    return
  }
  busy.value = true
  try {
    const n = await translate(bs, es)
    message.success(
      `已翻译：实体 ${n.entities} 条、片段 ${n.beats} 条${n.scene ? '、场景总述 1 条' : ''}`
    )
    clearPicks()
  } catch (e) {
    message.error((e as Error).message)
  } finally {
    busy.value = false
  }
}

/** 一键本地化：先把词条表翻成英文，再把缝合后补出来的段字段逐段译成英文 */
async function runAll() {
  // ④ 还有字段空缺 / 过期内容时，翻译的是一份残缺稿，翻完还得再翻一遍
  if (!gate.gates.complete.passed) {
    message.error(`还不能本地化：${gate.gates.complete.errors[0] ?? ''}`, { duration: 8000 })
    return
  }
  if (!provider.ready) {
    message.warning('请先在模型设置里配置好供应商')
    return
  }
  busy.value = true
  try {
    let words = { beats: 0, entities: 0, scene: false }
    if (glossaryStats.value.todo) {
      words = await translate(pendingBeats.value, pendingEntities.value)
    }
    const segRes = await runSegTasks(segTodo.value)

    const bits: string[] = []
    if (words.beats || words.entities || words.scene) {
      bits.push(
        `词条 ${words.entities} 条主体 / ${words.beats} 条片段${words.scene ? ' / 场景总述' : ''}`
      )
    }
    if (segRes.ok) bits.push(`段字段 ${segRes.ok} 段 / ${segRes.written} 项`)

    if (!bits.length) {
      message.info('词条和段字段都已本地化')
    } else if (segRes.failed) {
      message.warning(`本地化部分完成：${bits.join('；')}，${segRes.failed} 段失败`)
    } else {
      message.success(`本地化完成：${bits.join('；')}`)
    }
    clearSegPicks()
  } catch (e) {
    message.error((e as Error).message)
  } finally {
    busy.value = false
  }
}

/* --------------------------- 输入草稿 --------------------------- */

/**
 * 逐键写 store 是这一页最贵的操作：fieldPairs / beats.ordered 一换引用，
 * 全应用唯一那份 segmentViews 就要把 284 段重算一遍（接缝合成分、配音帧长、
 * 过期指纹、逐段校验），本页一千多个输入框又会跟着整页 patch。
 *
 * 输入只改这份本地草稿，失焦才落库。点按钮、切 tab 都会让输入框先失焦；
 * 万一没触发（切页时 DOM 被 KeepAlive 摘走），onDeactivated 兜底 flush 一次。
 */
const drafts = ref<Record<string, string>>({})
type EntityEnField = 'nameEn' | 'voiceDescEn' | 'textDescEn' | 'costumeDescEn'
type BeatEnField = 'titleEn' | 'directionEn' | 'visualDescEn'

function draftKey(scope: string, id: ID, field: string): string {
  return `${scope}:${id}:${field}`
}
function enValue(scope: string, id: ID, field: string, base: string): string {
  return drafts.value[draftKey(scope, id, field)] ?? base
}
function setEnDraft(scope: string, id: ID, field: string, value: string): void {
  const k = draftKey(scope, id, field)
  drafts.value = { ...drafts.value, [k]: value }
}
/** 取出并删掉一份草稿；没改过就直接返回 */
async function flushEnDraft(
  scope: string,
  id: ID,
  field: string,
  write: (value: string) => Promise<void>
): Promise<void> {
  const k = draftKey(scope, id, field)
  const value = drafts.value[k]
  if (value === undefined) return
  const next = { ...drafts.value }
  delete next[k]
  drafts.value = next
  await write(value)
}

/** 翻译动作 / 切页之前把所有没来得及失焦的草稿落库，别让模型读到旧值 */
async function flushAllDrafts(): Promise<void> {
  const items = Object.entries(drafts.value)
  if (!items.length) return
  drafts.value = {}
  for (const [k, value] of items) {
    const [scope, id, field] = k.split(':')
    if (scope === 'seg') {
      const pid = project.currentId
      if (pid) await assembly.setField(pid, id, field, value, 'en', 'user')
    } else if (scope === 'entity') {
      await registry.updateEntity(id, { [field]: value.trim() || null } as Partial<Entity>)
    } else if (scope === 'beat') {
      await beats.updateBeat(id, { [field]: value.trim() || undefined } as Partial<Beat>)
    } else if (scope === 'scene') {
      // 场景总述存在设置里（全片一条），不在实体表上
      await project.updateSettings({ scenePerfEn: value.trim() || null })
    }
  }
}
onDeactivated(() => {
  void flushAllDrafts()
})

/* --------------------------- 词条编辑 --------------------------- */

function editEntityName(e: Entity, value: string) {
  setEnDraft('entity', e.id, 'nameEn', value)
}
function editEntityVoice(e: Entity, value: string) {
  setEnDraft('entity', e.id, 'voiceDescEn', value)
}
function editEntityText(e: Entity, value: string) {
  setEnDraft('entity', e.id, 'textDescEn', value)
}
function editEntityCostume(e: Entity, value: string) {
  setEnDraft('entity', e.id, 'costumeDescEn', value)
}
async function commitEntity(e: Entity, field: EntityEnField): Promise<void> {
  await flushEnDraft('entity', e.id, field, async (value) => {
    await registry.updateEntity(e.id, { [field]: value.trim() || null } as Partial<Entity>)
  })
}

/* 场景总述与实体同一个草稿机制：输入只改草稿，失焦才写设置 */
function editScene(value: string) {
  setEnDraft('scene', 'scene', 'scenePerfEn', value)
}
async function commitScene(): Promise<void> {
  await flushEnDraft('scene', 'scene', 'scenePerfEn', async (value) => {
    await project.updateSettings({ scenePerfEn: value.trim() || null })
  })
}

function editBeat(kind: BeatEnField, b: Beat, value: string) {
  setEnDraft('beat', b.id, kind, value)
}
async function commitBeat(kind: BeatEnField, b: Beat): Promise<void> {
  await flushEnDraft('beat', b.id, kind, async (value) => {
    await beats.updateBeat(b.id, { [kind]: value.trim() || undefined } as Partial<Beat>)
  })
}

</script>

<template>
  <div style="height: 100%; display: flex; flex-direction: column">
    <div class="panel-head" style="border-radius: 0">
      <div class="row" style="gap: 10px; flex-wrap: wrap">
        <span>阶段四 · 中英本地化</span>
        <n-tag size="small" :bordered="false">词条 {{ glossaryStats.done }}/{{ glossaryStats.total }}</n-tag>
        <n-tag v-if="segWithZh" size="small" :bordered="false">
          段字段 {{ segWithZh - segTodo.length }}/{{ segWithZh }} 段
        </n-tag>
      </div>
      <div class="row" style="gap: 8px">
        <span class="muted" style="font-size: 12.5px">每批词条</span>
        <n-select
          size="small"
          style="width: 92px"
          :value="settings.glossaryBatchSize"
          :options="GLOSSARY_BATCH_OPTIONS"
          @update:value="setGlossaryBatch"
        />
        <span class="muted" style="font-size: var(--fs-base); white-space: nowrap">{{ glossaryBatches }} 批</span>
        <n-button
          size="small"
          type="primary"
          :disabled="!views.length && !glossaryStats.todo"
          :loading="busy"
          @click="runAll"
        >
          一键本地化
        </n-button>
      </div>
    </div>

    <div class="lo-guide">
      <n-progress type="line" :percentage="progressPercent" :height="6" :show-indicator="false" />
      <div class="row-between lo-guide-row">
        <div class="lo-guide-t">
          阶段①~③ 全程中文，这里一次性转成英文终稿
          <InfoTip
            size="sm"
            :width="360"
            text="结构锚点 <Subject N> / (Sx) / <Picture N> / <d> / 时间码 由引擎拼装、不经过模型，所以翻译改不坏格式。"
          />
        </div>
        <span class="lo-guide-pct mono">
          {{ pipeline.running ? pipeline.progress : `${progressPercent}%` }}
        </span>
      </div>
    </div>

    <!--
      队列停摆必须说出来。以前后端卡死时这里只会停在一个数字上不动，
      界面上没有任何「出事了」的信号 —— 人只能一直等，等到以为是自己机器坏了。
      现在后端会自愈；万一真的僵死到需要放弃，也得让人当场看见。
    -->
    <n-alert
      v-if="queueTrouble"
      type="warning"
      :bordered="false"
      style="margin: 0 14px 12px"
      :title="queueTrouble"
    >
      已翻好的段落都在库里，不会丢；队列恢复后接着翻剩下的，不用从头再来。
    </n-alert>

    <div style="flex: 1; min-height: 0; position: relative; display: flex">
    <div class="scroll-pane lo-list" id="lo-list" @scroll.passive="onListScroll">
      <n-alert v-if="pipeline.error" type="error" :bordered="false" style="margin-bottom: 12px">
        {{ pipeline.error }}
      </n-alert>

      <div class="lo-mode">
        翻译词条表 · 中英对照
        <InfoTip
          :width="400"
          text="把实体名 / 音色 / 外观 + 片段标题 / 运镜 / 画面翻成英文。&#10;词条是逐条落库的，可先人工修正再翻译；交付时自动优先用英文、缺的补中文，无需手动切换。"
        />
      </div>

      <!-- ① 词条表 -->
      <div id="lo-glossary" class="panel lo-card">
        <div class="row-between" style="gap: 10px">
          <div class="row" style="gap: 8px">
            <n-button size="tiny" quaternary @click="showGlossary = !showGlossary">
              {{ showGlossary ? '收起' : '展开' }}
            </n-button>
            <span style="font-weight: 600">① 词条表</span>
            <n-tag v-if="glossaryStats.todo" size="small" type="warning" :bordered="false">
              待翻译 {{ glossaryStats.todo }}
            </n-tag>
            <n-tag v-else size="small" type="success" :bordered="false">已全部翻译</n-tag>
          </div>
          <n-button
            size="tiny"
            :loading="busy"
            :disabled="!glossaryStats.todo || !provider.ready"
            @click="localizeGlossary"
          >
            翻译词条表
          </n-button>
        </div>

        <div v-if="showGlossary" class="lo-glossary-body">
          <!-- 勾选翻译：只把勾中的实体 / 片段发给模型，其余原样不动 -->
          <div class="lo-pickbar">
            <span class="muted">勾选词条，只翻译勾中的</span>
            <span class="lo-picked mono">已选 {{ pickedCount }}</span>
            <n-button size="tiny" title="勾上还没翻的实体与片段" @click="pickPending">
              选待翻
            </n-button>
            <n-button size="tiny" :disabled="!pickedCount" @click="clearPicks">清空</n-button>
            <n-button
              size="tiny"
              type="primary"
              secondary
              :loading="busy"
              :disabled="!pickedCount || !provider.ready || busy"
              title="只对勾中的词条调用模型，已翻译的其余词条保持原样"
              @click="translateSelected"
            >
              翻译所选 {{ pickedCount || '' }}
            </n-button>
          </div>

          <div id="lo-g-ents">
            <div class="muted row" style="font-size: var(--fs-base); margin-bottom: 6px; gap: 0; align-items: center">
              实体名 / 音色 / 外观
              <InfoTip
                size="sm"
                :width="300"
                text="主体自己的英文只在这里定一次：名字 / 音色 / 长相 / 服装。&#10;各段的 subject_definitions 直接由它拼装 —— 改完即全片生效，不用回段里逐段重译。&#10;音色描述必须跨段逐字一致。"
              />
            </div>

            <!-- 全片场景总述：不是逐条词条，只有一条；写 NA 表示环境没有变化 -->
            <div v-if="!isScenePerfNA(settings.scenePerf)" class="lo-scene">
              <span class="lo-k">场景总述</span>
              <span class="lo-zh">{{ settings.scenePerf }}</span>
              <span class="lo-ar">→</span>
              <n-input
                size="small"
                :value="enValue('scene', 'scene', 'scenePerfEn', settings.scenePerfEn ?? '')"
                placeholder="all scenes share one environment: overcast, drizzle, wet stone ground"
                :status="enFieldIssue(enValue('scene', 'scene', 'scenePerfEn', settings.scenePerfEn ?? '')) ? 'error' : undefined"
                @update:value="editScene"
                @blur="commitScene"
              />
            </div>

            <div class="lo-rows">
              <div
                v-for="e in registry.sortedEntities"
                :key="e.id"
                class="lo-item"
                :class="{ 'is-picked': pickedEntities.has(e.id) }"
              >
                <label
                  class="lo-pick"
                  :title="pickedEntities.has(e.id) ? '取消勾选' : '勾上：只翻译这一条实体词条'"
                >
                  <input
                    type="checkbox"
                    :checked="pickedEntities.has(e.id)"
                    @change="(ev: Event) => toggleEntityPick(e.id, (ev.target as HTMLInputElement).checked)"
                  />
                </label>
                <div class="lo-row lo-row-ent">
                  <span v-if="e.voiceOnly" class="lo-k mono">旁白（不入画）</span>
                  <span v-else class="lo-k mono">&lt;Subject {{ e.subjectN ?? '?' }}&gt;</span>
                  <span class="lo-zh lo-zh-strong">{{ e.name }}</span>
                  <span class="lo-ar">→</span>
                  <n-input
                    size="small"
                    :value="enValue('entity', e.id, 'nameEn', e.nameEn ?? '')"
                    placeholder="英文名"
                    :status="enFieldIssue(enValue('entity', e.id, 'nameEn', e.nameEn ?? '')) ? 'error' : undefined"
                    @update:value="(v: string) => editEntityName(e, v)"
                    @blur="() => commitEntity(e, 'nameEn')"
                  />
                </div>
                <div v-if="e.kind === 'speaking'" class="lo-row">
                  <span class="lo-k">音色</span>
                  <span class="lo-zh">{{e.voiceDesc || '（未填写）'}}</span>
                  <span class="lo-ar">→</span>
                  <n-input
                    size="small"
                    :value="enValue('entity', e.id, 'voiceDescEn', e.voiceDescEn ?? '')"
                    placeholder="a young male voice, slightly hoarse"
                    :status="enFieldIssue(enValue('entity', e.id, 'voiceDescEn', e.voiceDescEn ?? '')) ? 'error' : undefined"
                    @update:value="(v: string) => editEntityVoice(e, v)"
                    @blur="() => commitEntity(e, 'voiceDescEn')"
                  />
                </div>
                <div v-if="e.textDesc" class="lo-row">
                  <span class="lo-k">长相</span>
                  <span class="lo-zh">{{e.textDesc}}</span>
                  <span class="lo-ar">→</span>
                  <n-input
                    size="small"
                    :value="enValue('entity', e.id, 'textDescEn', e.textDescEn ?? '')"
                    placeholder="high cheekbones, pale skin, short black hair"
                    :status="enFieldIssue(enValue('entity', e.id, 'textDescEn', e.textDescEn ?? '')) ? 'error' : undefined"
                    @update:value="(v: string) => editEntityText(e, v)"
                    @blur="() => commitEntity(e, 'textDescEn')"
                  />
                </div>
                <!-- 服装单独一行：它只进三视图，和长相走的是两条出图通道 -->
                <div v-if="e.costumeDesc" class="lo-row">
                  <span class="lo-k">服装</span>
                  <span class="lo-zh">{{e.costumeDesc}}</span>
                  <span class="lo-ar">→</span>
                  <n-input
                    size="small"
                    :value="enValue('entity', e.id, 'costumeDescEn', e.costumeDescEn ?? '')"
                    placeholder="grey cotton jacket, worn jeans, canvas sneakers"
                    :status="enFieldIssue(enValue('entity', e.id, 'costumeDescEn', e.costumeDescEn ?? '')) ? 'error' : undefined"
                    @update:value="(v: string) => editEntityCostume(e, v)"
                    @blur="() => commitEntity(e, 'costumeDescEn')"
                  />
                </div>
              </div>
            </div>
          </div>

          <div id="lo-g-beats">
            <div class="muted row" style="font-size: var(--fs-base); margin-bottom: 6px; gap: 0; align-items: center">
              片段标题 / 运镜 / 画面
              <InfoTip size="sm" :width="280" text="这些会直接进 detailed_description 的镜头行。" />
            </div>
            <div class="lo-rows">
              <div
                v-for="(b, i) in shownBeatRows"
                :key="b.id"
                class="lo-item"
                :class="{ 'is-picked': pickedBeats.has(b.id) }"
              >
                <label
                  class="lo-pick"
                  :title="pickedBeats.has(b.id) ? '取消勾选' : '勾上：只翻译这一条片段词条'"
                >
                  <input
                    type="checkbox"
                    :checked="pickedBeats.has(b.id)"
                    @change="(ev: Event) => toggleBeatPick(b.id, (ev.target as HTMLInputElement).checked)"
                  />
                </label>
                <div class="lo-row lo-row-beat">
                  <span class="lo-idx mono">{{ String(i + 1).padStart(2, '0') }}</span>
                  <span class="lo-k mono">{{ b.kind }}</span>
                  <span class="lo-zh lo-zh-strong">{{ b.title }}</span>
                  <span class="lo-ar">→</span>
                  <n-input
                    size="small"
                    :value="enValue('beat', b.id, 'titleEn', b.titleEn ?? '')"
                    placeholder="英文标题"
                    :status="enFieldIssue(enValue('beat', b.id, 'titleEn', b.titleEn ?? '')) ? 'error' : undefined"
                    @update:value="(v: string) => editBeat('titleEn', b, v)"
                    @blur="() => commitBeat('titleEn', b)"
                  />
                </div>
                <div v-if="b.direction" class="lo-row lo-row-wide">
                  <span class="lo-k">运镜</span>
                  <span class="lo-zh">{{b.direction}}</span>
                  <span class="lo-ar">→</span>
                  <n-input
                    size="small"
                    :value="enValue('beat', b.id, 'directionEn', b.directionEn ?? '')"
                    placeholder="medium shot, eye level"
                    :status="enFieldIssue(enValue('beat', b.id, 'directionEn', b.directionEn ?? '')) ? 'error' : undefined"
                    @update:value="(v: string) => editBeat('directionEn', b, v)"
                    @blur="() => commitBeat('directionEn', b)"
                  />
                </div>
                <div v-if="b.visualDesc" class="lo-row lo-row-wide">
                  <span class="lo-k">画面</span>
                  <span class="lo-zh">{{b.visualDesc}}</span>
                  <span class="lo-ar">→</span>
                  <n-input
                    size="small"
                    :value="enValue('beat', b.id, 'visualDescEn', b.visualDescEn ?? '')"
                    placeholder="visual details"
                    :status="enFieldIssue(enValue('beat', b.id, 'visualDescEn', b.visualDescEn ?? '')) ? 'error' : undefined"
                    @update:value="(v: string) => editBeat('visualDescEn', b, v)"
                    @blur="() => commitBeat('visualDescEn', b)"
                  />
                </div>
              </div>
            </div>
            <!-- 片段词条也分批：滚到底自动续，Ctrl+F 通读时一次铺完 -->
            <div v-if="beatMore" class="lo-more">
              <span class="muted">
                已显示 {{ shownBeatRows.length }} / {{ beats.ordered.length }} 拍（滚到底自动续）
              </span>
              <n-button size="tiny" @click="beatShown += BEAT_PAGE">
                再显示 {{ Math.min(BEAT_PAGE, beatMore) }} 拍
              </n-button>
              <n-button size="tiny" quaternary @click="beatShown = beats.ordered.length">全部展开</n-button>
            </div>
          </div>
        </div>
      </div>

      <!-- ② 段字段：③ 缝合后按整段补出来的中文底稿，这里逐段译成英文 -->
      <div id="lo-segs" class="panel lo-card lo-card-last">
        <div class="row-between" style="gap: 10px">
          <div class="row" style="gap: 8px">
            <span style="font-weight: 600">② 段字段</span>
            <InfoTip
              size="sm"
              :width="340"
              text="③ 缝合后按整段补出来的中文底稿，这里只补英文、不改中文。&#10;主体定义（subject_definitions）不在这一栏：它整段由主体词条拼装，只在上面的 ① 里翻一次。&#10;已经是英文的字段不会重发，手改过的译文不会被洗掉。"
            />
            <n-tag v-if="segTodoFields" size="small" type="warning" :bordered="false">
              待翻译 {{ segTodoFields }} 项
            </n-tag>
            <n-tag v-else-if="segWithZh" size="small" type="success" :bordered="false">已全部翻译</n-tag>
            <n-tag v-else size="small" :bordered="false">还没有中文底稿</n-tag>
          </div>
          <div class="row" style="gap: 8px">
            <span class="muted" style="font-size: var(--fs-base)">已选 {{ pickedSegCount }} 段</span>
            <n-button size="tiny" :disabled="!segTodo.length" @click="pickSegTodo">选待翻</n-button>
            <n-button size="tiny" :disabled="!pickedSegCount" @click="clearSegPicks">清空</n-button>
            <n-button
              size="tiny"
              type="primary"
              secondary
              :loading="busy"
              :disabled="!pickedSegCount || !provider.ready || busy"
              title="只翻译勾中段里还没有英文的字段"
              @click="translatePickedSegs"
            >
              翻译所选 {{ pickedSegCount || '' }}
            </n-button>
          </div>
        </div>

        <div class="lo-glossary-body">
          <div v-if="!segWithZh" class="muted" style="font-size: 12.5px">
            还没有可本地化的段字段：先去「③ 组合与缝合」把每段的字段补全。
          </div>

          <!--
            主体定义不在这一栏翻：它整段由 ① 的四个词条拼出来。
            这里只说清"去哪儿补"，别让一栏空着让人以为漏了。
          -->
          <div class="lo-fixed-note" :class="{ warn: subjectDefPending > 0 }">
            <span class="lo-k mono">subject_definitions</span>
            <span class="lo-fixed-text">
              由 ① 的主体词条拼装（名字 / 长相 / 服装 / 音色），改主体英文即全片生效 ——
              这一栏不逐段翻。
            </span>
            <n-button v-if="subjectDefPending" size="tiny" quaternary type="warning" @click="jumpToEntities">
              还有 {{ subjectDefPending }} 个主体缺英文 →
            </n-button>
            <span v-else class="muted" style="font-size: var(--fs-base)">词条齐了</span>
          </div>

          <div
            v-for="s in shownSegRows"
            v-show="s.rows.length"
            :key="s.v.group.id"
            class="lo-item"
            :class="{ 'is-picked': pickedSegs.has(s.v.group.id) }"
          >
            <label class="lo-pick" :title="pickedSegs.has(s.v.group.id) ? '取消勾选' : '勾上：翻译这一段的字段'">
              <input
                type="checkbox"
                :checked="pickedSegs.has(s.v.group.id)"
                @change="(ev: Event) => toggleSegPick(s.v.group.id, (ev.target as HTMLInputElement).checked)"
              />
            </label>

            <div class="row-between lo-seg-h">
              <div class="row" style="gap: 8px; min-width: 0">
                <span class="lo-k mono">seg{{ String(s.segNo).padStart(2, '0') }}</span>
                <span class="lo-zh lo-zh-strong" style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap">
                  {{ s.title }}
                </span>
                <span class="muted" style="font-size: var(--fs-base); white-space: nowrap">
                  {{ s.v.narrativeBeats.length }} 拍 · {{ s.v.frames }} 帧
                </span>
              </div>
              <div class="row" style="gap: 8px">
                <n-tag v-if="s.todo" size="tiny" type="warning" :bordered="false">待翻 {{ s.todo }}</n-tag>
                <n-tag v-else-if="s.srcStale" size="tiny" type="info" :bordered="false">引用变了</n-tag>
                <n-tag v-else size="tiny" type="success" :bordered="false">已对齐</n-tag>
                <n-button
                  size="tiny"
                  :disabled="!s.todo || !provider.ready || busy"
                  @click="translateOneSeg(s)"
                >
                  翻译本段{{ s.todo ? ` ${s.todo}` : '' }}
                </n-button>
              </div>
            </div>

            <div v-if="s.missingZh.length" class="lo-missing">
              中文还缺 {{ s.missingZh.length }} 项：{{ s.missingZh.join('、') }}（回「③」字段补全生成）
            </div>
            <div v-if="s.srcStale" class="lo-missing">
              引用的片段或主体改过：英文可能已过期，去「⑤ 同步」按新素材重做
            </div>

            <div v-for="r in s.rows" :key="r.f.key" class="lo-row lo-row-wide lo-row-field">
              <span class="lo-k" :title="fieldLabel(r.f)">
                {{ fieldLabel(r.f) }}
              </span>
              <span class="lo-zh">{{ r.zh }}</span>
              <span class="lo-ar">→</span>
              <n-input
                type="textarea"
                size="small"
                :autosize="{ minRows: 1, maxRows: 5 }"
                :value="enValue('seg', s.v.group.id, r.f.key, r.en)"
                :placeholder="r.need ? needLabel(r.need) : '英文译文'"
                :status="r.need ? 'warning' : undefined"
                @update:value="(val: string) => editSegEn(s, r.f.key, val)"
                @blur="() => commitSegEn(s, r.f.key)"
              />
            </div>
          </div>

          <!-- 分批渲染的尾巴：滚到底自动续，也可以用按钮一次铺开 -->
          <div v-if="segMore" class="lo-more">
            <span class="muted">
              已显示 {{ shownSegRows.length }} / {{ segRows.length }} 段（滚到底自动续）
            </span>
            <n-button size="tiny" @click="segShown += SEG_PAGE">
              再显示 {{ Math.min(SEG_PAGE, segMore) }} 段
            </n-button>
            <n-button size="tiny" quaternary @click="segShown = segRows.length">全部展开</n-button>
          </div>
        </div>
      </div>

      <StageAdvice
        stage="localize"
        :presets="['某个角色的译名不合适', '英文太啰嗦，压短一点', '音色描述要统一说法']"
      />

    </div>
    <SectionNav title="目录" container="#lo-list" :items="navItems" />
    </div>

  </div>
</template>

<style scoped>
/*
 * 本地化页原先一个 <style> 都没有 —— 78 处 inline style 散在模板里，
 * 于是"卡片"有四种内距、"提示条"有四种字号。这里统一收成几个类：
 *
 *   .lo-guide  顶部进度条 + 一句说明（不是第二个页头）
 *   .lo-card   主卡（词条表），卡头用负 margin 顶到边缘
 *   .lo-item   词条表里的一行（实体一条、片段一条）
 *   .lo-row    词条表里的一行对照：左中文 / 箭头 / 右英文，网格列对齐
 */

.lo-guide {
  padding: 8px 16px 10px;
  background: var(--panel);
  border-bottom: 1px solid var(--line);
}
.lo-guide-row {
  margin-top: 5px;
  gap: 16px;
  align-items: flex-start;
}
.lo-guide-t {
  flex: 1;
  min-width: 0;
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: var(--muted);
}
.lo-guide-pct {
  flex: none;
  font-size: var(--fs-sm);
  color: var(--label);
}

/* 原来是一整条 alert 讲三种模式。模式名一行，规则收进问号 */
.lo-mode {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-bottom: 10px;
  padding: 5px 10px;
  border-radius: 6px;
  background: var(--panel-2);
  border: 1px solid var(--line);
  font-size: var(--fs-base);
  color: var(--muted);
}
.lo-mode.is-final {
  background: var(--ok-soft, rgba(24, 160, 88, 0.1));
  border-color: var(--ok-soft, rgba(24, 160, 88, 0.24));
  color: var(--text);
}

.lo-list {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px 20px;
}

/* 主卡：面板壳 + 浅灰卡头 + 左侧阶段色条（和交付页模块卡同一套语言） */
.lo-card {
  padding: 12px 14px;
}
.lo-card > .row-between:first-child {
  margin: -12px -14px 12px;
  padding: 7px 14px;
  background: var(--panel-2);
  border-bottom: 1px solid var(--line);
  box-shadow: inset 3px 0 0 var(--stage, var(--accent));
}
.lo-card-last {
  margin-bottom: 4px;
}

.lo-glossary-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-top: 12px;
}

/* 词条表：一行一个薄盒，内部按网格对齐 */
.lo-rows {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

/* 勾选条：和词条行同宽，按钮靠右 */
.lo-pickbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 0 2px;
}
.lo-pickbar .muted {
  font-size: var(--fs-base);
}
.lo-picked {
  font-size: var(--fs-base);
  color: var(--accent);
  background: rgba(47, 111, 237, 0.09);
  border-radius: 4px;
  padding: 2px 7px;
  white-space: nowrap;
}

.lo-item {
  position: relative;
  /* 左边留出勾选框的位置：勾选框挂在盒子外沿，不挤占对照网格的列宽 */
  padding: 8px 10px 8px 32px;
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  background: var(--panel-2);
}
.lo-item.is-picked {
  border-color: var(--accent-line);
  background: rgba(47, 111, 237, 0.06);
}
.lo-pick {
  position: absolute;
  left: 9px;
  top: 10px;
  display: inline-flex;
  align-items: center;
  cursor: pointer;
}
.lo-pick input {
  width: 14px;
  height: 14px;
  margin: 0;
  cursor: pointer;
  accent-color: var(--accent);
}
.lo-item + .lo-item {
  margin-top: 0;
}

/*
 * 「这一项不在这儿翻」的说明条。
 *
 * 段字段那一栏看着空一块，人第一反应是"漏翻了"；把去哪儿补写明白，
 * 再给一个能跳过去的出口，比在别处多翻几百遍划算。
 */
.lo-fixed-note {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 10px;
  padding: 7px 10px;
  border: 1px dashed var(--line);
  border-radius: var(--r-md);
  background: var(--panel-2);
}
.lo-fixed-note.warn {
  border-color: var(--warn-line);
  background: var(--warn-soft);
}
.lo-fixed-text {
  font-size: 12.5px;
  color: var(--text-2);
}

/*
 * 对照网格：左边原文、中间箭头、右边输入框，两列等宽。
 * 原来用 flex + 两边 flex:1，长中文撑住 min-width 后把英文输入框顶出卡片右侧。
 */
.lo-row {
  display: grid;
  grid-template-columns: 42px minmax(0, 1fr) 12px minmax(0, 1fr);
  gap: 8px;
  align-items: center;
  min-width: 0;
}
.lo-row + .lo-row {
  margin-top: 6px;
}
.lo-row-wide {
  grid-template-columns: 42px minmax(0, 1fr) 12px minmax(0, 1fr);
}
.lo-row-ent {
  grid-template-columns: 108px minmax(0, 1fr) 12px minmax(0, 1fr) auto;
}
.lo-row-beat {
  grid-template-columns: 22px 90px minmax(0, 1fr) 12px minmax(0, 1fr);
}

/* 全片场景总述：全片只有一条，不参与勾选，单独一小块 */
.lo-scene {
  display: grid;
  grid-template-columns: 64px minmax(0, 1fr) 12px minmax(0, 1fr);
  gap: 8px;
  align-items: center;
  margin-bottom: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--panel-2);
  border: 1px dashed var(--line);
}

/* 段字段：字段名比词条长（详细画面描述），给它一列固定宽；多行时顶对齐 */
.lo-row-field {
  grid-template-columns: 92px minmax(0, 1fr) 12px minmax(0, 1fr);
  align-items: start;
}
.lo-row-field .lo-k {
  padding-top: 4px;
  white-space: normal;
  line-height: 1.4;
}
.lo-row-field .lo-zh {
  padding-top: 4px;
}

.lo-seg-h {
  gap: 10px;
  padding-bottom: 8px;
  margin-bottom: 8px;
  border-bottom: 1px dashed var(--line);
}

/* 中文还没补全：不是这一页能做的事，给一条去 ③ 的路 */
.lo-missing {
  margin-bottom: 8px;
  padding: 4px 8px;
  border-radius: 5px;
  background: var(--panel);
  border: 1px solid var(--line);
  font-size: var(--fs-base);
  color: var(--muted);
}

/* 分批渲染的尾巴 */
.lo-more {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 2px 4px;
  font-size: var(--fs-base);
}


.lo-k {
  font-size: var(--fs-sm);
  color: var(--label);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.lo-idx {
  font-size: var(--fs-sm);
  color: var(--muted-3);
}
.lo-zh {
  min-width: 0;
  font-size: var(--fs-sm);
  line-height: 1.5;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.lo-zh-strong {
  font-size: var(--fs-md);
  color: var(--text);
}
.lo-ar {
  color: var(--line-strong);
  font-size: var(--fs-sm);
  text-align: center;
}

</style>
