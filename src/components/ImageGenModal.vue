<script setup lang="ts">
/**
 * 出图 / 编辑的唯一弹窗。
 *
 * ★ 图源有三层，缺一层就会冒出"换个页面再来"的绕路：
 *   1. 底图 —— 这次要改的那张画（原图）。调用方给（同位置已有图 / 场景总图 /
 *      组头），用户也可以从项目图库挑一张、或本地上传一张；
 *   2. 参考图 —— 长得像谁：候选由调用方按业务算（本段出场主体、设定图头），
 *      再加上项目图库里任意主体的图、以及上传的图；
 *   3. 都没有 —— 纯文生图，照提示词从零画（老路径，行为不变）。
 *
 * 弹窗只负责"拿图 + 出图 + 给回一张 Blob"：提示词怎么拼、结果落到哪个槽位，
 * 仍由调用方决定（`done` 事件）。这是四个入口能共用它的前提 —— 场景图、
 * 关键帧、主体参考图、设定图组的落库方式完全不同。
 *
 * 上传的图默认**用完即弃**（不落库）：落库要选 kind 和归属主体，那是素材登记，
 * 不是出图。所以这里只把 Blob 交给生成接口，不往 registry 里写。
 *
 * ★ 打开时先铺「上一次那一跑」：编辑一张已有的图，人期待的是**接着改**，
 *   不是从头写一遍。所以提示词、尺寸、参考图、结果都按当时那份还原 ——
 *   来源是 `previous`（素材上记着的 genPrompt / refAssetIds / 旧图），
 *   没有就用 `memory-key` 那份本地记忆（每跑成一次写一份），再没有才现拼模板。
 *   结果区里那张旧图标「上一次的结果」：它不是这次的产物，`确认使用` 按不动，
 *   改完提示词点「重新生成」才换掉它。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { NAlert, NButton, NInput, NModal, NSelect, useMessage } from 'naive-ui'
import AiWrite from './common/AiWrite.vue'
import ImageLibraryPicker from './imagegen/ImageLibraryPicker.vue'
import type { LibraryImage } from './imagegen/imageLibrary'
import { useImageStore, type ImageRef, type RefCandidate } from '@/stores/images'
import { useProviderStore } from '@/stores/provider'
import { DEFAULT_SIZE, normalizeSize, sizeOptions } from '@/domain/imageSize'
import { refClause } from '@/domain/references'
import { stripReferenceSection } from '@/domain/assetPrompt'
import { readGenMemory, writeGenMemory, type GenPrevRun } from '@/domain/genMemory'
import type { HubBind, HubBindFactory } from '@/domain/hubJob'
import type { ID } from '@/domain/types'
import InfoTip from '@/components/common/InfoTip.vue'

/** 多张底图候选：重绘起点可以在它们之间切换（基模头 / 某组头） */
interface BaseOption {
  url: string
  label: string
}

/**
 * 某一格上的「上传 / 选择」要落到哪一格。
 * 候选（props.refs 里的）不能被删，只能取消勾选后让新图顶上来。
 */
type SwapTarget =
  | { kind: 'candidate'; key: string }
  | { kind: 'extra'; index: number }
  | { kind: 'upload'; index: number }

/** 弹窗里额外挑的参考图：和 RefCandidate 同形，但 kind 多了"来路不明"这一档 */
interface RefLike {
  key: string
  label: string
  kind: 'subject' | 'scene' | 'plate' | 'other'
  url: string | null
  ref: ImageRef
}

/** 本地刚上传、还没入库的参考图 */
interface UploadRef {
  key: string
  label: string
  url: string
  blob: Blob
}

/**
 * 「上一次那一跑」的样子（提示词 / 尺寸 / 参考图 / 结果）见 domain/genMemory。
 * 四个字段都可缺：调用方手上有什么就给什么，没有的由 `memory-key` 那份本地记忆补。
 */

const props = withDefaults(
  defineProps<{
    show: boolean
    title: string
    /** 初始提示词（每次打开会重置为它） */
    defaultPrompt: string
    /** 图生图时传入现有图 url：用于预览，也会作为 edits 的原图 */
    baseImageUrl?: string | null
    defaultSize?: string
    /**
     * 隐藏「尺寸」下拉：出图尺寸完全由 `defaultSize`（项目级单一来源推导）决定，
     * 用户不再手动改。出头图 / 三视图 / 场景图走这条——它们必须贴着拼接版式。
     */
    hideSizeSelector?: boolean
    /** 这一段能用哪些图当参考（出场主体的参考图 / 场景图）。空 = 只有项目图库 */
    refs?: RefCandidate[]
    /**
     * 默认勾哪些（素材 id）。不传就按老规矩：主体图全勾、场景图不勾。
     * 「按场景总图编辑」要传总图自己 —— 它不是 subject，按老规矩会被漏掉。
     */
    defaultPicked?: ID[]
    /**
     * 可选：让 AI 现写一句提示词。传入后，提示词区会出现「AI 写」按钮。
     * 入参是用户补的一句要求（可空），返回写好的提示词正文，落进提示词框。
     */
    aiWrite?: (brief: string) => Promise<string>
    /**
     * 「AI 写」那一层的文案。三个槽位画的东西不一样（头 / 组头 / 三视图），
     * 标题与随手可点的预设也得跟着变 —— 对着基模头说"统一服装风格"是废话。
     */
    aiWriteTitle?: string
    aiWriteHint?: string
    aiWritePresets?: string[]
    /**
     * 可选：多张底图候选（重绘起点）。
     *
     * 已不再渲染成切换器 —— 原图就那一格，换图走格子上的「上传 / 选择」。
     * 保留字段只为不打断调用方（`directUseBaseUrl` 仍然复用它指向的那张图）。
     */
    baseOptions?: BaseOption[]
    /**
     * 可选：当前选中的底图可以直接当作结果（不重新生成）时的回调。
     * 例：编辑组头时把底图切到基模头 —— 点「直接用」就把该组 headId 指向基模头，不重出。
     */
    directUse?: () => Promise<void>
    /** 「可以直接用」的那张底图的 url：只有切到它时才显示「直接用」按钮 */
    directUseBaseUrl?: string | null
    /**
     * 可选：这一跑的落库意图（要写回主体的哪个槽位 / 哪一拍）。
     * 给了就交给后台队列，任务跑完由队列直接落库 —— 页面刷新或关掉弹窗
     * 都不会把产物弄丢。不给 = 老行为，只把 Blob 交回调用方自己写。
     * 也可以给一个构造器：关键帧的提示词/参考图要等真正下单那一刻才定得下来。
     */
    taskBind?: HubBind | HubBindFactory | null
    /** 任务行上显示的名字（带 bind 时才用得上） */
    taskLabel?: string
    /**
     * 是否开放「项目图库 + 上传」这一层（默认开）。
     * 只有明确不需要自由选图的场合才关 —— 关了不影响原有候选与默认勾选。
     */
    library?: boolean
    /**
     * 这个槽位上一次跑成什么样（提示词 / 尺寸 / 参考图 / 结果）。
     * 传了就以它为准：编辑已有那张图时，打开看到的是当时的样子，不是模板重拼。
     */
    previous?: GenPrevRun | null
    /**
     * 槽位的稳定标识（`scene:<beatId>` / `keyframe:<beatId>:head` / `sheet:…`）。
     * 给了就在每跑成一次后记一份本地记忆，下次打开没有 `previous` 也能接着上次改。
     * 按槽位取、不按素材 id：重出一张会换素材 id，槽位没变。
     */
    memoryKey?: string
  }>(),
  {}
)

const emit = defineEmits<{
  'update:show': [boolean]
  /** 第二参数是**真正发出的那句提示词**：关键帧要拿它做溯源（用户可能改过） */
  /** 第四参数：队列已经按 taskBind 把产物写回槽位了，调用方不要再写一次 */
  done: [blob: Blob, prompt: string, refs: ID[], queuedApplied?: boolean]
}>()

const images = useImageStore()
const provider = useProviderStore()
const message = useMessage()

const prompt = ref('')
const size = ref(DEFAULT_SIZE)
const preview = ref<string | null>(null)
const blob = ref<Blob | null>(null)
/** 结果区这张 URL 是我们自己 createObjectURL 出来的吗（决定收工时要不要 revoke） */
const previewOwned = ref(false)
/** 结果区铺的是「上一次那一跑」那张，不是这次刚生成的 */
const previewIsPrev = ref(false)
/** 这一跑是不是已经由后台队列写回槽位了：是的话 confirm 只关弹窗，别再写一份 */
const handledByQueue = ref(false)
/** 真正发出去的那句（含参考图点名）：关键帧溯源要用它，不是你框里看到的那句 */
const sentPrompt = ref('')
/** 勾上的参考图（key）：勾上的才进提示词，没勾的留在格子里但不参与 */
const pickedRefs = ref<Set<ID>>(new Set())
/** 多张底图时，当前选中的那张当重绘起点（默认走传入的 baseImageUrl） */
const selectedBaseUrl = ref<string | null>(props.baseImageUrl ?? null)
/** 原图格左上角那个勾：勾上才是重绘起点，勾掉等于全新生成（但图还留在格子里） */
const baseOn = ref(true)

/* ------------------------------ 大图查看 ------------------------------ */

const viewerOpen = ref(false)
const viewerUrl = ref('')
const viewerLabel = ref('')

function view(url: string | null, label: string) {
  if (!url) return
  viewerUrl.value = url
  viewerLabel.value = label
  viewerOpen.value = true
}

/* --------------------------- 这一格换成哪张 --------------------------- */

/** 点「上传 / 选择」时记下目标格；null = 往后面追加一张 */
const swapTo = ref<SwapTarget | null>(null)

/**
 * 右上角 × 从网格里拿掉的格子。
 *
 * 上传的 / 图库补挑的能真删（它们本来就是这一次加进来的）；候选删不掉 ——
 * `props.refs` 是这一段固定的图集，删了下次打开又回来。所以候选走"藏起来"
 * （同时取消勾选），顶上给一个「恢复」把这一批放回来。
 */
const hiddenRefs = ref<Set<string>>(new Set())

function restoreHidden() {
  hiddenRefs.value = new Set()
}

/* --------------------------- 项目图库 / 上传 --------------------------- */

const libraryEnabled = computed(() => props.library !== false)
const libraryOpen = ref(false)
const libraryMode = ref<'base' | 'refs'>('base')

/** 从图库里额外挑的（不在 props.refs 里的那些） */
const extraRefs = ref<RefCandidate[]>([])
/** 本地刚传的参考图 */
const uploadRefs = ref<UploadRef[]>([])
/** 本地刚传的底图 */
const uploadBase = ref<{ url: string; blob: Blob; name: string } | null>(null)

let uploadSeq = 0

/** 当前生效的底图 url：上传的 > 手动挑的 > 调用方给的 */
const activeBaseUrl = computed(() => {
  if (uploadBase.value) return uploadBase.value.url
  return selectedBaseUrl.value ?? props.baseImageUrl ?? null
})

/** 发出去的时候有字节就用字节（上传图不经过项目目录） */
const baseBlob = computed<Blob | null>(() => uploadBase.value?.blob ?? null)

/** 这一跑真正会带上的底图：格子里勾掉了就当没有（图还留着，能勾回来） */
const baseUsed = computed(() => (baseOn.value ? activeBaseUrl.value : null))

/* ------------------------------ AI 写提示词 ------------------------------ */

/**
 * 「AI 写」统一走 common/AiWrite：它收那一句要求、管输入气泡和转圈，
 * 这里只把 `run` 接上。原来手写时的重试（retryOnce）和「空结果不动原框」
 * 都留在这里，别丢。
 */
async function runAi(brief: string) {
  if (!props.aiWrite) return
  try {
    const text = await props.aiWrite(brief.trim())
    if (text?.trim()) prompt.value = text.trim()
  } catch (e) {
    message.error((e as Error).message || '生成失败', { duration: 8000 })
  }
}

/** 「AI 写」能不能用：没配文本模型就用不了，按钮要置灰 */
const aiWriteDisabled = computed(() => !provider.ready)
const aiWriteDisabledReason = computed(() => (provider.ready ? '另一段正在生成' : '还没配置文本模型'))

/**
 * 比例档位：像素量级统一锁在 720p（1280×720 = 92 万），换比例不换量级。
 * 想自己填就往下拉输入 `1600x900` 这种 —— 会被对齐到 16 的倍数，
 * 再按同比例拉回 720p 量级（1920×1080 会变成 1280×720）。
 */
const sizeChoices = sizeOptions()

function setSize(v: string) {
  const fixed = normalizeSize(v)
  size.value = fixed.size
  if (fixed.note) message.info(fixed.note, { duration: 4000 })
}

/**
 * 网格里摆出来的全部格子：这一段的候选（勾没勾都摆）+ 图库补挑 + 上传。
 *
 * 候选也全摆，是因为「勾选」在这里是**开关**而不是「加入」：一张参考图
 * 点掉就只是这一跑不用它，图还在原位，随时点回来 —— 让它消失会让人以为删了。
 */
const gridRefs = computed<RefLike[]>(() =>
  [
    ...(props.refs ?? []).map((c) => ({
      key: c.key,
      label: c.label,
      kind: c.kind,
      url: c.url,
      ref: c.ref
    })),
    ...extraRefs.value.map((c) => ({
      key: c.key,
      label: c.label,
      kind: c.kind,
      url: c.url,
      ref: c.ref
    })),
    ...uploadRefs.value.map((u) => ({
      key: u.key,
      label: u.label,
      kind: 'other' as const,
      url: u.url,
      ref: { blob: u.blob }
    }))
  ].filter((r) => !hiddenRefs.value.has(r.key))
)

/** 真正进 images 的：勾上的那些，顺序沿用网格顺序（image_N 就按这个数） */
const activeRefs = computed(() => gridRefs.value.filter((r) => pickedRefs.value.has(r.key)))

const refCountAll = computed(() => activeRefs.value.length)

/**
 * 格子上的编号 = 进提示词的编号。
 * 有原图时它占 image_1，参考图从 image_2 起（`gen()` 里传给 refClause 的就是 2）。
 */
function refNo(i: number) {
  return baseUsed.value ? i + 2 : i + 1
}

/** key → 编号；没勾的给 0（不显示） */
const refNoMap = computed(() => {
  const m = new Map<string, number>()
  activeRefs.value.forEach((r, i) => m.set(r.key, refNo(i)))
  return m
})

/** 空态那句「当前：原图 + 2 张参考图 + 描述」：一眼看清这一跑到底拿什么在画 */
const composeSummary = computed(() =>
  [
    baseUsed.value ? '原图' : '',
    refCountAll.value ? `${refCountAll.value} 张参考图` : '',
    '描述'
  ]
    .filter(Boolean)
    .join(' + ')
)

const genTip = computed(() => {
  const who = provider.current?.name || '当前模型'
  const n = activeRefs.value.length
  if (baseUsed.value) {
    return n
      ? `底图 + 这句提示词 + ${n} 张参考图一起交给${who}重绘`
      : `底图 + 这句提示词交给${who}重绘`
  }
  return n
    ? `提示词 + ${n} 张参考图交给${who}，照着这些图画`
    : `提示词交给${who}，从零生成`
})

const genLabel = computed(() => (baseUsed.value ? '重新生成' : '生成'))

/** 上传图的 key 有固定前缀：确认时要把它们从「素材 id」里摘出去 */
function isUploadKey(key: string) {
  return key.startsWith('up_')
}

function toggleRef(key: ID) {
  const set = new Set(pickedRefs.value)
  if (set.has(key)) set.delete(key)
  else set.add(key)
  pickedRefs.value = set
}

function markPicked(key: ID) {
  if (pickedRefs.value.has(key)) return
  const set = new Set(pickedRefs.value)
  set.add(key)
  pickedRefs.value = set
}

function unpick(key: ID) {
  if (!pickedRefs.value.has(key)) return
  const set = new Set(pickedRefs.value)
  set.delete(key)
  pickedRefs.value = set
}

function releasePreview() {
  // 只有自己 emit 的 objectURL 才收：铺上去的「上一次」那张是素材地址，revoke 它没用
  if (preview.value && previewOwned.value) URL.revokeObjectURL(preview.value)
  preview.value = null
  previewOwned.value = false
  previewIsPrev.value = false
  blob.value = null
  handledByQueue.value = false
}

/**
 * 把「上一次的结果」铺在结果区。
 *
 * 它不是可交付的产物（`blob` 还是空，所以「确认使用」按不动）：这是让人看见
 * "现在长这样"，改完提示词再点重新生成 —— 而不是对着一张空白等自己想。
 */
function seedPreview(url: string | null) {
  releasePreview()
  if (!url) return
  preview.value = url
  previewIsPrev.value = true
}

/**
 * 上一跑那句提示词里已经拼进去的参考图说明要剥掉再喂回框里 ——
 * 这一跑会按当次勾的图重新拼一遍，不剥就是两段点名互相打架。
 *
 * 两种形态都要认：
 *   `Reference subjects:\n<Picture 1> …`（素材正文后拼的引用段）
 *   `… Reference images: <image1> is 林岚. …`（弹窗自己追加的那句）
 */
function cleanSeedPrompt(text: string): string {
  let t = stripReferenceSection(text).trim()
  const at = t.lastIndexOf('Reference images: ')
  if (at >= 0 && t.slice(at).includes('<image')) t = t.slice(0, at).trim()
  return t
}

/** 上一次勾的参考图：还在候选里的直接勾，不在的（图库补挑 / 别组头图）按素材还原 */
function seedRefs(ids: ID[]) {
  const candidates = new Set((props.refs ?? []).map((c) => c.key))
  const picked = new Set<ID>()
  const extras: RefCandidate[] = []
  for (const id of ids) {
    if (candidates.has(id)) {
      picked.add(id)
      continue
    }
    const back = images.refCandidateOf(id)
    if (back && !extras.some((c) => c.key === back.key)) {
      extras.push(back)
      // 补挑的也要勾上，不然「上一次用了它」这件事打开就丢了
      picked.add(back.key)
    }
  }
  return { picked, extras }
}

function releaseUploadBase() {
  if (uploadBase.value) {
    URL.revokeObjectURL(uploadBase.value.url)
    uploadBase.value = null
  }
}

/** 上传的参考图地址是临时 objectURL：关闭 / 重开必须一起收掉，否则一直占内存 */
function releaseUploads() {
  for (const u of uploadRefs.value) URL.revokeObjectURL(u.url)
  uploadRefs.value = []
  releaseUploadBase()
}

/* ------------------------------ 图库 / 上传动作 ------------------------------ */

function openLibrary(mode: 'base' | 'refs') {
  libraryMode.value = mode
  libraryOpen.value = true
}

/* ------------------------------ 格子上的三个动作 ------------------------------ */

/** 这一格是从哪儿来的：上传 / 图库补挑 / 本段候选 */
function swapTargetOf(key: string): SwapTarget {
  const ei = extraRefs.value.findIndex((c) => c.key === key)
  if (ei >= 0) return { kind: 'extra', index: ei }
  const ui = uploadRefs.value.findIndex((u) => u.key === key)
  if (ui >= 0) return { kind: 'upload', index: ui }
  return { kind: 'candidate', key }
}

/** 点某一格的「上传」：换掉这一格 */
function tileUpload(r: RefLike) {
  swapTo.value = swapTargetOf(r.key)
  fileRefs.value?.click()
}

/** 点某一格的「选择」：从素材库换掉这一格 */
function tileChoose(r: RefLike) {
  swapTo.value = swapTargetOf(r.key)
  openLibrary('refs')
}

/** 加号格：追加一张，不替换任何已有格 */
function addUpload() {
  swapTo.value = null
  fileRefs.value?.click()
}

/**
 * 格子右上角的 ×。
 *
 * 上传的 / 图库补挑的是这次加进来的，真删；候选删不掉（`props.refs` 下回还在），
 * 所以只是藏起来 + 取消勾选，顶上留一个「恢复」。
 */
function removeRef(r: RefLike) {
  swapTo.value = null
  const ei = extraRefs.value.findIndex((c) => c.key === r.key)
  if (ei >= 0) {
    extraRefs.value.splice(ei, 1)
    unpick(r.key)
    return
  }
  const ui = uploadRefs.value.findIndex((u) => u.key === r.key)
  if (ui >= 0) {
    URL.revokeObjectURL(uploadRefs.value[ui].url)
    uploadRefs.value.splice(ui, 1)
    unpick(r.key)
    return
  }
  unpick(r.key)
  hiddenRefs.value = new Set(hiddenRefs.value).add(r.key)
}

function addChoose() {
  swapTo.value = null
  openLibrary('refs')
}

/**
 * 把新来的一张放进被点的那一格。
 *
 * 上传格 / 补挑格可以原位换（位置就是它的编号，换了不该往后跑）；
 * 候选格不能删（它是这一段的固定图集），只能取消勾选、新图追加在后面。
 * 返回 true 表示这一张已经落到目标格了，调用方不要再追加。
 */
function applySwap(upload: UploadRef | null, extra: RefCandidate | null): boolean {
  const target = swapTo.value
  swapTo.value = null
  if (!target) return false

  if (target.kind === 'upload' && target.index != null) {
    const old = uploadRefs.value[target.index]
    if (old) {
      URL.revokeObjectURL(old.url)
      unpick(old.key)
    }
    uploadRefs.value.splice(target.index, 1)
    if (upload) {
      uploadRefs.value.splice(target.index, 0, upload)
      markPicked(upload.key)
    } else if (extra) {
      // 换成图库来的：这一格从此归「补挑」那一段（上传图没有素材 id）
      extraRefs.value.push(extra)
      markPicked(extra.key)
    }
    return true
  }

  if (target.kind === 'extra' && target.index != null) {
    const old = extraRefs.value[target.index]
    if (old) unpick(old.key)
    extraRefs.value.splice(target.index, 1)
    if (extra) {
      extraRefs.value.splice(target.index, 0, extra)
      markPicked(extra.key)
    } else if (upload) {
      uploadRefs.value.push(upload)
      markPicked(upload.key)
    }
    return true
  }

  if (target.kind === 'candidate') unpick(target.key)
  return false
}

/** 图库挑底图：它只改"这次要改哪张画"，不动参考图 */
function onPickBase(img: LibraryImage) {
  releaseUploadBase()
  releasePreview()
  selectedBaseUrl.value = img.url
  baseOn.value = true
}

/**
 * 图库补挑参考图。
 *
 * 和候选列表里已有的图会重号：候选里本来是"没勾"的那张，这里补选就直接勾上，
 * 不要再加一份 —— 同一张图进两次 images，提示词里就会出现 image_1 与 image_5
 * 都叫同一个名字。
 */
function onPickRefs(items: LibraryImage[]) {
  if (!items.length) return
  const toExtra = (it: LibraryImage): RefCandidate => ({
    key: it.assetId,
    label: it.title,
    kind: it.kind,
    ref: it.ref,
    url: it.url
  })

  // 点的是某一格的「选择」⇒ 只换那一格
  if (swapTo.value && applySwap(null, toExtra(items[0]))) return

  for (const it of items) {
    const isCandidate = (props.refs ?? []).some((c) => c.key === it.assetId)
    if (isCandidate || extraRefs.value.some((c) => c.key === it.assetId)) {
      markPicked(it.assetId)
      continue
    }
    extraRefs.value.push(toExtra(it))
    markPicked(it.assetId)
  }
}

const fileBase = ref<HTMLInputElement | null>(null)
const fileRefs = ref<HTMLInputElement | null>(null)

function onUploadBaseFile(e: Event) {
  const input = e.target as HTMLInputElement
  const f = input.files?.[0]
  input.value = ''
  if (!f) return
  releaseUploadBase()
  releasePreview()
  uploadBase.value = { url: URL.createObjectURL(f), blob: f, name: f.name }
  baseOn.value = true
}

function makeUpload(f: File): UploadRef {
  uploadSeq += 1
  return {
    key: `up_${Date.now()}_${uploadSeq}`,
    label: f.name.replace(/\.[^.]+$/, ''),
    url: URL.createObjectURL(f),
    blob: f
  }
}

function onUploadRefFiles(e: Event) {
  const input = e.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (!files.length) return

  // 点的是某一格的「上传」⇒ 只换那一格（多选的其余几张忽略）
  if (swapTo.value && applySwap(makeUpload(files[0]), null)) return

  for (const f of files) {
    const u = makeUpload(f)
    uploadRefs.value.push(u)
    markPicked(u.key)
  }
}

/* ------------------------------ 重置 / 生成 ------------------------------ */

/**
 * 这个弹窗在调用方是 `v-if` + `show=true` 挂载的（不是常驻再切 show），
 * 所以必须 immediate：否则第一次打开时 show 从没"变"过，watcher 不触发，
 * 提示词空着 —— 看起来像"生成按钮点了没反应"。
 */
watch(
  () => props.show,
  (v) => {
    // 上一次的临时图先收干净：objectURL 只在这一次打开里有效
    releaseUploads()
    releasePreview()
    hiddenRefs.value = new Set()
    if (!v) return

    /*
     * 打开时先铺「之前的状态」，没有才退回模板。
     *
     * 优先级：调用方给的 previous（素材上记着的 genPrompt / refAssetIds / 结果）
     * → 这个槽位的本地记忆（每跑成一次记一份）→ 现拼的模板。
     */
    const prev = props.previous ?? null
    const mem = props.memoryKey ? readGenMemory(props.memoryKey) : null

    const seeded = cleanSeedPrompt((prev?.prompt ?? '').trim() || (mem?.prompt ?? '').trim())
    prompt.value = seeded || props.defaultPrompt
    // 调用方可能还传着老尺寸（1024x576 之类），统一在这里收口成 720p 量级
    size.value = normalizeSize(prev?.size ?? mem?.size ?? props.defaultSize ?? DEFAULT_SIZE).size

    const refIds = (prev?.refIds?.length ? prev.refIds : mem?.refIds) ?? []
    if (refIds.length) {
      const seed = seedRefs(refIds)
      pickedRefs.value = seed.picked
      extraRefs.value = seed.extras
    } else {
      // 默认把出场主体的图都勾上：这一段有谁，就该照着谁画。
      // 按场景总图编辑时由调用方指定 —— 总图不是 subject，用老规矩会被漏掉。
      pickedRefs.value = new Set(
        props.defaultPicked ??
          (props.refs ?? []).filter((c) => c.kind === 'subject').map((c) => c.key)
      )
      extraRefs.value = []
    }

    selectedBaseUrl.value = props.baseImageUrl ?? null
    baseOn.value = !!props.baseImageUrl
    sentPrompt.value = ''
    seedPreview(prev?.resultUrl ?? null)
  },
  { immediate: true }
)

/*
 * 调用方都是 `v-if` + `:show="true"` 挂载的：确认/取消之后组件直接被卸载，
 * 根本走不到上面那个 watch 的 `show=false` 分支。
 *
 * 于是「预览图 blob URL」「上传参考图 objectURL」没人 revoke。一张图 1–4MB，
 * 一批关键帧连着生成就是几十上百兆挂在内存里，直到整页刷新才还回去。
 * 卸载钩子是这条路径上唯一会执行的地方。
 */
onBeforeUnmount(() => {
  releaseUploads()
  releasePreview()
})

async function gen() {
  if (!prompt.value.trim()) {
    message.warning('先写点提示词')
    return
  }
  try {
    // 原图格被勾掉了就当没有：baseOn 是「这一跑用不用它」，不是「有没有它」
    const base = baseOn.value ? (baseBlob.value ?? (activeBaseUrl.value || undefined)) : undefined
    // 底图排在 images 最前（imagesFor 就是这么拼的），所以参考图从 image_2 起；
    // 不校正这个偏移，提示词会把 image_1 说成"某个人"，而它其实是被改的那张画。
    const useRefs = activeRefs.value
    const clause = refClause(
      useRefs.map((r) => ({ label: r.label, kind: r.kind })),
      base ? 2 : 1
    )
    const sent = [prompt.value.trim(), clause].filter(Boolean).join(' ')
    // 落库意图在下单这一刻定稿：关键帧要用最终那句提示词和最终勾的参考图。
    const bind: HubBind | null =
      typeof props.taskBind === 'function'
        ? props.taskBind({ prompt: sent, refIds: pickedAssetIds.value })
        : (props.taskBind ?? null)
    const result = await images.generate({
      prompt: sent,
      size: size.value,
      baseImage: base,
      refs: useRefs.length ? useRefs.map((r) => r.ref) : undefined,
      task: bind ? { bind, label: props.taskLabel } : undefined
    })
    sentPrompt.value = sent
    releasePreview()
    /*
     * 只要确实交给了后台队列，写回业务状态就归队列独占 —— 组件不再本地补写。
     * 以前这里还看 applied，落库部分失败时调用方会再写一遍，于是同一格
     * 出现两张图、前台和后台各有一份「真相」。现在失败也只由后台任务记录
     * 驱动重试（运行状态页的「重新入库」）。
     */
    const g = images.lastGenerate
    handledByQueue.value = !!bind && g.queued
    if (handledByQueue.value && !g.applied) {
      message.warning('这一跑已交给后台队列，但入库没成功：到「运行状态」页点重新入库', {
        duration: 8000
      })
    }
    blob.value = result
    preview.value = URL.createObjectURL(result)
    previewOwned.value = true
    previewIsPrev.value = false
    // 这一跑的样子记一份：下次进同一个槽位，框里还是这句、勾的还是这几张
    writeGenMemory(props.memoryKey ?? '', {
      prompt: prompt.value.trim(),
      size: size.value,
      refIds: pickedAssetIds.value
    })
  } catch (e) {
    message.error((e as Error).message || '生成失败', { duration: 8000 })
  }
}

function close() {
  emit('update:show', false)
}

/** 「直接用当前底图当结果」：不生成，直接调用外部回调（如把本组头指向基模头） */
async function onDirectUse() {
  if (!props.directUse || !props.directUseBaseUrl) return
  await props.directUse()
  emit('update:show', false)
}

function confirm() {
  if (!blob.value) return
  // 用 sentPrompt：那张图上真的写进去的是带 <imageN> 点名的长句，不是框里你看的这句。
  // 第三个参数是**最终勾上的参考图**：调用方要把它们存回素材，下次重出用同一批。
  // 上传的图没有素材 id（不落库），不往里塞 —— 塞了就是一条指向不存在素材的引用。
  emit('done', blob.value, sentPrompt.value || prompt.value.trim(), pickedAssetIds.value, handledByQueue.value)
}

/** 已选的素材 id（传给图库，让"上次选过的"在列表里亮着）：上传图没有素材 id，摘掉 */
const pickedAssetIds = computed<ID[]>(() =>
  activeRefs.value.filter((r) => !isUploadKey(r.key)).map((r) => r.key)
)
</script>

<template>
  <n-modal
    :show="show"
    preset="card"
    :title="title"
    style="max-width: 780px"
    @update:show="(v: boolean) => emit('update:show', v)"
  >
    <div class="igm-channel">
      <span class="igm-channel-lb">出图</span>
      <span class="muted igm-tip">{{ genTip }}</span>
    </div>

    <!-- 左：参考图 / 右：文本描述 -->
    <div class="igm-split">
      <section class="igm-pane is-refs">
        <header class="igm-pane-head">
          <span class="igm-pane-cap">参考图</span>
          <InfoTip
            size="sm"
            :width="280"
            text="编号就是进提示词的顺序：编辑时原图是 image_1，参考图从 image_2 起。一张都不放就是纯文生图。"
          />
          <!-- 候选删不掉（这段的固定图集），只能藏；给一条把藏起来的放回去 -->
          <button v-if="hiddenRefs.size" type="button" class="igm-restore" @click="restoreHidden">
            已隐藏 {{ hiddenRefs.size }} 张 · 恢复
          </button>
        </header>

        <div class="igm-grid">
          <!-- 原图格：编辑时默认就在这儿。左上角那个勾 = 这一跑拿它当重绘起点 -->
          <div
            v-if="activeBaseUrl"
            class="igm-tile is-base"
            :class="{ 'is-off': !baseOn }"
            title="原图"
          >
            <img :src="activeBaseUrl" alt="" />
            <span class="igm-tile-tag">原图</span>
            <button
              type="button"
              class="igm-tick"
              :class="{ 'is-on': baseOn }"
              :title="baseOn ? '原图：这一跑拿它当重绘起点（点掉 = 全新生成）' : '点一下，拿它当重绘起点'"
              @click="baseOn = !baseOn"
            >
              ✓
            </button>
            <div class="igm-tile-hover">
              <button type="button" class="igm-tile-view" @click="view(activeBaseUrl, '原图')">
                查看
              </button>
              <div class="igm-tile-acts">
                <button type="button" @click="fileBase?.click()">上传</button>
                <button v-if="libraryEnabled" type="button" @click="openLibrary('base')">
                  选择
                </button>
              </div>
            </div>
          </div>

          <!-- 还没有原图：留一个空位 —— 图生图这条路不能因为没图就消失 -->
          <div v-else class="igm-tile is-base is-empty" title="还没有原图（纯文生图）">
            <span class="igm-tile-ph">原图</span>
            <div class="igm-tile-hover">
              <button type="button" class="igm-tile-view" @click="fileBase?.click()">上传</button>
              <div class="igm-tile-acts is-one">
                <button v-if="libraryEnabled" type="button" @click="openLibrary('base')">
                  选择
                </button>
              </div>
            </div>
          </div>

          <!-- 参考图格：候选 / 图库补挑 / 上传，三种来路长得一样 -->
          <div
            v-for="r in gridRefs"
            :key="r.key"
            class="igm-tile"
            :class="{ 'is-off': !pickedRefs.has(r.key) }"
            :title="r.label"
          >
            <img v-if="r.url" :src="r.url" alt="" />
            <span v-else class="igm-tile-ph">无图</span>
            <span v-if="refNoMap.get(r.key)" class="igm-tile-no">{{ refNoMap.get(r.key) }}</span>
            <button
              type="button"
              class="igm-tick"
              :class="{ 'is-on': pickedRefs.has(r.key) }"
              :title="
                pickedRefs.has(r.key)
                  ? `${r.label}：这一跑用它当参考（点掉 = 不用）`
                  : `${r.label}：点一下用作参考`
              "
              @click="toggleRef(r.key)"
            >
              ✓
            </button>
            <button type="button" class="igm-tile-del" :title="`删掉 ${r.label}`" @click.stop="removeRef(r)">
              ×
            </button>
            <div class="igm-tile-hover">
              <button type="button" class="igm-tile-view" @click="view(r.url, r.label)">查看</button>
              <div class="igm-tile-acts">
                <button type="button" @click="tileUpload(r)">上传</button>
                <button v-if="libraryEnabled" type="button" @click="tileChoose(r)">选择</button>
              </div>
            </div>
          </div>

          <!-- 加号格：往后追一张，不替换任何已有格 -->
          <div class="igm-tile is-add" title="再加一张参考图">
            <span class="igm-add-plus">+</span>
            <div class="igm-tile-hover">
              <button type="button" class="igm-tile-view" @click="addUpload">上传</button>
              <div class="igm-tile-acts is-one">
                <button v-if="libraryEnabled" type="button" @click="addChoose">选择</button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section class="igm-pane is-text">
        <header class="igm-pane-head">
          <span class="igm-pane-cap">文本描述</span>
          <AiWrite
            v-if="props.aiWrite"
            :title="props.aiWriteTitle ?? '生成出图提示词'"
            :hint="props.aiWriteHint ?? '描述要重绘 / 重出的画面，或给一句要求让 AI 现写。'"
            :presets="props.aiWritePresets ?? ['更暗一点', '加个标志性细节', '统一服装风格']"
            :busy="false"
            :disabled="aiWriteDisabled"
            :disabled-reason="aiWriteDisabledReason"
            variant="chip"
            label="AI 写"
            placement="bottom-end"
            @run="(brief: string) => runAi(brief)"
          />
        </header>
        <n-input
          v-model:value="prompt"
          type="textarea"
          :rows="9"
          placeholder="描述要生成 / 重绘的画面"
          class="igm-prompt"
        />

        <div v-if="!props.hideSizeSelector" class="igm-size">
          <span class="muted igm-pane-cap">尺寸</span>
          <n-select
            :value="size"
            :options="sizeChoices"
            filterable
            tag
            size="small"
            style="width: 240px"
            placeholder="选比例，或直接填 1280x720"
            @update:value="(v: string) => setSize(v)"
          />
        </div>
      </section>
    </div>

    <!-- 结果：压在最下面，上面配好参考图与描述，点「生成」往下看产出 -->
    <div class="igm-result" :class="{ 'is-empty': !preview, 'is-prev': previewIsPrev }">
      <img v-if="preview" :src="preview" alt="生成结果" />
      <span
        v-if="previewIsPrev"
        class="igm-result-tag"
        title="上一次跑出来的那张：改完提示词点「重新生成」就换掉它"
      >
        上一次的结果
      </span>
      <span v-else-if="!preview" class="muted igm-result-note">
        结果会显示在这里<em v-if="composeSummary">　当前：{{ composeSummary }}</em>
      </span>
    </div>

    <n-alert v-if="images.lastError" type="error" :bordered="false" style="margin-top: 12px">
      {{ images.lastError }}
    </n-alert>

    <template #footer>
      <div class="row" style="justify-content: space-between">
        <div class="row" style="gap: 8px">
          <n-button
            v-if="props.directUse && props.directUseBaseUrl"
            type="primary"
            quaternary
            @click="onDirectUse"
          >
            直接用（不生成）
          </n-button>
          <n-button :loading="images.busy" @click="gen">
            {{ genLabel }}
          </n-button>
        </div>
        <div class="row" style="gap: 8px">
          <n-button @click="close">取消</n-button>
          <n-button
            type="primary"
            :disabled="!blob"
            :title="
              !blob && previewIsPrev
                ? '结果区是上一次那张：改完提示词点「重新生成」，新图出来才能确认使用'
                : undefined
            "
            @click="confirm"
          >
            {{ handledByQueue ? '完成（已自动更新）' : '确认使用' }}
          </n-button>
        </div>
      </div>
    </template>

    <!-- 上传入口：放在弹窗里而不是图库面板里 —— 图库只读，上传直接作用于这次出图 -->
    <input ref="fileBase" class="igm-file" type="file" accept="image/*" @change="onUploadBaseFile" />
    <input
      ref="fileRefs"
      class="igm-file"
      type="file"
      accept="image/*"
      multiple
      @change="onUploadRefFiles"
    />

    <ImageLibraryPicker
      v-model:show="libraryOpen"
      :mode="libraryMode"
      :picked="pickedAssetIds"
      :base-url="activeBaseUrl"
      @select-base="onPickBase"
      @confirm="onPickRefs"
    />

    <!-- 查看大图：格子里那张太小，认人/认细节还是得整张看 -->
    <n-modal
      v-model:show="viewerOpen"
      preset="card"
      :title="viewerLabel"
      style="max-width: 84vw; width: auto"
    >
      <img :src="viewerUrl" alt="" class="igm-viewer-img" />
    </n-modal>
  </n-modal>
</template>

<style scoped>
.igm-file {
  display: none;
}
.igm-channel {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.igm-channel-lb {
  font-size: var(--fs-base);
  color: var(--muted, var(--muted));
}
.igm-tip {
  font-size: var(--fs-base);
  line-height: 1.4;
  flex: 1 1 240px;
}
/* 结果：单独一行。图片 contain，不裁 —— 出图是拿来看的，不是拿来做封面的 */
.igm-result {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 150px;
  max-height: 300px;
  margin-top: 14px;
  border: 1px solid var(--line, var(--line-strong));
  border-radius: 10px;
  background: var(--panel-3);
  overflow: hidden;
}
.igm-result.is-prev {
  border-color: color-mix(in srgb, var(--accent) 32%, var(--line, var(--line-strong)));
}
/* 「上一次的结果」：压在左上角，不挡图 —— 说明这张不是这一跑出的 */
.igm-result-tag {
  position: absolute;
  left: 8px;
  top: 8px;
  padding: 1px 7px;
  border-radius: 999px;
  background: rgb(0 0 0 / 55%);
  color: #fff;
  font-size: var(--fs-base);
  line-height: 18px;
}
.igm-result img {
  display: block;
  max-width: 100%;
  max-height: 300px;
  object-fit: contain;
}
.igm-result.is-empty {
  border-style: dashed;
}
.igm-result-note {
  font-size: 12.5px;
  line-height: 1.8;
  text-align: center;
}
.igm-result-note em {
  font-style: normal;
  opacity: 0.75;
}

/* 左参考图 / 右文本描述 */
.igm-split {
  display: grid;
  grid-template-columns: 320px minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}
.igm-pane {
  min-width: 0;
}
.igm-pane-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 22px;
  margin-bottom: 8px;
}
.igm-pane.is-text .igm-pane-head {
  justify-content: space-between;
}
.igm-pane-cap {
  font-size: var(--fs-base);
  color: var(--muted, var(--muted));
}
/* 「已隐藏 N 张 · 恢复」：候选删不掉，只能藏 */
.igm-restore {
  margin-left: auto;
  padding: 0;
  border: none;
  background: none;
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--accent, var(--accent));
  text-underline-offset: 2px;
  cursor: pointer;
}
.igm-restore:hover {
  text-decoration: underline;
  color: var(--accent-ink, var(--accent));
}

/* 参考图宫格：三个一行，往下排 */
.igm-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  max-height: 38vh;
  overflow-y: auto;
  padding-right: 2px;
}
.igm-tile {
  position: relative;
  aspect-ratio: 1;
  border: 1px solid var(--line, var(--line-strong));
  border-radius: 8px;
  background: var(--panel-3);
  overflow: hidden;
}
.igm-tile img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.igm-tile-ph {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  font-size: var(--fs-base);
  color: var(--muted, var(--muted));
}
/* 原图那格描边亮一点，和"照着谁画"的参考图分开 */
.igm-tile.is-base {
  border-color: color-mix(in srgb, var(--accent) 42%, var(--line, var(--line-strong)));
}
/* 空位（还没有原图）/ 加号：虚线，说明这里"还没有东西" */
.igm-tile.is-base.is-empty,
.igm-tile.is-add {
  border-style: dashed;
  background: transparent;
}
/* 没勾的图：留在原位但暗下去 —— 它是"这一跑不用"，不是"删了" */
.igm-tile.is-off img {
  opacity: 0.32;
  filter: grayscale(0.7);
}
.igm-tile.is-add {
  display: flex;
  align-items: center;
  justify-content: center;
  border-color: var(--click-line, var(--line-strong));
  background: var(--click-bg);
  color: var(--click-ink);
  font-weight: 600;
  cursor: pointer;
}
.igm-tile.is-add:hover {
  border-color: var(--accent, var(--accent));
  background: var(--click-bg-hover);
  color: var(--accent, var(--accent));
}
.igm-add-plus {
  font-size: 22px;
  line-height: 1;
}
/* 左上角的勾：勾上 = 这一跑用它（原图格 = 当重绘起点） */
.igm-tick {
  position: absolute;
  left: 3px;
  top: 3px;
  z-index: 2;
  width: 17px;
  height: 17px;
  padding: 0;
  border: 1.5px solid rgb(255 255 255 / 80%);
  border-radius: 50%;
  background: rgb(0 0 0 / 38%);
  color: transparent;
  font-size: var(--fs-sm);
  line-height: 14px;
  text-align: center;
  cursor: pointer;
  transition: background 0.12s, border-color 0.12s, color 0.12s;
}
.igm-tick.is-on {
  border-color: var(--accent, var(--accent));
  background: var(--accent, var(--accent));
  color: #fff;
}
/* 右上角的 ×：拿掉这一张。hover 才出来，别一直挡着图 */
.igm-tile-del {
  position: absolute;
  right: 3px;
  top: 3px;
  z-index: 3;
  width: 17px;
  height: 17px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: rgb(0 0 0 / 55%);
  color: #fff;
  font-size: var(--fs-base);
  line-height: 17px;
  text-align: center;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.12s, background 0.12s;
}
.igm-tile:hover .igm-tile-del,
.igm-tile:focus-within .igm-tile-del {
  opacity: 1;
}
.igm-tile-del:hover {
  background: var(--danger, #d03050);
}
/* 编号（左下）= 进提示词的 image_N；「原图」角标在右下 */
.igm-tile-no {
  position: absolute;
  left: 3px;
  bottom: 3px;
  min-width: 15px;
  height: 15px;
  padding: 0 3px;
  border-radius: 8px;
  background: rgb(0 0 0 / 58%);
  color: #fff;
  font-size: var(--fs-sm);
  line-height: 15px;
  text-align: center;
}
.igm-tile-tag {
  position: absolute;
  right: 3px;
  bottom: 3px;
  height: 15px;
  padding: 0 4px;
  border-radius: 8px;
  background: var(--accent, var(--accent));
  color: #fff;
  font-size: var(--fs-sm);
  line-height: 15px;
}
/* hover：上半「查看」，下半左右「上传 / 选择」 */
.igm-tile-hover {
  position: absolute;
  inset: 0;
  z-index: 1;
  display: grid;
  grid-template-rows: 1fr 1fr;
  background: rgb(0 0 0 / 44%);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s;
}
.igm-tile:hover .igm-tile-hover,
.igm-tile:focus-within .igm-tile-hover {
  opacity: 1;
  pointer-events: auto;
}
.igm-tile-view {
  border: none;
  background: none;
  color: #fff;
  font-size: var(--fs-base);
  font-weight: 500;
  letter-spacing: 0.5px;
  cursor: pointer;
}
.igm-tile-view:hover {
  background: rgb(255 255 255 / 24%);
}
.igm-tile-acts {
  display: grid;
  grid-template-columns: 1fr 1fr;
  border-top: 1px solid rgb(255 255 255 / 26%);
}
/* 空位只有这样两个动作，上下排：上"上传"、下"选择" */
.igm-tile-acts.is-one {
  grid-template-columns: 1fr;
}
.igm-tile-acts button {
  border: none;
  background: none;
  padding: 0;
  color: #fff;
  font-size: var(--fs-base);
  font-weight: 500;
  cursor: pointer;
}
.igm-tile-acts button + button {
  border-left: 1px solid rgb(255 255 255 / 26%);
}
.igm-tile-acts button:hover {
  background: rgb(255 255 255 / 24%);
}

/* 查看大图 */
.igm-viewer-img {
  display: block;
  max-width: 80vw;
  max-height: 72vh;
  margin: 0 auto;
  object-fit: contain;
}

/* 右栏：描述框要占满这一列的高度，尺寸缩在底下 */
.igm-size {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
}

@media (width <= 640px) {
  .igm-split {
    grid-template-columns: 1fr;
  }
}
</style>
