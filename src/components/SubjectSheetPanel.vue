<script setup lang="ts">
/**
 * 主体的「设定图组」面板（重构版）。
 *
 * 布局：
 *   ┌─────────────────────────────────────────────────────────┐
 *   │ 基模头（左）              │ 音色绑定（右）                │
 *   │ [图片] [描述] [重新生成]   │ [声音描述] [AI写]             │
 *   │                           │ [音色包：设计/试听/固定]       │
 *   ├─────────────────────────────────────────────────────────┤
 *   │ 组列表                                                         │
 *   │ [组头] | [三视图] 或 [提示词 + 生成按钮]                       │
 *   ├─────────────────────────────────────────────────────────┤
 *   │ 拼接参考图 + 自动备注                                         │
 *   └─────────────────────────────────────────────────────────┘
 *
 * 基模头 → 组头 → 三视图的三步关系不变，但 UI 精简：
 *   · 基模头只留"图 + 描述 + 重新生成"，不再单独上传/改图
 *   · 音色绑定从右栏搬过来，和基模头并排
 *   · 三视图空位显示提示词，让用户知道会画什么
 *   · 拼接参考图在底部，备注根据已有内容自动组合
 */
import { computed, onMounted, ref, watch } from 'vue'
import { NButton, NInput, NPopconfirm, NTag, useMessage } from 'naive-ui'
import ImageGenModal from './ImageGenModal.vue'
import AssetPreview from './AssetPreview.vue'
import ImageLibraryPicker from './imagegen/ImageLibraryPicker.vue'
import AiWrite from './common/AiWrite.vue'
import { useImageStore, type RefCandidate } from '@/stores/images'
import { useProjectStore } from '@/stores/project'
import { useRegistryStore } from '@/stores/registry'
import { useProviderStore } from '@/stores/provider'
import { usePipelineStore } from '@/stores/pipeline'
import { useHubStore } from '@/stores/hub'
import { isHubActive, hubTargetFor } from '@/domain/hubJob'
import type { HubBind } from '@/domain/hubJob'
import type { GenPrevRun } from '@/domain/genMemory'
import { uid, now } from '@/core/id'
import {
  addGroup,
  addView,
  composableGroupOf,
  designIssues,
  findGroup,
  headGenSizeOf,
  nextGroupLabel,
  patchGroup,
  refKindOf,
  refProblemOf,
  removeGroup as removeGroupOf,
  SHEET_LABEL,
  SHEET_LAYOUT,
  composeNoteOf,
  sheetOf,
  viewGenSizeOf
} from '@/domain/refSheet'
import type { Asset, Entity, ID, RefSheetGroup, SheetSlot } from '@/domain/types'
import InfoTip from './common/InfoTip.vue'
import {
  VOICE_SEEDS,
  freshSeeds,
  voiceDesign,
  voiceFix,
  voiceSpeak,
  voiceStatus,
  voiceWavUrl
} from '@/core/voice'
import type { VoiceCandidate, VoiceStatus } from '@/core/voice'
import { useAudioPlayback } from '@/composables/useAudioPlayback'
import { normalizeVoiceDesc, stripSxSuffix } from '@/domain/registry'
import type { EntityWriteField } from '@/core/llm/assist'

const props = defineProps<{ entity: Entity }>()

const registry = useRegistryStore()
const images = useImageStore()
const project = useProjectStore()
const provider = useProviderStore()
const pipeline = usePipelineStore()
const message = useMessage()
const hub = useHubStore()

/* 出图尺寸从「该主体的拼接版式」推导（逐实体覆盖 → 项目默认），不写死常量：
   用户给某个角色设了独立像素密度 / 比例后，这里出头图、三视图的尺寸得跟着它变；
   没设就回退范围级单一来源（registry.compose）。默认配置下 = 736×1264 / 1056×880。 */
const headGenSize = computed(() => headGenSizeOf(registry.resolveCompose(liveEntity.value)))
const viewGenSize = computed(() => viewGenSizeOf(registry.resolveCompose(liveEntity.value)))

/* ------------------------------ 基础状态 ------------------------------ */

const sheet = computed(() => {
  const live = registry.entityById.get(props.entity.id)
  return sheetOf(live ?? props.entity)
})

const bust = ref(0)
const liveEntity = computed(() => registry.entityById.get(props.entity.id) ?? props.entity)

function urlOf(a: Asset | null | undefined, bustIt = false): string | null {
  if (!a) return null
  const base = registry.assetUrl(a)
  if (!base || !bustIt) return base
  // registry.assetUrl 已经带了一份 ?v=（同名覆盖后换版本），这里再叠一个本地
  // bust 时要换成 &，别拼成 "?v=1?v=2" 这种畸形 query。
  return `${base}${base.includes('?') ? '&' : '?'}v=${bust.value}`
}

const master = computed(() => registry.sheetAssetById(sheet.value.masterId))
const masterUrl = computed(() => urlOf(master.value, true))

/**
 * 「上一次那一跑」的样子：这张图当时是按什么出来的（提示词 / 参考图 / 它自己）。
 * 老素材上没有溯源就只给结果 —— 提示词那份由弹窗的本地记忆补。
 */
function prevOf(a: Asset | null | undefined): GenPrevRun | null {
  if (!a) return null
  return { prompt: a.genPrompt, refIds: a.refAssetIds, resultUrl: urlOf(a) }
}

/** 槽位标识：重出一张会换素材 id，但「哪个主体的哪个槽」没变 */
function memKeyOf(slot: SheetSlot, groupId: ID | null, extra?: string | number): string {
  return `sheet:${props.entity.id}:${slot}:${groupId ?? '-'}${extra === undefined ? '' : `:${extra}`}`
}

/** 旁白 / 画外音：只有音色要配，整块设定图组与拼接参考图都不适用 */
const voiceOnly = computed(() => !!liveEntity.value.voiceOnly)

const refProblem = computed(() => (voiceOnly.value ? null : refProblemOf(liveEntity.value)))
const activeId = computed(() => sheet.value.active?.assetId ?? null)
const issues = computed(() => designIssues(liveEntity.value.textDesc))

/* ------------------------------ 基模头描述 ------------------------------ */

/** 基模头描述 = textDesc（长相），直接编辑落库 */
function onMasterDescInput(v: string) {
  void registry.updateEntity(props.entity.id, { textDesc: v || null })
}

/** AI 写长相 */
const aiDescBusy = ref<'' | EntityWriteField>('')
const AI_DESC_PRESETS: Partial<Record<EntityWriteField, string[]>> = {
  textDesc: ['描述得更具体一点', '加一个标志性细节', '别写年纪，写骨相'],
  voiceDesc: ['声音再低一点', '加一点沙哑', '语速慢，尾音压着']
}

function storyExcerptOf(name: string): string | undefined {
  const story = project.current?.story ?? ''
  const at = story.indexOf(name)
  if (at < 0) return undefined
  return story.slice(Math.max(0, at - 90), at + name.length + 140).trim()
}

async function aiMasterDesc(brief: string) {
  const e = liveEntity.value
  if (!e) return
  if (!provider.ready) {
    message.warning('请先在「模型设置」里配置文本模型')
    return
  }
  aiDescBusy.value = 'textDesc'
  try {
    const text = await pipeline.writeEntityDesc({
      field: 'textDesc',
      entity: {
        name: e.name,
        type: e.type,
        kind: e.kind,
        textDesc: e.textDesc,
        costumeDesc: e.costumeDesc,
        voiceDesc: e.voiceDesc
      },
      storyExcerpt: storyExcerptOf(e.name),
      peers: registry.entities
        .filter((x) => x.id !== e.id)
        .slice(0, 8)
        .map((x) => x.name),
      requirement: brief.trim() || undefined,
      // 主体描述是「建中文底稿」环节：固定中文，不跟随 workLanguage
      language: 'zh'
    })
    await registry.updateEntity(e.id, { textDesc: text })
    message.success('长相已写入')
  } catch (err) {
    message.error((err as Error).message || '生成失败', { duration: 8000 })
  } finally {
    aiDescBusy.value = ''
  }
}

/* ------------------------------ 出图 ------------------------------ */

interface GenState {
  slot: SheetSlot
  title: string
  prompt: string
  base: string | null
  refs: RefCandidate[]
  /** 默认勾哪些头图当参考：让三视图编辑能「照着多张脸」，而不止当前组头 */
  defaultPicked?: ID[]
  /** 多张底图候选（重绘起点）：改组头时让用户选「用基模头 / 当前组头当底图」 */
  baseOptions?: { url: string; label: string }[]
  /** 「直接用」按钮出现时对应的底图 url：只有切到它时才显示「直接用（不生成）」 */
  directUseBaseUrl?: string | null
  /** 「直接用当前底图当结果」（不重新生成）的回调 */
  directUse?: () => Promise<void>
  size: string
  groupId: ID | null
  replacing: ID | null
  /**
   * 这个槽位「上一次那一跑」的样子（提示词 / 参考图 / 结果）。
   * 有旧图重出时按它的来处铺回来，而不是把模板重新拼一遍。
   */
  previous?: GenPrevRun | null
  /** 槽位标识：重出一张会换素材 id，槽位没变 */
  memoryKey?: string
  /**
   * 这一跑要落回主体的哪个槽位。交给后台队列后，就算页面刷新 / 弹窗关掉，
   * 产物也会由队列直接写进 refSheet —— 不再只靠浏览器内存里那条等待。
   */
  bind: HubBind
}

const gen = ref<GenState | null>(null)
const busy = ref(false)

/** 单张出图的落库意图：槽位 + 要替换的旧素材，队列和本地写入共用同一份语义 */
function slotBind(
  slot: SheetSlot,
  extra: { groupId?: ID | null; replaceAssetId?: ID | null; variant?: string; label?: string } = {}
): HubBind {
  return {
    one: {
      to: 'sheetSlot',
      entityId: props.entity.id,
      slot,
      groupId: extra.groupId ?? undefined,
      replaceAssetId: extra.replaceAssetId ?? undefined,
      variant: extra.variant ?? undefined,
      label: extra.label ?? (slot === 'master' ? '基模头' : slot === 'head' ? '组头' : '三视图')
    }
  }
}
/*
 * 出头图 / 三视图 / 拼接期间，本面板自己的按钮全按 `busy` 禁掉 —— 但**不锁全屏**。
 *
 * 原来这里往全局登记处报一条 'sheet-gen'，出几张图就把整个界面按住几分钟。
 * 出图已经交给后端队列（切页面、关掉抽屉都不影响那一跑，跑完由队列落库），
 * 锁全屏只剩下"什么都不许做"这一条坏处；这一面板内部的重复点击由 `busy` 挡。
 *
 * 音色设计 / 固化 / 试听同样排进那条队列（单卡一次只让一条占卡），所以这里
 * 也不再登记任何全局忙碌：关掉抽屉，那三条候选照样在后端跑完。
 */
const preview = ref<Asset | null>(null)

function openPreview(a: Asset | null | undefined) {
  if (a) preview.value = a
}

/** 重新生成基模头：有图走图生图，没图走文生图 */
function regenMaster() {
  gen.value = {
    slot: 'master',
    title: master.value ? '重新生成基模头（图生图）' : '生成基模头',
    prompt: images.sheetPrompt(props.entity.id, 'master'),
    base: master.value ? masterUrl.value : null,
    refs: [],
    size: headGenSize.value,
    groupId: null,
    replacing: master.value?.id ?? null,
    previous: prevOf(master.value),
    memoryKey: memKeyOf('master', null),
    bind: slotBind('master', { replaceAssetId: master.value?.id })
  }
}

function startHead(groupId: ID | null) {
  const variant = groupId
    ? (findGroup(sheet.value, groupId)?.variant ?? '')
    : variantDraft.value.trim()

  // 新建组：用用户选中的底图（默认基模头，也可以是图库 / 上传的一张）
  if (groupId === null) {
    const base = selectedNewBase()
    if (!base) {
      message.warning('还没有底图：从图库挑一张、上传一张，或先生成基模头')
      return
    }
    const isMaster = base.id === master.value?.id
    // 参考图的「这是谁」必须是这张脸的主人：用户从图库借了别人的图，写成本角色的名字
    // 等于告诉模型「这就是他」—— 脸会被当成同一个人硬揉。
    const owner = isMaster ? '基模头' : `参考 · ${newBaseOwner.value || liveEntity.value.name}`
    gen.value = {
      slot: 'head',
      title: '新建一组：组头',
      prompt: images.sheetPrompt(props.entity.id, 'head', variant),
      base: urlOf(base),
      refs: [refOf(base, owner)],
      size: headGenSize.value,
      groupId: null,
      replacing: null,
      previous: null,
      memoryKey: memKeyOf('head', null),
      bind: slotBind('head', { variant })
    }
    return
  }

  /*
   * 重出组头：优先拿基模头当底图（保持同一张脸，只改造型）。
   *
   * 没有基模头时退回**这一组现在的组头** —— 现在「新建一组」可以直接用图库 /
   * 上传的一张图起头（角色可能从头到尾没生成过基模头），那条路上如果还硬要
   * 基模头，"重出组头"就永远是死的。拿它自己的组头改，脸同样不跑。
   */
  const cur = findGroup(sheet.value, groupId)
  const curHead = cur?.headId ? registry.sheetAssetById(cur.headId) : null
  const base = master.value ?? curHead
  if (!base) {
    message.warning('这一组还没有组头：先生成基模头，或从图库挑一张当组头')
    return
  }
  gen.value = {
    slot: 'head',
    title: '重出组头（保持同一张脸，只改造型）',
    prompt: images.sheetPrompt(props.entity.id, 'head', variant),
    base: urlOf(base),
    refs: [refOf(base, base.id === master.value?.id ? '基模头' : `参考 · ${liveEntity.value.name}`)],
    size: headGenSize.value,
    groupId,
    replacing: cur?.headId ?? null,
    // 结果铺这一组现在的组头：它可能不是底图（底图优先用基模头）
    previous: prevOf(curHead),
    memoryKey: memKeyOf('head', groupId),
    bind: slotBind('head', { groupId, replaceAssetId: cur?.headId })
  }
}

/**
 * 三视图出图时能当「参考」的头图清单：基模头 + 每一个组的组头。
 * 这样编辑一张三视图可以对照多张脸（换人 / 统一风格），而不是只能照着当前这一组头。
 */
const headRefCandidates = computed<RefCandidate[]>(() => {
  const out: RefCandidate[] = []
  // 同一张素材可能被多个组当组头（新建组默认就指着基模头），
  // 参考图列表里重复出现只会把提示词的 <imageN> 编号撑乱 —— 按素材去重。
  const seen = new Set<ID>()
  const push = (a: Asset, label: string) => {
    if (seen.has(a.id)) return
    seen.add(a.id)
    out.push(refOf(a, label))
  }
  if (master.value) push(master.value, '头 · 基模头')
  for (const g of groups.value) if (g.head) push(g.head, `头 · ${g.label} · 组头`)
  return out
})

/**
 * 三视图出图：把「多张头图」都作为参考候选，默认勾当前组头（保证照着脸画）。
 * refs 走 headRefCandidates；defaultPicked 只勾当前组头。
 */
function openViewGen(groupId: ID, replacing?: Asset) {
  const g = groups.value.find((x) => x.id === groupId)
  if (!g?.head) {
    message.warning('这一组还没有组头')
    return
  }
  gen.value = {
    slot: 'view',
    title: replacing ? `改提示词重出（第 ${g.views.indexOf(replacing) + 1} 张三视图）` : '三视图（正 / 侧 / 背）',
    prompt: images.sheetPrompt(props.entity.id, 'view'),
    base: urlOf(g.head),
    refs: headRefCandidates.value,
    defaultPicked: [g.head.id],
    size: viewGenSize.value,
    groupId,
    replacing: replacing?.id ?? null,
    // 三视图重出：结果就是被替换的那一张（底图是组头，两者不是同一张）
    previous: prevOf(replacing),
    memoryKey: memKeyOf('view', groupId, replacing ? g.views.indexOf(replacing) : 'new'),
    bind: slotBind('view', { groupId, replaceAssetId: replacing?.id })
  }
}

function startViews(groupId: ID) {
  openViewGen(groupId)
}

/** 三视图空位显示的提示词 */
function viewPromptOf(groupId: ID): string {
  return images.sheetPrompt(props.entity.id, 'view')
}

/**
 * 让 AI 现写一句出图提示词（英文）。
 *
 * 三个槽位画的东西不同，口径也分开：基模头只写脸（不写服装），组头写成
 * 「只改造型、别换脸」的编辑指令，三视图才写全身与整套衣服。
 * 落到弹窗的提示词框，用户还能再手改。
 */
async function aiWriteSheetPrompt(brief: string): Promise<string> {
  const e = liveEntity.value
  if (!e) throw new Error('主体不存在')
  const slot = gen.value?.slot ?? 'view'
  const g = gen.value?.groupId ? findGroup(sheet.value, gen.value.groupId) : null
  return pipeline.writeSheetPrompt({
    name: (e.nameEn ?? '').trim() || e.name,
    look: e.textDesc,
    costume: e.costumeDesc,
    // 基模头没有组，也就没有造型变体；组头 / 三视图才沿着这一组走
    variant: slot === 'master' ? undefined : g?.variant,
    requirement: brief.trim() || undefined,
    slot
  })
}

/** 当前弹窗是否要挂「AI 写」按钮：基模头 / 组头 / 三视图三种出图都该有 */
const modalAiWrite = computed(() =>
  gen.value?.slot === 'view' || gen.value?.slot === 'head' || gen.value?.slot === 'master'
    ? aiWriteSheetPrompt
    : undefined
)

/** 「AI 写」那一层的文案：说清楚这一步到底在画什么，预设也别跨槽位乱给 */
const modalAiWriteTitle = computed(() => {
  const slot = gen.value?.slot
  if (slot === 'master') return '生成基模头提示词'
  if (slot === 'head') return '生成组头提示词'
  return '生成三视图提示词'
})

const modalAiWriteHint = computed(() => {
  const slot = gen.value?.slot
  if (slot === 'master') {
    return '这一步只画一张脸（头肩像），不设计服装。可以给一句要求（年龄感、发型、肤色），让 AI 按这个主体现写。'
  }
  if (slot === 'head') {
    return '组头是拿基模头当底图编辑的：给一句造型要求（发型 / 胡须 / 妆 / 头饰），AI 只改头、不换脸。'
  }
  return '描述要重绘 / 重出的画面，或给一句要求让 AI 现写。'
})

const modalAiWritePresets = computed(() => {
  const slot = gen.value?.slot
  if (slot === 'master') return ['更年轻一点', '换个发型', '五官更硬朗']
  if (slot === 'head') return ['换发型', '加胡须', '加一道疤']
  return ['更暗一点', '加个标志性细节', '统一服装风格']
})

/**
 * 对已有三视图"改提示词重出"：打开弹窗预填当前提示词，
 * 用户可修改后重新生成，结果**替换**原图（不是追加）。
 */
function startViewEdit(groupId: ID, viewAsset: Asset) {
  openViewGen(groupId, viewAsset)
}

/**
 * 对已有组头"改提示词重出"：打开弹窗预填当前提示词 + AI 写，
 * 可对照多张脸（基模头 / 各组头）编辑；结果**替换**原组头。
 */
function startHeadEdit(groupId: ID) {
  const g = groups.value.find((x) => x.id === groupId)
  if (!g?.head) {
    message.warning('这一组还没有组头')
    return
  }
  // 允许在弹窗里切换底图：基模头 / 当前组头都能当重绘起点，默认勾当前组头。
  const baseOptions: { url: string; label: string }[] = []
  if (master.value) baseOptions.push({ url: masterUrl.value!, label: '基模头' })
  baseOptions.push({ url: urlOf(g.head)!, label: `${g.label} · 组头` })
  // 切到「基模头」时可以直接当结果（不重出）：替换本组 headId + 删掉旧组头。
  // 若这组的头本来就是基模头，就不给「直接用」（无意义）。
  const directUseBaseUrl = master.value && g.head?.id !== master.value.id ? masterUrl.value! : null
  gen.value = {
    slot: 'head',
    title: `改提示词重出（${g.label} · 组头）`,
    prompt: images.sheetPrompt(props.entity.id, 'head', g.variant),
    base: urlOf(g.head),
    refs: headRefCandidates.value,
    defaultPicked: [g.head.id],
    baseOptions,
    directUseBaseUrl,
    directUse: master.value ? () => useMasterAsHeadDirectly(groupId) : undefined,
    size: headGenSize.value,
    groupId,
    replacing: g.head.id,
    previous: prevOf(g.head),
    memoryKey: memKeyOf('head', groupId),
    bind: slotBind('head', { groupId, replaceAssetId: g.head.id })
  }
}

/**
 * 「直接用基模头」：把本组 headId 指向基模头，并删掉旧组头（与「重出流程」行为一致）。
 * 复用 onDone 的删除守卫：基模头 / 仍被别的组引用的图不能真删。
 */
async function useMasterAsHeadDirectly(groupId: ID) {
  const g = findGroup(sheet.value, groupId)
  if (!g || !master.value) return
  // 已经就是基模头时不再重复写，也不动旧头。
  if (g.headId === master.value.id) return
  const prev = g.headId
  await registry.setRefSheet(props.entity.id, patchGroup(sheet.value, groupId, { headId: master.value.id }))
  message.success('已用基模头替换本组头')
  // prev 若是仍被别的组引用的素材，不能删：只改引用、留图本体。
  if (prev && prev !== master.value.id) {
    let shared = false
    for (const other of sheet.value.groups) {
      if (other.headId === prev || other.viewIds.includes(prev)) { shared = true; break }
    }
    if (!shared) await registry.removeAsset(prev)
  }
}

/**
 * 直接拿现成的基模头当这组的头（不重新生成）。
 * 组还没有头时可用；直接把 headId 指向基模头素材 id，无需走图生图。
 */
async function useMasterAsHead(groupId: ID) {
  if (!master.value) {
    message.warning('先生成基模头：没有现成的头可以拿来用')
    return
  }
  const g = findGroup(sheet.value, groupId)
  if (!g) return
  // 已经就是基模头时不再重复写
  if (g.headId === master.value.id) return
  busy.value = true
  try {
    await registry.setRefSheet(props.entity.id, patchGroup(sheet.value, groupId, { headId: master.value.id }))
    message.success('已用基模头作为本组头')
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e))
  } finally {
    busy.value = false
  }
}

/* ------------------------------ 直接上传 ------------------------------ */

/**
 * 把上传的文件作为三视图加进指定组。
 * 走 addSheetImage（不占 Picture N），再挂到组的 viewIds 上。
 */
async function uploadView(groupId: ID, file: File) {
  const pid = project.currentId
  if (!pid || busy.value) return
  busy.value = true
  try {
    const asset = await registry.addSheetImage(pid, props.entity.id, file, '三视图')
    await registry.setRefSheet(props.entity.id, addView(sheet.value, groupId, asset.id))
    bust.value++
    // 上传后顺手拼一次参考图（有组头 + 这张图就能拼）
    const g = findGroup(sheet.value, groupId)
    if (g?.headId) {
      await autoCompose(groupId, asset.id)
    }
    message.success('已上传到本组')
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e), { duration: 8000 })
  } finally {
    busy.value = false
  }
}

/** 每个组一个隐藏文件 input（ref 收集） */
const uploadInputs: Record<ID, HTMLInputElement | null> = {}

/** 触发某组的文件选择 */
function uploadPick(groupId: ID) {
  uploadInputs[groupId]?.click()
}

/** 触发文件选择（每个组一个隐藏 input） */
function onUploadPick(groupId: ID, ev: Event) {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) void uploadView(groupId, file)
  input.value = ''
}

async function onDone(blob: Blob, _prompt?: string, _refIds?: ID[], queuedApplied = false) {
  const g = gen.value
  gen.value = null
  /*
   * 带了落库意图的那一跑，队列已经把图写回 refSheet 并拼好参考图了 ——
   * 这里再写一次会多出一张重复素材。这一步也让「页面刷新后回来点确认」
   * 不会变成第二次入库。
   */
  if (queuedApplied) {
    bust.value++
    // 队列重拼的是同一条 reference 素材（id 不变），watch 不会自己触发：
    // 主动把备注重算一次，别让说明停在上一版。
    composedNoteInit = false
    composedNote.value = autoComposeNote()
    message.success('已交给后台队列，入库后会自动更新')
    return
  }
  const pid = project.currentId
  if (!g || !pid || busy.value) return
  busy.value = true
  try {
    const eid = props.entity.id
    let composed = false
    const label = g.slot === 'master' ? '基模头' : g.slot === 'head' ? '组头' : '三视图'
    const asset = await registry.addSheetImage(pid, eid, blob, label)
    const prev = g.replacing

    if (g.slot === 'master') {
      await registry.setRefSheet(eid, { ...sheet.value, masterId: asset.id })
    } else if (g.slot === 'head') {
      if (g.groupId) {
        await registry.setRefSheet(eid, patchGroup(sheet.value, g.groupId, { headId: asset.id }))
      } else {
        await registry.setRefSheet(
          eid,
          addGroup(sheet.value, {
            id: uid('grp'),
            label: nextGroupLabel(sheet.value),
            headId: asset.id,
            viewIds: [],
            variant: variantDraft.value.trim() || undefined,
            createdAt: now()
          })
        )
        variantDraft.value = ''
      }
    } else {
      if (g.replacing) {
        // 替换已有三视图：把旧 id 换成新 id，保持位置不变。
        // 旧素材由下方 `prev` 统一删除，这里只改引用。
        const gInSheet = findGroup(sheet.value, g.groupId!)
        if (gInSheet) {
          const newViewIds = gInSheet.viewIds.map((id) => (id === g.replacing ? asset.id : id))
          const patch: Partial<RefSheetGroup> = { viewIds: newViewIds }
          if (gInSheet.pickedViewId === g.replacing) patch.pickedViewId = asset.id
          await registry.setRefSheet(eid, patchGroup(sheet.value, g.groupId!, patch))
        }
      } else {
        await registry.setRefSheet(eid, addView(sheet.value, g.groupId!, asset.id))
      }
      composed = await autoCompose(g.groupId!, asset.id)
    }

    // prev 若是基模头（被多组共享）或仍被别的组引用，不能删：只改引用、留图本体。
    if (prev && prev !== asset.id && prev !== sheet.value.masterId) {
      let shared = false
      for (const other of sheet.value.groups) {
        if (other.headId === prev || other.viewIds.includes(prev)) { shared = true; break }
      }
      if (!shared) await registry.removeAsset(prev)
    }
    if (composed) message.success(`已自动拼成参考图（${SHEET_LABEL}）`)
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e))
  } finally {
    busy.value = false
  }
}

/* ------------------------------ 组列表 ------------------------------ */

interface GroupView {
  id: ID
  label: string
  variant?: string
  head: Asset | null
  views: Asset[]
  pickedViewId: ID | null
}

const groups = computed<GroupView[]>(() =>
  sheet.value.groups.map((g) => ({
    id: g.id,
    label: g.label,
    variant: g.variant,
    head: registry.sheetAssetById(g.headId),
    views: g.viewIds
      .map((id) => registry.sheetAssetById(id))
      .filter((a): a is Asset => !!a),
    pickedViewId: g.pickedViewId ?? null
  }))
)

function pickedOf(g: GroupView): Asset | null {
  if (g.pickedViewId) {
    const hit = g.views.find((v) => v.id === g.pickedViewId)
    if (hit) return hit
  }
  return g.views[0] ?? null
}

function pickView(groupId: ID, assetId: ID) {
  void registry.setRefSheet(props.entity.id, patchGroup(sheet.value, groupId, { pickedViewId: assetId }))
}

const variantDraft = ref('')

/* ------------------------------ 新建组：选底图 ------------------------------ */

/** 新建一组时拿哪张图当底图 / 参考（默认基模头）。不强制基模头必须存在。 */
const newBaseId = ref<ID | ''>('')
/**
 * 从「图库 / 本机上传」挑的那张底图。
 *
 * 以前新建一组只能从「基模头 / 已有的组头」里选，角色还没生成基模头时这一步是死的：
 * 想先用一张现成的脸（项目里别的图、手上刚画的头像）起一组，只能先去别处生成一遍。
 * 现在底图可以是**任意一张现成图**，不必先是基模头。
 */
const newBaseAssetId = ref<ID | ''>('')
/** 这张底图是谁（拼进参考图里的「这是谁」，用错名字等于告诉模型换个人） */
const newBaseOwner = ref('')
const libOpen = ref(false)
const newBaseInput = ref<HTMLInputElement | null>(null)

const newBaseAsset = computed<Asset | null>(() => {
  const id = newBaseAssetId.value
  if (!id) return null
  return registry.assets.find((a) => a.id === id) ?? null
})

/**
 * 可选底图：只允许**基模头**或**由基模头编辑出来的组头**。
 * 三视图是全身图，不是"头"，不能拿来当新建组的底图。
 */
const newBaseOptions = computed(() => {
  const opts: Array<{ label: string; value: ID }> = []
  if (master.value) opts.push({ label: `基模头 · ${liveEntity.value.name}`, value: master.value.id })
  for (const g of groups.value) {
    if (g.head) opts.push({ label: `${g.label} · 组头`, value: g.head.id })
  }
  return opts
})

/** 还能不能开一组：有下拉里的头，或者挑了图库 / 上传的一张 */
const canStartNewGroup = computed(
  () => !!newBaseAsset.value || newBaseOptions.value.length > 0
)

/** 从图库里挑一张当底图 */
function pickLibBase(img: { assetId: ID; title: string }) {
  newBaseAssetId.value = img.assetId
  newBaseOwner.value = img.title
  libOpen.value = false
}

/** 本机上传一张当底图：进 assets（不占 Picture N），只是这一组的起画图 */
async function onNewBasePick(ev: Event) {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  const pid = project.currentId
  if (!pid || busy.value) return
  busy.value = true
  try {
    const asset = await registry.addSheetImage(pid, props.entity.id, file, '底图')
    bust.value++
    newBaseAssetId.value = asset.id
    newBaseOwner.value = liveEntity.value.name
    message.success('已作为这一组的底图')
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e), { duration: 8000 })
  } finally {
    busy.value = false
  }
}

/** 实际选中的底图素材：图库 / 上传的优先，其次下拉里的，缺省回退基模头 */
function selectedNewBase(): Asset | null {
  if (newBaseAsset.value) return newBaseAsset.value
  const id = newBaseId.value || master.value?.id
  if (!id) return null
  if (master.value?.id === id) return master.value
  for (const g of groups.value) if (g.head?.id === id) return g.head
  return null
}

/**
 * 新建一组的两条路，由用户**先选**，不再由代码替他猜：
 *
 *   direct —— 直接用：拿选中的那张（默认基模头）当本组组头，零出图、零等待。
 *             基础造型本来就是基模头这一套，很多组只是「衣橱里再挂一件」。
 *   synth  —— 合成：拿选中的那张当底图走图生图，出一张新组头再建组。
 *             要换季 / 换年龄 / 加伤妆时走这条。
 *
 * 之前是「主按钮直接建、次按钮才生成」，主次由按钮决定 —— 用户想合成的时候
 * 得自己找到那个次要按钮，看着就像"又背着我决定了"。现在做成显式二选一。
 */
const newMode = ref<'direct' | 'synth'>('direct')

/** 模式文案跟着底图走：底图就是基模头时叫「直接用基模头」，否则叫「直接用这张图」 */
const newDirectLabel = computed(() =>
  selectedNewBase()?.id === master.value?.id ? '直接用基模头' : '直接用这张图'
)

/** 用现成图**直接**开一组：这张图就是本组组头，不跑图生图 */
async function createDirectGroup() {
  const base = selectedNewBase()
  if (!base) {
    message.warning('还没有底图：先从图库挑一张、上传一张，或生成基模头')
    return
  }
  if (busy.value) return
  busy.value = true
  try {
    await registry.setRefSheet(
      props.entity.id,
      addGroup(sheet.value, {
        id: uid('grp'),
        label: nextGroupLabel(sheet.value),
        headId: base.id,
        viewIds: [],
        variant: variantDraft.value.trim() || undefined,
        createdAt: now()
      })
    )
    variantDraft.value = ''
    const isMaster = base.id === master.value?.id
    message.success(
      isMaster
        ? '已新建一组：组头就是基模头（要换造型就把上面切成「合成新造型」）'
        : '已新建一组：组头就是这张图（要换造型就把上面切成「合成新造型」）'
    )
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e), { duration: 8000 })
  } finally {
    busy.value = false
  }
}

/** 「＋ 新建一组」按当前模式分派：直接用 = 只建组；合成 = 图生图出图后建组 */
function onNewGroup() {
  if (newMode.value === 'synth') {
    startHead(null)
    return
  }
  void createDirectGroup()
}

function refOf(a: Asset, label: string): RefCandidate {
  return {
    key: a.id,
    label,
    kind: 'subject',
    ref: { projectId: a.projectId, fileName: a.fileName },
    url: registry.assetUrl(a)
  }
}

/* ------------------------------ 拼接参考图 ------------------------------ */

/** 当前参考图（拼接产物） */
const currentRef = computed(() => registry.subjectImageFor(props.entity.id))
const currentRefUrl = computed(() => urlOf(currentRef.value, true))

/**
 * 自动组合备注：根据已有内容（长相 + 服装 + 变体）生成拼接图的描述。
 * 用户可手动修改，但每次重新拼接时会自动更新。
 */
function autoComposeNote(): string {
  // 和后台队列落库时写进 asset.desc 的是同一份算法
  return composeNoteOf(liveEntity.value, sheet.value)
}

/** 拼接参考图的备注（可编辑） */
const composedNote = ref('')
let composedNoteInit = false

watch(
  () => currentRef.value?.id,
  (id) => {
    if (!id) {
      composedNote.value = ''
      composedNoteInit = false
      return
    }
    // 新拼接图落地：自动填充备注
    if (!composedNoteInit) {
      composedNote.value = autoComposeNote()
      composedNoteInit = true
      // 落库
      const ref = currentRef.value
      if (ref && ref.desc !== composedNote.value) {
        void registry.updateAsset(ref.id, { desc: composedNote.value })
      }
    }
  },
  { immediate: true }
)

function onComposedNoteInput(v: string) {
  composedNote.value = v
  const ref = currentRef.value
  if (ref) void registry.updateAsset(ref.id, { desc: v || undefined })
}

/** 手动重新拼接 */
async function composeGroup(g: GroupView) {
  const pid = project.currentId
  if (!pid || busy.value) return
  const view = pickedOf(g)
  if (!g.head) {
    message.warning('这一组还没有组头')
    return
  }
  if (!view) {
    message.warning('这一组还没有三视图')
    return
  }
  busy.value = true
  try {
    await registry.composeGroupAsReference(pid, props.entity.id, g.id, view.id)
    bust.value++
    // 拼接后自动更新备注
    composedNoteInit = false
    const note = autoComposeNote()
    composedNote.value = note
    const ref = currentRef.value
    if (ref) void registry.updateAsset(ref.id, { desc: note })
    message.success(`已拼成参考图 ${SHEET_LABEL}`)
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e), { duration: 8000 })
  } finally {
    busy.value = false
  }
}

/** 自动拼接（三视图落地后） */
async function autoCompose(groupId: ID, viewId: ID): Promise<boolean> {
  const pid = project.currentId
  const g = findGroup(sheet.value, groupId)
  if (!pid || !g?.headId) return false
  try {
    await registry.composeGroupAsReference(pid, props.entity.id, groupId, viewId)
    bust.value++
    // 自动更新备注
    composedNoteInit = false
    const note = autoComposeNote()
    composedNote.value = note
    const ref = currentRef.value
    if (ref) void registry.updateAsset(ref.id, { desc: note })
    return true
  } catch (e) {
    message.warning(`三视图已保存，但自动拼接没成功：${e instanceof Error ? e.message : String(e)}`)
    return false
  }
}

/* 默认值：能拼就自动拼 */
const autoTried = ref<Set<string>>(new Set())

async function ensureComposedDefault() {
  const e = liveEntity.value
  if (e.type !== 'character') return
  // 旁白没有脸，不要替它拼参考图
  if (e.voiceOnly) return
  if (refKindOf(e) === 'compose') return
  const g = composableGroupOf(sheet.value)
  const view = g ? (g.pickedViewId ?? g.viewIds[0] ?? null) : null
  const pid = project.currentId
  if (!g || !view || !pid || busy.value) return
  const key = `${e.id}|${g.id}|${view}`
  if (autoTried.value.has(key)) return
  autoTried.value.add(key)
  busy.value = true
  try {
    await registry.composeGroupAsReference(pid, e.id, g.id, view)
    bust.value++
    composedNoteInit = false
    const note = autoComposeNote()
    composedNote.value = note
    const ref = currentRef.value
    if (ref) void registry.updateAsset(ref.id, { desc: note })
    message.success(`已默认拼成参考图（${g.label}：组头 + 三视图，${SHEET_LABEL}）`)
  } catch (err) {
    message.warning(`自动拼接没成功：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  void ensureComposedDefault()
})
watch(
  () => sheet.value.groups.map((g) => `${g.id}:${g.viewIds.length}:${g.headId}`).join('|'),
  () => { void ensureComposedDefault() }
)

/* ------------------------------ 删 / 改 ------------------------------ */

async function dropImage(asset: Asset, groupId?: ID) {
  // 共享素材（基模头 / 被别的组引用）只能摘引用、不能真删本体。
  if (sheet.value.masterId === asset.id) {
    message.warning('这是全局基模头，不能删：改用它的那一组即可')
    return
  }
  /*
   * 还被**别的**组当组头 / 三视图用的，也不能在这里删。
   *
   * 原来算出了 `shared` 却没用 —— 删一张被两组共享的头，另一组当场变黑洞。
   * 新建组默认就指着底图那一张，共享只会更常见，所以这里真的拦住。
   * 当前这一组要跳过：它自己当然引用着这张，否则谁都删不掉。
   */
  for (const other of sheet.value.groups) {
    if (groupId && other.id === groupId) continue
    if (other.headId === asset.id || other.viewIds.includes(asset.id)) {
      message.warning('这张图还被别的组引用：先在那一组换掉，再删这里')
      return
    }
  }
  await registry.removeSheetImage(props.entity.id, asset.id)
  bust.value++
}

async function dropGroup(groupId: ID) {
  const g = findGroup(sheet.value, groupId)
  if (!g) return
  // 这组删掉后、仍被其它地方引用的素材 id（基模头 / 别的组的头或三视图）不能删，
  // 否则会把共享的图一起清掉 —— 只摘引用、留下图本体。
  const stillUsed = new Set<ID>()
  if (sheet.value.masterId) stillUsed.add(sheet.value.masterId)
  for (const other of sheet.value.groups) {
    if (other.id === groupId) continue
    if (other.headId) stillUsed.add(other.headId)
    for (const vid of other.viewIds) stillUsed.add(vid)
  }
  const ids = [...(g.headId ? [g.headId] : []), ...g.viewIds].filter((id) => !stillUsed.has(id))
  await registry.setRefSheet(props.entity.id, removeGroupOf(sheet.value, groupId))
  for (const id of ids) await registry.removeAsset(id)
}

function renameGroup(groupId: ID, label: string) {
  const v = label.trim()
  if (!v) return
  void registry.setRefSheet(props.entity.id, patchGroup(sheet.value, groupId, { label: v }))
}

/* ------------------------------ 音色绑定 ------------------------------ */

const voiceDraft = ref('')
let voiceTimer: ReturnType<typeof setTimeout> | null = null

watch(
  () => liveEntity.value.id,
  () => {
    voiceDraft.value = stripSxSuffix(liveEntity.value.voiceDesc ?? '')
  },
  { immediate: true }
)

function flushVoice() {
  if (voiceTimer) { clearTimeout(voiceTimer); voiceTimer = null }
  const e = liveEntity.value
  if (!e) return
  const next = normalizeVoiceDesc(voiceDraft.value)
  if ((e.voiceDesc ?? '') !== next) void registry.updateEntity(e.id, { voiceDesc: next || null })
}

function onVoiceInput(v: string) {
  voiceDraft.value = v
  if (voiceTimer) clearTimeout(voiceTimer)
  voiceTimer = setTimeout(flushVoice, 500)
}

const VOICE_SAMPLES = [
  'a young male voice, clear and steady',
  'a young female voice, soft but firm',
  'a middle-aged male voice, low and gravelly',
  'an elderly female voice, slow and warm'
]

function addVoiceSample(s: string) {
  voiceDraft.value = voiceDraft.value ? `${stripSxSuffix(voiceDraft.value)}, ${s}` : s
  flushVoice()
}

/** AI 写声音描述 */
async function aiVoiceDesc(brief: string) {
  const e = liveEntity.value
  if (!e) return
  if (!provider.ready) {
    message.warning('请先在「模型设置」里配置文本模型')
    return
  }
  aiDescBusy.value = 'voiceDesc'
  try {
    const text = await pipeline.writeEntityDesc({
      field: 'voiceDesc',
      entity: {
        name: e.name,
        type: e.type,
        kind: e.kind,
        textDesc: e.textDesc,
        costumeDesc: e.costumeDesc,
        voiceDesc: e.voiceDesc
      },
      storyExcerpt: storyExcerptOf(e.name),
      peers: registry.entities.filter((x) => x.id !== e.id).slice(0, 8).map((x) => x.name),
      requirement: brief.trim() || undefined,
      // 音色描述是「建中文底稿」环节：固定中文，不跟随 workLanguage
      language: 'zh'
    })
    voiceDraft.value = stripSxSuffix(text)
    flushVoice()
    message.success('声音描述已写入')
  } catch (err) {
    message.error((err as Error).message || '生成失败', { duration: 8000 })
  } finally {
    aiDescBusy.value = ''
  }
}

/* 音色包 */
/** 浏览器直连那一路的候选 / 状态：只在队列读不到（后端没起 / 旧版）时才现 */
const localCands = ref<VoiceCandidate[]>([])
const localBusy = ref(false)
const localErr = ref('')
const voiceFixId = ref('')
const voiceSeeds = ref<number[]>([...VOICE_SEEDS])
const voiceSvc = ref<VoiceStatus | null>(null)
const packBusy = ref(false)

const VOICE_PREVIEW_TEXT = '风从北边来了，今晚怕是要下雨。你先坐，我去把灯点上。'
const { isPlaying, togglePlay, stopPlay } = useAudioPlayback()

const voiceDescPlain = computed(() =>
  stripSxSuffix(voiceDraft.value).replace(/。\s*\.+\s*$/, '。').trim()
)

const packPlayId = computed(() => (liveEntity.value.voicePack ? `pack:${liveEntity.value.voicePack.id}` : ''))
const packUrl = ref('')
const packUrlId = ref('')

async function loadVoiceStatus() {
  try { voiceSvc.value = await voiceStatus() } catch { voiceSvc.value = null }
}
onMounted(loadVoiceStatus)

/* 这个主体的音色任务（设计 / 固化）。候选与进度都从任务行读 ——
   面板关掉再打开，那三条候选还在原地，不必重新设计一遍。 */
const hubVoiceJobs = computed(() => {
  const id = liveEntity.value?.id
  if (!id || !hub.queueReady) return []
  return hub.forEntity(id).filter((j) => j.kind === 'voice-design' || j.kind === 'voice-fix')
})
const hubDesignLive = computed(() =>
  hubVoiceJobs.value.filter((j) => j.kind === 'voice-design' && isHubActive(j.status))
)
const hubFixLive = computed(
  () => hubVoiceJobs.value.find((j) => j.kind === 'voice-fix' && isHubActive(j.status)) ?? null
)

const voiceCands = computed<VoiceCandidate[]>(() =>
  hub.queueReady ? hub.voiceCandidates(liveEntity.value?.id ?? '') : localCands.value
)
const voiceBusy = computed(() =>
  hub.queueReady ? hubDesignLive.value.length > 0 : localBusy.value
)
/** 行内那句「排队中 · 第 N 位 / 正在设计」；后端算的排位，前端不重算 */
const voiceQueuePhase = computed(() => hub.phaseLabelOf(hubDesignLive.value))

/** 只报最近一条音色任务的说法：老批次的失败不该永远挂在面板上 */
const voiceErr = computed(() => {
  if (!hub.queueReady) return localErr.value
  const newest = [...hubVoiceJobs.value].sort((a, b) => b.submittedAt - a.submittedAt)[0]
  if (!newest) return ''
  if (newest.status === 'error') return newest.error || '这一跑失败了'
  if (newest.status === 'cancelled') return '这一跑已取消'
  return ''
})

watch(
  () => liveEntity.value.id,
  () => {
    localCands.value = []
    localErr.value = ''
    voiceFixId.value = ''
    voiceSeeds.value = [...VOICE_SEEDS]
    if (packPlayId.value) stopPlay(packPlayId.value)
  }
)

/** 固化的那条跑完之后清掉按钮上的 loading：面板可能已经关掉，任务照旧跑完 */
watch(hubFixLive, (j) => {
  if (!j && voiceFixId.value) voiceFixId.value = ''
})

function voiceHubBase(): string {
  // 本地音色任务不需要 hubBase 转发；带上只是为了让阶段话术（装模型 / 就位）能读
  return hubTargetFor(provider.current?.baseUrl ?? '', 'audio')?.hubBase ?? ''
}

async function designVoice(fresh = false) {
  const e = liveEntity.value
  const desc = voiceDescPlain.value
  if (!e || !desc) {
    message.warning('先写清声音描述，再设计')
    return
  }
  if (fresh) voiceSeeds.value = freshSeeds()
  localErr.value = ''
  stopPlay()

  if (hub.queueReady) {
    // 一次设计 = 三条候选一起下单，队列串着跑；不锁界面，也不 await 两分钟
    try {
      const jobs = []
      for (const seed of voiceSeeds.value) {
        jobs.push(
          await hub.submit({
            kind: 'voice-design',
            hubBase: voiceHubBase(),
            path: '',
            projectId: e.projectId,
            label: `设计音色 · ${e.name}`,
            body: { desc, seed },
            bind: { one: { to: 'voiceDesign', entityId: e.id, seed } }
          })
        )
      }
      message.info(`已排进后台队列 ${jobs.length} 条候选：可以切页面，跑完回来试听`)
      void Promise.allSettled(jobs.map((j) => hub.wait(j.id))).then(() => {
        void loadVoiceStatus()
      })
    } catch (err) {
      localErr.value = err instanceof Error ? err.message : String(err)
    }
    return
  }

  localBusy.value = true
  localCands.value = []
  try {
    for (const seed of voiceSeeds.value) {
      const c = await voiceDesign(desc, seed)
      localCands.value = [...localCands.value, c]
    }
    if (!localCands.value.length) localErr.value = '没有生成出候选，检查 qwen3 设计服务'
  } catch (err) {
    localErr.value = err instanceof Error ? err.message : String(err)
  } finally {
    localBusy.value = false
    void loadVoiceStatus()
  }
}

async function fixCandidate(c: VoiceCandidate) {
  const e = liveEntity.value
  if (!e) return
  voiceFixId.value = c.name
  localErr.value = ''

  if (hub.queueReady) {
    // 写回主体这一步在 hub store 的入库里做：点完就切页面也不会丢
    try {
      const job = await hub.submit({
        kind: 'voice-fix',
        hubBase: voiceHubBase(),
        path: '',
        projectId: e.projectId,
        label: `固化音色 · ${e.name}`,
        body: { sample: c.name, desc: c.desc, seed: c.seed },
        bind: { one: { to: 'voicePack', entityId: e.id } }
      })
      message.info(`已排进后台队列（第 ${job.queuePosition} 位）：固化好会自动写回「${e.name}」`)
      void hub.wait(job.id).then(
        () => {
          packUrl.value = ''
          packUrlId.value = ''
          message.success(`已固定音色 ${c.name}`)
        },
        () => {
          /* 失败原因由 voiceErr 展示，这里不再弹第二条 */
        }
      )
    } catch (err) {
      localErr.value = err instanceof Error ? err.message : String(err)
      voiceFixId.value = ''
    }
    return
  }

  try {
    const pack = await voiceFix(c.name, c.desc, c.seed)
    await registry.updateEntity(e.id, {
      voicePack: {
        id: pack.id,
        desc: pack.desc || c.desc,
        sample: pack.sample || c.name,
        seed: pack.seed ?? c.seed,
        text: pack.text,
        fixedAt: pack.fixedAt || Date.now()
      }
    })
    localCands.value = []
    packUrl.value = ''
    packUrlId.value = ''
    message.success(`已固定音色 ${pack.id}`)
  } catch (err) {
    localErr.value = err instanceof Error ? err.message : String(err)
  } finally {
    voiceFixId.value = ''
  }
}

async function clearVoicePack() {
  const e = liveEntity.value
  if (!e) return
  if (packPlayId.value) stopPlay(packPlayId.value)
  packUrl.value = ''
  packUrlId.value = ''
  await registry.updateEntity(e.id, { voicePack: null })
  message.success('已取消固定')
}

async function playPack() {
  const pack = liveEntity.value.voicePack
  if (!pack) return
  if (!packUrl.value || packUrlId.value !== pack.id) {
    packBusy.value = true
    try {
      /*
       * 试听也走队列：单卡一次只能有一条占卡，直连试听会和正在跑的出图抢显存。
       * 排到了才合成，回来照旧是 Blob —— 界面上只是"等一会儿"，不是另一套通道。
       */
      const blob = hub.queueReady
        ? await hub.submitForBlob({
            kind: 'voice',
            hubBase: voiceHubBase(),
            path: '',
            projectId: project.currentId ?? undefined,
            label: '试听音色',
            body: { voiceId: pack.id, text: VOICE_PREVIEW_TEXT }
          })
        : await voiceSpeak(pack.id, VOICE_PREVIEW_TEXT)
      if (packUrl.value) URL.revokeObjectURL(packUrl.value)
      packUrl.value = URL.createObjectURL(blob)
      packUrlId.value = pack.id
    } catch (e) {
      message.error(e instanceof Error ? e.message : String(e))
      return
    } finally {
      packBusy.value = false
    }
  }
  await togglePlay(packPlayId.value, packUrl.value)
}

async function playCandidate(c: VoiceCandidate) {
  try {
    await togglePlay(c.name, voiceWavUrl(c.name))
  } catch {
    message.error('浏览器放不了这条候选音频')
  }
}
</script>

<template>
  <div class="sheet" :class="{ 'is-voice-only': voiceOnly }">
    <!-- 只有声音：只配音色，不配设定图 -->
    <div v-if="voiceOnly" class="sheet-warn is-voice">
      <b>只有声音</b>
      <span>
        旁白 / 画外音：不占 &lt;Subject N&gt;、不进 subject_definitions，也不会成为任何镜头的画面主体。
        这里只需把音色固定下来，台词段会自动带出音频关键帧。
      </span>
    </div>

    <!-- 描述警告 -->
    <div v-if="issues.length && !voiceOnly" class="sheet-warn">
      描述里像有非设定内容（{{ issues.join('、') }}）
      <InfoTip size="sm" :width="340" text="主体只写长相 / 服装 / 材质 / 气质；动作、表情、镜头属于具体某一拍。" />
    </div>

    <!-- 顶部：基模头（左）+ 音色绑定（右） -->
    <div class="sheet-top">
      <!-- 基模头 -->
      <div v-if="!voiceOnly" class="sheet-master">
        <div class="sheet-master-h">
          <b>基模头</b>
          <InfoTip
            size="sm"
            :width="280"
            text="全片一张 · 正面头肩特写 · 头颈完整可见。&#10;一张画布只画一张脸：写成「左边头像右边三视图」会让脸只占 1/3，必然糊。"
          />
        </div>
        <div class="sheet-master-body">
          <div class="shot master-shot">
            <img v-if="masterUrl" :src="masterUrl" alt="" title="点击看大图" @click="openPreview(master)" />
            <div v-else class="ph">还没有<br />基模头</div>
          </div>
          <div class="sheet-master-side">
            <n-input
              class="master-desc"
              type="textarea"
              size="small"
              :rows="3"
              :value="liveEntity.textDesc ?? ''"
              placeholder="长相描述：脸型、五官、发型、肤色、年龄、骨架、标志性细节"
              @update:value="(v: string) => onMasterDescInput(v)"
            />
            <div class="master-ops">
              <AiWrite
                title="写长相"
                hint="只写脸与身形，不许写穿着。"
                :presets="AI_DESC_PRESETS.textDesc"
                :busy="aiDescBusy === 'textDesc'"
                :disabled="!provider.ready || (!!aiDescBusy && aiDescBusy !== 'textDesc')"
                :disabled-reason="provider.ready ? '另一段描述正在生成' : '还没配置文本模型'"
                variant="chip"
                label="AI 写"
                @run="(brief: string) => aiMasterDesc(brief)"
              />
              <n-button size="small" type="primary" :disabled="busy" :loading="busy" @click="regenMaster">
                {{ master ? '重新生成' : '生成基模头' }}
              </n-button>
            </div>
          </div>
        </div>
      </div>

      <!-- 音色绑定 -->
      <div class="sheet-voice">
        <div class="sheet-voice-h">
          <b>{{ voiceOnly ? '音色（台词唯一的来源）' : '音色绑定' }}</b>
          <InfoTip
            size="sm"
            :width="280"
            text="声音描述 → 设计候选 → 试听 → 固定。&#10;固定后段内配音都用这个音色。"
          />
        </div>
        <n-input
          class="voice-desc"
          type="textarea"
          size="small"
          :rows="2"
          :value="voiceDraft"
          placeholder="speaking with a young male voice, slightly hoarse, tired but determined"
          @update:value="onVoiceInput"
          @blur="flushVoice"
        />
        <div class="voice-ops">
          <AiWrite
            title="写声音描述"
            hint="只写音色特征，不写台词、不写情绪变化。"
            :presets="AI_DESC_PRESETS.voiceDesc"
            :busy="aiDescBusy === 'voiceDesc'"
            :disabled="!provider.ready || (!!aiDescBusy && aiDescBusy !== 'voiceDesc')"
            :disabled-reason="provider.ready ? '另一段描述正在生成' : '还没配置文本模型'"
            variant="chip"
            label="AI 写"
            @run="(brief: string) => aiVoiceDesc(brief)"
          />
        </div>
        <div class="voice-samples">
          <button v-for="s in VOICE_SAMPLES" :key="s" class="voice-sample" :title="`插入：${s}`" @click="addVoiceSample(s)">
            {{ s }}
          </button>
        </div>

        <!-- 音色包 -->
        <div class="voice-pack">
          <div v-if="liveEntity.voicePack" class="vp-fixed">
            <button
              type="button"
              class="vp-play"
              :class="{ on: isPlaying(packPlayId), busy: packBusy }"
              :title="packBusy ? '正在合成试听…' : '用固定音色念一句试听'"
              :disabled="packBusy"
              @click="playPack"
            >
              <span v-if="packBusy" class="vp-dot" />
              <span v-else>{{ isPlaying(packPlayId) ? '❚❚' : '▶' }}</span>
            </button>
            <div class="vp-main">
              <div class="vp-t">固定音色 · {{ liveEntity.voicePack.id }}</div>
              <div class="vp-s">{{ liveEntity.voicePack.desc || '（没有记录描述）' }}</div>
            </div>
            <n-button size="tiny" quaternary :disabled="voiceBusy" @click="designVoice()">重新设计</n-button>
            <n-popconfirm @positive-click="clearVoicePack">
              <template #trigger>
                <n-button size="tiny" quaternary type="error">取消固定</n-button>
              </template>
              取消固定后，段内配音要重新设计一次音色才能用。
            </n-popconfirm>
          </div>

          <div v-else class="vp-empty">
            <n-button
              size="tiny"
              type="primary"
              ghost
              :loading="voiceBusy"
              :disabled="!voiceDescPlain || voiceBusy"
              @click="designVoice()"
            >
              {{ voiceBusy ? '正在设计…' : voiceCands.length ? '按当前描述重做' : '① 按描述设计音色' }}
            </n-button>
            <n-button
              v-if="voiceCands.length"
              size="tiny"
              quaternary
              :disabled="voiceBusy"
              @click="designVoice(true)"
            >
              换一批
            </n-button>
            <span class="vp-s">
              {{
                voiceBusy
                  ? voiceQueuePhase || '正在设计 3 条候选…'
                  : voiceDescPlain
                    ? '一次出 3 条候选，听完点「固定这个」'
                    : '先写声音描述'
              }}
            </span>
          </div>

          <div v-if="voiceSvc && !voiceSvc.hub?.on && (!voiceSvc.qwen3.ok || !voiceSvc.s2.ok)" class="vp-warn">
            音色服务没起全：
            <b :class="{ bad: !voiceSvc.qwen3.ok }">qwen3{{ voiceSvc.qwen3.ok ? '在线' : '离线' }}</b>
            ·
            <b :class="{ bad: !voiceSvc.s2.ok }">s2{{ voiceSvc.s2.ok ? '在线' : '离线' }}</b>
          </div>

          <div v-if="voiceErr" class="vp-err">{{ voiceErr }}</div>
          <div v-if="hubFixLive" class="vp-s">固化音色 · {{ hub.phaseLabelOf([hubFixLive]) }}</div>

          <div v-for="c in voiceCands" :key="c.name" class="vp-cand">
            <button type="button" class="vp-play" :class="{ on: isPlaying(c.name) }" title="试听这条候选" @click="playCandidate(c)">
              {{ isPlaying(c.name) ? '❚❚' : '▶' }}
            </button>
            <div class="vp-main">
              <div class="vp-t">候选 · 种子 {{ c.seed }}</div>
              <div class="vp-s">{{ c.seconds }}s · {{ c.cached ? '之前生成过' : '刚生成' }}</div>
            </div>
            <n-button size="tiny" type="primary" :loading="voiceFixId === c.name" :disabled="!!voiceFixId" @click="fixCandidate(c)">
              ② 固定这个
            </n-button>
          </div>
        </div>
      </div>
    </div>

    <!-- 新建组 -->
    <div v-if="!voiceOnly" class="newgrp">
      <!-- 先选路：直接用 / 合成。不替用户决定 -->
      <div class="newgrp-row">
        <n-radio-group v-model:value="newMode" size="small" class="newgrp-mode">
          <n-radio-button value="direct">{{ newDirectLabel }}</n-radio-button>
          <n-radio-button value="synth">合成新造型</n-radio-button>
        </n-radio-group>
        <span class="newgrp-tip">
          {{ newMode === 'synth' ? '拿底图图生图，出一张新组头再建组' : '不生成，这张图就是本组组头' }}
        </span>
      </div>
      <div class="newgrp-row">
        <span class="newgrp-lb">{{ newMode === 'synth' ? '底图' : '组头' }}</span>
        <!-- 从图库 / 本机挑的：直接把那张摆出来，可换可退 -->
        <div v-if="newBaseAsset" class="newgrp-pick" :title="`这一组由「${newBaseOwner || liveEntity.name}」的这张图起画`">
          <img :src="urlOf(newBaseAsset) ?? ''" alt="" />
          <span class="newgrp-pick-t">{{ newBaseOwner || liveEntity.name }} · 已选</span>
          <n-button size="tiny" quaternary @click="newBaseAssetId = ''">换掉</n-button>
        </div>
        <template v-else>
          <n-select
            :value="newBaseId || master?.id || null"
            :options="newBaseOptions"
            size="small"
            style="width: 176px"
            placeholder="还没基模头 · 从图库挑"
            @update:value="(v: ID | null) => { newBaseId = v ?? '' }"
          />
          <n-button size="small" secondary :disabled="busy" @click="libOpen = true">图库</n-button>
          <n-button size="small" secondary :disabled="busy" @click="newBaseInput?.click()">上传</n-button>
        </template>
        <n-input
          v-model:value="variantDraft"
          size="small"
          class="newgrp-variant"
          :placeholder="newMode === 'synth' ? '变体要求：换季军大衣 / 老了十岁' : '变体要求（可空，切到合成时才用）'"
        />
        <n-button
          size="small"
          type="primary"
          :disabled="!canStartNewGroup || busy"
          :title="newMode === 'synth' ? '拿底图图生图合成一张新组头（要等出图）' : '不生成：这张图直接当本组组头'"
          @click="onNewGroup()"
        >
          {{ newMode === 'synth' ? '合成并新建一组' : '+ 新建一组' }}
        </n-button>
      </div>
      <input ref="newBaseInput" type="file" accept="image/*" hidden @change="onNewBasePick" />
    </div>

    <!-- 组列表 -->
    <template v-if="!voiceOnly">
    <div v-for="g in groups" :key="g.id" class="grp">
      <div class="grp-h">
        <n-input
          size="small"
          :value="g.label"
          style="width: 104px"
          @update:value="(v: string) => renameGroup(g.id, v)"
        />
        <span class="muted" :title="`1 张组头 · ${g.views.length} 张三视图（可多张，点选哪张拼参考图）`">{{ g.views.length }} 张三视图</span>
        <span class="sp" />
        <n-button v-if="!g.head" size="tiny" type="primary" :disabled="busy || !master" @click="useMasterAsHead(g.id)">用基模头</n-button>
        <n-button v-else size="tiny" quaternary :disabled="busy" @click="startHead(g.id)">重出组头</n-button>
        <n-button size="tiny" quaternary :disabled="busy" @click="uploadPick(g.id)">上传</n-button>
        <n-button
          size="tiny"
          :type="g.views.length ? 'default' : 'primary'"
          :quaternary="!!g.views.length"
          :disabled="!g.head || busy"
          @click="startViews(g.id)"
        >
          {{ g.views.length ? `+ 再加一张（${g.views.length}）` : '生成三视图' }}
        </n-button>
        <n-button
          size="tiny"
          type="primary"
          :disabled="!g.head || !g.views.length || busy"
          :loading="busy"
          @click="composeGroup(g)"
        >
          拼参考图
        </n-button>
        <n-popconfirm @positive-click="dropGroup(g.id)">
          <template #trigger>
            <n-button size="tiny" quaternary type="error">删组</n-button>
          </template>
          整组（组头 + 三视图）都会删掉，确定？
        </n-popconfirm>
      </div>

      <div class="grp-body">
        <!-- 左：组头 -->
        <div class="cell head" :class="{ on: activeId === g.head?.id }">
          <div class="shot tall">
            <img
              v-if="g.head"
              class="zoomable"
              :src="urlOf(g.head)!"
              alt=""
              title="点击看大图"
              @click="openPreview(g.head)"
            />
            <div v-else class="ph">还没有组头<br />（由基模头编辑）</div>
            <div v-if="g.head" class="ops">
              <button class="op op-edit" title="改提示词重出（替换这张组头）" @click.stop="startHeadEdit(g.id)">改</button>
              <button class="op op-del" title="删除组头" @click="dropImage(g.head, g.id)">删</button>
            </div>
          </div>
          <div v-if="g.variant" class="variant" :title="g.variant">变体：{{ g.variant }}</div>
        </div>

        <!-- 右：三视图 -->
        <div class="cell views">
          <div
            v-for="v in g.views"
            :key="v.id"
            class="shot view"
            :class="{ on: activeId === v.id, picked: pickedOf(g)?.id === v.id }"
            @click="pickView(g.id, v.id)"
          >
            <img :src="urlOf(v)!" alt="" />
            <div v-if="pickedOf(g)?.id === v.id" class="pick-badge">拼这张</div>
            <div class="ops">
              <button class="op op-see" title="看大图" @click.stop="openPreview(v)">看</button>
              <button class="op op-edit" title="改提示词重出（替换这张）" @click.stop="startViewEdit(g.id, v)">改</button>
              <button class="op op-del" title="删除这张" @click.stop="dropImage(v, g.id)">删</button>
            </div>
          </div>
          <!-- 空位：显示提示词 + 生成按钮 -->
          <div v-if="!g.views.length" class="shot view empty">
            <div v-if="g.head" class="view-prompt">
              <div class="view-prompt-t">提示词</div>
              <div class="view-prompt-text">{{ viewPromptOf(g.id) }}</div>
            </div>
            <n-button
              v-if="g.head"
              class="empty-btn"
              size="small"
              type="primary"
              :disabled="busy"
              @click="startViews(g.id)"
            >
              生成三视图
            </n-button>
          </div>

          <!-- 已有三视图时，行尾常驻一个「再加一张」格子 -->
          <div v-if="g.views.length && g.head" class="shot view add-view" :class="{ busy }" @click="startViews(g.id)">
            <div class="add-plus">＋</div>
            <div class="add-label">再加一张</div>
          </div>
        </div>
      </div>

      <!-- 本组上传入口（隐藏 input，由「传」按钮触发） -->
      <input
        :ref="(el) => { if (el) uploadInputs[g.id] = el as HTMLInputElement }"
        type="file"
        accept="image/*"
        style="display: none"
        @change="(ev: Event) => onUploadPick(g.id, ev)"
      />
    </div>
    </template>

    <div v-if="!voiceOnly && !groups.length" class="empty-all">
      还没有任何一组造型
      <InfoTip
        size="sm"
        :width="340"
        text="上面那行「底图」挑一张起画的图：基模头、某个组头，或从图库 / 本机上传一张现成的脸 —— 不必先有基模头就能「+ 新建一组」。每一组都是一套造型的完整设定。"
      />
    </div>

    <!-- 拼接参考图 + 自动备注 -->
    <div v-if="!voiceOnly" class="sheet-composed">
      <div class="composed-h">
        <b>拼接参考图</b>
        <n-tag v-if="liveEntity.pictureN" size="small" :bordered="false" type="info">
          &lt;Picture {{ liveEntity.pictureN }}&gt;
        </n-tag>
        <n-tag v-if="sheet.active?.mode === 'compose'" size="small" :bordered="false" type="success">
          {{ SHEET_LABEL }}
        </n-tag>
      </div>
      <div class="composed-body">
        <div class="composed-thumb">
          <img
            v-if="currentRefUrl"
            class="zoomable"
            :src="currentRefUrl"
            alt=""
            title="点击看大图"
            @click="openPreview(currentRef)"
          />
          <div v-else class="ph">还没有拼接参考图<br />（组头 + 三视图拼成）</div>
        </div>
        <div class="composed-note">
          <n-input
            type="textarea"
            size="small"
            :rows="3"
            :value="composedNote"
            placeholder="图片说明（自动根据长相/服装/变体组合，可手动修改）"
            @update:value="(v: string) => onComposedNoteInput(v)"
          />
        </div>
      </div>
    </div>

    <!-- 参考图不合格提示 -->
    <div v-if="refProblem" class="sheet-warn is-bad">
      <b>参考图不合格</b>
      <span>{{ refProblem }}</span>
      <InfoTip
        size="sm"
        :width="330"
        :text="`参考图必须是组头 + 三视图拼成的 ${SHEET_LABEL} 一张图 —— 左边认脸，右边定身高、体型和这一身衣服。`"
      />
    </div>

    <ImageGenModal
      v-if="gen"
      :show="true"
      :title="gen.title"
      :default-prompt="gen.prompt"
      :base-image-url="gen.base"
      :base-options="gen.baseOptions"
      :direct-use-base-url="gen.directUseBaseUrl"
      :direct-use="gen.directUse"
      :default-size="gen.size"
      :hide-size-selector="true"
      :refs="gen.refs"
      :default-picked="gen.defaultPicked"
      :previous="gen.previous ?? null"
      :memory-key="gen.memoryKey"
      :ai-write="modalAiWrite"
      :ai-write-title="modalAiWriteTitle"
      :ai-write-hint="modalAiWriteHint"
      :ai-write-presets="modalAiWritePresets"
      :task-bind="gen.bind"
      :task-label="gen.title"
      @done="onDone"
      @update:show="(v: boolean) => { if (!v) gen = null }"
    />

    <AssetPreview
      :show="!!preview"
      :asset="preview"
      @update:show="(v: boolean) => { if (!v) preview = null }"
    />

    <!-- 图库：从项目里已入库的图挑一张当这一组的底图（不必先是基模头） -->
    <ImageLibraryPicker
      v-model:show="libOpen"
      mode="base"
      :base-url="urlOf(newBaseAsset)"
      @select-base="pickLibBase"
    />
  </div>
</template>

<style scoped>
.sheet {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.sheet-h {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}
.sheet-h b { font-size: 13px; }
.muted { color: var(--muted); font-size: var(--fs-base); }

.sheet-warn {
  border: 1px solid color-mix(in srgb, var(--warn) 45%, transparent);
  background: color-mix(in srgb, var(--warn) 10%, transparent);
  border-radius: 6px;
  padding: 4px 8px;
  font-size: var(--fs-base);
  line-height: 1.5;
}
.sheet-warn.is-bad {
  border-color: var(--err-line);
  background: var(--err-soft);
  color: var(--err-ink);
  padding: 6px 9px;
}
.sheet-warn.is-voice {
  border-color: var(--accent-line);
  background: var(--accent-soft);
  color: var(--accent-ink);
  padding: 6px 9px;
  display: flex;
  gap: 6px;
  align-items: baseline;
}

/* 顶部：基模头 + 音色并排 */
.sheet-top {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(280px, 360px);
  gap: 12px;
  align-items: start;
}
@media (max-width: 900px) {
  .sheet-top { grid-template-columns: 1fr; }
}
/* 只有声音：没有基模头，音色占满整行 */
.sheet.is-voice-only .sheet-top { grid-template-columns: 1fr; }

/* 基模头 */
.sheet-master {
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 10px;
  background: var(--panel-2);
}
.sheet-master-h {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 8px;
}
.sheet-master-h b { font-size: 13px; }
.sheet-master-body {
  display: flex;
  gap: 10px;
}
.master-shot {
  width: 120px;
  flex: none;
  aspect-ratio: 448 / 768;
  border-radius: 6px;
  overflow: hidden;
  background: var(--panel-3);
  border: 1px solid var(--line);
}
.master-shot img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  cursor: zoom-in;
}
.sheet-master-side {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.master-desc { flex: 1; }
.master-ops {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

/* 音色绑定 */
.sheet-voice {
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 10px;
  background: var(--panel-2);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sheet-voice-h {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.sheet-voice-h b { font-size: 13px; }
.voice-desc { flex: none; }
.voice-ops {
  display: flex;
  align-items: center;
  gap: 6px;
}
.voice-samples {
  display: flex;
  flex-wrap: nowrap;
  gap: 4px;
  overflow-x: auto;
  padding-bottom: 2px;
}
.voice-sample {
  flex: none;
  white-space: nowrap;
  font-size: var(--fs-sm);
  font-weight: 500;
  padding: 2px 8px;
  color: var(--click-ink);
  background: var(--click-bg);
  border: 1px solid var(--click-line);
  border-radius: 999px;
  cursor: pointer;
}
.voice-sample:hover {
  color: var(--accent-ink);
  border-color: var(--accent);
  background: var(--click-bg-hover);
}

/* 音色包 */
.voice-pack {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  background: var(--panel-3);
  border: 1px solid var(--line);
  border-radius: 8px;
}
.vp-fixed {
  display: flex;
  align-items: center;
  gap: 8px;
}
.vp-empty {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.vp-play {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 1px solid var(--click-line);
  background: var(--click-bg);
  color: var(--click-ink);
  font-size: var(--fs-base);
  font-weight: 600;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
.vp-play:hover {
  border-color: var(--accent);
  color: var(--accent-ink);
  background: var(--click-bg-hover);
}
.vp-play.on { background: var(--accent-soft); border-color: var(--accent-line); color: var(--accent-ink); }
.vp-play.busy { opacity: 0.6; }
.vp-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  animation: pulse 1s infinite;
}
@keyframes pulse { 50% { opacity: 0.3; } }
.vp-main { flex: 1; min-width: 0; }
.vp-t { font-size: var(--fs-base); font-weight: 600; color: var(--text); }
.vp-s { font-size: var(--fs-base); color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.vp-warn {
  font-size: var(--fs-base);
  color: var(--warn-ink);
  padding: 4px 6px;
  background: var(--warn-soft);
  border-radius: 4px;
}
.vp-warn .bad { color: var(--err-ink); }
.vp-err { font-size: var(--fs-base); color: var(--err-ink); }
.vp-cand {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 6px;
}

/* 新建组 */
.newgrp {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.newgrp-row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.newgrp-lb {
  font-size: var(--fs-base);
  color: var(--muted);
}
/* 「直接用 / 合成」二选一：行首，说明文字跟在后面 */
.newgrp-mode {
  flex: none;
}
.newgrp-tip {
  font-size: var(--fs-base);
  color: var(--muted);
}
.newgrp-variant {
  flex: 1;
  min-width: 160px;
}
/* 从图库 / 上传挑好的底图：缩略图 + 是谁 + 换掉 */
.newgrp-pick {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 6px 2px 2px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--panel);
  max-width: 260px;
}
.newgrp-pick img {
  width: 30px;
  height: 30px;
  object-fit: cover;
  border-radius: 4px;
  display: block;
}
.newgrp-pick-t {
  font-size: var(--fs-base);
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 组 */
.grp {
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 9px;
}
.grp-h {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  flex-wrap: wrap;
}
.sp { flex: 1; }
.grp-body {
  display: flex;
  gap: 10px;
  align-items: flex-start;
}
.cell { min-width: 0; }
.cell.head { flex: none; width: 118px; }
.cell.views {
  flex: 1 1 0;
  min-width: 0;
  max-width: 880px;
  display: flex;
  gap: 8px;
  overflow-x: auto;
  overflow-y: hidden;
}
.variant {
  margin-top: 4px;
  font-size: var(--fs-base);
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 图片格子 */
.shot {
  position: relative;
  border-radius: 6px;
  overflow: hidden;
  background: var(--panel-2);
  border: 1px solid var(--line);
  width: 104px;
  aspect-ratio: 448 / 768;
  flex: none;
}
.shot.tall { width: 100%; }
.shot.view {
  flex: 0 0 auto;
  height: 216px;
  width: auto;
  aspect-ratio: 928 / 768;
  cursor: pointer;
}
.shot img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
img.zoomable { cursor: zoom-in; }
.shot.on { outline: 2px solid var(--accent); outline-offset: -2px; }
.pick-badge {
  position: absolute;
  top: 4px;
  left: 4px;
  padding: 1px 5px;
  border-radius: 3px;
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: #fff;
  background: var(--accent);
  pointer-events: none;
}
.shot.picked { box-shadow: inset 0 0 0 2px var(--accent); }
.shot .ph {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  font-size: var(--fs-base);
  line-height: 1.5;
  color: var(--muted);
  padding: 6px;
}
.ops {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  gap: 4px;
  padding: 4px;
  background: linear-gradient(transparent, rgba(0, 0, 0, 0.55));
  opacity: 0;
  transition: opacity 0.15s;
}
.shot:hover .ops,
.shot:focus-within .ops { opacity: 1; }
.op {
  flex: 1;
  border: 1px solid var(--click-line);
  border-radius: 4px;
  padding: 3px 0;
  font-size: var(--fs-base);
  font-weight: 600;
  cursor: pointer;
  background: rgba(255, 255, 255, 0.94);
  color: var(--click-ink);
  transition: background 0.12s, border-color 0.12s, color 0.12s;
}
.op:hover { background: #fff; border-color: var(--accent); color: var(--accent-ink); }
.op-del { flex: none; width: 26px; color: var(--err-ink); }
.op-edit { flex: none; width: 26px; color: var(--accent-ink, var(--accent)); }
.op-up { flex: none; width: 26px; color: var(--accent-ink, var(--accent)); }

/* 三视图空位：提示词 + 按钮 */
.shot.view.empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 10px;
}
.view-prompt {
  width: 100%;
  max-height: 120px;
  overflow: hidden;
  font-size: var(--fs-sm);
  line-height: 1.5;
  color: var(--muted);
  text-align: left;
}
.view-prompt-t {
  font-weight: 600;
  font-size: var(--fs-sm);
  color: var(--muted-3);
  margin-bottom: 2px;
}
.view-prompt-text {
  max-height: 80px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.empty-btn {
  flex: none;
}

/* 行尾常驻的「再加一张」格子 */
.shot.view.add-view {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-style: dashed;
  border-color: var(--click-line);
  background: var(--click-bg);
  cursor: pointer;
  font-weight: 500;
  color: var(--click-ink);
  transition: background 0.12s, border-color 0.12s, color 0.12s;
}
.shot.view.add-view:hover {
  border-color: var(--accent);
  background: var(--click-bg-hover);
  color: var(--accent);
}
.shot.view.add-view.busy {
  opacity: 0.5;
  cursor: default;
}
.add-plus {
  font-size: 26px;
  line-height: 1;
  font-weight: 300;
}
.add-label {
  font-size: var(--fs-base);
}

/* 拼接参考图 */
.sheet-composed {
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 10px;
  background: var(--panel-2);
}
.composed-h {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.composed-h b { font-size: 13px; }
.composed-body {
  display: flex;
  gap: 10px;
  align-items: stretch;
}
.composed-thumb {
  width: 160px;
  flex: none;
  aspect-ratio: 1376 / 768;
  border-radius: 6px;
  overflow: hidden;
  background: var(--panel-3);
  border: 1px solid var(--line);
}
.composed-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.composed-note {
  flex: 1;
  min-width: 0;
}

.empty-all {
  color: var(--muted);
  font-size: var(--fs-base);
  border: 1px dashed var(--line);
  border-radius: 8px;
  padding: 14px;
  text-align: center;
}
</style>
