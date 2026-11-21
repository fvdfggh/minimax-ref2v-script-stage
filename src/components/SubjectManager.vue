<script setup lang="ts">
/**
 * 主体管理（项目层 / 集层通用）。
 *
 * 两个作用域用同一个组件，但语义严格分开：
 *   项目层（scope=project）—— 大主体，跨集复用的"唯一真相源"。
 *     这里改描述/换图不会动到任何一集，要下发必须显式「取到某一集」。
 *   集层（scope=episode）—— 本集主体，独立编号、独立参考图、独立打包。
 *     本集怎么改都不影响项目，只有显式「推送至项目」才会写回。
 *
 * 图片走的是 PictureN（主体参考图），不是段级的关键帧/素材 ——
 * 后者属于某个片段，在「细节填充」里管理。
 */
import { computed, defineAsyncComponent, nextTick, onDeactivated, onMounted, ref, watch } from 'vue'
import {
  NButton,
  NCheckbox,
  NDrawer,
  NInput,
  NInputNumber,
  NModal,
  NPopconfirm,
  NSelect,
  NSlider,
  NSwitch,
  NTag,
  useMessage
} from 'naive-ui'
import { useEntityRegister } from '@/composables/useEntityRegister'
import { countMentions, pendingSubjects, type PendingSubject, type SubjectPreset } from '@/domain/subjectScan'
import { usePipelineStore } from '@/stores/pipeline'
import { useProviderStore } from '@/stores/provider'
import SubjectCard from './SubjectCard.vue'
import StageAdvice from './StageAdvice.vue'
import InfoTip from './common/InfoTip.vue'
import AiWrite from './common/AiWrite.vue'
import StoryRequirementPanel from './common/StoryRequirementPanel.vue'
import StoryBlocksEditor from './common/StoryBlocksEditor.vue'
import { useStoryRequirement } from '@/composables/useStoryRequirement'
import { useStoryBlocks } from '@/composables/useStoryBlocks'
import type { EntityWriteField } from '@/core/llm/assist'
import { ENTITY_TYPE_HINT, ENTITY_TYPE_LABEL } from '@/domain/registry'
import { ENTITY_TYPES } from '@/domain/types'
import type {
  Asset,
  Entity,
  EntityKind,
  EntityPrevisLook,
  EntityType,
  ID,
  PrevisBodyPreset
} from '@/domain/types'
import {
  bodyPresetOf,
  defaultRoomOf,
  PREVIS_BODY_PRESETS,
  PREVIS_ENV_LABEL,
  PREVIS_GIRTH_DEFAULT,
  PREVIS_GIRTH_MAX,
  PREVIS_GIRTH_MIN,
  PREVIS_PROP_SIZE
} from '@/domain/previsLook'
import { generatePrevisLook, hasLookDescription } from '@/previs/lookModel'
import { DEFAULT_SHEET_COMPOSE_CONFIG, sheetComposeLabel } from '@/domain/refSheet'
import { CANVAS_MP_PRESETS, CANVAS_RATIOS } from '@/domain/pipelineParams'
import { useBeatStore } from '@/stores/beats'
import { useProjectStore } from '@/stores/project'
import { useImageStore } from '@/stores/images'
import { useRegistryStore } from '@/stores/registry'
import { useSeriesStore } from '@/stores/series'
import ImageGenModal from './ImageGenModal.vue'
import type { HubBind } from '@/domain/hubJob'
import SubjectSheetPanel from './SubjectSheetPanel.vue'
import AssetPreview from './AssetPreview.vue'
import { useSubjectSheetBatch, type SheetBatchKind } from '@/composables/useSubjectSheetBatch'

/**
 * 白模预览带 three.js（和预演页共用一个 chunk）。主体管理本身是工作台首屏
 * 就挂着的组件，静态引入会把 3D 引擎压到首屏 —— 第一次展开某个主体才拉。
 */
const SubjectWhiteModel = defineAsyncComponent(() => import('./SubjectWhiteModel.vue'))

const props = withDefaults(
  defineProps<{
    scope: 'project' | 'episode'
    /** 当前作用域的项目 id：项目层 = series.id，集层 = episode.id */
    projectId: ID
    /** 集层必传：所属项目 id，用于「取 / 推送」 */
    seriesId?: ID
    /**
     * 这一页当前是不是可见的。
     *
     * 工作台用 v-show 挂它（切换 tab 只是隐藏，组件不销毁），而详情是 n-drawer：
     * 抽屉会 teleport 到 body，父容器隐藏管不到它 —— 不主动关，切到别的 tab
     * 会留一个浮在半空的抽屉。
     */
    active?: boolean
  }>(),
  { seriesId: '', active: true }
)

const registry = useRegistryStore()
const series = useSeriesStore()
/** 读故事原文（「按原文找主体」与原文提及统计），不在这里改项目 */
const project = useProjectStore()
const beats = useBeatStore()
const images = useImageStore()
const provider = useProviderStore()
const pipeline = usePipelineStore()
const message = useMessage()
/** 「要求」模块与拆解页共用同一份状态；「模型认」时跟着原文一起交给模型 */
const { text: storyRequirement, saveRequirement } = useStoryRequirement()

const isEpisode = computed(() => props.scope === 'episode')

/* ------------------------------- 列表 ------------------------------- */

const q = ref('')
const filter = ref<'all' | EntityType>('all')
const selectedId = ref<ID | null>(null)

/**
 * 三类主体的固定顺序：角色 → 场景 → 道具。
 * 排序和分组都走这一份，别在页面里另立一套。
 */
function typeRank(t: EntityType): number {
  const i = ENTITY_TYPES.indexOf(t)
  return i < 0 ? 90 : i
}

const sorted = computed(() =>
  [...registry.entities].sort(
    (a, b) => typeRank(a.type) - typeRank(b.type) || a.name.localeCompare(b.name, 'zh')
  )
)

const filtered = computed(() => {
  const kw = q.value.trim().toLowerCase()
  return sorted.value.filter((e) => {
    if (filter.value !== 'all' && e.type !== filter.value) return false
    if (!kw) return true
    return (
      e.name.toLowerCase().includes(kw) ||
      (e.textDesc ?? '').toLowerCase().includes(kw) ||
      (e.voiceDesc ?? '').toLowerCase().includes(kw)
    )
  })
})

const typeFilters = computed(() => {
  const count = (t: EntityType) => registry.entities.filter((e) => e.type === t).length
  // 三类固定都在，0 也显示：分类本身就是信息（"这个项目还没有道具"）
  return [
    { key: 'all' as const, label: '全部', n: registry.entities.length },
    ...ENTITY_TYPES.map((t) => ({
      key: t,
      label: ENTITY_TYPE_LABEL[t],
      n: count(t)
    }))
  ]
})

/** 按类型分组；筛选到某一类时只留那一组，方便一眼看出哪类还是空的 */
const groups = computed(() => {
  const list = ENTITY_TYPES.filter((t) => filter.value === 'all' || filter.value === t)
  return list.map((t) => ({
    type: t,
    label: ENTITY_TYPE_LABEL[t],
    items: filtered.value.filter((e) => e.type === t)
  }))
})

const cur = computed(() => registry.entities.find((e) => e.id === selectedId.value) ?? null)

/* ------------------------- 多选 · 两种批量出图 ------------------------- */

/**
 * 多选只服务于设定图组的两件事：一次性出基模头、一次性出三视图。
 *
 * 场景 / 道具只有单张参考图、旁白只有声音，它们没有「组」也没有「三视图」，
 * 所以卡片上不给勾选框 —— 勾了也只会是两个点了没反应的按钮。
 *
 * 批量计划与落库都放在 useSubjectSheetBatch：这里只管勾了谁、点了哪个动作。
 */
const sheetBatch = useSubjectSheetBatch()
const selectedIds = ref<ID[]>([])
const redoMaster = ref(false)
const redoViews = ref(false)
const batchBusy = ref<'' | SheetBatchKind>('')

/** 当前能被勾选的角色（跟着搜索 / 类型筛选走，所见即所选） */
const selectableCharacters = computed(() =>
  filtered.value.filter((e) => e.type === 'character' && !e.voiceOnly)
)
const selectedCharacters = computed(() =>
  selectedIds.value
    .map((id) => registry.entityById.get(id))
    .filter((e): e is Entity => !!e && e.type === 'character' && !e.voiceOnly)
)

function toggleSelect(id: ID) {
  selectedIds.value = selectedIds.value.includes(id)
    ? selectedIds.value.filter((x) => x !== id)
    : [...selectedIds.value, id]
}

function selectAllVisible() {
  const visible = selectableCharacters.value.map((e) => e.id)
  selectedIds.value = [...new Set([...selectedIds.value, ...visible])]
}

function clearSelection() {
  selectedIds.value = []
}

/** 主体被删掉时，勾选里别留下一个不存在的 id */
watch(
  () => registry.entities.map((e) => e.id).join(','),
  () => {
    const alive = new Set(registry.entities.map((e) => e.id))
    selectedIds.value = selectedIds.value.filter((id) => alive.has(id))
  }
)

async function runSheetBatch(kind: SheetBatchKind) {
  if (batchBusy.value) return
  const picked = selectedCharacters.value
  if (!picked.length) {
    message.warning('先勾选角色：只有角色有基模头 / 三视图')
    return
  }
  batchBusy.value = kind
  try {
    const out = await sheetBatch.run(kind, picked.map((e) => e.id), {
      projectId: props.projectId,
      redo: kind === 'master' ? redoMaster.value : redoViews.value
    })
    const what = kind === 'master' ? '基模头' : '三视图'
    if (out.queued) message.success(`已提交 ${out.queued} 张${what}到后台队列，出完自动入库`)
    if (out.landed) message.success(`已生成并入库 ${out.landed} 张${what}`)
    if (kind === 'view' && out.createdGroups) {
      message.info(`${out.createdGroups} 个角色还没有组：已用基模头新建组，再往那一组出三视图`)
    }
    if (out.skipped.length) {
      message.info(
        `跳过 ${out.skipped.length} 项：${out.skipped.slice(0, 3).join('；')}${out.skipped.length > 3 ? ' …' : ''}`,
        { duration: 8000 }
      )
    }
    if (out.failed.length) {
      message.error(`没成 ${out.failed.length} 项：${out.failed.slice(0, 2).join('；')}`, { duration: 8000 })
    }
    if (!out.queued && !out.landed && !out.failed.length) {
      message.info('这批都已经有图了：勾上「已有也重出 / 再加一张」可以再出一批')
    }
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e), { duration: 8000 })
  } finally {
    batchBusy.value = ''
  }
}

/** 记住每个项目上次选中的主体：改完刷新回来还停在同一个身上 */
const selKey = () => `subjectManager:sel:${props.projectId}`
watch(selectedId, (v) => {
  if (v) localStorage.setItem(selKey(), v)
})

// 选中的主体被删 / 换了作用域时，兜底选第一个
watch(
  () => [filtered.value.map((e) => e.id).join(','), props.projectId].join('|'),
  () => {
    if (cur.value) return
    selectedId.value = filtered.value[0]?.id ?? null
  }
)

// 切到不同主体时，把标题右边的拼接设置同步成该主体的（缺省跟默认）

/* ------------------------- 拼接参考图的版式（头部占比） --------- */

/**
 * 「主体登记」标题右边的拼接设置：控制把「组头 + 三视图」拼成一张参考图时，
 * 头部占多少、成品用多大分辨率。落地进 `entity.refSheet.compose`，换集后界面靠它算。
 *   · megapixels / ratio —— 和一采画布同一套口径（1.0 = 1024²），定成品宽高；
 *   · headProportion     —— 头部占「分割轴」的比例（0~1）。横向切 X / 竖向切 Y，
 *     由成品宽高比自动决定方向（见 refSheet.ts 的 sheetComposeLayout）。
 */

/**
 * ★ 两层出图尺寸模型：
 *   · 范围级（集内 = episode.settings.compose，项目层 = series.settings.compose）—— 默认值；
 *   · 逐实体覆盖（entity.compose）—— 某个角色单独定一套、盖过默认。
 *
 * 「跟随项目默认」开关打开时走默认（registry.compose）；关闭后该角色的独立控件生效，
 * 写回 entity.compose。两者都通过 registry.resolveCompose(cur) 解析。
 */

/** 当前主体是否「有组头 + 三视图」能拼：没有就不给版式设置（场景/道具没有拼接） */
const canCompose = computed(() => cur.value?.type === 'character' && !cur.value.voiceOnly)

/** 当前角色是否已设了独立版式（关闭「跟随项目默认」后才有值） */
const hasOwnCompose = computed(() => !!cur.value && !!cur.value.compose)

/** 「跟随项目默认」开关：开 = 走范围默认，关 = 用 entity.compose 单独一套 */
const followDefault = ref(true)

/** 切到不同主体时，把状态同步成该主体的（缺省跟默认） */
function syncComposeState() {
  followDefault.value = !hasOwnCompose.value
  const cfg = registry.resolveCompose(cur.value)
  composeMegapixels.value = cfg.megapixels
  composeRatio.value = cfg.ratio
  composeHeadPct.value = Math.round(cfg.headProportion * 100)
}

watch(() => cur.value?.id, () => { syncComposeState() })

const composeMegapixels = ref<number>(DEFAULT_SHEET_COMPOSE_CONFIG.megapixels)
const composeRatio = ref<number>(DEFAULT_SHEET_COMPOSE_CONFIG.ratio)
/** 头部占比滑杆：0~1，界面给 0~100% */
const composeHeadPct = ref<number>(Math.round(DEFAULT_SHEET_COMPOSE_CONFIG.headProportion * 100))
/** 「跟随项目默认」开关改完 → 同步到范围默认，并清掉实体覆盖 */
async function onFollowDefaultChange(v: boolean) {
  if (!cur.value || !canCompose.value) return
  followDefault.value = v
  const cfg = {
    megapixels: composeMegapixels.value,
    ratio: composeRatio.value,
    headProportion: composeHeadPct.value / 100
  }
  if (v) {
    // 清除逐实体覆盖 → 回退范围默认；并把当前值写进范围默认（否则切走再回来会变回老默认）
    await registry.setEntityComposeToRangeDefault(cur.value.id, cfg)
  } else {
    // 关闭跟随 → 启用独立版式，落进 entity.compose
    await registry.setEntityComposeConfig(cur.value.id, cfg)
  }
}

/** 改完一项就落库并重拼（有素材才拼）：版式变了，参考图得跟着重出 */
let composing = false
async function flushCompose() {
  if (!cur.value || composing) return
  const cfg = {
    megapixels: composeMegapixels.value,
    ratio: composeRatio.value,
    headProportion: composeHeadPct.value / 100
  }
  composing = true
  try {
    // 「跟随项目默认」关着 → 写逐实体覆盖（entity.compose）；开著 → 写范围默认。
    if (followDefault.value) {
      await registry.setSheetComposeConfig(cfg)
    } else {
      await registry.setEntityComposeConfig(cur.value.id, cfg)
    }
    // 版式变了就按当前那组/那张用新 layout 重拼；没有活跃拼接时只落配置不报错
    const pid = props.projectId
    if (pid) await registry.reComposeWithConfig(pid, cur.value.id)
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e))
  } finally {
    composing = false
  }
}

/** megapixels / ratio 下拉改完 → 落库。比例/分辨率变了，头部保持当前占比不变 */
function onMegapixelsChange(v: number) {
  void flushCompose()
}
function onRatioChange(v: number) {
  void flushCompose()
}
/** 头部占比滑杆改完 → 落库 */
function onHeadPctChange(v: number) {
  composeHeadPct.value = v
  void flushCompose()
}

const composeLabel = computed(() => sheetComposeLabel({
  megapixels: composeMegapixels.value,
  ratio: composeRatio.value,
  headProportion: composeHeadPct.value / 100
}))

/* ------------------- 项目层：拼接版式「默认值」编辑器 ------------------- */
/** 默认值三件套——读写范围级单一来源（registry.compose）；scope=project 时作为整个项目的基线 */
const defaultMegapixels = ref<number>(DEFAULT_SHEET_COMPOSE_CONFIG.megapixels)
const defaultRatio = ref<number>(DEFAULT_SHEET_COMPOSE_CONFIG.ratio)
const defaultHeadPct = ref<number>(Math.round(DEFAULT_SHEET_COMPOSE_CONFIG.headProportion * 100))

/** 把默认值编辑器同步成范围默认（registry.compose）—— scope=project 进来时调一次 */
function syncDefaultCompose() {
  const cfg = registry.compose
  defaultMegapixels.value = cfg.megapixels
  defaultRatio.value = cfg.ratio
  defaultHeadPct.value = Math.round(cfg.headProportion * 100)
}

/** 「默认值」改完一项 → 写进范围默认（setSheetComposeConfig），并刷新缓存 */
async function flushDefaultCompose() {
  const cfg = {
    megapixels: defaultMegapixels.value,
    ratio: defaultRatio.value,
    headProportion: defaultHeadPct.value / 100
  }
  await registry.setSheetComposeConfig(cfg)
}

/** scope=project 进来时同步一次默认值编辑器 */
watch(() => [props.scope, () => registry.compose], () => { if (!isEpisode.value) syncDefaultCompose() })

/** 比例下拉：和第一采画布同一套选项 */
const ratioOptions = computed(() => CANVAS_RATIOS.map((r) => ({ label: r.label, value: r.value })))
/** 像素密度下拉（一档一档选，避免滑杆太细） */
const mpOptions = computed(() => CANVAS_MP_PRESETS.map((m) => ({ label: `${m} MP`, value: m })))

/* ------------------------------- 图片 ------------------------------- */

const imgInput = ref<HTMLInputElement | null>(null)
/** 覆盖同名 PictureN 后浏览器会拿缓存，这里用版本号破掉 */
const cacheBust = ref(0)
/** 正在生成参考图的主体 */
const genTarget = ref<Entity | null>(null)

function assetOf(e: Entity | null): Asset | null {
  if (!e || !e.pictureN) return null
  return registry.assets.find((a) => a.pictureN === e.pictureN) ?? null
}

function imageUrlOf(e: Entity | null): string | null {
  // 旁白没有画面形象：历史遗留的设定图不要挂在卡上装成"这是它的脸"
  if (!e || e.voiceOnly) return null
  const a = assetOf(e)
  const base = a ? registry.assetUrl(a) : null
  if (!base) return null
  // registry.assetUrl 已自带版本号；本地 cacheBust 叠上去时用 & 分隔
  return `${base}${base.includes('?') ? '&' : '?'}v=${cacheBust.value}`
}

const curAsset = computed(() => assetOf(cur.value))
const curImageUrl = computed(() => imageUrlOf(cur.value))

/**
 * 抽屉宽度按类型给，不是一律 1040。
 *
 * 角色要横着摆「基模头 + 三视图 + 拼接成品」，宽是必要的；场景 / 道具只有
 * 一张参考图和两段文字，摊在 1040 里，那块 1:1 的图片就成了 1000px 见方 ——
 * 看一个场景要滚一整屏，字反而被挤到屏幕外面。
 */
const detailWidth = computed(() => (cur.value?.type === 'character' ? 1040 : 620))

/** 参考图缩略后看不清细节，点开看大图 */
const previewOpen = ref(false)

/** 缩略块点下去：有图看大图，没图直接选文件 —— 这块永远就是「下一步该做的事」 */
function onThumbClick() {
  if (curImageUrl.value) previewOpen.value = true
  else pickImage()
}

function pickImage() {
  if (!cur.value) return
  imgInput.value?.click()
}

async function attachImageTo(e: Entity, file: Blob, originalName: string) {
  // 挂图逻辑（已有图就覆盖同一个 Picture N，没有就新建并回写编号）收在 registry 里，
  // 段内素材面板的「就地补图」也走同一个入口，避免两处各写一遍慢慢漂移
  await registry.attachEntityImage(props.projectId, e.id, file, originalName)
  cacheBust.value += 1
}

async function onPickImage(ev: Event) {
  const input = ev.target as HTMLInputElement
  const f = input.files?.[0]
  input.value = ''
  if (!f || !cur.value) return
  const e = cur.value
  await attachImageTo(e, f, f.name)
  message.success(`「${e.name}」的参考图已更新`)
}

/** 主体参考图的落点：交给后台队列，跑完直接覆盖这个主体的 Picture N */
const genTaskBind = computed<HubBind | null>(() =>
  genTarget.value ? { one: { to: 'entityImage', entityId: genTarget.value.id } } : null
)

/**
 * 「上一次那一跑」的样子：重出参考图时，提示词 / 参考图 / 结果都按现在这张
 * 图的来处铺回来（素材上记着 genPrompt 与 refAssetIds）。
 */
const genPrev = computed(() => {
  const a = curAsset.value
  if (!a) return null
  return { prompt: a.genPrompt, refIds: a.refAssetIds, resultUrl: curImageUrl.value }
})

async function onGenerated(blob: Blob, _prompt?: string, _refs?: ID[], queued = false) {
  const e = genTarget.value
  genTarget.value = null
  if (!e) return
  // 队列已接管就别再本地写一遍（attachEntityImage 会覆盖同一张，等于双写）
  if (!queued) await attachImageTo(e, blob, 'generated.png')
  message.success(`「${e.name}」的参考图已更新`)
}

async function clearImage() {
  const e = cur.value
  const a = curAsset.value
  if (!e || !a) return
  await registry.removeEntityImage(e.id, a.id)
  cacheBust.value += 1
  message.success('参考图已移除')
}

/* --------------------------- 单点 AI：写一段描述 --------------------------- */

/**
 * 长相 / 服装 / 音色三颗 ✨，各写各的字段。
 *
 * 为什么不合成一颗「AI 补全主体」：
 *   这三段进的是不同下游（长相 → 基模头与组头；服装 → 三视图；音色 → 音色设计），
 *   混在一次生成里，模型为了"写完整"必然把衣服写进长相 —— 那正是这套拆分
 *   要修的病。所以一次只给一个字段、一句要求。
 */
const aiDescBusy = ref<'' | EntityWriteField>('')

const AI_DESC_PRESETS: Record<EntityWriteField, string[]> = {
  textDesc: ['描述得更具体一点', '加一个标志性细节', '别写年纪，写骨相'],
  costumeDesc: ['这套造型写全套', '换一套更旧的', '别写和剧情相关的状态'],
  voiceDesc: ['声音再低一点', '加一点沙哑', '语速慢，尾音压着']
}

/** 原文里提到这个名字的一小段：有原文就以原文为准，没有就让模型合理设定 */
function storyExcerptOf(name: string): string | undefined {
  const story = (isEpisode.value ? storyDraft.value : project.current?.story) ?? ''
  const at = story.indexOf(name)
  if (at < 0) return undefined
  return story.slice(Math.max(0, at - 90), at + name.length + 140).trim()
}

async function aiEntityDesc(field: EntityWriteField, brief: string) {
  const e = cur.value
  if (!e) return
  if (!provider.ready) {
    message.warning('请先在「模型设置」里配置文本模型')
    return
  }
  aiDescBusy.value = field
  try {
    const text = await pipeline.writeEntityDesc({
      field,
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
    await registry.updateEntity(e.id, field === 'textDesc' ? { textDesc: text } : { costumeDesc: text })
    const label = field === 'textDesc' ? '长相' : '服装与身形'
    message.success(`${label}已写入`)
  } catch (err) {
    message.error((err as Error).message || '生成失败', { duration: 8000 })
  } finally {
    aiDescBusy.value = ''
  }
}

/**
 * 集层的编号（<Subject N> / (Sx)）是按"会说话 → 不说话 → 场景"排的，
 * 一改类型或会说话开关，编号就该重排。不重排的话，新开的说话角色没有 (Sx)，
 * 降成道具的还留着 (S2)，包里就自相矛盾了。项目层没有片段，编号到取用时才算，
 * 所以只在集层重算。
 */
async function renumberIfEpisode() {
  if (!isEpisode.value || !beats.beats.length) return
  await registry.renumber(beats.beats)
}

function setKind(v: boolean) {
  if (!cur.value) return
  void registry
    .updateEntity(cur.value.id, {
      kind: (v ? 'speaking' : 'non_speaking') as EntityKind,
      // 不发声就不该留着配音用的音色包：留着会让"这段能不能配音"的判定两头不是人
      ...(v ? {} : { voicePack: null, voiceOnly: undefined })
    })
    .then(renumberIfEpisode)
}

/**
 * 「只有声音」：旁白 / 画外音。
 *
 * 打开后它不占 <Subject N>、不进 subject_definitions，也不会成为任何镜头的画面主体；
 * 只作为台词说话人，让音频关键帧拿到固定音色。编号要重排，所以走 renumberIfEpisode。
 */
function setVoiceOnly(v: boolean) {
  if (!cur.value) return
  void registry
    .updateEntity(cur.value.id, {
      voiceOnly: v ? true : undefined,
      ...(v ? { kind: 'speaking' as EntityKind } : {})
    })
    .then(renumberIfEpisode)
}

/**
 * 改类型时顺手把"会说话"关掉：场景和道具不发声，留着 speaking 会白占一个 (Sx)，
 * 在音色表里也显得莫名其妙。角色 → 非角色是真降级，所以只在这一侧收口。
 */
function setType(v: EntityType) {
  const e = cur.value
  if (!e || e.type === v) return
  const patch: Partial<Entity> = { type: v }
  if (!ENTITY_TYPE_HINT[v].canSpeak) {
    // 场景 / 道具没有「只有声音」这回事
    patch.voiceOnly = undefined
    if (e.kind === 'speaking') {
      patch.kind = 'non_speaking'
      // 先摘掉 (Sx)，别等重排：重排失败时也不该留下"道具带音色编号"
      patch.sx = null
      patch.voicePack = null
    }
  }
  void registry.updateEntity(e.id, patch).then(renumberIfEpisode)
}

function setName(v: string) {
  if (!cur.value) return
  void registry.updateEntity(cur.value.id, { name: v })
}

const typeOptions = ENTITY_TYPES.map((t) => ({
  label: ENTITY_TYPE_LABEL[t],
  value: t
}))

/** 当前主体这一类的填写口径（描述该写什么、能不能说话） */
const typeHint = computed(() => ENTITY_TYPE_HINT[cur.value?.type ?? 'character'])

/* ------------------------- 白模预演绑定（角色 / 场景 / 道具） ------------------------- */
/** 没绑过的老数据一律读成空对象，界面按默认值显示 */
const previsLook = computed(() => cur.value?.previs ?? {})

function patchPrevis(patch: Partial<EntityPrevisLook>) {
  const e = cur.value
  if (!e) return
  void registry.updateEntity(e.id, { previs: { ...(e.previs ?? {}), ...patch } })
}

const bodyOptions = PREVIS_BODY_PRESETS.map((preset) => ({
  label: `${preset.label} · ${preset.heightM}m`,
  value: preset.id
}))
const bodyDefaultH = computed(() => bodyPresetOf(previsLook.value.body).heightM)

/** 换体型就把身高微调清掉：否则"儿童 + 1.95m"这种组合会一直留着 */
function onBodyChange(v: PrevisBodyPreset) {
  patchPrevis({ body: v, heightM: null })
}
function onHeightChange(v: number | null) {
  patchPrevis({ heightM: v ?? null })
}
function onGirthChange(v: number | null) {
  patchPrevis({ girth: v ?? null })
}

function onPropSizeChange(axis: 'w' | 'h' | 'd', v: number | null) {
  const size = { ...(previsLook.value.size ?? {}) }
  if (v == null) delete size[axis]
  else size[axis] = v
  patchPrevis({ size: Object.keys(size).length ? size : null })
}

const envOptions = [
  { label: '自动推断', value: 'auto' },
  ...(['indoor', 'outdoor', 'neutral'] as const).map((kind) => ({
    label: PREVIS_ENV_LABEL[kind],
    value: kind
  }))
]
function onEnvKindChange(v: 'auto' | 'indoor' | 'outdoor' | 'neutral') {
  patchPrevis({ envKind: v })
}

/** 选了明确的环境类型才显示尺寸占位；自动推断时让用户自己填，别假装猜得准 */
const roomDefaults = computed(() => {
  const kind = previsLook.value.envKind
  return kind && kind !== 'auto' ? defaultRoomOf(kind) : null
})
function roomPlaceholder(key: 'width' | 'depth' | 'wallH'): string {
  return roomDefaults.value ? String(roomDefaults.value[key]) : '自动'
}
function onRoomChange(key: 'width' | 'depth' | 'wallH', v: number | null) {
  const room = { ...(previsLook.value.room ?? {}) }
  if (v == null) delete room[key]
  else room[key] = v
  patchPrevis({ room: Object.keys(room).length ? room : null })
}

/**
 * 按描述生成白模参数 / 场景模型。
 *
 * 读长相 / 服装 / 备注：角色推断体型、身高、体宽，道具推断尺寸，场景直接让
 * 模型搭一套简易体块（地面 / 墙 / 陈设），预览和预演台共用这一份。
 * 只写 previs 字段，不碰出图用的任何描述 —— 失败就保留原值，不拿默认值覆盖
 * 用户手填的数。
 */
const aiLookBusy = ref(false)

async function aiGenerateLook() {
  const e = cur.value
  if (!e || aiLookBusy.value) return
  if (!hasLookDescription(e)) {
    message.warning('先写下长相 / 服装或备注，AI 才有描述可依据')
    return
  }
  if (!provider.ready) {
    message.warning('请先在「模型设置」里配置文本模型')
    return
  }
  aiLookBusy.value = true
  try {
    const look = await generatePrevisLook(
      { name: e.name, type: e.type, textDesc: e.textDesc, costumeDesc: e.costumeDesc, note: e.note },
      (messages, options) => provider.callJson(messages, options),
      provider.current?.model ?? ''
    )
    await registry.updateEntity(e.id, { previs: { ...(e.previs ?? {}), ...look } })
    const partCount = look.model?.parts.length ?? 0
    message.success(partCount ? `已按描述搭好白模：${partCount} 块体块` : '已按描述生成白模参数')
  } catch (err) {
    message.error(`AI 生成白模失败：${(err as Error).message || '生成失败'}`, { duration: 8000 })
  } finally {
    aiLookBusy.value = false
  }
}

/** 只清模型体块，环境 / 空间绑定保留 —— 重新生成或回到默认模板都还能用 */
function clearSceneModel() {
  patchPrevis({ model: null })
}

/* ------------------------------ 新增 / 删除 ------------------------------ */

const nameInput = ref<InstanceType<typeof NInput> | null>(null)

/**
 * 删除一个主体。卡片和抽屉详情共用这一份 —— 两个入口，一套后果。
 *
 * 只摘主体本身和它的参考图 / 设定图组：引用它的片段**不动**，
 * 让它们以「未绑定」显形（domain/beats.ts 的既定口径），比悄悄改别人的绑定安全。
 */
async function removeSubject(e: Entity) {
  if (!e) return
  const a = assetOf(e)
  // 先记下引用数：删完片段还在，但这里要给一条"哪些页面会提醒你"的回执
  const refs = refsOf(e.id)
  try {
    await registry.removeEntity(e.id)
    if (a) await registry.removeAsset(a.id)
  } catch (err) {
    message.error(`删除「${e.name}」失败：${(err as Error).message}`)
    return
  }
  if (cur.value?.id === e.id) {
    selectedId.value = null
    detailOpen.value = false
  }
  message.success(
    `已删除「${e.name}」${refs ? `：本集 ${refs} 段现在未绑定，②③④⑤ 会标出位置` : ''}`
  )
}

function removeCur() {
  const e = cur.value
  if (e) void removeSubject(e)
}

/* --------------------------- 项目 ↔ 集的流转 --------------------------- */

/** 集层：项目里的主体（取用来源） */
const remoteEntities = ref<Entity[]>([])
/** 项目层：谁取用过 / 谁推送来的 */
const usedBy = ref<Record<ID, ID[]>>({})
const origin = ref<Record<ID, ID>>({})

const episodeName = (id: ID) => series.episodes.find((e) => e.id === id)?.name ?? '某一集'

async function loadRemote() {
  if (!isEpisode.value || !props.seriesId) {
    remoteEntities.value = []
    return
  }
  remoteEntities.value = await registry.listEntitiesOf(props.seriesId)
}

async function loadUsage() {
  if (isEpisode.value || !props.projectId) return
  const res = await series.usageOf(props.projectId)
  usedBy.value = res.usedBy
  origin.value = res.origin
}

async function reload() {
  await registry.load(props.projectId)
  if (!isEpisode.value) syncDefaultCompose()
  await Promise.all([loadRemote(), loadUsage()])
  const saved = localStorage.getItem(selKey())
  if (saved && registry.entities.some((e) => e.id === saved)) {
    selectedId.value = saved
  } else if (!registry.entities.some((e) => e.id === selectedId.value)) {
    selectedId.value = registry.entities[0]?.id ?? null
  }
}

onMounted(reload)
watch(() => props.projectId, reload)

/* ------------------------------ 登记 ------------------------------ */

/**
 * 这一页就是登记台：所有主体（已登记 + 待登记）直接铺成卡片，不再有穿梭框弹窗。
 *
 * 待登记那批按原文算：母版里有、本集还没取用的，拆解时对不上号的名字，
 * 模型按原文找出来的候选 —— 每个都带「原文提到几次」，提到过的排前面。
 * 一次点击 = 登记一个主体，没有「选中 → 移到右栏 → 确认」这套中间动作。
 */
const detailOpen = ref(false)
/** 新主体先建到项目层：母版是跨集复用的唯一真相源，默认建母版 */
const toProject = ref(true)
const extracting = ref(false)
/** 按原文找出来的候选：只活在这次会话里，点了「登记」才落库 */
const modelPresets = ref<SubjectPreset[]>([])
const registeringName = ref('')
const registeringAll = ref(false)
/** 正在批量的是哪一段（取用 / 新建），用来只让那一段的按钮转圈 */
const bulkKey = ref<'' | 'matched' | 'create'>('')
/** 卡片区：全部 / 只看待登记 —— 两条视图共用同一份筛选与统计 */
const viewMode = ref<'all' | 'pending'>('all')
/**
 * 候选卡上临时改的类型。
 *
 * 不能直接改 candidate.type：pending 是 computed，任何上游变化都会重算出新对象，
 * 人挑好的类型会在下一次重算里被悄悄还原 —— 那种「刚才明明选了场景」的错最难查。
 */
const typeOverride = ref<Record<string, EntityType>>({})
const cardsEl = ref<HTMLElement | null>(null)
const { presets: handedPresets, seq: registerSeq } = useEntityRegister()

/**
 * 这一集的原文：多条图文单元（useStoryBlocks 的模块级单例）。
 *
 * 左栏和「② 拆解」挂的是同一份状态 —— 主体拆分必须先有原文，
 * 让人为了粘一段稿子来回切页没道理。这里只取按段序拼好的纯文本合稿，
 * 下面所有认主体 / 拆主体的逻辑一行都不用改。
 * 名字沿用 storyDraft，是为了不把模板里十几处判断全翻一遍。
 */
const {
  text: storyText,
  dirty: storyDirty,
  saveBlocks
} = useStoryBlocks()
const storyDraft = computed(() => storyText.value)
const story = computed(() => storyDraft.value)

async function saveStory() {
  await saveBlocks()
  message.success('原文已保存')
}

const pending = computed<PendingSubject[]>(() => {
  if (!isEpisode.value) return []
  return pendingSubjects({
    locals: registry.entities,
    // 只算本项目的母版：series.subjectsOf 已经按 seriesId 取过，这里再挡一道
    masters: remoteEntities.value.filter((m) => m.projectId === props.seriesId),
    story: story.value,
    presets: modelPresets.value
  })
})

const mentionedPending = computed(() => pending.value.filter((p) => p.mentions > 0).length)

const visiblePending = computed(() => {
  const kw = q.value.trim().toLowerCase()
  return pending.value.filter((p) => {
    if (filter.value !== 'all' && p.type !== filter.value) return false
    return !kw || p.name.toLowerCase().includes(kw)
  })
})

/**
 * 待登记按「项目里有没有」劈成两段 —— 这是两件不同的事，不能混在一个列表里：
 *   有母版 → 匹配到了，动作是「取用」（描述/参考图直接带过来）
 *   没母版 → 项目里没有，动作是「新建」（写进母版，下一集才能取）
 * 混着排的时候人得逐张读来源标签才知道点下去会发生什么，等于把判断推给了用户。
 */
const pendMatched = computed(() => visiblePending.value.filter((p) => !!p.masterId))
const pendCreate = computed(() => visiblePending.value.filter((p) => !p.masterId))

/**
 * 左栏的批量动作作用于**全部**待登记，不受搜索 / 类型筛选影响。
 * 右栏段头的批量仍按可见集走 —— 那里人正开着筛选，只处理眼前这几张才符合直觉。
 */
const pendMatchedAll = computed(() => pending.value.filter((p) => !!p.masterId))
const pendCreateAll = computed(() => pending.value.filter((p) => !p.masterId))

/** 项目母版数量：左栏要在拆分前就说清「能撞的是哪一份名单」 */
const masterCount = computed(
  () => remoteEntities.value.filter((m) => m.projectId === props.seriesId).length
)

interface PendSection {
  key: 'matched' | 'create'
  title: string
  hint: string
  btn: string
  items: PendingSubject[]
}

const pendSections = computed<PendSection[]>(() => [
  {
    key: 'matched',
    title: '匹配到项目主体',
    hint: '母版里已有，取用就带着描述和参考图进本集；原文提到过的排前面',
    btn: '取用',
    items: pendMatched.value
  },
  {
    key: 'create',
    title: '项目里没有',
    hint: '原文里有、项目里还没建过 —— 新建会写进项目母版，下一集能直接取',
    btn: '新建',
    items: pendCreate.value
  }
])

/**
 * 名字在原文里第一次出现的位置，前后各留 22 字。
 *
 * 判断「这名字真是个人/场景吗」靠的就是这一句上下文 —— 只给名字和次数，
 * 遇到「老周」这种既能是人也可能是店名的，人没法决定要不要建。
 */
function contextOf(name: string): string {
  const s = story.value
  const n = (name ?? '').trim()
  if (!s || !n) return ''
  const at = s.indexOf(n)
  if (at < 0) return ''
  const from = Math.max(0, at - 22)
  const to = Math.min(s.length, at + n.length + 22)
  return `${from > 0 ? '…' : ''}${s.slice(from, to).replace(/\s+/g, ' ')}${to < s.length ? '…' : ''}`
}

/** 已登记的主体在原文里出现几次：一眼看出谁是这一集真正在场的人 */
function mentionOf(name: string): number {
  return countMentions(story.value, name)
}

/** 本集多少片段引用了它 —— 被引用的主体不能随手删 */
function refsOf(id: ID): number {
  return beats.ordered.filter(
    (b) =>
      b.sceneId === id ||
      b.speakerId === id ||
      b.focusEntityId === id ||
      (b.entities ?? []).includes(id)
  ).length
}

function openDetail(e: Entity) {
  selectedId.value = e.id
  detailOpen.value = true
}

watch(
  () => props.active,
  (v) => {
    if (!v) detailOpen.value = false
  }
)
// KeepAlive 失活时 props 不再更新：详情弹窗 teleport 到 body，不收会浮在别的页上
onDeactivated(() => {
  detailOpen.value = false
})

/** 候选卡左上角那句来源：母版能取 / 模型按原文找的 / 只有名字 */
function pendingSrcText(p: PendingSubject): string {
  if (p.source === 'master') return '项目母版'
  if (p.source === 'model') return '按原文找到'
  return '仅原文提到'
}

/**
 * 落库一条登记。三条路按「有没有母版」分：
 *   · 母版里有 → 取用（带描述带图）
 *   · 母版里没有 + 勾了先建项目层 → 先建母版再取用（下一集能直接取）
 *   · 没挂项目 / 取消勾选 → 只建在本集
 */
async function applyRegister(items: PendingSubject[]): Promise<string> {
  let injected = 0
  let synced = 0
  let createdInProject = 0
  let createdLocal = 0
  const done = new Set<string>()

  for (const p of items) {
    const type = typeOverride.value[p.name] ?? p.type
    const brief = {
      name: p.name,
      type,
      kind: type === 'character' ? p.kind : 'non_speaking',
      voiceDesc: p.voiceDesc ?? null,
      textDesc: p.textDesc ?? null,
      costumeDesc: p.costumeDesc ?? null,
      note: p.note ?? null
    }
    if (!props.seriesId || !toProject.value) {
      await registry.addEntitiesBulk(props.projectId, [{ ...brief, note: p.note ?? undefined }])
      createdLocal += 1
    } else if (p.masterId) {
      const r = await series.injectToEpisode(props.seriesId, p.masterId, props.projectId)
      if (r.reused) synced += 1
      else injected += 1
    } else {
      // 母版里没有：先建母版再取用，这一集的登记顺带把母版补齐
      const r = await series.publishToEpisode(props.seriesId, props.projectId, [brief])
      createdInProject += r.createdInProject
      // 母版里其实已有同名（只是本地没取用）时 createdInProject 为 0，那就是纯取用
      if (!r.createdInProject) injected += r.injected
      else synced += r.synced
    }
    done.add(p.name)
  }

  modelPresets.value = modelPresets.value.filter((m) => !done.has((m.name ?? '').trim()))
  for (const name of done) delete typeOverride.value[name]
  await reload()

  const parts: string[] = []
  if (createdInProject) parts.push(`项目里新建 ${createdInProject} 个并取到本集`)
  if (injected) parts.push(`取用 ${injected} 个`)
  if (synced) parts.push(`同步 ${synced} 个已有副本`)
  if (createdLocal) parts.push(`本集新建 ${createdLocal} 个`)
  return parts.join(' · ') || '没有改动'
}

async function registerOne(p: PendingSubject) {
  if (registeringName.value || registeringAll.value) return
  registeringName.value = p.name
  try {
    const done = await applyRegister([p])
    // 最后一个登记完就切回「全部」：否则刚取用的主体被"待登记"视图挡在外面，
    // 看起来像点了个空按钮
    if (!pending.value.length) viewMode.value = 'all'
    message.success(done)
  } catch (e) {
    message.error((e as Error).message)
  } finally {
    registeringName.value = ''
  }
}

/** 分段批量：取用 / 新建各走各的，不把两件事混进一个「全部登记」 */
async function bulkRegister(key: 'matched' | 'create', list?: PendingSubject[]) {
  if (registeringAll.value || registeringName.value) return
  const items = list ?? (key === 'matched' ? pendMatched.value : pendCreate.value)
  if (!items.length) return
  registeringAll.value = true
  bulkKey.value = key
  try {
    const done = await applyRegister(items)
    if (!pending.value.length) viewMode.value = 'all'
    message.success(done)
  } catch (e) {
    message.error((e as Error).message)
  } finally {
    registeringAll.value = false
    bulkKey.value = ''
  }
}

/**
 * 第 1 步：拆分主体。
 *
 * 顺序是「先按原文拆 → 再登记」，不是三颗并列的按钮：拆一次之后，
 * 结果要能停在左栏里（匹配到几个、几个要新建），人接着往下登记，
 * 而不是点完 toast 一飘就得自己在右边卡片里找刚才发生了什么。
 */
const lastSplit = ref<{ matched: number; create: number; quiet: number } | null>(null)

/** 左栏实时读数：原文里点名到的母版、项目里没有的名字、这一集还没出现的母版 */
const splitCounts = computed(() => {
  const m = pending.value.filter((p) => p.masterId && p.mentions > 0).length
  const c = pending.value.filter((p) => !p.masterId && p.mentions > 0).length
  const quiet = pending.value.filter((p) => p.mentions === 0).length
  return { matched: m, create: c, quiet }
})

function splitSubjects() {
  if (!isEpisode.value) return
  if (!storyDraft.value.trim()) {
    message.warning('先在左边粘上这一集的故事原文')
    return
  }
  const m = splitCounts.value.matched
  const c = splitCounts.value.create
  const quiet = splitCounts.value.quiet
  lastSplit.value = { matched: m, create: c, quiet }

  /*
   * 一个候选都没有时不要切到「待登记」视图 —— 那里是空的，已登记的主体
   * 会被一起藏起来，看起来像"点了一下把东西弄没了"。
   */
  if (!m && !c) {
    viewMode.value = 'all'
    message.info(
      quiet
        ? `原文里没提到项目里的主体；另有 ${quiet} 个项目母版这一集没出现`
        : '原文里没认出新名字，可以让模型再找一遍'
    )
    return
  }

  viewMode.value = 'pending'
  filter.value = 'all'
  q.value = ''
  void nextTick(() => cardsEl.value?.scrollTo({ top: 0, behavior: 'smooth' }))
  message.success(
    `原文里匹配到 ${m} 个项目主体${c ? ` · ${c} 个名字项目里没有，要新建` : ''}`
  )
}

/*
 * 左栏空间只够两三行：结论压成一句话，拆之前干脆不占位。
 * 完整解释在标题的 ? 里，这里只说「这次拆出了什么」。
 */
const splitNote = computed(() => {
  if (!storyDraft.value.trim()) return '先粘原文'
  if (!lastSplit.value) return ''
  const { matched, create, quiet } = splitCounts.value
  if (matched + create) return `拆出 ${matched + create} 个候选${quiet ? `，${quiet} 个母版没出现` : ''}`
  if (registry.entities.length) return '无新候选'
  return `原文没点到母版名${quiet ? `（${quiet} 个没出现）` : ''}`
})

const pendNote = computed(() => {
  if (pending.value.length) return ''
  if (lastSplit.value && registry.entities.length) return `该登记的都在了 · ${registry.entities.length} 个`
  return '第 1 步拆完才有候选'
})

/* ------------------------- 按文本新建主体 ------------------------- */

const newOpen = ref(false)
const newName = ref('')
const newType = ref<EntityType>('character')
const newBusy = ref(false)
const newNameEl = ref<InstanceType<typeof NInput> | null>(null)

/** 判重 / 找近似的名单：集层看项目母版，项目层看本页（本页就是母版） */
const masterPool = computed(() =>
  isEpisode.value
    ? remoteEntities.value.filter((m) => m.projectId === props.seriesId)
    : registry.entities
)

/** 项目里已有同名：新建直接变成取用，别再建一份 */
const newHit = computed(() => {
  const n = newName.value.trim()
  if (!n) return null
  return masterPool.value.find((m) => m.name === n) ?? null
})

const newMentions = computed(() => countMentions(story.value, newName.value.trim()))

/**
 * 名字对不上但像是同一个人的情况：「陈默」/「陈默声」、「林晚」/「林小晚」。
 * 剧本里同一人换个写法很常见，直接当新主体建会得到两个各写一半设定的半成品。
 */
const newAlias = computed(() => {
  const n = newName.value.trim()
  if (n.length < 2 || newHit.value) return null
  return (
    masterPool.value.find((m) => {
      const a = (m.name ?? '').trim()
      if (a.length < 2 || a === n) return false
      if (Math.abs(a.length - n.length) > 2) return false
      return a.includes(n) || n.includes(a)
    }) ?? null
  )
})

function useAlias() {
  if (newAlias.value) newName.value = newAlias.value.name
}

function openNew(type: EntityType = 'character') {
  newOpen.value = true
  newName.value = ''
  newType.value = type
  void nextTick(() => newNameEl.value?.focus())
}

async function createNamed() {
  const name = newName.value.trim()
  if (!name) {
    message.warning('先给它起个名字')
    return
  }
  if (registry.entities.some((e) => e.name === name)) {
    message.warning(isEpisode.value ? `本集已经有「${name}」了` : `已经有「${name}」了`)
    return
  }
  newBusy.value = true
  try {
    const hit = newHit.value
    const p: PendingSubject = hit
      ? {
          name,
          type: hit.type,
          kind: hit.kind,
          source: 'master',
          masterId: hit.id,
          mentions: newMentions.value,
          hasPicture: (hit.pictureN ?? 0) > 0,
          textDesc: hit.textDesc ?? null,
          voiceDesc: hit.voiceDesc ?? null,
          costumeDesc: hit.costumeDesc ?? null,
          note: hit.note ?? null
        }
      : {
          name,
          type: newType.value,
          kind: 'non_speaking',
          source: 'text',
          mentions: newMentions.value,
          hasPicture: false
        }
    message.success(await applyRegister([p]))
    newOpen.value = false
    newName.value = ''
    viewMode.value = 'all'
  } catch (e) {
    message.error((e as Error).message)
  } finally {
    newBusy.value = false
  }
}

/** 让模型按原文挑一遍：结果进「待登记」，人点一下才落库 */
async function extractFromStory() {
  if (!isEpisode.value) return
  if (!storyDraft.value.trim()) {
    message.warning('先在左边粘上这一集的故事原文')
    return
  }
  if (!provider.ready) {
    message.warning('请先在模型设置里填好 Base URL / Key / 模型名')
    return
  }
  // 要求输入框防抖落库，先固定这一刻的字再发请求
  await saveRequirement()
  extracting.value = true
  try {
    const list = await pipeline.runEntityExtract(
      story.value,
      registry.entities.map((e) => e.name),
      project.settings,
      {
        requirement: storyRequirement.value || undefined,
        projectSubjects: remoteEntities.value
          .filter((m) => m.projectId === props.seriesId)
          .map((m) => ({
            id: m.id,
            name: m.name,
            type: m.type,
            kind: m.kind,
            textDesc: m.textDesc,
            costumeDesc: m.costumeDesc,
            voiceDesc: m.voiceDesc,
            note: m.note
          }))
      }
    )
    const known = new Set([
      ...registry.entities.map((e) => e.name),
      ...pending.value.map((p) => p.name)
    ])
    let added = 0
    for (const p of list) {
      const name = (p.name ?? '').trim()
      if (!name || known.has(name)) continue
      known.add(name)
      modelPresets.value = [...modelPresets.value, { ...p, name }]
      added += 1
    }
    viewMode.value = 'pending'
    if (!added) message.info('模型没找到新的主体')
    else message.success(`按原文找到 ${added} 个候选，在「项目里没有」那一段，点「新建」落库`)
  } catch (e) {
    message.error((e as Error).message)
  } finally {
    extracting.value = false
  }
}

// 别处（拆解）发现「这些名字没登记」：接过来放进待登记，并切到那一栏
watch(registerSeq, () => {
  if (!isEpisode.value) return
  const incoming = handedPresets.value.filter((p) => (p.name ?? '').trim())
  if (incoming.length) {
    modelPresets.value = [...modelPresets.value, ...incoming]
    message.info(`${incoming.length} 个名字还没登记，已在「待登记」里等你确认`)
  }
  viewMode.value = 'pending'
  filter.value = 'all'
  q.value = ''
  void nextTick(() => cardsEl.value?.scrollTo({ top: 0, behavior: 'smooth' }))
})

async function pushToProject() {
  const e = cur.value
  if (!e) return
  if (!isEpisode.value) return
  if (!props.seriesId) {
    message.warning('这一集不属于任何项目，无法推送')
    return
  }
  try {
    const res = await series.promoteToSeries(props.projectId, e.id, props.seriesId)
    await loadRemote()
    message.success(
      res.reused
        ? `项目里已有「${res.entity.name}」，已同步最新描述`
        : `已把「${e.name}」推送至项目（项目里保留独立副本）`
    )
  } catch (err) {
    message.error((err as Error).message)
  }
}

/** 项目层：把大主体下发到某几集 */
const injectOpen = ref(false)
const injectIds = ref<ID[]>([])
const injectTarget = ref<Entity | null>(null)

function openInject() {
  injectTarget.value = cur.value
  // 已经取过的集先勾上：再确认一次就是"同步最新描述"
  const id = cur.value?.id
  injectIds.value = id ? [...(usedBy.value[id] ?? [])] : []
  injectOpen.value = true
}

function toggleInject(id: ID, v: boolean) {
  injectIds.value = v ? [...injectIds.value, id] : injectIds.value.filter((x) => x !== id)
}

async function confirmInject() {
  const e = injectTarget.value
  if (!e) return
  if (!injectIds.value.length) {
    message.warning('先勾选要下发的集')
    return
  }
  let created = 0
  let synced = 0
  for (const eid of injectIds.value) {
    const res = await series.injectToEpisode(props.projectId, e.id, eid)
    if (res.reused) synced += 1
    else created += 1
  }
  injectOpen.value = false
  await loadUsage()
  const parts = []
  if (created) parts.push(`下发到 ${created} 集`)
  if (synced) parts.push(`同步 ${synced} 个已有副本`)
  message.success(parts.join('，') || '已下发')
}

/* ------------------------------ 展示辅助 ------------------------------ */

function sourceLabel(e: Entity): string | null {
  if (!e.sourceId) return null
  if (isEpisode.value) return '取自项目'
  const ep = origin.value[e.id]
  return ep ? `由 ${episodeName(ep)} 推送` : '来自其它集'
}

const usageOfCur = computed(() => {
  const id = cur.value?.id
  return id ? usedBy.value[id] ?? [] : []
})
</script>

<template>
  <div class="sm-wrap">
    <!--
      左栏：和「② 拆解」同一个形状 —— 上面是原文，下面是这一步要做的事。
      主体得先从原文里拆出来（第 1 步），才有东西可登记（第 2 步）。
      三步并排摆在顶部条上时，看起来像"随便点哪个都行"，其实顺序是固定的。
    -->
    <aside v-if="isEpisode" class="sm-side">
      <div class="sm-side-head">
        <span class="row" style="gap: 0; align-items: center">
          故事原文
          <InfoTip :width="320" text="可以分多段写，每段都能挂一张参考图。先在这里把这一集有谁拆出来，再去「② 拆解」分镜；按段序拼好的文字就是原文。" />
        </span>
        <span v-if="storyDirty" class="sm-side-dirty">未保存</span>
        <n-button size="tiny" quaternary @click="saveStory">保存</n-button>
      </div>

      <div class="scroll-pane sm-side-body">
        <StoryBlocksEditor />

        <!-- 要求模块：与「② 拆解」共用同一份，原文 + 要求一起进「模型认」 -->
        <StoryRequirementPanel />

        <!-- 第 1 步：拆分主体。动作挂在标题行右侧，省掉一整行 -->
        <section class="sm-step">
          <div class="sm-step-h">
            <span class="sm-step-n" :class="{ 'is-done': !!lastSplit }">{{ lastSplit ? '✓' : '1' }}</span>
            <span class="sm-step-t">拆分主体</span>
            <InfoTip
              :width="330"
              text="按原文认人，纯本地完成：拿项目母版名单去撞这一集的故事原文，不花额度。&#10;本地认不出的名字，再点「模型认」交给模型。"
            />
            <span class="sm-step-sp" />
            <n-button
              size="small"
              type="primary"
              :disabled="!storyDraft.trim()"
              :title="storyDraft.trim() ? '拿这一集的故事原文去撞项目母版，不花额度' : '还没有故事原文'"
              @click="splitSubjects"
            >
              拆分
            </n-button>
            <n-button
              size="small"
              quaternary
              :loading="extracting"
              :disabled="!storyDraft.trim()"
              title="本地认不出的名字，交给模型再挑一遍"
              @click="extractFromStory"
            >
              模型认
            </n-button>
          </div>
          <div class="sm-step-b">
            <div class="sm-side-tags">
              <span class="sm-side-tag">本集 <b>{{ registry.entities.length }}</b></span>
              <span class="sm-side-tag">母版 <b>{{ masterCount }}</b></span>
              <span v-if="splitCounts.matched" class="sm-side-tag is-hit">
                点名 <b>{{ splitCounts.matched }}</b>
              </span>
              <span v-if="splitCounts.create" class="sm-side-tag is-new">
                新建 <b>{{ splitCounts.create }}</b>
              </span>
            </div>
            <div v-if="splitNote" class="sm-step-note">{{ splitNote }}</div>
          </div>
        </section>

        <!-- 第 2 步：登记到本集 -->
        <section class="sm-step">
          <div class="sm-step-h">
            <span class="sm-step-n" :class="{ 'is-idle': !pending.length }">2</span>
            <span class="sm-step-t">登记到本集</span>
            <InfoTip
              :width="330"
              text="只在拆解里用到的名字，必须先在登记表里有一份，否则片段落库后全是未绑定。&#10;母版里已有的直接取用（带描述和参考图），母版里没有的才新建。"
            />
            <span class="sm-step-sp" />
            <n-button size="tiny" quaternary title="原文里有母版没收录的名字，就在这里加" @click="openNew()">
              ＋ 按名字新建
            </n-button>
          </div>
          <div class="sm-step-b">
            <div v-if="pendMatchedAll.length" class="sm-step-row">
              <span class="sm-step-row-t">
                匹配到项目主体 <b>{{ pendMatchedAll.length }}</b>
              </span>
              <n-button
                size="tiny"
                type="primary"
                ghost
                :loading="bulkKey === 'matched'"
                @click="bulkRegister('matched', pendMatchedAll)"
              >
                全部取用
              </n-button>
            </div>
            <div v-if="pendCreateAll.length" class="sm-step-row">
              <span class="sm-step-row-t">
                项目里没有 <b>{{ pendCreateAll.length }}</b>
              </span>
              <n-button
                size="tiny"
                ghost
                :loading="bulkKey === 'create'"
                :disabled="registeringAll"
                @click="bulkRegister('create', pendCreateAll)"
              >
                全部新建
              </n-button>
            </div>
            <div v-if="pendNote" class="sm-step-note">{{ pendNote }}</div>
          </div>
        </section>
      </div>
    </aside>

    <!-- 右：卡片流。项目层没有左栏，这一块就是整页 -->
    <div class="sm-body">
      <!-- 项目层：母版说明条（集层的信息在左栏两步里） -->
      <header v-if="!isEpisode" class="sm-band">
        <div class="sm-band-main">
          <div class="sm-band-t row" style="gap: 0; align-items: center">
            项目主体
            <InfoTip
              :width="330"
              text="跨集复用的母版：改这里不会自动影响已经取用的集，要下发得显式「下发到集」。"
            />
          </div>
          <div class="sm-band-s">
            <span>{{ registry.entities.length }} 个主体</span>
          </div>
        </div>
        <div class="sm-band-act">
          <n-button size="small" @click="openNew()">＋ 新建主体</n-button>
        </div>
      </header>

      <!-- 项目层：拼接版式「默认值」设置区 —— 一次设置、作用于整个项目的每个角色（作为基线） -->
      <section v-if="!isEpisode" class="sm-default-panel">
        <div class="sm-default-h">
          <div>
            <div class="sm-default-t">拼接版式默认值</div>
            <div class="muted sm-default-s">项目下所有角色出图/拼接的基线。单个角色可在详情页「关闭跟随」后单独定一套。</div>
          </div>
        </div>
        <div class="row" style="gap: 10px; flex-wrap: wrap; align-items: center">
          <span class="muted sm-default-label">头部占比</span>
          <n-slider class="sm-compose-slider" style="width: 160px" :min="25" :max="75" :step="1" :value="defaultHeadPct" @update:value="(v: number) => { defaultHeadPct = v; void flushDefaultCompose() }" />
          <span class="muted">{{ Math.round(defaultHeadPct) }}%</span>
          <span class="muted" style="margin-left: 8px">比例</span>
          <n-select size="small" style="width: 96px; flex: none" :value="defaultRatio" :options="ratioOptions" @update:value="(v: number) => { defaultRatio = v; void flushDefaultCompose() }" />
          <span class="muted" style="margin-left: 8px">像素密度</span>
          <n-select size="small" style="width: 108px; flex: none" :value="defaultMegapixels" :options="mpOptions" @update:value="(v: number) => { defaultMegapixels = v; void flushDefaultCompose() }" />
        </div>
      </section>

      <div class="panel-head" style="border-radius: 0">
        <div class="row" style="gap: 10px; min-width: 0">
          <span>{{ isEpisode ? '本集主体' : '主体清单' }}</span>
          <n-tag size="small" :bordered="false">已登记 {{ registry.entities.length }}</n-tag>
          <n-tag v-if="isEpisode && pending.length" size="small" :bordered="false" type="warning">
            待登记 {{ pending.length }}<template v-if="mentionedPending"> · 原文提到 {{ mentionedPending }}</template>
          </n-tag>
        </div>
        <div class="row" style="gap: 8px; align-items: center">
          <div v-if="isEpisode" class="sm-seg">
            <button class="sm-seg-b" :class="{ on: viewMode === 'all' }" @click="viewMode = 'all'">全部</button>
            <button class="sm-seg-b" :class="{ on: viewMode === 'pending' }" @click="viewMode = 'pending'">
              待登记<span v-if="pending.length" class="sm-seg-n">{{ pending.length }}</span>
            </button>
          </div>
          <!-- 集层原来只有左栏底部一颗灰色小字「＋新建」，扫一眼看不出主体能新建 —— 和母版页对齐 -->
          <n-button v-if="isEpisode" size="small" type="primary" ghost @click="openNew()">
            ＋ 新建主体
          </n-button>
        </div>
      </div>

      <!-- 新建行：两种作用域共用，落在卡片流最上面，点完「＋」就在眼前填名字 -->
      <div v-if="newOpen" class="sm-newrow">
        <span class="sm-newrow-t">新建主体</span>
        <n-input
          ref="newNameEl"
          v-model:value="newName"
          size="small"
          class="sm-newrow-name"
          placeholder="名字，和原文里写的一致"
          @keyup.enter="createNamed"
        />
        <n-select v-model:value="newType" size="small" :options="typeOptions" style="width: 92px; flex: none" />
        <n-checkbox
          v-if="isEpisode && seriesId"
          v-model:checked="toProject"
          size="small"
          title="存进项目母版，下一集能直接取用"
        >
          同时存进项目层
        </n-checkbox>
        <span v-if="newHit" class="sm-newrow-hit">项目里已有同名，会直接取用</span>
        <span v-else-if="newAlias" class="sm-newrow-alias">
          项目里有「{{ newAlias.name }}」，<button @click="useAlias">用它</button>
        </span>
        <span v-else-if="newMentions" class="sm-newrow-ctx">原文提到 {{ newMentions }} 次</span>
        <span v-else-if="newName.trim()" class="sm-newrow-miss">原文里没找到这个名字</span>
        <div style="flex: 1" />
        <n-button size="small" quaternary @click="newOpen = false">取消</n-button>
        <n-button size="small" type="primary" :loading="newBusy" @click="createNamed">创建</n-button>
      </div>

      <!-- 工具条：搜索 / 类型 -->
      <div class="sm-tool">
        <n-input
          v-model:value="q"
          size="small"
          clearable
          class="sm-tool-q"
          placeholder="搜索名称 / 描述 / 音色"
        />
        <div class="sm-chips">
          <button
            v-for="f in typeFilters"
            :key="f.key"
            class="sm-chip"
            :class="{ on: filter === f.key }"
            @click="filter = f.key"
          >
            {{ f.label }}<span class="sm-chip-n">{{ f.n }}</span>
          </button>
        </div>
        <div style="flex: 1" />
      </div>

      <!-- 多选条：勾了才出现；两种操作，互不替代 -->
      <div v-if="selectedIds.length && viewMode !== 'pending'" class="sm-batch">
        <b>批量出图</b>
        <span class="sm-batch-n">已选 {{ selectedCharacters.length }} 个角色</span>
        <n-button size="tiny" quaternary @click="selectAllVisible">全选可见角色</n-button>
        <n-button size="tiny" quaternary @click="clearSelection">取消多选</n-button>
        <span class="sm-batch-sp" />
        <div class="sm-batch-op">
          <n-checkbox v-model:checked="redoMaster" size="small" title="不勾 = 只给还没有基模头的角色出">已有也重出</n-checkbox>
          <n-button
            size="small"
            type="primary"
            :loading="batchBusy === 'master'"
            :disabled="!selectedCharacters.length || !!batchBusy"
            @click="runSheetBatch('master')"
          >
            一次性出基模头
          </n-button>
        </div>
        <div class="sm-batch-op">
          <n-checkbox v-model:checked="redoViews" size="small" title="不勾 = 只给还没有三视图的组出">已有也再加一张</n-checkbox>
          <n-button
            size="small"
            type="primary"
            :loading="batchBusy === 'view'"
            :disabled="!selectedCharacters.length || !!batchBusy"
            @click="runSheetBatch('view')"
          >
            一次性出三视图
          </n-button>
        </div>
        <div class="sm-batch-hint">
          没有组的角色会先用基模头新建一组再出三视图（连基模头都没有的，先点「一次性出基模头」）；
          已有组就认这组的组头。场景 / 道具 / 旁白不参与。
        </div>
      </div>

      <!-- 主体卡片：已登记按类型分区一排排铺开，待登记的放在最上面 -->
      <div ref="cardsEl" class="sm-cards scroll-pane">
      <!--
        待登记分两段：能匹配到母版的（取用）和匹配不到的（新建）。
        动作词直接写在按钮上，点之前就知道会发生什么。
      -->
      <section v-for="sec in pendSections" v-show="isEpisode && sec.items.length" :key="sec.key" class="sm-grp">
        <div class="sm-grp-h">
          <span class="sm-grp-t">{{ sec.title }}</span>
          <span class="sm-grp-n">{{ sec.items.length }}</span>
          <span class="sm-grp-s">{{ sec.hint }}</span>
          <div style="flex: 1" />
          <n-button
            size="tiny"
            type="primary"
            ghost
            :loading="bulkKey === sec.key"
            :disabled="registeringAll && bulkKey !== sec.key"
            @click="bulkRegister(sec.key)"
          >
            全部{{ sec.btn }}
          </n-button>
        </div>
        <div class="sm-cards-grid">
          <article
            v-for="p in sec.items"
            :key="p.name"
            class="sm-pend"
            :class="{ 'is-new': sec.key === 'create' }"
          >
            <div class="sm-pend-top">
              <span class="sm-pend-type">{{ ENTITY_TYPE_LABEL[typeOverride[p.name] ?? p.type] }}</span>
              <span class="sm-pend-src" :class="`is-${p.source}`">{{ pendingSrcText(p) }}</span>
              <span v-if="p.mentions" class="sm-pend-hit">原文 ×{{ p.mentions }}</span>
            </div>
            <div class="sm-pend-name">{{ p.name }}</div>
            <div class="sm-pend-desc">
              {{ p.textDesc || (p.masterId ? '母版里也还没写描述，取用后在这里补' : '还没有描述，' + sec.btn + '后补') }}
            </div>
            <div v-if="sec.key === 'create' && contextOf(p.name)" class="sm-pend-ctx">
              {{ contextOf(p.name) }}
            </div>
            <div class="sm-pend-foot">
              <span v-if="p.hasPicture" class="sm-pend-flag">带参考图</span>
              <span v-if="p.kind === 'speaking'" class="sm-pend-flag">会说话</span>
              <div style="flex: 1" />
              <n-select
                v-if="!p.masterId"
                :value="typeOverride[p.name] ?? p.type"
                size="tiny"
                :options="typeOptions"
                style="width: 76px; flex: none"
                @update:value="(v: EntityType) => (typeOverride[p.name] = v)"
              />
              <n-button
                size="tiny"
                type="primary"
                :loading="registeringName === p.name"
                :disabled="registeringAll"
                @click="registerOne(p)"
              >
                {{ sec.btn }}
              </n-button>
            </div>
          </article>
        </div>
      </section>

      <template v-if="viewMode !== 'pending'">
        <section v-for="g in groups" :key="g.type" class="sm-grp">
          <div class="sm-grp-h">
            <span class="sm-grp-t">{{ g.label }}</span>
            <span class="sm-grp-n">{{ g.items.length }}</span>
            <div style="flex: 1" />
            <button class="sm-grp-add" :data-add="g.type" @click="openNew(g.type)">
              ＋ 新建{{ g.label }}
            </button>
          </div>
          <div v-if="g.items.length" class="sm-cards-grid">
            <SubjectCard
              v-for="e in g.items"
              :key="e.id"
              :entity="e"
              :img="imageUrlOf(e)"
              :mentions="mentionOf(e.name)"
              :refs="refsOf(e.id)"
              :scope="scope"
              :used="usedBy[e.id]?.length ?? 0"
              :selectable="e.type === 'character' && !e.voiceOnly"
              :selected="selectedIds.includes(e.id)"
              @open="openDetail(e)"
              @select="toggleSelect(e.id)"
              @remove="removeSubject(e)"
            />
          </div>
          <div v-else class="sm-grp-empty">
            {{ q ? '没有匹配的' : '还没有' }}{{ g.label }}
          </div>
        </section>
      </template>

      <div v-if="viewMode === 'pending' && !visiblePending.length" class="sm-grp">
        <div class="sm-grp-empty">
          没有待登记的候选
          <InfoTip
            size="sm"
            :width="320"
            text="左边第 1 步点「拆分主体」，按原文撞一遍项目母版；本地认不出的名字，再点「模型再认一遍」。"
          />
        </div>
      </div>

      <div v-if="!registry.entities.length && !visiblePending.length && viewMode !== 'pending'" class="sm-empty">
        <div class="sm-empty-t row" style="justify-content: center; gap: 0; align-items: center">
          还没有主体
          <InfoTip
            :width="360"
            :text="
              '主体分三类：角色（可以说话、带音色描述）、场景（每个片段必有一个）、道具（物件不发声）。' +
              (isEpisode ? '先建好描述与参考图，项目里的主体也能直接取用。' : '先建好描述与参考图，再下发到各个集里取用。')
            "
          />
        </div>
        <div class="row" style="gap: 8px; justify-content: center">
          <n-button size="small" type="primary" @click="openNew('character')">＋ 角色</n-button>
          <n-button size="small" @click="openNew('scene')">＋ 场景</n-button>
          <n-button size="small" @click="openNew('prop')">＋ 道具</n-button>
        </div>
      </div>
      </div>
    </div>

    <!-- 详情抽屉：卡片只做「看」，改描述 / 音色 / 设定图在这里 -->
    <n-drawer v-model:show="detailOpen" :width="detailWidth" placement="right">
      <!-- 右：详情 -->
      <section class="sm-main scroll-pane">
      <template v-if="cur">
        <div class="sm-title">
          <n-input
            ref="nameInput"
            :value="cur.name"
            size="large"
            placeholder="主体名称"
            :bordered="false"
            style="flex: 1; min-width: 120px; font-size: 17px; font-weight: 600"
            @update:value="setName"
          />
          <n-select
            :value="cur.type"
            size="small"
            :options="typeOptions"
            style="width: 96px; flex: none"
            @update:value="setType"
          />
          <div v-if="typeHint.canSpeak" class="sm-kind">
            <n-switch :value="cur.kind === 'speaking'" size="small" @update:value="setKind" />
            <span>会说话</span>
          </div>
          <div v-if="typeHint.canSpeak" class="sm-kind" title="旁白 / 画外音：不占 <Subject N>、不进画面，只给台词配音频关键帧">
            <n-switch :value="!!cur.voiceOnly" size="small" @update:value="setVoiceOnly" />
            <span>只有声音</span>
          </div>
          <span v-else class="sm-kind sm-kind-off" :title="`${ENTITY_TYPE_LABEL[cur.type]}不发声，不占 (Sx)`">
            不发声
          </span>

          <!-- 拼接参考图的版式设置（仅角色：组头 + 三视图拼成一张）—— 放标题右边 -->
          <template v-if="canCompose">
            <!-- 「跟随项目默认」开关：关 → 该角色可单独定一套像素密度/比例/头部占比 -->
            <n-switch :value="followDefault" size="small" @update:value="onFollowDefaultChange" />
            <span class="muted" style="font-size: var(--fs-base); white-space: nowrap">{{ followDefault ? '跟随项目默认' : '独立版式' }}</span>
            <!-- 独立版式才显示控件（跟随时用的是范围默认，不必再调） -->
            <template v-if="!followDefault">
              <span class="muted sm-compose-label" :title="`头部占 {{ Math.round(composeHeadPct) }}% · 成品 ${composeLabel}`">{{ composeLabel }}</span>
              <n-slider class="sm-compose-slider" style="width: 120px" :min="25" :max="75" :step="1" :value="composeHeadPct" @update:value="onHeadPctChange" />
              <n-select size="small" style="width: 84px; flex: none" :value="composeRatio" :options="ratioOptions" @update:value="onRatioChange" />
              <n-select size="small" style="width: 96px; flex: none" :value="composeMegapixels" :options="mpOptions" @update:value="onMegapixelsChange" />
            </template>
          </template>
        </div>

        <div class="sm-tags">
          <n-tag v-if="cur.voiceOnly" size="small" :bordered="false" type="success" title="旁白 / 画外音：不占 <Subject N>，只用于台词配音">
            只有声音
          </n-tag>
          <n-tag v-if="cur.voiceOnly" size="small" :bordered="false">不进画面</n-tag>
          <template v-else>
            <n-tag v-if="cur.subjectN != null" size="small" :bordered="false" type="info">
              S{{ cur.subjectN }}
            </n-tag>
            <n-tag v-if="cur.pictureN" size="small" :bordered="false">
              &lt;Picture {{ cur.pictureN }}&gt;
            </n-tag>
            <n-tag v-else size="small" :bordered="false" type="warning">纯文本（无参考图）</n-tag>
          </template>
          <n-tag v-if="sourceLabel(cur)" size="small" :bordered="false">{{ sourceLabel(cur) }}</n-tag>
          <span v-if="!isEpisode && usageOfCur.length" class="muted" style="font-size: var(--fs-base)">
            已被 {{ usageOfCur.map(episodeName).join('、') }} 取用
          </span>
          <span v-if="!isEpisode && !usageOfCur.length" class="muted" style="font-size: var(--fs-base)">
            还没有集取用
          </span>
        </div>

        <!-- 角色：设定图组面板（基模头 + 音色 + 组 + 拼接参考图，全部集成） -->
        <SubjectSheetPanel v-if="cur.type === 'character'" :entity="cur" />

        <!-- 场景 / 道具：单张参考图 + 描述 + 备注 -->
        <div v-else class="sm-card">
          <div class="sm-card-h">
            参考图与描述
            <span style="flex: 1" />
            <span class="sm-card-note">{{ ENTITY_TYPE_LABEL[cur.type]}}一张图就够，不用拼三视图</span>
          </div>

          <div class="sm-sd">
            <!-- 图收成缩略尺寸 + 点开看大图：原来 1:1 铺满整个抽屉，看一个场景要滚一屏 -->
            <div class="sm-sd-img" :class="{ 'is-thumb': !!curImageUrl }" @click="onThumbClick">
              <img v-if="curImageUrl" :src="curImageUrl" alt="" />
              <div v-else class="sm-img-empty">
                <div>点这里上传参考图</div>
                <div class="sm-img-empty-sub">有图会占一个 &lt;Picture N&gt; 槽位</div>
              </div>
              <span v-if="curImageUrl" class="sm-sd-zoom">看大图</span>
            </div>

            <div class="sm-sd-side">
              <div class="row" style="gap: 6px; flex-wrap: wrap">
                <n-button size="small" @click="pickImage">{{ curImageUrl ? '换一张' : '上传' }}</n-button>
                <n-button size="small" @click="genTarget = cur">AI 生成 / 图生图</n-button>
                <n-button v-if="curAsset" size="small" quaternary type="error" @click="clearImage">
                  移除
                </n-button>
              </div>
              <n-input
                v-if="curAsset"
                class="sm-imgdesc"
                type="textarea"
                size="small"
                :rows="4"
                :value="curAsset.desc ?? ''"
                placeholder="图片说明：图里到底画了什么（供大模型理解参考图，不进最终提示词）"
                @update:value="(v: string) => curAsset && registry.updateAsset(curAsset.id, { desc: v })"
              />
              <div v-else class="muted sm-sd-tip">
                没有参考图时，出片只能靠下面那段文字描述这个{{ ENTITY_TYPE_LABEL[cur.type]}}。
              </div>
            </div>
          </div>
          <input
            ref="imgInput"
            type="file"
            accept="image/*"
            style="display: none"
            @change="onPickImage"
          />

          <div class="sm-grp-h">
            {{ typeHint.desc }}
            <span style="flex: 1" />
            <AiWrite
              :title="`写${typeHint.desc}`"
              hint="直接拼进出图提示词，穿着 / 人物关系都别写在这里。"
              :presets="AI_DESC_PRESETS.textDesc"
              :busy="aiDescBusy === 'textDesc'"
              :disabled="!provider.ready || (!!aiDescBusy && aiDescBusy !== 'textDesc')"
              :disabled-reason="provider.ready ? '另一段描述正在生成' : '还没配置文本模型'"
              variant="chip"
              label="AI 写"
              @run="(brief: string) => aiEntityDesc('textDesc', brief)"
            />
          </div>
          <n-input
            class="sm-desc"
            type="textarea"
            :rows="4"
            size="small"
            :value="cur.textDesc ?? ''"
            :placeholder="typeHint.placeholder"
            @update:value="(v: string) => registry.updateEntity(cur!.id, { textDesc: v || null })"
          />

          <div class="sm-grp-h">备注</div>
          <n-input
            class="sm-note"
            type="textarea"
            :rows="2"
            size="small"
            :value="cur.note ?? ''"
            placeholder="给自己看的备注（不进提示词）"
            @update:value="(v: string) => registry.updateEntity(cur!.id, { note: v || undefined })"
          />
        </div>

        <!-- 白模预演：主体的尺寸 / 环境参数，只影响预演，不进提示词 -->
        <div class="sm-card sm-previs-card">
          <div class="sm-card-h">
            白模预演
            <span style="flex: 1" />
            <n-button
              size="tiny"
              secondary
              :loading="aiLookBusy"
              :disabled="!provider.ready"
              :title="
                provider.ready
                  ? '按设定生成：场景直接搭体块（地面 / 墙 / 陈设），角色推断体型身高，道具推断尺寸'
                  : '先在「模型设置」里配置文本模型'
              "
              @click="aiGenerateLook"
            >
              AI 按描述生成
            </n-button>
            <span class="sm-card-note">
              {{
                cur.type === 'character'
                  ? '身高 / 体宽决定预演里的小人'
                  : cur.type === 'scene'
                    ? 'AI 按设定搭出地面 / 墙 / 陈设，预演台直接用这套模型'
                    : '尺寸决定预演里的方块'
              }}
            </span>
          </div>

          <!-- 顶部就是预演里的那个白模：改身高 / 体宽 / 尺寸 / 环境时会跟着重建 -->
          <div class="sm-pv-model">
            <SubjectWhiteModel :entity="cur" />
          </div>

          <template v-if="cur.type === 'character'">
            <div class="sm-pv-row">
              <span class="sm-pv-label">体型</span>
              <n-select
                size="small"
                style="width: 150px"
                :value="previsLook.body ?? 'adult'"
                :options="bodyOptions"
                @update:value="onBodyChange"
              />
              <span class="sm-pv-label">身高</span>
              <n-input-number
                size="small"
                style="width: 120px"
                :min="0.3"
                :max="2.6"
                :step="0.01"
                :value="previsLook.heightM ?? null"
                :placeholder="`默认 ${bodyDefaultH}`"
                @update:value="onHeightChange"
              />
              <span class="muted">米（不填按体型）</span>
            </div>
            <div class="sm-pv-row">
              <span class="sm-pv-label">体宽</span>
              <n-input-number
                size="small"
                style="width: 120px"
                :min="PREVIS_GIRTH_MIN"
                :max="PREVIS_GIRTH_MAX"
                :step="0.05"
                :value="previsLook.girth ?? null"
                :placeholder="`默认 ${PREVIS_GIRTH_DEFAULT}`"
                @update:value="onGirthChange"
              />
              <span class="muted">×（1 = 标准，越小越瘦）</span>
            </div>
          </template>

          <template v-else-if="cur.type === 'scene'">
            <div v-if="previsLook.model?.parts?.length" class="sm-pv-row">
              <span class="sm-pv-label">模型</span>
              <span class="muted">
                {{ previsLook.model?.summary || '已按描述搭好体块' }}（{{ previsLook.model?.parts?.length }} 块）
              </span>
              <span style="flex: 1" />
              <n-button size="tiny" quaternary @click="clearSceneModel">清除模型</n-button>
            </div>
            <div class="sm-pv-row">
              <span class="sm-pv-label">环境</span>
              <n-select
                size="small"
                style="width: 120px"
                :value="previsLook.envKind ?? 'auto'"
                :options="envOptions"
                @update:value="onEnvKindChange"
              />
              <span class="muted">自动推断 = 按场景名与描述</span>
            </div>
            <div class="sm-pv-row">
              <span class="sm-pv-label">空间</span>
              <span class="muted">宽</span>
              <n-input-number
                size="small"
                style="width: 96px"
                :min="4"
                :max="30"
                :step="0.5"
                :value="previsLook.room?.width ?? null"
                :placeholder="roomPlaceholder('width')"
                @update:value="(v: number | null) => onRoomChange('width', v)"
              />
              <span class="muted">深</span>
              <n-input-number
                size="small"
                style="width: 96px"
                :min="3"
                :max="40"
                :step="0.5"
                :value="previsLook.room?.depth ?? null"
                :placeholder="roomPlaceholder('depth')"
                @update:value="(v: number | null) => onRoomChange('depth', v)"
              />
              <span class="muted">墙高</span>
              <n-input-number
                size="small"
                style="width: 96px"
                :min="0.5"
                :max="8"
                :step="0.1"
                :value="previsLook.room?.wallH ?? null"
                :placeholder="roomPlaceholder('wallH')"
                @update:value="(v: number | null) => onRoomChange('wallH', v)"
              />
              <span class="muted">米（不填按环境默认）</span>
            </div>
          </template>

          <template v-else>
            <div class="sm-pv-row">
              <span class="sm-pv-label">尺寸</span>
              <span class="muted">宽</span>
              <n-input-number
                size="small"
                style="width: 96px"
                :min="0.05"
                :max="6"
                :step="0.05"
                :value="previsLook.size?.w ?? null"
                :placeholder="String(PREVIS_PROP_SIZE)"
                @update:value="(v: number | null) => onPropSizeChange('w', v)"
              />
              <span class="muted">高</span>
              <n-input-number
                size="small"
                style="width: 96px"
                :min="0.05"
                :max="6"
                :step="0.05"
                :value="previsLook.size?.h ?? null"
                :placeholder="String(PREVIS_PROP_SIZE)"
                @update:value="(v: number | null) => onPropSizeChange('h', v)"
              />
              <span class="muted">深</span>
              <n-input-number
                size="small"
                style="width: 96px"
                :min="0.05"
                :max="6"
                :step="0.05"
                :value="previsLook.size?.d ?? null"
                :placeholder="String(PREVIS_PROP_SIZE)"
                @update:value="(v: number | null) => onPropSizeChange('d', v)"
              />
              <span class="muted">米（不填 {{ PREVIS_PROP_SIZE }}³）</span>
            </div>
          </template>
        </div>

        <div class="sm-foot">
          <template v-if="isEpisode">
            <n-button size="small" type="primary" ghost @click="pushToProject">
              推送至项目
            </n-button>
            <InfoTip
              :width="330"
              :text="
                cur.sourceId
                  ? '本集主体取自项目 —— 推送会同步回项目里的同一个主体。'
                  : '只在项目里留一份母版，之后别的集也能取。'
              "
            />
          </template>
          <template v-else>
            <n-button size="small" type="primary" ghost @click="openInject">取到某一集…</n-button>
            <InfoTip :width="300" text="下发到集是复制：集里改描述 / 换图不会回写这里。" />
          </template>
          <div style="flex: 1" />
          <n-popconfirm @positive-click="removeCur">
            <template #trigger>
              <n-button size="small" quaternary type="error">删除主体</n-button>
            </template>
            <div>
              删除「{{ cur.name }}」及其参考图？
              <div class="sm-del-sub">
                {{
                  isEpisode
                    ? refsOf(cur.id)
                      ? `本集 ${refsOf(cur.id)} 段在用：删掉后这些片段的场景 / 说话人会变成未绑定，②③④⑤ 会标出位置。`
                      : '没有片段在用。'
                    : usageOfCur.length
                      ? `已被 ${usageOfCur.length} 集取用：各集里的副本不受影响，但母版删了以后取不到。`
                      : '还没有集取用过。'
                }}
              </div>
            </div>
          </n-popconfirm>
        </div>
      </template>

      <div v-else class="sm-empty">
        <template v-if="!registry.entities.length">
          <div class="sm-empty-t row" style="justify-content: center; gap: 0; align-items: center">
            还没有主体
            <InfoTip
              :width="360"
              :text="
                '主体分三类：角色（可以说话、带音色描述）、场景（每个片段必有一个）、道具（物件不发声）。' +
                (isEpisode ? '先建好描述与参考图，项目里的主体也可以直接取用。' : '先建好描述与参考图，再下发到各个集里取用。')
              "
            />
          </div>
          <div class="row" style="gap: 8px; justify-content: center">
            <n-button size="small" type="primary" @click="openNew('character')">＋ 角色</n-button>
            <n-button size="small" @click="openNew('scene')">＋ 场景</n-button>
            <n-button size="small" @click="openNew('prop')">＋ 道具</n-button>
          </div>
        </template>
        <div v-else class="sm-empty-s">左侧选一个主体，或在分组标题上点「＋」新建</div>
      </div>
    </section>
    </n-drawer>

    <!-- 下发：项目 → 集 -->
    <n-modal v-model:show="injectOpen" preset="card" title="取到某一集" style="max-width: 420px">
      <div class="muted" style="font-size: 12.5px; line-height: 1.8; margin-bottom: 10px">
        把「{{ injectTarget?.name }}」复制到选中的集。已勾选的是已经取过的集，再确认一次会同步最新描述。
      </div>
      <div class="stack" style="gap: 8px">
        <n-checkbox
          v-for="ep in series.episodes"
          :key="ep.id"
          :checked="injectIds.includes(ep.id)"
          @update:checked="(v: boolean) => toggleInject(ep.id, v)"
        >
          {{ ep.name }}
          <span v-if="injectIds.includes(ep.id) && (usedBy[injectTarget?.id ?? ''] ?? []).includes(ep.id)" class="muted">
            · 已取用
          </span>
        </n-checkbox>
        <div v-if="!series.episodes.length" class="muted" style="font-size: 12.5px">这个项目还没有集</div>
      </div>
      <template #footer>
        <div class="row" style="justify-content: flex-end; gap: 8px">
          <n-button @click="injectOpen = false">取消</n-button>
          <n-button type="primary" @click="confirmInject">确认下发</n-button>
        </div>
      </template>
    </n-modal>

    <ImageGenModal
      v-if="genTarget"
      :show="true"
      title="主体参考图"
      :default-prompt="images.subjectPrompt(genTarget)"
      :base-image-url="curImageUrl"
      :previous="genPrev"
      :memory-key="`entity:${genTarget.id}`"
      default-size="1280x720"
      :task-bind="genTaskBind"
      task-label="主体参考图"
      @done="onGenerated"
      @update:show="(v: boolean) => { if (!v) genTarget = null }"
    />

    <!-- 缩略图看不清细节，点开看大图 —— 和角色设定图组用同一个预览弹窗 -->
    <AssetPreview
      v-model:show="previewOpen"
      :asset="curAsset"
      :hint="cur ? `「${cur.name}」的参考图` : ''"
      :prompt="curAsset?.genPrompt ?? ''"
    />

    <!-- 主体页只改主体：分镜与段字段不在这里动 -->
    <StageAdvice
      stage="subjects"
      scope="entities"
      :presets="[
        '还有哪些该出现的主体没登记，帮我补上',
        '有几个主体类型写错了（人物/场景/道具）',
        '同一场景的不同叫法合并成一个',
        '有些主体只出声、不出镜，帮我标出来'
      ]"
    />
  </div>
</template>

<style scoped>
/* 页 = 左栏（原文 / 第 1 步 / 第 2 步）+ 右栏卡片流。
   项目层没有左栏，.sm-body 自己就是整页。 */
.sm-wrap {
  height: 100%;
  min-height: 0;
  display: flex;
  background: var(--panel);
}

/* 左栏：宽度和「② 拆解」的原文栏一致，切页时视线不用重新适应 */
.sm-side {
  width: 380px;
  flex: 0 0 380px;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--line);
  background: var(--panel);
}
.sm-side-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  background: var(--panel-2);
  border-bottom: 1px solid var(--line);
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
}
.sm-side-head > .row {
  flex: 1;
  min-width: 0;
}
.sm-side-dirty {
  margin-left: 6px;
  font-size: var(--fs-sm);
  color: var(--warn-ink);
}
.sm-side-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 0;
  padding-bottom: 6px;
}
/*
 * 原文吃掉剩下的高度：窗口高时一屏能看完，不用在框里再滚一次。
 * 两步加起来是定高，所以这里只留 min-height 兜底（窗口很矮时整体滚动）。
 */
.sm-side-story {
  flex: 1 1 auto;
  min-height: 132px;
  padding: 8px 10px;
  display: flex;
  border-bottom: 1px solid var(--line);
}

/* 右栏：工具条 + 卡片流 */
.sm-body {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

/* 步骤块：圆号 + 标题 + 右侧动作，下面最多两行读数 */
.sm-step {
  flex: none;
  padding: 8px 12px 9px;
  border-bottom: 1px solid var(--line);
}
.sm-step-h {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-bottom: 7px;
}
.sm-step-n {
  flex: none;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--accent);
  color: #fff;
  font-size: var(--fs-sm);
  font-weight: 600;
  line-height: 16px;
  text-align: center;
}
.sm-step-n.is-done {
  background: var(--ok);
}
.sm-step-n.is-idle {
  background: var(--panel-3);
  color: var(--muted);
}
.sm-step-t {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
}
.sm-step-sp {
  flex: 1;
  min-width: 0;
}
.sm-step-b {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.sm-side-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.sm-side-tag {
  padding: 0 5px;
  border-radius: var(--r-pill);
  background: var(--panel-3);
  font-size: var(--fs-sm);
  line-height: 16px;
  color: var(--muted);
}
.sm-side-tag b {
  font-weight: 600;
  color: var(--text);
}
.sm-side-tag.is-hit {
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.sm-side-tag.is-hit b {
  color: var(--accent-ink);
}
.sm-side-tag.is-new {
  background: var(--warn-soft);
  color: var(--warn-ink);
}
.sm-side-tag.is-new b {
  color: var(--warn-ink);
}
.sm-step-note {
  font-size: var(--fs-sm);
  line-height: 1.5;
  color: var(--muted-3);
}
.sm-step-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 3px 2px 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--panel-2);
}
.sm-step-row-t {
  flex: 1;
  min-width: 0;
  font-size: var(--fs-base);
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sm-step-row-t b {
  margin-left: 3px;
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--text);
}

/* 登记条：这一页的主动作 */
.sm-band {
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--line);
  background: var(--panel-2);
}
.sm-band-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}
.sm-band-t {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
}
.sm-band-s {
  font-size: var(--fs-base);
  line-height: 1.6;
  color: var(--muted-3);
}
.sm-band-warn {
  color: var(--warn-ink);
}
.sm-band-act {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
}

/* 新建行：就地填名字和类型，不弹窗 */
.sm-newrow {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 14px;
  border-bottom: 1px solid var(--line);
  background: var(--accent-soft);
}
.sm-newrow-t {
  flex: none;
  font-size: var(--fs-base);
  color: var(--muted);
}
.sm-newrow-name {
  width: 200px;
  flex: none;
}
.sm-newrow-hit {
  font-size: var(--fs-base);
  color: var(--accent-ink);
}
.sm-newrow-ctx {
  font-size: var(--fs-base);
  color: var(--muted-3);
}
.sm-newrow-miss {
  font-size: var(--fs-base);
  color: var(--warn-ink);
}
.sm-newrow-alias {
  font-size: var(--fs-base);
  color: var(--muted);
}
.sm-newrow-alias button {
  padding: 0 2px;
  color: var(--accent);
  background: transparent;
  border: 0;
  font-size: var(--fs-base);
  font-weight: 600;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}

/* 工具条：搜索 / 类型 / 视图切换 */
.sm-tool {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--line);
}
.sm-tool-q {
  width: 220px;
  flex: none;
}

/* 多选条：两组「开关 + 动作」并排，别把两种操作混成一颗按钮 */
.sm-batch {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px 12px;
  flex-wrap: wrap;
  padding: 8px 14px;
  border-bottom: 1px solid var(--line);
  background: var(--accent-soft);
}
.sm-batch b {
  font-size: var(--fs-base);
  color: var(--text);
}
.sm-batch-n {
  font-size: var(--fs-base);
  color: var(--muted);
}
.sm-batch-sp {
  flex: 1;
  min-width: 12px;
}
.sm-batch-op {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: nowrap;
}
.sm-batch-hint {
  flex-basis: 100%;
  font-size: var(--fs-base);
  line-height: 1.5;
  color: var(--muted-3);
}

.sm-seg {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--panel-3);
}
.sm-seg-b {
  padding: 2px 11px;
  font-size: var(--fs-base);
  font-weight: 500;
  line-height: 18px;
  color: var(--label);
  background: transparent;
  border: 0;
  border-radius: 5px;
  cursor: pointer;
}
.sm-seg-b:hover {
  color: var(--accent-ink);
}
.sm-seg-b.on {
  background: var(--panel);
  color: var(--accent-ink);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
}
.sm-seg-n {
  margin-left: 4px;
  font-size: var(--fs-sm);
  opacity: 0.8;
}

/* 卡片流：分区（待登记 / 角色 / 场景 / 道具），每区一排排方块 */
.sm-cards {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 10px 14px 20px;
}
.sm-grp + .sm-grp {
  margin-top: 14px;
}
.sm-grp-h {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 7px;
}
.sm-grp-t {
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--text);
}
.sm-grp-n {
  padding: 0 6px;
  border-radius: var(--r-pill);
  background: var(--panel-3);
  font-size: var(--fs-sm);
  line-height: 16px;
  color: var(--muted);
}
.sm-grp-s {
  font-size: var(--fs-base);
  color: var(--muted-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sm-grp-add {
  padding: 1px 9px;
  font-size: var(--fs-base);
  font-weight: 500;
  line-height: 18px;
  color: var(--click-ink);
  background: var(--click-bg);
  border: 1px dashed var(--click-line);
  border-radius: 5px;
  cursor: pointer;
}
.sm-grp-add:hover {
  color: var(--accent-ink);
  border-color: var(--accent);
  background: var(--accent-soft);
}
.sm-grp-empty {
  padding: 4px 2px 8px;
  font-size: var(--fs-base);
  color: var(--muted-3);
}

/* 卡片宽度自适应：宽屏一行五六张，窄屏两三张，不写死列数 */
.sm-cards-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(178px, 1fr));
  gap: 10px;
}

/* 待登记卡片：虚线框 + 无图，一眼区别于「已经在本集里的」 */
.sm-pend {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 9px 7px;
  border: 1px dashed var(--line-strong);
  border-radius: 10px;
  background: var(--panel-2);
  min-width: 0;
}
.sm-pend.is-new {
  border-style: dotted;
}
.sm-pend-top {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.sm-pend-type {
  padding: 0 5px;
  border-radius: 4px;
  background: var(--panel-3);
  font-size: var(--fs-sm);
  line-height: 16px;
  color: var(--muted);
}
.sm-pend-src {
  font-size: var(--fs-sm);
  line-height: 16px;
  color: var(--muted-3);
}
.sm-pend-src.is-model {
  color: var(--accent-ink);
}
.sm-pend-hit {
  margin-left: auto;
  font-size: var(--fs-sm);
  color: var(--warn-ink);
}
.sm-pend-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sm-pend-desc {
  font-size: var(--fs-base);
  line-height: 1.55;
  color: var(--muted-3);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  min-height: 34px;
}
.sm-pend-foot {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 2px;
}
.sm-pend-flag {
  padding: 0 5px;
  border-radius: 4px;
  background: var(--panel-3);
  font-size: var(--fs-sm);
  line-height: 15px;
  color: var(--muted);
}
/* 原文片段：判断「这名字真是个人吗」的唯一依据，压两行就够了 */
.sm-pend-ctx {
  padding: 3px 6px;
  border-left: 2px solid var(--line-strong);
  border-radius: 0 4px 4px 0;
  background: var(--panel-3);
  font-size: var(--fs-sm);
  line-height: 1.55;
  color: var(--muted-3);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.sm-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.sm-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  font-size: var(--fs-base);
  font-weight: 500;
  color: var(--click-ink);
  background: var(--click-bg);
  border: 1px solid var(--click-line);
  border-radius: 999px;
  cursor: pointer;
}
.sm-chip:hover {
  color: var(--accent-ink);
  border-color: var(--accent);
  background: var(--click-bg-hover);
}
.sm-chip.on {
  color: var(--accent-ink);
  background: var(--accent-soft);
  border-color: var(--accent);
  font-weight: 600;
}
.sm-chip-n {
  font-size: var(--fs-sm);
  opacity: 0.75;
}
.sm-item.on::before {
  content: '';
  position: absolute;
  left: 0;
  top: 8px;
  bottom: 8px;
  width: 3px;
  border-radius: 0 2px 2px 0;
  background: var(--accent);
}

/* 右侧详情 */
.sm-main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  /* 抽屉里滚动的是这一层：高度锁在抽屉上，内容再长也不会把抽屉撑出屏幕 */
  height: 100%;
  overflow: auto;
  padding: 6px 12px 12px;
}
.sm-title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.sm-kind {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-base);
  color: var(--muted);
  flex: none;
}
.sm-kind-off {
  padding: 1px 7px;
  font-size: var(--fs-base);
  color: var(--muted-3);
  background: var(--panel-2);
  border: 1px solid var(--line);
  border-radius: 999px;
}
.sm-compose-label {
  background: var(--panel-2);
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 1px 8px;
  white-space: nowrap;
}
.sm-compose-slider {
  flex: none;
}
/* 项目层：拼接版式「默认值」设置区 —— 和卡片流同一宽度，顶部一块独立面板 */
.sm-default-panel {
  margin: 0 16px 12px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-2);
}
.sm-default-h {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}
.sm-default-t {
  font-weight: 600;
  font-size: 13px;
  color: var(--text);
}
.sm-default-s {
  font-size: var(--fs-base);
  line-height: 1.6;
  margin-top: 2px;
}
.sm-default-label {
  min-width: 44px;
}
.sm-tags {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin: 4px 0 10px;
  padding-left: 2px;
}
/* 卡片：和全项目 .card 同一套壳（白底 + 1px 边 + 浅阴影 + 统一圆角），
   卡头用负 margin 顶到边缘，卡片内部保持 12px 内距。 */
.sm-card {
  padding: 12px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--r-lg);
  box-shadow: var(--shadow-1);
  overflow: hidden;
}
.sm-card-h {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin: -12px -12px 10px;
  padding: 7px 12px;
  background: var(--panel-2);
  border-bottom: 1px solid var(--line);
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--text);
}
.sm-previs-card {
  margin-top: 12px;
}
/* 白模预览：固定高度，宽度跟卡片；具体画什么由 SubjectWhiteModel 决定 */
.sm-pv-model {
  height: 210px;
  margin-bottom: 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
  background: #16181c;
}
/* 白模预演一行：标签 + 控件排一行，空间不够就折行 */
.sm-pv-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: var(--fs-base);
}
.sm-pv-row + .sm-pv-row {
  margin-top: 8px;
}
.sm-pv-label {
  color: var(--label);
  font-size: var(--fs-base);
}
/* 卡片内部的分段标题（声音描述 / 音色包 / 备注）：不是卡头，是卡内的一道分隔，
   和交付页 .fieldset-head 同一套：小字 + 前面一道模块色短横。 */
.sm-grp-h {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin: 14px 0 6px;
  padding-top: 10px;
  border-top: 1px dashed var(--line);
  font-size: var(--fs-base);
  font-weight: 600;
  letter-spacing: 0.3px;
  color: var(--label);
}
.sm-grp-h::before {
  content: '';
  width: 12px;
  height: 3px;
  border-radius: 2px;
  background: var(--stage, var(--accent));
  opacity: 0.85;
  transform: translateY(-3px);
}
/*
 * 场景 / 道具详情：图收成一块缩略 + 右边留给操作和图片说明。
 * 原来是 width:100% 的 1:1，摊在 1040 宽的抽屉里就成了 1000px 见方 ——
 * 看一张场景图要先滚半屏，描述和备注被顶到屏幕外面。
 */
.sm-sd {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 10px;
}
.sm-sd-img {
  position: relative;
  flex: none;
  width: 212px;
  aspect-ratio: 16 / 10;
  border-radius: 8px;
  overflow: hidden;
  background: var(--panel-3);
  cursor: pointer;
  border: 1px dashed var(--click-line);
  transition: border-color 0.12s, background 0.12s;
}
.sm-sd-img:hover {
  border-color: var(--accent);
  background: var(--click-bg);
}
.sm-sd-img.is-thumb {
  border-style: solid;
}
.sm-sd-img img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
/* 角标：缩略这块看不清全图，得说明点开还有大图 */
.sm-sd-zoom {
  position: absolute;
  right: 6px;
  bottom: 6px;
  padding: 1px 6px;
  border-radius: 6px;
  font-size: var(--fs-sm);
  line-height: 15px;
  background: rgba(0, 0, 0, 0.55);
  color: #fff;
}
.sm-sd-side {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sm-sd-tip {
  font-size: var(--fs-base);
  line-height: 1.65;
}
/* 卡头右边那句灰字：说清这一类和角色的差别 */
.sm-card-note {
  font-size: var(--fs-base);
  font-weight: 400;
  color: var(--muted-3);
}
.sm-img-empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  font-size: 12.5px;
  color: var(--muted);
  text-align: center;
  padding: 12px;
}
.sm-img-empty-sub {
  font-size: var(--fs-base);
  color: var(--muted-3);
}
.sm-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 16px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
}
/* 删除确认里的第二行：说清"删下去会牵连什么"，不是拦人不让删 */
.sm-del-sub {
  max-width: 260px;
  margin-top: 4px;
  font-size: var(--fs-base);
  line-height: 1.6;
  font-weight: 400;
  color: var(--muted);
}
.sm-empty {
  height: 100%;
  min-height: 320px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
}
.sm-empty-t {
  font-size: 14px;
  font-weight: 600;
}
.sm-empty-s {
  max-width: 380px;
  font-size: 12.5px;
  line-height: 1.9;
  color: var(--muted);
}
</style>
