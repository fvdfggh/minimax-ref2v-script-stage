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
import type { HubBind, HubBindFactory } from '@/domain/hubJob'
import type { ID } from '@/domain/types'
import InfoTip from '@/components/common/InfoTip.vue'

/** 多张底图候选：重绘起点可以在它们之间切换（基模头 / 某组头） */
interface BaseOption {
  url: string
  label: string
}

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
     * 可选：多张底图候选（重绘起点）。传入后弹窗会列出这些图供切换，
     * 用于「用这张脸 / 那张脸当重绘起点」。不传 = 单底图（老规矩）。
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
/** 这一跑是不是已经由后台队列写回槽位了：是的话 confirm 只关弹窗，别再写一份 */
const handledByQueue = ref(false)
/** 真正发出去的那句（含参考图点名）：关键帧溯源要用它，不是你框里看到的那句 */
const sentPrompt = ref('')
/** 勾上的候选参考图（素材 id）：顺序沿用候选顺序，image_1 就是第一个进提示词的 */
const pickedRefs = ref<Set<ID>>(new Set())
/** 多张底图时，当前选中的那张当重绘起点（默认走传入的 baseImageUrl） */
const selectedBaseUrl = ref<string | null>(props.baseImageUrl ?? null)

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

/** 勾上的候选参考图，按候选顺序排（image_1 的顺序会影响模型怎么理解） */
const pickedList = computed(() =>
  (props.refs ?? []).filter((c) => pickedRefs.value.has(c.key))
)

/** 最终进 images 的参考图：候选（按候选序）→ 图库补挑（按点的先后）→ 上传 */
const allRefs = computed<RefLike[]>(() => [
  ...pickedList.value.map((c) => ({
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
])

/** 有候选、或能自由选图时，参考图这一栏就该在 —— 关掉图库仍保留老行为 */
const refBlockVisible = computed(
  () => (props.refs?.length ?? 0) > 0 || libraryEnabled.value || allRefs.value.length > 0
)

const genTip = computed(() => {
  const who = provider.current?.name || '当前模型'
  const n = allRefs.value.length
  if (activeBaseUrl.value) {
    return n
      ? `底图 + 这句提示词 + ${n} 张参考图一起交给${who}重绘`
      : `底图 + 这句提示词交给${who}重绘`
  }
  return n
    ? `提示词 + ${n} 张参考图交给${who}，照着这些图画`
    : `提示词交给${who}，从零生成`
})

const genLabel = computed(() => (activeBaseUrl.value ? '重新生成' : '生成'))

function toggleRef(key: ID) {
  const set = new Set(pickedRefs.value)
  if (set.has(key)) set.delete(key)
  else set.add(key)
  pickedRefs.value = set
}

/** 多张底图时，切这张当重绘起点 */
function switchBase(opt: BaseOption) {
  releaseUploadBase()
  selectedBaseUrl.value = opt.url
  releasePreview()
}

function releasePreview() {
  if (preview.value) {
    URL.revokeObjectURL(preview.value)
    preview.value = null
  }
  blob.value = null
  handledByQueue.value = false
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

/** 图库挑底图：它只改"这次要改哪张画"，不动参考图 */
function onPickBase(img: LibraryImage) {
  releaseUploadBase()
  releasePreview()
  selectedBaseUrl.value = img.url
}

/**
 * 图库补挑参考图。
 *
 * 和候选列表里已有的图会重号：候选里本来是"没勾"的那张，这里补选就直接勾上，
 * 不要再加一份 —— 同一张图进两次 images，提示词里就会出现 image_1 与 image_5
 * 都叫同一个名字。
 */
function onPickRefs(items: LibraryImage[]) {
  for (const it of items) {
    const isCandidate = (props.refs ?? []).some((c) => c.key === it.assetId)
    if (isCandidate) {
      if (!pickedRefs.value.has(it.assetId)) toggleRef(it.assetId)
      continue
    }
    if (extraRefs.value.some((c) => c.key === it.assetId)) continue
    extraRefs.value.push({
      key: it.assetId,
      label: it.title,
      kind: it.kind,
      ref: it.ref,
      url: it.url
    })
  }
}

/** 点已选的图就是移除：候选回到"没勾"，额外挑的直接撤掉，上传的连 objectURL 一起收 */
function unsetRef(key: string) {
  const ei = extraRefs.value.findIndex((c) => c.key === key)
  if (ei >= 0) {
    extraRefs.value.splice(ei, 1)
    return
  }
  const ui = uploadRefs.value.findIndex((u) => u.key === key)
  if (ui >= 0) {
    URL.revokeObjectURL(uploadRefs.value[ui].url)
    uploadRefs.value.splice(ui, 1)
    return
  }
  const next = new Set(pickedRefs.value)
  next.delete(key)
  pickedRefs.value = next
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
}

function onUploadRefFiles(e: Event) {
  const input = e.target as HTMLInputElement
  for (const f of Array.from(input.files ?? [])) {
    uploadSeq += 1
    uploadRefs.value.push({
      key: `up_${Date.now()}_${uploadSeq}`,
      label: f.name.replace(/\.[^.]+$/, ''),
      url: URL.createObjectURL(f),
      blob: f
    })
  }
  input.value = ''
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
    if (v) {
      prompt.value = props.defaultPrompt
      // 调用方可能还传着老尺寸（1024x576 之类），统一在这里收口成 720p 量级
      size.value = normalizeSize(props.defaultSize ?? DEFAULT_SIZE).size
      // 默认把出场主体的图都勾上：这一段有谁，就该照着谁画。
      // 按场景总图编辑时由调用方指定 —— 总图不是 subject，用老规矩会被漏掉。
      pickedRefs.value = new Set(
        props.defaultPicked ??
          (props.refs ?? []).filter((c) => c.kind === 'subject').map((c) => c.key)
      )
      selectedBaseUrl.value = props.baseImageUrl ?? null
      sentPrompt.value = ''
      extraRefs.value = []
      releaseUploads()
      releasePreview()
    } else {
      releaseUploads()
      releasePreview()
    }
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
    const base = baseBlob.value ?? (activeBaseUrl.value || undefined)
    // 底图排在 images 最前（imagesFor 就是这么拼的），所以参考图从 image_2 起；
    // 不校正这个偏移，提示词会把 image_1 说成"某个人"，而它其实是被改的那张画。
    const useRefs = allRefs.value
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
  if (activeBaseUrl.value !== props.directUseBaseUrl) {
    message.warning('先把底图切到「直接用」的那张（当前是「直接用基模头」）')
    return
  }
  await props.directUse()
  emit('update:show', false)
}

function confirm() {
  if (!blob.value) return
  // 用 sentPrompt：那张图上真的写进去的是带 <imageN> 点名的长句，不是框里你看的这句。
  // 第三个参数是**最终勾上的参考图**：调用方要把它们存回素材，下次重出用同一批。
  // 上传的图没有素材 id（不落库），不往里塞 —— 塞了就是一条指向不存在素材的引用。
  const refIds = [...pickedList.value.map((c) => c.key), ...extraRefs.value.map((c) => c.key)]
  emit('done', blob.value, sentPrompt.value || prompt.value.trim(), refIds, handledByQueue.value)
}

/** 已选的素材 id（传给图库，让"上次选过的"在列表里亮着） */
const pickedAssetIds = computed<ID[]>(() => [
  ...pickedList.value.map((c) => c.key),
  ...extraRefs.value.map((c) => c.key)
])
</script>

<template>
  <n-modal
    :show="show"
    preset="card"
    :title="title"
    style="max-width: 660px"
    @update:show="(v: boolean) => emit('update:show', v)"
  >
    <div class="igm-channel">
      <span class="igm-channel-lb">出图</span>
      <span class="muted igm-tip">{{ genTip }}</span>
    </div>

    <div class="igm-preview">
      <div class="igm-col">
        <div class="muted igm-cap">原图</div>
        <div class="igm-ph">
          <img v-if="activeBaseUrl" :src="activeBaseUrl" />
          <span v-else class="muted igm-ph-note">无（全新生成）</span>
        </div>
        <!-- 底图三件事：从项目里挑一张 / 传一张 / 撤掉传错的 -->
        <div class="igm-base-acts">
          <button v-if="libraryEnabled" type="button" @click="openLibrary('base')">项目选图</button>
          <button type="button" @click="fileBase?.click()">上传</button>
          <button v-if="uploadBase" type="button" @click="releaseUploadBase">撤掉</button>
        </div>
      </div>
      <div class="igm-col">
        <div class="muted igm-cap">结果</div>
        <div class="igm-ph">
          <img v-if="preview" :src="preview" />
          <span v-else class="muted igm-ph-note">待生成</span>
        </div>
      </div>
    </div>

    <!-- 多张底图时：切这张当重绘起点（基模头 / 某组头） -->
    <div v-if="props.baseOptions?.length" class="igm-base">
      <div class="igm-base-head"><span class="muted igm-cap">用哪张脸当底图</span></div>
      <div class="igm-base-row">
        <button
          v-for="opt in props.baseOptions"
          :key="opt.url"
          type="button"
          class="igm-ref"
          :class="{ 'is-on': activeBaseUrl === opt.url }"
          :title="opt.label"
          @click="switchBase(opt)"
        >
          <img :src="opt.url" alt="" />
          <span class="igm-ref-lb">{{ opt.label }}</span>
        </button>
      </div>
    </div>

    <div>
      <div class="igm-prompt-head">
        <span class="muted">提示词</span>
        <AiWrite
          v-if="props.aiWrite"
          title="生成三视图提示词"
          hint="描述要重绘 / 重出的画面，或给一句要求让 AI 现写。"
          :presets="['更暗一点', '加个标志性细节', '统一服装风格']"
          :busy="false"
          :disabled="aiWriteDisabled"
          :disabled-reason="aiWriteDisabledReason"
          variant="chip"
          label="AI 写"
          placement="bottom-end"
          @run="(brief: string) => runAi(brief)"
        />
      </div>
      <n-input v-model:value="prompt" type="textarea" :rows="4" placeholder="描述要生成 / 重绘的画面" />
    </div>

    <div v-if="!props.hideSizeSelector" style="margin-top: 10px">
      <div class="muted" style="margin-bottom: 4px">尺寸</div>
      <n-select
        :value="size"
        :options="sizeChoices"
        filterable
        tag
        size="small"
        style="width: 300px"
        placeholder="选比例，或直接填 1280x720"
        @update:value="(v: string) => setSize(v)"
      />
    </div>

    <!-- 参考图：勾上就是「照着这个人画」，不勾就是纯文生图 -->
    <div v-if="refBlockVisible" class="igm-refs">
      <div class="igm-refs-head">
        <span class="muted igm-cap">参考图</span>
        <span class="muted igm-refs-tip">
          勾上的图会被当成这一段的「长什么样」：进提示词的顺序就是编号顺序（有底图时底图占 image_1）
        </span>
        <div class="igm-refs-acts">
          <button v-if="libraryEnabled" type="button" @click="openLibrary('refs')">项目图库</button>
          <button type="button" @click="fileRefs?.click()">上传</button>
        </div>
      </div>
      <div class="igm-refs-row">
        <button
          v-for="c in refs"
          :key="c.key"
          type="button"
          class="igm-ref"
          :class="{ 'is-on': pickedRefs.has(c.key) }"
          :data-kind="c.kind"
          :title="c.kind === 'scene' ? '场景图：只给氛围，别默认勾' : `主体参考图：${c.label}`"
          @click="toggleRef(c.key)"
        >
          <img v-if="c.url" :src="c.url" alt="" />
          <span v-else class="igm-ref-ph">无图</span>
          <span class="igm-ref-lb">{{ c.label }}</span>
        </button>

        <!-- 图库里补挑的：不在候选里，点一下撤掉 -->
        <button
          v-for="c in extraRefs"
          :key="c.key"
          type="button"
          class="igm-ref is-on is-extra"
          :title="`${c.label} · 取自项目图库（点一下移除）`"
          @click="unsetRef(c.key)"
        >
          <img v-if="c.url" :src="c.url" alt="" />
          <span v-else class="igm-ref-ph">无图</span>
          <span class="igm-ref-del">×</span>
          <span class="igm-ref-lb">{{ c.label }}</span>
        </button>

        <!-- 本地上传的：没有主体名，提示词里只说"一张参考图" -->
        <button
          v-for="u in uploadRefs"
          :key="u.key"
          type="button"
          class="igm-ref is-on is-upload"
          :title="`${u.label} · 本地上传（点一下移除）`"
          @click="unsetRef(u.key)"
        >
          <img :src="u.url" alt="" />
          <span class="igm-ref-del">×</span>
          <span class="igm-ref-lb">{{ u.label }}</span>
        </button>

        <span v-if="!allRefs.length" class="muted igm-refs-empty">
          还没有参考图：可以勾上面的候选，也可以从项目图库挑、或上传一张
          <InfoTip
            size="sm"
            :width="300"
            text="参考图是「照着谁画」：主体登记里的参考图、设定图、场景总图都能选；一张都不选就是纯文生图。"
          />
        </span>
      </div>
      <div v-if="allRefs.length" class="muted igm-refs-note">
        已选 {{ allRefs.length }} 张（都不勾 = 不参考，纯文生图）
      </div>
    </div>

    <n-alert v-if="images.lastError" type="error" :bordered="false" style="margin-top: 12px">
      {{ images.lastError }}
    </n-alert>

    <template #footer>
      <div class="row" style="justify-content: space-between">
        <div class="row" style="gap: 8px">
          <n-button
            v-if="props.directUse && props.directUseBaseUrl === activeBaseUrl"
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
          <n-button type="primary" :disabled="!blob" @click="confirm">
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
  font-size: 12px;
  color: var(--muted, var(--muted));
}
.igm-tip {
  font-size: 12px;
  line-height: 1.4;
  flex: 1 1 240px;
}
.igm-preview {
  display: flex;
  gap: 12px;
  margin-bottom: 12px;
}
.igm-col {
  min-width: 0;
}
.igm-cap {
  font-size: 12px;
}
.igm-ph {
  width: 128px;
  height: 128px;
  border-radius: 8px;
  background: var(--panel-3);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}
.igm-ph img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.igm-ph-note {
  font-size: 12px;
  padding: 0 8px;
  text-align: center;
  line-height: 1.5;
}
/* 底图的三颗小动作：不抢眼，但要一直看得见 —— 它们原来根本不存在 */
.igm-base-acts {
  display: flex;
  gap: 6px;
  margin-top: 4px;
  width: 128px;
  flex-wrap: wrap;
}
.igm-base-acts button {
  border: none;
  background: none;
  padding: 0;
  font-size: 11px;
  color: var(--accent);
  cursor: pointer;
}
.igm-base-acts button:hover {
  text-decoration: underline;
}
.igm-base {
  margin-bottom: 10px;
}
.igm-base-head {
  margin-bottom: 4px;
}
.igm-base-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.igm-refs {
  margin-top: 10px;
}
.igm-refs-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 6px;
  flex-wrap: wrap;
}
.igm-refs-tip {
  font-size: 11.5px;
  flex: 1 1 260px;
}
.igm-refs-acts {
  display: flex;
  gap: 8px;
  margin-left: auto;
}
.igm-refs-acts button {
  border: none;
  background: none;
  padding: 0;
  font-size: 11.5px;
  color: var(--accent);
  cursor: pointer;
}
.igm-refs-acts button:hover {
  text-decoration: underline;
}
.igm-refs-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.igm-refs-empty {
  font-size: 11.5px;
  line-height: 1.6;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.igm-ref {
  position: relative;
  width: 74px;
  padding: 0;
  border: 1px solid var(--line, var(--line-strong));
  border-radius: 8px;
  background: #fff;
  overflow: hidden;
  cursor: pointer;
  opacity: 0.55;
  transition: opacity 0.12s, border-color 0.12s, box-shadow 0.12s;
}
.igm-ref:hover {
  opacity: 0.85;
}
.igm-ref.is-on {
  opacity: 1;
  border-color: var(--accent, var(--accent));
  box-shadow: 0 0 0 1px var(--accent, var(--accent)) inset;
}
/* 额外挑的 / 上传的：左上角一颗 ×，说明"再点一下就撤掉" */
.igm-ref-del {
  position: absolute;
  left: 2px;
  top: 2px;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  background: rgb(0 0 0 / 55%);
  color: #fff;
  font-size: 11px;
  line-height: 15px;
  text-align: center;
}
.igm-ref img,
.igm-ref-ph {
  display: block;
  width: 100%;
  height: 62px;
  object-fit: cover;
  background: var(--panel-3);
}
.igm-ref-ph {
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  color: var(--muted, var(--muted));
}
.igm-ref-lb {
  display: block;
  font-size: 11px;
  line-height: 1.5;
  padding: 1px 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.igm-refs-note {
  font-size: 11.5px;
  margin-top: 5px;
}

/* AI 写提示词（标题行的「AI 写」按钮由统一组件 common/AiWrite 渲染） */
.igm-prompt-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 4px;
}
</style>
