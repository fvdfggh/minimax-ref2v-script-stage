<script setup lang="ts">
/**
 * 试拍台 —— 一条模板的全部动作都在这一屏。
 *
 * 之前「模板详情」和「生成」是两个一级 tab，可两边画的是同一个白模舞台：
 * 一个负责改站位、一个负责出片，人得来回跳；跳过去还看不到刚改的参数对不对。
 * 这里是同一个对象的两半：左边看画面/改内容，右边定条件/出片/判定。
 *
 * 左半「这条镜头长什么样」：
 *   白模模板 —— 站位、动作、机位，白模秒级反馈；
 *   提示词模板 —— 那句话就是它的全部，站位不是它的，是测试条件。
 * 「怎么验」不占单独一列：取证（条件 / 三条通道 / 试次 / 来源）折成
 * 正文底部一条带子，跑片两个按钮常在，展开才占地方；验收归页头「验收 0/2」。
 *
 * 已加入「模板」= 定版（listed），整屏只读，要改走「复制为新版本」；
 * 验证结论（status）由试次汇总，只管标签，不决定能不能改。
 */
import { computed, defineAsyncComponent, onActivated, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { NButton, NCheckbox, NInput, NPopover, NPopconfirm, NSelect, NSlider, useMessage } from 'naive-ui'
import TrialList from './TrialList.vue'
/** three.js 600KB：只有白模模板要用，别让整页背它 */
const WhiteStage = defineAsyncComponent(() => import('./WhiteStage.vue'))
import {
  CAMERA_CHOICES,
  CAST_LABEL,
  CAST_ORDER,
  MOTION_CHOICES,
  POSITION_PRESETS,
  LANE_LABEL,
  STATUS_LABEL,
  catLabel,
  checksFor,
  composeBrief,
  defaultFrame,
  kindMeta,
  laneOf,
  promptOf,
  recastTemplate,
  validateTemplate,
  type CheckKey,
  type ShotTemplate,
  type TemplateCastKind,
  type TemplateLane,
  type TemplateSlot,
  type TemplateTrial
} from '@/domain/shotTemplate'
import { CAST_SEED, castMemberOf, type TemplateCastMember } from '@/domain/templateCast'
import {
  buildTemplatePack,
  clipOfJob,
  clipSourceOf,
  templateRefs,
  trialSnapshot,
  type TemplateClipSource,
  type TemplateRefBlob
} from '@/domain/templateRun'
import { buildDirectorPackZip } from '@/domain/pack'
import { useShotTemplateStore } from '@/stores/shotTemplates'
import { useTemplateCastStore } from '@/stores/templateCast'
import { useImageStore } from '@/stores/images'
import { useRunStore } from '@/stores/run'
import { useWorkflowStore } from '@/stores/workflow'
import { useProviderStore } from '@/stores/provider'
import { useTemplatePromptEn } from '@/composables/useTemplatePromptEn'
import {
  applyTemplateStagePatch,
  buildTemplateStageMessages,
  type TemplateStagePatch
} from '@/core/llm/templateStage'
import { buildVideoStageMessages } from '@/core/llm/templateVideo'
import { buildTemplateWriteMessages, cleanTemplateText, type TemplateWriteField } from '@/core/llm/templateWrite'
import { buildTemplateJudgeMessages, parseJudgeReply, type TemplateJudgeReply } from '@/core/llm/templateJudge'
import AiWrite from '@/components/common/AiWrite.vue'
import { MAX_VIDEO_BYTES, assetKindOf, videoToFrames } from '@/core/storyMedia'
import {
  backendArchiveTemplateClips,
  backendTemplateAssetUrl,
  backendTemplateClipUrl,
  backendUploadTemplateAsset
} from '@/core/backend'
import type { ImageRef } from '@/stores/images'

const props = defineProps<{
  template: ShotTemplate
  /** 「谁来跑」由页面顶部运行栏统一提供；这里只读，不再各自挂下拉 */
  wfId?: string | null
  cfgId?: string | null
}>()
const emit = defineEmits<{
  /** 复制出新版本后，父组件把试拍台切到那一条 */
  open: [id: string]
  /** 主体（测试班子）是跨模板的条件，走抽屉改 */
  manageCast: []
}>()

const templates = useShotTemplateStore()
const cast = useTemplateCastStore()
const images = useImageStore()
const run = useRunStore()
const workflow = useWorkflowStore()
const provider = useProviderStore()
const message = useMessage()

const tpl = computed(() => props.template)
const readonly = computed(() => !!tpl.value.listed)
const isPrompt = computed(() => tpl.value.kind === 'prompt')
/** 两类模板的全部措辞从这里取，见 domain/shotTemplate 的 TEMPLATE_KINDS */
const kMeta = computed(() => kindMeta(tpl.value.kind))
const checks = computed(() => checksFor(tpl.value.kind))
const issues = computed(() => validateTemplate(tpl.value))
const checksReady = computed(() => checks.value.every((c) => tpl.value.checks[c.key]) && !issues.value.length)
const passed = computed(() => checks.value.filter((c) => tpl.value.checks[c.key]).length)

/* ── 取证：折进详情底部的一条带子 ─────────────────────────────────── */
/*
 * 原来这一整块是右边独立一列（判定 / 测试条件 / 出片 / 试次 / 来源证据）。
 * 它和正文平分横向空间，内容却只是这条模板的旁证 —— 一条模板的「取证」
 * 不该比模板本身还占地方。现在折成详情底部一行：条件摘要 + 试次数 +
 * 两个动作，点哪块展开哪块（同时只开一块）；验收勾选搬到页头「验收 0/2」，
 * 因为那是它唯一该出现的位置。
 */
const pane = ref<'cond' | 'trials' | 'ev' | null>(null)
function togglePane(k: 'cond' | 'trials' | 'ev'): void {
  pane.value = pane.value === k ? null : k
}
const judgeLine = computed(() => {
  const left = checks.value.filter((c) => !tpl.value.checks[c.key]).map((c) => c.label)
  const broken = issues.value.length ? [`${issues.value.length} 处结构问题`] : []
  const todo = [...left, ...broken]
  if (!todo.length) return readonly.value ? '两项都过了，已经在模板库里。' : '两项都过了，点右上「加入模板」即可收录。'
  return readonly.value ? `已收录，但还差 ${todo.join('、')}` : `还差 ${todo.join('、')}`
})
const members = computed<TemplateCastMember[]>(() => (cast.items.length ? cast.items : CAST_SEED))

/* ── 载入与产物回收 ───────────────────────────────────────────────── */

/**
 * 两个生命周期都挂：keep-alive 缓存时走 activated，条件渲染新建出来时只有 mounted。
 * 只挂一个，换个入口就静默不执行 —— 而这里的失败是「产物没进剧本台」，不报错、看不见。
 */
function boot(): void {
  void templates.load()
  void cast.load()
  void run.load().catch(() => undefined)
  void workflow.load().catch(() => undefined)
  // 英文终稿要现场译时靠它：这一页没有模型供应商的其它入口，自己读一次
  if (!provider.providers.length) void provider.load().catch(() => undefined)
  void archiveTrials()
}
onMounted(boot)
onActivated(boot)

/* ── 编辑：一次 debounce，离开时补一次 ────────────────────────────── */

let saveTimer: ReturnType<typeof setTimeout> | null = null

function commit(): void {
  if (readonly.value) return
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    templates.save(tpl.value)
  }, 260)
}

/**
 * 镜头线 / 动作线 —— 剧本台选用这条模板时，按它决定填「镜头描述」还是「画面描述」。
 *
 * 库导入的 284 条已经带好归属；这里只给人改**自建**模板用：一句话到底在写机位
 * 还是写人身，只有写的人知道，不能拿分类猜 —— 两条线的分类表里都有 `combo`。
 */
function setLane(next: TemplateLane): void {
  if (readonly.value || tpl.value.kind !== 'prompt') return
  if (laneOf(tpl.value) === next) return
  tpl.value.lane = next
  commit()
}

onBeforeUnmount(() => {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
    templates.save(tpl.value)
  }
})

/* ── 提示词模板：一句话 / 画面描述 / 人数档 ──────────────────────── */

const lineCount = computed(() => tpl.value.line.trim().length)

function onLine(value: string): void {
  tpl.value.line = value
  commit()
}

function onFrame(value: string): void {
  tpl.value.frame = value
  commit()
}

function onCast(value: TemplateCastKind): void {
  recastTemplate(tpl.value, value)
  commit()
}

/**
 * 白模的人数不是选项，是槽位数量的结果。
 *
 * 这里不给 disabled（灰按钮点不动，也问不出原因），而是可点 + 一句话
 * 说明去哪儿改 —— 同一个位置、同一个控件，只有「能不能改」不同。
 */
function onCastLocked(): void {
  message.info(
    `白模模板的人数由槽位决定（现在 ${tpl.value.stage.slots.length} 个），在右栏加减槽位就是换人数`
  )
}

function resetFrame(): void {
  tpl.value.frame = defaultFrame(tpl.value.cast, tpl.value.stage.group?.n)
  commit()
}

/* ── 提示词模板：AI 写指令 / 画面描述 ────────────────────────────── */

/*
 * 和剧本台那两颗 ✨ 同一条路：一次只写一个字段，写进原输入框。
 *
 * 两条都不让人名、地点、光混进来 —— 模板要跨项目复用，写死「苏禾在雨里」
 * 这条模板就只能在那一集用了。提示词正文若已被手改（locked），这里改了
 * 也不会进提交，所以写完要明确提醒一次，而不是让人以为已经生效。
 */
const aiTextBusy = ref<'' | TemplateWriteField>('')

const AI_TEXT_PRESETS: Record<TemplateWriteField, string[]> = {
  line: ['固定机位，不要运动', '只给一种运镜：缓推近', '写人的动作，不写机位'],
  frame: ['只改站位与景别，不写光', '让主体彼此不遮挡', '按当前人数档重写']
}

async function aiWriteText(field: TemplateWriteField, brief: string): Promise<void> {
  const t = tpl.value
  if (t.kind !== 'prompt' || readonly.value || aiTextBusy.value) return
  if (!provider.ready) {
    message.warning('AI 写模板要先在「设置 → 模型」里配一个供应商')
    return
  }
  aiTextBusy.value = field
  try {
    const [system, user] = buildTemplateWriteMessages({
      field,
      lane: laneOf(t),
      name: t.name,
      cast: t.cast,
      groupN: t.stage.group?.n,
      line: t.line,
      current: field === 'line' ? t.line : t.frame || defaultFrame(t.cast, t.stage.group?.n),
      requirement: brief.trim() || undefined
    })
    const raw = await provider.callText([system, user], {
      temperature: 0.6,
      label: `写模板${field === 'line' ? '指令' : '画面描述'} · ${t.name}`
    })
    const text = cleanTemplateText(raw)
    if (!text) throw new Error('模型没写出内容，换一句要求再试一次')
    if (field === 'line') t.line = text
    else t.frame = text
    commit()
    message.success(field === 'line' ? '指令已写入' : '画面描述已写入')
    if (t.prompt.locked) {
      message.warning('提示词正文是手改的，这里改了它不会跟着变；要同步就点提示词卡里的「还原」', {
        duration: 9000
      })
    }
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e), { duration: 9000 })
  } finally {
    aiTextBusy.value = ''
  }
}

/* ── 白模模板：槽位 / 机位 ────────────────────────────────────────── */

const profileOptions = computed(() =>
  members.value
    .filter((m) => m.id !== 'p5')
    .map((m) => ({ label: `${m.name}${m.refs.length ? ' · 有图' : ''}`, value: m.id }))
)
const positionOptions = POSITION_PRESETS.map((p) => ({ label: p.label, value: p.id }))
const motionOptions = MOTION_CHOICES.map((m) => ({ label: m.label, value: m.id }))
const cameraOptions = CAMERA_CHOICES.map((c) => ({ label: `${c.group} · ${c.label}`, value: c.id }))

function positionId(slot: TemplateSlot): string {
  let best = POSITION_PRESETS[0]
  let bestDistance = Infinity
  for (const preset of POSITION_PRESETS) {
    const d = Math.hypot(preset.x - slot.x, preset.z - slot.z)
    if (d < bestDistance) {
      best = preset
      bestDistance = d
    }
  }
  return best.id
}

function setProfile(slot: TemplateSlot, profileId: string): void {
  slot.profileId = profileId
  commit()
}

function setPosition(slot: TemplateSlot, id: string): void {
  const preset = POSITION_PRESETS.find((p) => p.id === id)
  if (!preset) return
  slot.x = preset.x
  slot.z = preset.z
  commit()
}

function setMotion(slot: TemplateSlot, motion: string): void {
  slot.motion = motion as TemplateSlot['motion']
  commit()
}

function toggleSpeak(slot: TemplateSlot): void {
  slot.speak = !slot.speak
  commit()
}

function setCameraMove(move: string): void {
  tpl.value.camera.move = move as ShotTemplate['camera']['move']
  commit()
}

function setDuration(value: number): void {
  tpl.value.stage.durationSec = value
  commit()
}

function setFov(value: number): void {
  tpl.value.camera.fov = value
  commit()
}

function setGroupCount(value: number): void {
  const group = tpl.value.stage.group
  if (!group) return
  /*
   * 默认画面描述里写着人数（「背景约 6 人」）。还是默认句时跟着改，
   * 否则白模里 6 个人、提示词里说 8 个 —— 这种不一致模型不会报错，只会照错的演。
   */
  const wasDefault = tpl.value.frame.trim() === defaultFrame(tpl.value.cast, group.n).trim()
  group.n = value
  if (wasDefault || !tpl.value.frame.trim()) {
    tpl.value.frame = defaultFrame(tpl.value.cast, value)
  }
  commit()
}

function setGroupSpread(value: number): void {
  if (!tpl.value.stage.group) return
  tpl.value.stage.group.spread = value
  commit()
}

/* ── 白模搭景：一句话让 AI 改站位 / 动作 / 机位 / 时长 ────────────── */

const stageAsk = ref('')
const stageBusy = ref(false)
/** 上一轮 AI 改动的快照：一次只留一轮，够用来反悔 */
const stageUndo = ref<{ tplId: string; snapshot: string } | null>(null)

watch(
  () => tpl.value.id,
  () => {
    stageAsk.value = ''
    stageUndo.value = null
  }
)

function snapshotStage(t: ShotTemplate): string {
  return JSON.stringify({ cast: t.cast, stage: t.stage, camera: t.camera, frame: t.frame, prompt: t.prompt })
}

async function askStage(): Promise<void> {
  const t = tpl.value
  const ask = stageAsk.value.trim()
  if (t.kind !== 'white') return
  if (!ask) {
    message.info('先说一句要怎么改：比如「让苏禾退到后景、转向画面右侧；机位改成缓缓推近，时长 6 秒」')
    return
  }
  if (!provider.ready) {
    message.warning('AI 改白模要先在「设置 → 模型」里配一个供应商')
    return
  }
  stageBusy.value = true
  try {
    const [system, user] = buildTemplateStageMessages(t, members.value, ask)
    const patch = await provider.callJson<TemplateStagePatch>([system, user], {
      temperature: 0.2,
      label: `白模搭景 · ${t.name}`
    })
    const snapshot = snapshotStage(t)
    const result = applyTemplateStagePatch(t, patch, members.value)
    if (!result.changes.length) {
      message.warning(
        [patch.summary, ...result.warnings, result.notes].filter(Boolean).join('；') ||
          'AI 没给出可执行的改动，换个说法再试一次',
        { duration: 9000 }
      )
      return
    }
    stageUndo.value = { tplId: t.id, snapshot }
    templates.save(t)
    const warn = result.warnings.length ? `（跳过 ${result.warnings.length} 处：${result.warnings.join('；')}）` : ''
    message.success(`AI 已改：${result.changes.join('；')}${warn}`, { duration: 8000 })
    if (result.notes) message.info(result.notes, { duration: 9000 })
    if (t.prompt.locked) {
      message.warning('提示词正文是手改的，白模改了它不会跟着变；要同步就点提示词卡里的「还原」', {
        duration: 9000
      })
    }
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e), { duration: 12000 })
  } finally {
    stageBusy.value = false
  }
}

/* ── 视频转白模：传一段参考视频，按画面还原站位 / 动作 / 机位 ────── */

const videoInput = ref<HTMLInputElement | null>(null)
const videoBusy = ref(false)
const videoStatus = ref('')

function pickVideo(): void {
  if (videoBusy.value || stageBusy.value) return
  videoInput.value?.click()
}

async function onVideoPicked(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0] ?? null
  // 清空 value：连续选同一个文件也要再触发一次 change
  input.value = ''
  if (file) await convertVideo(file)
}

/**
 * 抽帧 → 视觉模型还原 → 落成与「一句改白模」同一份补丁。
 *
 * 不是逐帧动作捕捉：白模只有离散词表，能还原的是人数、相对站位、朝向、
 * 这一段最主要的动作与运镜。原视频不上传，帧在本地抽完直接发给模型。
 */
async function convertVideo(file: File): Promise<void> {
  const t = tpl.value
  if (t.kind !== 'white' || readonly.value) return
  if (!provider.ready) {
    message.warning('视频转白模要先在「设置 → 模型」里配一个供应商')
    return
  }
  if (assetKindOf(file) !== 'video') {
    message.warning('只收视频：mp4 / webm / mov / m4v')
    return
  }
  if (file.size > MAX_VIDEO_BYTES) {
    message.warning(`视频超过 ${Math.round(MAX_VIDEO_BYTES / 1048576)} MB，先压一下再传`)
    return
  }
  videoBusy.value = true
  videoStatus.value = '读视频、抽帧…'
  try {
    const { frames, duration, times } = await videoToFrames(file, 6)
    if (!frames.length) throw new Error('这个视频抽不出画面，换一个 mp4(H.264) 再试')
    videoStatus.value = `已抽 ${frames.length} 帧 · AI 还原站位与机位…`
    const [system, user] = buildVideoStageMessages(t, members.value, { frames, duration, times })
    const patch = await provider.callJson<TemplateStagePatch>([system, user], {
      temperature: 0.2,
      label: `视频转白模 · ${t.name}`
    })
    const snapshot = snapshotStage(t)
    const result = applyTemplateStagePatch(t, patch, members.value)
    if (!result.changes.length) {
      message.warning(
        [patch.summary, ...result.warnings, result.notes].filter(Boolean).join('；') ||
          '没从视频里还原出可执行的改动，换一段动作更清楚的视频再试',
        { duration: 9000 }
      )
      return
    }
    stageUndo.value = { tplId: t.id, snapshot }
    templates.save(t)
    const warn = result.warnings.length ? `（跳过 ${result.warnings.length} 处：${result.warnings.join('；')}）` : ''
    message.success(`已按视频还原：${result.changes.join('；')}${warn}`, { duration: 9000 })
    if (result.notes) message.info(result.notes, { duration: 9000 })
    if (t.prompt.locked) {
      message.warning('提示词正文是手改的，白模改了它不会跟着变；要同步就点提示词卡里的「还原」', {
        duration: 9000
      })
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    // 纯文本模型收到 image_url 的报错措辞各家不同，统一翻成「换个能看图的模型」
    if (/image|vision|video|multimodal|视觉|图片|unsupported.*content|content.*type/i.test(msg)) {
      message.error(
        `当前模型「${provider.current?.model ?? ''}」可能不支持读图：${msg}。到「设置 → 模型」换成支持视觉输入的模型再试。`,
        { duration: 12000 }
      )
    } else {
      message.error(msg, { duration: 12000 })
    }
  } finally {
    videoBusy.value = false
    videoStatus.value = ''
  }
}

function undoStage(): void {
  const u = stageUndo.value
  if (!u || u.tplId !== tpl.value.id) return
  const snap = JSON.parse(u.snapshot) as Pick<ShotTemplate, 'cast' | 'stage' | 'camera' | 'frame' | 'prompt'>
  tpl.value.cast = snap.cast
  tpl.value.stage = snap.stage
  tpl.value.camera = snap.camera
  tpl.value.frame = snap.frame
  tpl.value.prompt = snap.prompt
  stageUndo.value = null
  templates.save(tpl.value)
  message.success('已撤回上次 AI 改动')
}

/* ── 提交 prompt ──────────────────────────────────────────────────── */

/*
 * 两层，别混：
 *   · 中文（tpl.prompt.text）= **看的那一份**，人在界面上读、改、比对；
 *   · 英文（拼出来的）        = **交的那一份**。
 *
 * 英文不是独立文件：段名/summary/retention/N-A 是常量，主体外观在主体模块里，
 * 只有「镜头一句」和「手改过的画面描述」是词条。所以中文改了只需要重译
 * 那一两个词条，固定段落永远现拼 —— 界面显示的永远和要交的一致。
 */
const promptText = computed(() => promptOf(tpl.value, members.value))
const promptView = ref<'zh' | 'en'>('zh')

const pe = useTemplatePromptEn()
const enState = computed(() => pe.stateOf(tpl.value))
const enText = computed(() => pe.textOf(tpl.value))
const enMissing = computed(() => pe.missingOf(tpl.value))
const enLeftovers = computed(() => pe.leftoversOf(tpl.value))
const translating = computed(() => pe.translatingId.value === tpl.value.id)
const enHint = computed(() => {
  if (enState.value === 'missing') return `还缺 ${enMissing.value.length} 个词条 · 提交前补一下`
  if (enState.value === 'stale') return '中文改过了 · 词条要重译'
  return '英文终稿 · 固定段落 + 已译词条'
})

function onPrompt(value: string): void {
  tpl.value.prompt.text = value
  tpl.value.prompt.locked = true
  commit()
}

function resetPrompt(): void {
  tpl.value.prompt.locked = false
  tpl.value.prompt.text = composeBrief(tpl.value, members.value)
  commit()
}

async function translatePrompt(force = false): Promise<void> {
  try {
    await pe.translate(tpl.value, { force })
    message.success(
      force
        ? '已重译：出片交的是这一份（主体英文是班子里共用的，这一下也会一并刷新）'
        : '已补齐英文词条：出片交的是这一份',
      { duration: force ? 6000 : 3000 }
    )
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e), { duration: 12000 })
  }
}

/* ── 上场的人 ─────────────────────────────────────────────────────── */

const onSet = computed<TemplateCastMember[]>(() => {
  const ids = [...new Set(tpl.value.stage.slots.filter((s) => s.role !== 'extra').map((s) => s.profileId))]
  return ids.map((id) => castMemberOf(members.value, id))
})
const refReady = computed(() => onSet.value.filter((m) => m.refs.length).length)

/* ── 验收 / 收录 ──────────────────────────────────────────────────── */

function toggleCheck(key: CheckKey, value: boolean): void {
  tpl.value.checks[key] = value
  commit()
}

function listTemplate(): void {
  // 用当前班子拼：不传的话会掉回内置班子，收录的那一刻正文就和人看到的不一样了
  tpl.value.prompt.text = promptOf(tpl.value, members.value)
  templates.setListed(tpl.value.id, true)
  message.success('已加入「模板」：这条之后只读，要改请复制新版本')
}

function unlistTemplate(): void {
  templates.setListed(tpl.value.id, false)
  message.success('已移回「验证中」：可以继续改、继续跑')
}

function makeCopy(): void {
  const copy = templates.duplicate(tpl.value.id)
  if (!copy) return
  message.success('已复制为新版本，改完再加入模板')
  emit('open', copy.id)
}

async function remove(): Promise<void> {
  const name = tpl.value.name
  await templates.remove(tpl.value.id)
  message.success(`已删除「${name}」，名下产物一并清掉`)
}

/* ── 产物落盘 ─────────────────────────────────────────────────────── */

const busy = ref<'' | 'white' | 'record' | 'frame' | 'video'>('')

async function uploadArtifact(dataUrl: string, name: string): Promise<string> {
  const blob = await (await fetch(dataUrl)).blob()
  const ext = blob.type.includes('jpeg') ? 'jpg' : 'png'
  const fileName = await backendUploadTemplateAsset(`${name}.${ext}`, blob)
  return backendTemplateAssetUrl(fileName)
}

async function uploadBlob(blob: Blob, name: string): Promise<string> {
  const ext = blob.type.includes('jpeg') ? 'jpg' : blob.type.includes('webp') ? 'webp' : 'png'
  const fileName = await backendUploadTemplateAsset(`${name}.${ext}`, blob)
  return backendTemplateAssetUrl(fileName)
}

/** 试次底稿与批量共用一份（`trialSnapshot`），否则两条路的 setup 指纹会各写一套 */
function trialBase(prompt: string): Omit<TemplateTrial, 'verdict' | 'faults' | 'note'> | null {
  return trialSnapshot(tpl.value, tpl.value.cast, members.value, prompt)
}

async function refBlobs(t: ShotTemplate): Promise<{ refs: ImageRef[]; plan: TemplateRefBlob[] }> {
  const plan = templateRefs(t, members.value)
  const refs: ImageRef[] = []
  const out: TemplateRefBlob[] = []
  for (const row of plan) {
    const member = castMemberOf(members.value, row.memberId)
    const first = member.refs[0]
    if (!first) continue
    const resp = await fetch(cast.refUrl(first), { cache: 'no-store' })
    if (!resp.ok) throw new Error(`读不到 ${member.name} 的参考图（HTTP ${resp.status}）`)
    const blob = await resp.blob()
    refs.push({ blob })
    out.push({ memberId: row.memberId, memberName: member.name, pictureN: row.pictureN, fileName: first.fileName, blob })
  }
  return { refs, plan: out }
}

/* ── ① 白模抽帧 ───────────────────────────────────────────────────── */

const stage = ref<{
  captureAt: (times: number[], width?: number) => string[]
  record: (options?: {
    width?: number
    fps?: number
    onProgress?: (sec: number) => void
  }) => Promise<{ blob: Blob; ext: 'mp4' | 'webm' } | null>
} | null>(null)
const whiteFrames = ref<string[]>([])
/** 录制进度（已录到第几秒）：实时录制要几秒，按钮上得看得见它在动 */
const recordSec = ref(0)

async function captureWhite(): Promise<void> {
  const t = tpl.value
  if (t.kind !== 'white') return
  const shot = stage.value
  const step = t.stage.durationSec
  const raw = shot?.captureAt([0, step * 0.5, Math.max(0, step - 0.05)], 960) ?? []
  if (!raw.length) {
    message.warning('白模还没准备好，稍等一下再抽')
    return
  }
  busy.value = 'white'
  try {
    const urls: string[] = []
    for (const [i, dataUrl] of raw.entries()) {
      urls.push(await uploadArtifact(dataUrl, `white_${t.id}_${Date.now().toString(36)}_${i}`))
    }
    whiteFrames.value = urls
    // 白模抽帧是本地画布，不发给任何模型；试次里记「将来会交的那一份」
    const base = trialBase(pe.textOf(t) || promptText.value)
    if (base) {
      templates.addTrial(t.id, {
        ...base,
        frames: urls,
        cover: urls[1] ?? urls[0],
        verdict: 'unknown',
        faults: [],
        note: '白模抽帧：首 / 中 / 尾'
      })
    }
    message.success('已抽 3 帧，写进试次')
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e))
  } finally {
    busy.value = ''
  }
}

/* ── ①b 白模预演录像 ─────────────────────────────────────────────── */

/**
 * 录一段整镜的白模预演，落进试次当「参考视频」的产物。
 *
 * 与抽 3 帧同一条路数：本地画布里的灰模，不发给任何模型、不花额度。
 * 代价只有一个 —— **实时**，录 5 秒就是 5 秒，所以按钮上要显示进度，
 * 否则用户会以为卡住了。
 */
async function recordWhite(): Promise<void> {
  const t = tpl.value
  if (t.kind !== 'white') return
  const shot = stage.value
  if (!shot) {
    message.warning('白模还没准备好，稍等一下再录')
    return
  }
  busy.value = 'record'
  recordSec.value = 0
  try {
    const out = await shot.record({
      width: 960,
      fps: 24,
      onProgress: (sec) => {
        recordSec.value = sec
      }
    })
    if (!out) throw new Error('白模还没准备好，稍等一下再录')
    const stamp = Date.now().toString(36)
    const fileName = await backendUploadTemplateAsset(
      `white_previs_${t.id}_${stamp}.${out.ext}`,
      out.blob
    )
    const url = backendTemplateAssetUrl(fileName)
    /*
     * 顺手留一张首帧静图。录像在卡片上直接播；某些浏览器不给自动播，
     * 或者文件被清掉了，封面还能退回到这一帧，不至于整张卡变空白。
     */
    let coverUrl = ''
    try {
      const still = shot.captureAt([0], 960)[0]
      if (still) coverUrl = await uploadArtifact(still, `white_previs_${t.id}_${stamp}_f0`)
    } catch {
      /* 静帧拿不到不影响录像：卡片有录制态就播，没有就退回标题占位 */
    }
    const base = trialBase(pe.textOf(t) || promptText.value)
    if (base) {
      templates.addTrial(t.id, {
        ...base,
        whiteClip: url,
        cover: coverUrl || undefined,
        verdict: 'unknown',
        faults: [],
        note: `白模预演录像 · ${t.stage.durationSec.toFixed(1)}s 整镜`
      })
    }
    message.success('已录下整镜白模预演，写进试次：可以当「参考视频」用', { duration: 4200 })
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e), { duration: 7000 })
  } finally {
    busy.value = ''
    recordSec.value = 0
  }
}

/* ── ② 首帧 ───────────────────────────────────────────────────────── */

const cover = computed(() => tpl.value.trials.find((tr) => tr.cover)?.cover ?? '')
/** 最近一次录下的白模预演：产物区贴出来给用户当场看一眼走得对不对 */
const lastWhiteClip = computed(() => tpl.value.trials.find((tr) => tr.whiteClip)?.whiteClip ?? '')

async function generateFrame(): Promise<void> {
  const t = tpl.value
  busy.value = 'frame'
  try {
    // 出首帧也是「交出去」的一次：同样用手里的英文终稿，不是界面上的中文
    const prompt = await pe.ensureForSubmit(t)
    const { refs } = await refBlobs(t)
    const blob = await images.generate({
      prompt,
      refs,
      task: { label: `模板首帧 · ${t.name}` }
    })
    const url = await uploadBlob(blob, `frame_${t.id}_${Date.now().toString(36)}`)
    const base = trialBase(prompt)
    if (base) {
      templates.addTrial(t.id, {
        ...base,
        cover: url,
        verdict: 'unknown',
        faults: [],
        note: `首帧 · 参考图 ${refs.length} 张`
      })
    }
    message.success('首帧已出，写进试次')
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e), { duration: 9000 })
  } finally {
    busy.value = ''
  }
}

/* ── ③ 视频 ───────────────────────────────────────────────────────── */

/*
 * 「谁来跑」：工作流 + 运行配置都由页面顶部运行栏统一提供。
 * 试拍台只读这两个值 —— 之前这里各挂一套下拉，和批次看板、交付页各存一份，
 * 现在收敛到一条顶部运行栏，三处看的是同一套。
 */
const wf = computed(() => workflow.templates.find((w) => w.id === props.wfId) ?? null)
const cfg = computed(() => run.configs.find((c) => c.id === props.cfgId) ?? null)

const videoBlockers = computed(() => {
  const out: string[] = []
  if (!wf.value) out.push('没有选工作流：运行台顶部先选一份（只用来给这一跑起名）')
  if (!cfg.value) out.push('没有运行配置：运行台 → 配置里新建一套（地址 + 显卡）')
  /*
   * 交的是英文终稿。没译过就得现译，而现译要模型供应商 —— 缺它的时候
   * 按钮应该直接说清楚原因，而不是点下去再报「未配置模型供应商」。
   * 手填过英文的（enState=ok）不受这条限制。
   */
  if (enState.value !== 'ok' && !provider.ready) {
    out.push('这一条还没有英文终稿：先去设置里配模型供应商，或在「英文 · 提交」里直接把英文贴进来')
  }
  return out
})

async function submitVideo(): Promise<void> {
  const t = tpl.value
  const w = wf.value
  const c = cfg.value
  if (!w || !c || videoBlockers.value.length) return
  busy.value = 'video'
  try {
    /*
     * 交的是**英文终稿**（界面上那份中文只是给人看的）。
     * 没译过 / 中文改过就在这儿译一次；译不出来直接抛 —— 宁可提交不了，
     * 也不能把中文悄悄交上去：那样试次记的实验条件就是假的。
     */
    const prompt = await pe.ensureForSubmit(t)
    const { plan } = await refBlobs(t)
    const built = await buildDirectorPackZip(
      buildTemplatePack({ tpl: t, prompt, refs: plan, width: 864, height: 480 })
    )
    const job = await run.submit({
      // 空 episodeId：不绑任何一集的缓存目录，模板试拍自成一份，绝不盖掉正片的段缓存
      episodeId: '',
      episodeName: `模板试拍_${t.id}`,
      templateName: w.name,
      timeline: built.timeline,
      packBlob: built.blob,
      config: c
    })
    const base = trialBase(prompt)
    if (base) {
      // 成片按段取：这一镜的唯一一段就写在 index 0 的缓存槽里，不导出、不拼接
      const clip = job.directorNodeId ? clipOfJob(job, 0, '') : undefined
      templates.addTrial(t.id, {
        ...base,
        runId: job.promptId,
        clip,
        verdict: 'unknown',
        faults: [],
        note:
          `已提交：${w.name} · ${job.promptId.slice(0, 8)}…　${built.warnings[0] ?? ''}`.trim() +
          (clip ? '' : '（没认出导演节点，取不到成片）')
      })
    }
    message.success('已提交。跑完点试次左边的「收」，这一段就存进剧本台', { duration: 8000 })
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e), { duration: 12000 })
  } finally {
    busy.value = ''
  }
}

/* ── 收产物 ───────────────────────────────────────────────────────── */

const archiving = ref(false)
const clipError = ref<Record<string, string>>({})

async function archiveTrials(only?: TemplateTrial[], force = false): Promise<void> {
  if (archiving.value) return
  templates.load()
  const id = tpl.value.id
  const pool = (only ?? tpl.value.trials).filter((t) => !!t.clip && (!t.video || force))
  if (!pool.length) return

  archiving.value = true
  try {
    const sources = pool.map((t) => clipSourceOf(t)).filter((s): s is TemplateClipSource => s !== null)
    if (!sources.length) return
    const res = await backendArchiveTemplateClips(sources, force)
    // saved + unchanged 都要写回：unchanged 说明片子早就在本机，只是这条试次还没记文件名
    const done = [...res.saved, ...res.unchanged]
    const patches = done.map((s) => ({ tplId: id, trialId: s.id, patch: { video: s.fileName } }))
    if (patches.length) templates.patchTrials(patches)
    for (const s of done) delete clipError.value[s.id]
    for (const f of res.failed) if (f.id) clipError.value[f.id] = `收不下来：${f.reason}`
  } catch (e) {
    // 后端没起 / 老版本没有这个接口：标在试次上，不弹窗打断
    const msg = e instanceof Error ? e.message : String(e)
    for (const t of pool) clipError.value[t.id] = `收不下来：${msg}`
  } finally {
    archiving.value = false
  }
}

/** 换一条模板就顺手收一下它的产物；没跑完的会失败，静默留着下次再收 */
watch([() => tpl.value.id, () => templates.items.length], () => {
  void archiveTrials()
})

/* ── 判定 ─────────────────────────────────────────────────────────── */

/* 判定与失败原因不是内容编辑：走 setTrialVerdict，不刷 updatedAt（卡片不跳位置） */
function setVerdict(trial: TemplateTrial, verdict: TemplateTrial['verdict']): void {
  templates.setTrialVerdict(tpl.value.id, trial.id, { verdict })
}

function toggleFault(trial: TemplateTrial, fault: string): void {
  const faults = trial.faults.includes(fault)
    ? trial.faults.filter((f) => f !== fault)
    : [...trial.faults, fault]
  templates.setTrialVerdict(tpl.value.id, trial.id, { faults })
}

/* ── 试次：AI 判片（抽帧 → 视觉模型粗判） ─────────────────────────── */

/*
 * 判的是「这条模板被演出来没有」，不是片子好不好看。和「传视频转白模」
 * 同一条取帧路：片子在本机读、帧在本地抽，只把几帧发给模型。
 *
 * 结果只写判档与故障点 —— 这两项在界面上本来就由人填、也随时能改；
 * 理由只当提示弹一次，不覆盖试次的 note（那是这一跑做了什么，不是评价）。
 * 没有可读画面（只有 ComfyUI 缓存坐标、还没收）时不出现这颗按钮。
 */
const judgingTrial = ref('')

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('读图失败'))
    reader.readAsDataURL(blob)
  })
}

async function urlToDataUrl(url: string): Promise<string> {
  if (url.startsWith('data:')) return url
  const resp = await fetch(url, { cache: 'no-store' })
  if (!resp.ok) throw new Error(`读不到这张图（HTTP ${resp.status}）`)
  return blobToDataUrl(await resp.blob())
}

/** 片子按时间抽 6 帧；白模录像与 AI 成片走同一条 —— 判的都是"动作连起来对不对" */
async function clipFrames(url: string): Promise<string[]> {
  const resp = await fetch(url, { cache: 'no-store' })
  if (!resp.ok) throw new Error(`读不到这条片子（HTTP ${resp.status}）`)
  const { frames } = await videoToFrames(await resp.blob(), 6)
  return frames
}

async function framesForTrial(trial: TemplateTrial): Promise<string[]> {
  if (trial.video) {
    const frames = await clipFrames(backendTemplateClipUrl(trial.video))
    if (frames.length) return frames
  }
  if (trial.whiteClip) {
    const frames = await clipFrames(trial.whiteClip)
    if (frames.length) return frames
  }
  const urls = [...(trial.frames ?? []), trial.cover ?? ''].filter(Boolean).slice(0, 6)
  return Promise.all(urls.map(urlToDataUrl))
}

const JUDGE_LABEL: Record<TemplateJudgeReply['verdict'], string> = {
  pass: '过',
  usable: '可用',
  fail: '挂'
}

async function judgeTrial(trial: TemplateTrial): Promise<void> {
  const t = tpl.value
  if (judgingTrial.value) return
  if (!provider.ready) {
    message.warning('AI 判片要先在「设置 → 模型」里配一个供应商')
    return
  }
  judgingTrial.value = trial.id
  try {
    const frames = await framesForTrial(trial)
    if (!frames.length) throw new Error('这一条没有可读的画面：先收片子，或抽 3 帧')
    const [system, user] = buildTemplateJudgeMessages(t, frames)
    const raw = await provider.callJson<unknown>([system, user], {
      temperature: 0.2,
      label: `AI 判片 · ${t.name}`
    })
    const result = parseJudgeReply(raw)
    templates.setTrialVerdict(t.id, trial.id, { verdict: result.verdict, faults: result.faults })
    const faults = result.faults.length ? ` · ${result.faults.join('、')}` : ''
    message.success(`AI 判：${JUDGE_LABEL[result.verdict]}${faults}（可以再手改）`, { duration: 7000 })
    if (result.reason) message.info(`AI：${result.reason}`, { duration: 12000 })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    // 和「传视频转白模」同一类报错：模型可能读不了图，别让人以为是片子坏了
    if (/image|vision|video|multimodal|视觉|图片|unsupported.*content|content.*type/i.test(msg)) {
      message.error(
        `当前模型「${provider.current?.model ?? ''}」可能不支持读图：${msg}。到「设置 → 模型」换成支持视觉输入的模型再试。`,
        { duration: 12000 }
      )
    } else {
      message.error(msg, { duration: 12000 })
    }
  } finally {
    judgingTrial.value = ''
  }
}

</script>

<template>
  <div class="desk">
    <header class="d-head">
      <input
        v-model="tpl.name"
        class="d-name"
        :readonly="readonly"
        spellcheck="false"
        :title="readonly ? '已加入「模板」，只读；要改请复制新版本' : '模板名'"
        @input="commit"
      />
      <span class="pill" :class="`k-${tpl.kind}`" :title="kMeta.how">{{ kMeta.label }}</span>
      <span class="pill mode" :title="kMeta.canvas">{{ kMeta.mode }}</span>
      <span class="pill">{{ CAST_LABEL[String(tpl.cast)] }}</span>
      <span v-if="tpl.cat" class="pill">{{ catLabel(tpl.cat) }}</span>
      <!-- 镜头线 / 动作线：决定剧本台选用后填哪一栏。库条目带好了，自建的可切 -->
      <button
        v-if="tpl.kind === 'prompt'"
        type="button"
        class="pill lane"
        :class="{ ro: readonly }"
        :title="
          `这一条属于${LANE_LABEL[laneOf(tpl)]}线：剧本台选用后填进${laneOf(tpl) === 'camera' ? '镜头描述' : '画面描述'}` +
          (readonly ? '（已加入模板，只读）' : '；点一下切换')
        "
        @click="setLane(laneOf(tpl) === 'camera' ? 'action' : 'camera')"
      >
        {{ LANE_LABEL[laneOf(tpl)] }}线
      </button>
      <span class="pill" :class="`p-${tpl.status}`">{{ STATUS_LABEL[tpl.status] }}</span>
      <span v-if="tpl.ver" class="pill">v{{ tpl.ver }}</span>
      <span v-if="issues.length" class="d-issue" :title="issues.join('；')">! {{ issues.length }}</span>

      <div class="d-actions">

      <!-- 验收：结论归页头。点开才是那两项勾选，勾完这条模板就能进库 -->
      <n-popover trigger="click" placement="bottom-end" :show-arrow="false" raw>
        <template #trigger>
          <button class="d-progress" :class="{ full: passed === checks.length }">
            验收 {{ passed }}/{{ checks.length }}
          </button>
        </template>
        <div class="vp">
          <p class="vp-line" :class="{ ok: !checks.length || passed === checks.length }">{{ judgeLine }}</p>
          <label v-for="check in checks" :key="check.key" class="check">
            <n-checkbox
              :checked="tpl.checks[check.key]"
              :disabled="readonly"
              @update:checked="(v: boolean) => toggleCheck(check.key, v)"
            />
            <span class="check-label">{{ check.label }}</span>
            <span class="check-hint">{{ check.hint }}</span>
          </label>
          <p class="blk-note">{{ kMeta.how }}</p>
          <ul v-if="issues.length" class="issues">
            <li v-for="issue in issues" :key="issue">{{ issue }}</li>
          </ul>
        </div>
      </n-popover>
      <template v-if="readonly">
        <n-button size="small" quaternary @click="unlistTemplate">移出模板</n-button>
        <n-button size="small" @click="makeCopy">复制为新版本</n-button>
      </template>
      <template v-else>
        <n-popconfirm @positive-click="remove">
          <template #trigger>
            <n-button size="small" quaternary>删除</n-button>
          </template>
          删掉这条模板？名下试次与产物文件会一并清掉。已经用到它的片子不受影响（像素早就复制进素材库），
          但那 {{ tpl.uses }} 处选用记录会显示「已删除」。
        </n-popconfirm>
        <n-popconfirm v-if="!checksReady" @positive-click="listTemplate">
          <template #trigger>
            <n-button size="small" type="primary">加入模板</n-button>
          </template>
          验收还差 {{ checks.length - passed }} 项{{ issues.length ? `、${issues.length} 处结构问题` : '' }}，仍然加入？
        </n-popconfirm>
        <n-button v-else size="small" type="primary" @click="listTemplate">加入模板</n-button>
      </template>
      </div>
    </header>

    <div class="d-body">
      <!-- ─────────── 左：这条镜头长什么样 ─────────── -->
      <section class="d-main">
        <div class="d-scroll">
        <!--
          画面 —— 两类模板的同一块地方，只是表达方式不同：
            白模   = 摆出来（站位可拖、机位可见，先在 3D 里核对）；
            提示词 = 写出来（一句话 + 画面描述，站位由测试条件投影成文字）。
          标题行统一，右边那个「摆出来 / 写出来」徽标就是全部区别 —— 不点进去也看得见。
        -->
        <section class="d-sec">
          <div class="sec-head">
            <h4>画面</h4>
            <span class="sec-badge" :class="`k-${tpl.kind}`">{{ kMeta.mode }}</span>
            <span class="sec-hint">{{ kMeta.canvas }}</span>
            <!-- 指令是提示词模板的本体：给它一颗 AI，写出来的是能跨项目复用的一句，不是这一集的剧情 -->
            <AiWrite
              v-if="isPrompt"
              variant="chip"
              label="AI 写指令"
              :title="`AI 写${LANE_LABEL[laneOf(tpl)]}指令`"
              hint="只写这一句：不写人名、场景、光；要能换项目复用。"
              :presets="AI_TEXT_PRESETS.line"
              :busy="aiTextBusy === 'line'"
              :disabled="readonly || !provider.ready || !!aiTextBusy"
              :disabled-reason="
                readonly
                  ? '已加入「模板」，只读；要改请复制新版本'
                  : provider.ready
                    ? '另一项正在生成'
                    : '还没配置文本模型'
              "
              @run="(b: string) => aiWriteText('line', b)"
            />
            <span v-if="isPrompt" class="card-meta" :class="{ over: lineCount > 60 }">{{ lineCount }} 字</span>
            <span v-else class="card-meta">{{ CAST_LABEL[String(tpl.cast)] }} · {{ tpl.stage.slots.length }} 槽位</span>
          </div>

          <!-- 写出来：那句话是本体，给足字号；画面描述是它的条件投影，排小一号 -->
          <div v-if="isPrompt" class="card canvas">
            <n-input
              type="textarea"
              :value="tpl.line"
              :readonly="readonly"
              :autosize="{ minRows: 4, maxRows: 10 }"
              placeholder="例：固定机位，摄影机全程不移动，只有主体自身在动。"
              class="line-box"
              @update:value="onLine"
            />
            <p class="canvas-foot">只写摄影机怎么动（或人怎么动），不写人物、场景、光、时间。建议 16–40 字，超过 60 字模型开始漏执行。</p>

            <!--
              画面描述：这句话的条件投影（换人数档时自动改写）。
              它不是独立信息，折成一行挂在指令下面就够了 —— 给它一个标题行加
              三行输入框，整栏最显眼的反而是这句模型代写的话，真正要改的那句被挤到上面。
            -->
            <div class="frame-line">
              <span
                class="frame-label"
                title="随人数档自动改写，可手改；点「还原」回到这一档的默认描述"
              >画面描述</span>
              <n-input
                type="textarea"
                size="tiny"
                :value="tpl.frame"
                :readonly="readonly"
                :autosize="{ minRows: 1, maxRows: 4 }"
                class="frame-inline"
                @update:value="onFrame"
              />
              <AiWrite
                variant="icon"
                class="frame-ai"
                title="画面描述"
                hint="只写谁在画内、占多大、在哪；按人数档用 <Subject N> 指代。"
                :presets="AI_TEXT_PRESETS.frame"
                :busy="aiTextBusy === 'frame'"
                :disabled="readonly || !provider.ready || !!aiTextBusy"
                :disabled-reason="
                  readonly
                    ? '已加入「模板」，只读；要改请复制新版本'
                    : provider.ready
                      ? '另一项正在生成'
                      : '还没配置文本模型'
                "
                @run="(b: string) => aiWriteText('frame', b)"
              />
              <button
                v-if="!readonly"
                class="link frame-reset"
                title="恢复成这一档人数的默认描述"
                @click="resetFrame"
              >还原</button>
            </div>
          </div>

          <!-- 摆出来：站位 + 动作 + 机位，白模里直接看；想改就说一句，让 AI 落到槽位上 -->
          <div v-else class="stage-wrap">
            <WhiteStage ref="stage" :template="tpl" :cast="members" />
            <div v-if="!readonly" class="ai-stage">
              <div class="ai-stage-head">
                <b>让 AI 改白模</b>
                <span>说一句：站位 / 动作 / 机位 / 时长</span>
                <button
                  v-if="stageUndo && stageUndo.tplId === tpl.id"
                  class="link ai-undo"
                  :disabled="stageBusy"
                  @click="undoStage"
                >撤回上次 AI 改动</button>
              </div>
              <div class="ai-stage-row">
                <n-input
                  :value="stageAsk"
                  size="small"
                  :disabled="stageBusy || videoBusy"
                  placeholder="例：苏禾退到后景、转向画面右侧；机位缓缓推近，时长 6 秒"
                  @update:value="(v: string) => (stageAsk = v)"
                />
                <n-button
                  size="small"
                  type="primary"
                  :loading="stageBusy"
                  :disabled="!stageAsk.trim() || videoBusy"
                  @click="askStage"
                >让 AI 改</n-button>
              </div>
              <div class="ai-stage-row ai-video">
                <n-button
                  size="small"
                  :loading="videoBusy"
                  :disabled="stageBusy"
                  @click="pickVideo"
                >传视频 · 转白模</n-button>
                <span class="ai-video-hint">
                  {{
                    videoStatus ||
                    '按参考视频还原站位、动作与机位；帧在本地抽，原视频不上传'
                  }}
                </span>
                <input
                  ref="videoInput"
                  class="ai-video-file"
                  type="file"
                  accept="video/mp4,video/webm,video/quicktime,video/x-m4v,.mp4,.webm,.mov,.m4v"
                  @change="onVideoPicked"
                />
              </div>
              <p v-if="!provider.ready" class="ai-stage-note">
                还没配模型供应商：去「设置 → 模型」配一个，这里就能用了。
              </p>
            </div>
          </div>
        </section>

        <!--
          节奏 —— 时长两类共有（它直接折成出片帧数，提示词模板同样吃这个值）；
          机位与视角只在白模里由本条决定。提示词模板下不把这两项藏掉：
          藏掉就看不出「这条模板不管机位」，换成一句「由指令决定」占住同一个位置。
        -->
        <div class="card knobs">
          <div class="card-head">
            <h4>节奏</h4>
            <span class="card-hint">时长折成帧数交给工作流，两类模板都按它出片</span>
          </div>
          <div class="knob-grid">
            <label class="knob">
              <span>时长 <b>{{ tpl.stage.durationSec.toFixed(1) }}s</b></span>
              <n-slider
                :value="tpl.stage.durationSec"
                :min="1"
                :max="10"
                :step="0.5"
                :disabled="readonly"
                @update:value="setDuration"
              />
            </label>
            <label class="knob" :class="{ der: !kMeta.ownCamera }">
              <span>机位</span>
              <n-select
                v-if="kMeta.ownCamera"
                size="small"
                :value="tpl.camera.move"
                :options="cameraOptions"
                :disabled="readonly"
                filterable
                @update:value="setCameraMove"
              />
              <span v-else class="der-value" title="机位由那句话里写的运镜决定">由指令决定</span>
            </label>
            <label class="knob" :class="{ der: !kMeta.ownCamera }">
              <span>视角 <b v-if="kMeta.ownCamera">{{ Math.round(tpl.camera.fov) }}°</b></span>
              <n-slider
                v-if="kMeta.ownCamera"
                :value="tpl.camera.fov"
                :min="20"
                :max="70"
                :step="1"
                :disabled="readonly"
                @update:value="setFov"
              />
              <span v-else class="der-value" title="视角由那句话与画面描述决定">由指令决定</span>
            </label>
          </div>
        </div>

        <!--
          提示词正文 —— 模板不接导演台，界面上只摊开「这一镜真正要人写的一段」。
          六段式的其余段落（主体定义 / 摘要 / 保持 / 声音 / 参考图）由提交时按
          测试条件固定拼装，不摊开给人改，也不在这里显示。
          中文是看与改的那一份；英文终稿只读，中文改过要重译。
        -->
        <div class="card">
          <div class="card-head">
            <h4>提示词正文</h4>
            <span
              class="card-hint"
              :class="{ edited: promptView === 'zh' && tpl.prompt.locked, warn: promptView === 'en' && enState !== 'ok' }"
            >
              {{
                promptView === 'zh'
                  ? tpl.prompt.locked
                    ? '已手改 · 出片就按这一段'
                    : isPrompt
                      ? '按上面的指令与画面描述拼成 · 可直接改'
                      : '按槽位自动生成 · 可直接改'
                  : enHint
              }}
            </span>
            <button v-if="promptView === 'zh' && tpl.prompt.locked && !readonly" class="link" @click="resetPrompt">还原</button>
          </div>

          <!-- 两层各一份，不是「语言开关」：中文永远在，英文是另存的一份 -->
          <div class="pv-switch">
            <button class="pv-tab" :class="{ on: promptView === 'zh' }" @click="promptView = 'zh'">中文 · 看</button>
            <button class="pv-tab" :class="{ on: promptView === 'en', lack: enState !== 'ok' }" @click="promptView = 'en'">
              英文 · 提交
              <i v-if="enState !== 'ok'" class="pv-dot" :title="enHint" />
            </button>
            <span class="pv-space" />
            <button
              v-if="promptView === 'en'"
              class="link"
              :disabled="translating"
              :title="enState === 'ok' ? '重译词条（覆盖现有英文）' : '把缺的词条补齐，拼出英文终稿'"
              @click="translatePrompt(enState === 'ok')"
            >
              {{ translating ? '译…' : enState === 'ok' ? '重新译' : enMissing.length ? `补 ${enMissing.length} 个词条` : '译成英文' }}
            </button>
          </div>

          <template v-if="promptView === 'zh'">
            <n-input
              type="textarea"
              size="small"
              :value="promptText"
              :readonly="readonly"
              :autosize="{ minRows: 6, maxRows: 12 }"
              class="prompt-box"
              @update:value="onPrompt"
            />
            <p class="prompt-foot">
              只写这一镜怎么演、怎么拍。主体定义、摘要、保持、声音、参考图这些段落提交时自动拼好，不用写。
            </p>
          </template>

          <template v-else>
            <!-- 英文是拼出来的：只读。要改措辞就改中文，或点「重译」 -->
            <p v-if="enMissing.length" class="pv-warn">
              还缺 {{ enMissing.length }} 个英文词条：{{ enMissing.slice(0, 4).join('、') }}{{ enMissing.length > 4 ? ' …' : '' }}
              —— 固定段落不用译，只有这几处要补
            </p>
            <n-input
              type="textarea"
              size="small"
              :value="enText"
              :readonly="true"
              :autosize="{ minRows: 8, maxRows: 14 }"
              class="prompt-box en"
            />
            <p v-if="enLeftovers.length" class="pv-warn">
              译文里还残留中文：{{ enLeftovers.slice(0, 6).join('、') }}{{ enLeftovers.length > 6 ? ' …' : '' }}
              （<span class="mono">&lt;d&gt;</span> 里的台词不算）
            </p>
            <p class="prompt-foot">英文是拼出来的：固定段落取常量，只有你写的中文需要译。</p>
          </template>
        </div>

        </div>
        <!--
          取证 —— 以前这是右边独立的一列，占掉和正文一样的横向空间，
          内容却只是这条模板的旁证。现在折成详情底部一条带子：
          默认一行（条件摘要 / 试次数 / 来源 / 两个动作），点哪块展开哪块，
          同时只开一块 —— 想跑就跑，不想看就一行，不再抢正文的地方。
          验收那两项勾选在页头「验收 0/2」上，这里不重复。
        -->
        <section class="pf">
          <div class="pf-bar">
            <span class="pf-title">取证</span>

            <button class="pf-chip" :class="{ on: pane === 'cond' }" @click="togglePane('cond')">
              {{ CAST_LABEL[String(tpl.cast)] }} · 上场 {{ onSet.length }} 人
              <em v-if="refReady < onSet.length" class="pf-warn">缺参考图</em>
            </button>
            <button class="pf-chip" :class="{ on: pane === 'trials' }" @click="togglePane('trials')">
              试次 {{ tpl.trials.length }}
            </button>
            <button v-if="tpl.evidence" class="pf-chip" :class="{ on: pane === 'ev' }" @click="togglePane('ev')">
              来源证据
            </button>

            <span class="pf-space" />

            <n-button
              v-if="!isPrompt"
              size="tiny"
              quaternary
              :disabled="busy !== ''"
              :loading="busy === 'white'"
              title="白模抽 3 帧：判站位与机位，零成本"
              @click="captureWhite"
            >
              抽 3 帧
            </n-button>
            <n-button
              v-if="!isPrompt"
              size="tiny"
              quaternary
              :disabled="busy !== ''"
              :loading="busy === 'record'"
              :title="`白模预演录一段：整镜在灰模上走一遍，实时录制（约 ${tpl.stage.durationSec.toFixed(1)} 秒）、不花额度；录完可当参考视频`"
              @click="recordWhite"
            >
              {{ busy === 'record' ? `录 ${recordSec.toFixed(1)}s` : '录一段' }}
            </n-button>
            <n-button
              size="tiny"
              quaternary
              :disabled="busy !== ''"
              :loading="busy === 'frame'"
              title="出一张首帧：判构图与人数"
              @click="generateFrame"
            >
              出首帧
            </n-button>
            <n-button
              size="tiny"
              type="primary"
              :title="cfg ? `提交到 ${cfg.baseUrl}` : '还没选运行配置'"
              :disabled="videoBlockers.length > 0 || busy !== ''"
              :loading="busy === 'video'"
              @click="submitVideo"
            >
              提交一段
            </n-button>
          </div>

          <!-- 产物：有就贴出来，没图不占位 -->
          <div v-if="whiteFrames.length || cover || lastWhiteClip" class="pf-shots">
            <img v-for="(url, i) in whiteFrames" :key="`w${i}`" :src="url" :alt="`白模第 ${i + 1} 帧`" />
            <img v-if="cover" :src="cover" alt="首帧" />
            <!-- 预演录像贴在这里：它是这一镜"整段怎么走"的那份产物，不只是附件 -->
            <video
              v-if="lastWhiteClip"
              :src="lastWhiteClip"
              class="pf-clip"
              muted
              loop
              playsinline
              controls
              preload="metadata"
            />
          </div>

          <p v-if="videoBlockers.length" class="pf-blockers">
            {{ videoBlockers.join('；') }}
            <router-link to="/studio" class="link">去运行台</router-link>
          </p>

          <!-- 条件：人数档 + 上场的人；白模还带槽位（谁站哪、做什么、说不说话） -->
          <div v-if="pane === 'cond'" class="pf-body">
            <div class="pf-line">
              <div class="seg">
                <button
                  v-for="c in CAST_ORDER"
                  :key="String(c)"
                  class="seg-btn"
                  :class="{ on: tpl.cast === c, locked: !isPrompt }"
                  :disabled="readonly"
                  :title="isPrompt ? '换一档人数，指令不变、画面描述跟着改' : '白模的人数由槽位决定'"
                  @click="isPrompt ? onCast(c) : onCastLocked()"
                >
                  {{ CAST_LABEL[String(c)] }}
                </button>
                <span v-if="!isPrompt" class="seg-note">槽位决定</span>
              </div>
              <button class="cast-manage" @click="emit('manageCast')">管理班子 →</button>
            </div>

            <p v-if="isPrompt" class="blk-note">
              换人 = 换测试条件，同一条模板换人跑出来的结论不算同一批。
            </p>

            <div class="cast-list">
              <div v-for="member in onSet" :key="member.id" class="cast-row">
                <span class="cast-dot" :style="{ background: member.color }" />
                <span class="cast-name">{{ member.name }}</span>
                <span class="cast-ref" :class="{ warn: !member.refs.length }">
                  {{ member.refs.length ? `图 ${member.refs.length}` : '没图' }}
                </span>
              </div>
            </div>

            <div v-if="!isPrompt" class="slots">
              <div v-for="(slot, index) in tpl.stage.slots" :key="slot.id" class="slot">
                <div class="slot-top">
                  <span class="slot-no">{{ index + 1 }}</span>
                  <n-select
                    size="tiny"
                    :value="slot.profileId"
                    :options="profileOptions"
                    :disabled="readonly"
                    class="slot-profile"
                    @update:value="(v: string) => setProfile(slot, v)"
                  />
                  <button
                    class="slot-speak"
                    :class="{ on: slot.speak }"
                    :disabled="readonly"
                    :title="slot.speak ? '这一镜说话，提示词里会写音色' : '这一镜不说话'"
                    @click="toggleSpeak(slot)"
                  >
                    {{ slot.speak ? '说' : '静' }}
                  </button>
                </div>
                <div class="slot-bottom">
                  <n-select
                    size="tiny"
                    :value="positionId(slot)"
                    :options="positionOptions"
                    :disabled="readonly"
                    @update:value="(v: string) => setPosition(slot, v)"
                  />
                  <n-select
                    size="tiny"
                    :value="slot.motion"
                    :options="motionOptions"
                    :disabled="readonly"
                    @update:value="(v: string) => setMotion(slot, v)"
                  />
                </div>
              </div>

              <template v-if="tpl.cast === 'many' && tpl.stage.group">
                <label class="knob">
                  <span>群组 {{ tpl.stage.group.n }} 人</span>
                  <n-slider
                    :value="tpl.stage.group.n"
                    :min="2"
                    :max="12"
                    :step="1"
                    :disabled="readonly"
                    @update:value="setGroupCount"
                  />
                </label>
                <label class="knob">
                  <span>散布 {{ tpl.stage.group.spread.toFixed(1) }}m</span>
                  <n-slider
                    :value="tpl.stage.group.spread"
                    :min="0.6"
                    :max="3"
                    :step="0.1"
                    :disabled="readonly"
                    @update:value="setGroupSpread"
                  />
                </label>
              </template>
            </div>
          </div>

          <!-- 试次：跑一次记一笔，好/坏 + 故障点 -->
          <div v-if="pane === 'trials'" class="pf-body">
            <TrialList
              :trials="tpl.trials"
              :busy="archiving"
              :judging="judgingTrial"
              :judge-off="provider.ready ? '' : '还没配置文本模型：到「设置 → 模型」配一个能读图的模型'"
              :errors="clipError"
              :empty="isPrompt ? '跑一次才知道模型听没听懂 —— 别人说稳不代表你能用。' : '白模里站得对，出片未必对；跑一次再判。'"
              @verdict="setVerdict"
              @fault="toggleFault"
              @judge="judgeTrial"
              @archive="(trial) => archiveTrials([trial])"
            />
          </div>

          <!-- 来源证据：别人的实测，只读 -->
          <div v-if="pane === 'ev' && tpl.evidence" class="pf-body">
            <div class="ev-row">
              <span class="ev-tag" :class="{ hot: /高风险|警示/.test(tpl.evidence.tag) }">{{ tpl.evidence.tag }}</span>
              <span class="ev-src">{{ tpl.evidence.src }}</span>
            </div>
            <p v-if="tpl.evidence.quote" class="ev-quote">{{ tpl.evidence.quote }}</p>
            <p v-if="tpl.evidence.result" class="ev-quote">{{ tpl.evidence.result }}</p>
            <p v-if="tpl.evidence.swap" class="ev-quote">{{ tpl.evidence.swap }}</p>
          </div>
        </section>
      </section>

    </div>

    <!-- 运行配置弹窗已上提到模板页顶部运行栏（与交付页同一份） -->
  </div>
</template>

<style scoped>
.desk {
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-height: 0;
  height: 100%;
  padding-left: 12px;
}
.d-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}
.d-name {
  min-width: 140px;
  max-width: 320px;
  font-size: 15px;
  font-weight: 500;
  color: var(--text);
  background: transparent;
  border: 1px solid transparent;
  border-radius: 6px;
  padding: 2px 6px;
  outline: none;
}
.d-name:hover:not([readonly]) {
  border-color: var(--line);
}
.d-name:focus:not([readonly]) {
  border-color: var(--accent-line);
  background: var(--panel);
}
.pill {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: var(--fs-md);
  line-height: 18px;
  font-weight: 500;
  background: var(--panel-3);
  color: var(--label);
  white-space: nowrap;
}
/* 归属（镜头线 / 动作线）：可点切换，所以用描边而不是实底 —— 实底会被当成标签。
   <button> 在浏览器里自带边框并换字体，跟旁边那几枚 <span class="pill"> 对不齐，这里抹平 */
.pill.lane {
  border: 0;
  font-family: inherit;
  font-weight: 600;
  line-height: inherit;
  cursor: pointer;
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--click-line);
  color: var(--click-ink);
}
.pill.lane:hover {
  color: var(--accent-ink);
  background: var(--click-bg);
  box-shadow: inset 0 0 0 1px var(--accent);
}
.pill.lane.ro {
  cursor: default;
  color: var(--muted-2);
}
.pill.lane.ro:hover {
  box-shadow: inset 0 0 0 1px var(--line);
}
.pill.k-prompt {
  background: var(--accent-soft);
  color: var(--accent-ink);
}
/* 类型色贯穿全程：白模暖、提示词蓝（左栏段头、行首、这里同一个色） */
.pill.k-white {
  background: var(--warn-soft);
  color: var(--warn-ink);
}
/* 表达方式单独一枚：类型回答「是什么」，这一枚回答「怎么表达」 */
.pill.mode {
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--line);
  color: var(--muted-2);
}
.pill.p-live {
  background: var(--ok-soft);
  color: var(--ok-ink);
}
.pill.p-draft {
  background: var(--warn-soft);
  color: var(--warn-ink);
}
.d-issue {
  font-size: var(--fs-md);
  font-weight: 600;
  color: var(--err);
}
/* 验收 + 删除/加入模板：单独一组，换行时整组靠右，不会散成左对齐的第二行 */
.d-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-wrap: wrap;
}
/* 验收：现在是个可点的按钮（点开才是那两项勾选），所以先抹掉按钮的壳 */
.d-progress {
  border: 1px solid var(--click-line);
  background: var(--click-bg);
  border-radius: 7px;
  padding: 3px 9px;
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--click-ink);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.12s, border-color 0.12s, color 0.12s;
}
.d-progress:hover {
  border-color: var(--accent);
  background: var(--click-bg-hover);
  color: var(--accent-ink);
}
.d-progress.full {
  border-color: var(--ok-line);
  background: var(--ok-soft);
  color: var(--ok-ink);
}
/* 勾选气泡：n-popover raw，自己画框 */
.vp {
  width: 306px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
  box-shadow: var(--shadow-3);
}
.vp-line {
  margin: 0 0 2px;
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: var(--warn-ink);
}
.vp-line.ok {
  color: var(--muted-2);
}
/* 详情栏独占：右边那列取证已经折进正文底部，横向空间全给这条模板本身 */
.d-body {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
}
/* 正文一行别超过 60 字；舞台不在此列 —— 它要铺满，宁可宽也不缩放 */
.d-main .card {
  max-width: 860px;
}
/* 左半固定三段：画面 → 节奏 → 提交 prompt。两类模板走同一副骨架 */
.d-sec {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sec-head {
  display: flex;
  align-items: baseline;
  gap: 7px;
  padding: 0 2px;
  flex-wrap: wrap;
}
.sec-head h4 {
  margin: 0;
  font-size: var(--fs-lg);
  font-weight: 600;
  color: var(--text);
}
/* 表达方式徽标：「摆出来 / 写出来」—— 两条模板的差别全在这一处 */
.sec-badge {
  font-size: var(--fs-xs);
  line-height: 17px;
  font-weight: 600;
  padding: 0 7px;
  border-radius: 999px;
  background: var(--panel-3);
  color: var(--label);
}
.sec-badge.k-white {
  background: var(--warn-soft);
  color: var(--warn-ink);
}
.sec-badge.k-prompt {
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.sec-hint {
  font-size: var(--fs-xs);
  color: var(--muted-2);
}
.canvas {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.canvas-foot {
  margin: 0;
  font-size: var(--fs-xs);
  line-height: 1.6;
  color: var(--muted-2);
}
/*
 * 画面描述：一句话的条件投影，折成一行挂在指令下面。
 *
 * 以前它有自己的标题行 + 三行输入框 + 「还原」，一块和指令等重的区域 ——
 * 但内容是模型按人数档自动写的，人很少真去改，还把这栏的主角（那句指令）
 * 挤成了上面一小块。现在只有一行灰字：像注脚，不像另一张卡。
 */
.frame-line {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px dashed var(--line-soft);
}
.frame-label {
  flex: none;
  padding-top: 3px;
  font-size: var(--fs-sm);
  font-weight: 500;
  color: var(--label);
  white-space: nowrap;
  cursor: help;
}
.frame-inline {
  flex: 1;
  min-width: 0;
}
/* 去掉输入框的框：读起来是正文，点下去才是输入框 */
.frame-inline :deep(.n-input) {
  background: transparent;
}
.frame-inline :deep(.n-input:hover) {
  background: var(--panel-2);
}
.frame-inline :deep(.n-input__border),
.frame-inline :deep(.n-input__state-border) {
  display: none;
}
.frame-inline :deep(.n-input-wrapper) {
  padding: 0;
}
.frame-inline :deep(textarea) {
  font-size: var(--fs-sm);
  line-height: 1.6;
  padding: 2px 4px;
  color: var(--text-2);
}
.frame-reset {
  padding-top: 2px;
  flex: none;
}
/* 小号 ✨ 与「还原」同高对齐：它也是这一行的一个动作 */
.frame-ai {
  margin-top: 3px;
  flex: none;
}
/*
 * 详情栏分三层：页头 → 会滚的正文 → 常驻底部的取证带。
 * 以前只有一个滚动容器，prompt 一展开就把取证和「提交一段」顶出视野，
 * 底部看着像被裁掉了；现在中间自己滚，取证那条永远贴在栏底。
 */
.d-main {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.d-scroll {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 9px;
  overflow-y: auto;
  padding-right: 2px;
  padding-bottom: 6px;
}
/*
 * 关键一条：卡片不许被压。
 * 这是个纵向 flex 容器，默认 flex-shrink:1 —— 内容一超高，浏览器不是让它滚，
 * 而是把卡片压矮，里面的 textarea 就顶出卡片边界，看着像「溢出来一截」。
 * 固定住每个子块的自然高度，超高才会老老实实变滚动条。
 */
.d-scroll > * {
  flex: 0 0 auto;
  min-width: 0;
}

/* ── 取证：一条带子，不再是右边一整列 ──────────────────────────────── */
.pf {
  flex: 0 0 auto;
  max-width: 860px;
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 7px 9px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-inset);
}
.pf-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.pf-title {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--label);
  letter-spacing: 0.02em;
}
/* 每块取证是一个可点的胶囊：收起时它就是全部内容 */
.pf-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid var(--click-line);
  background: var(--panel);
  color: var(--click-ink);
  border-radius: 999px;
  padding: 2px 10px;
  line-height: 20px;
  font-size: var(--fs-md);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s, border-color 0.12s, color 0.12s;
}
.pf-chip:hover {
  border-color: var(--accent);
  background: var(--click-bg);
  color: var(--accent-ink);
}
.pf-chip.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-weight: 600;
}
.pf-chip .pf-warn {
  font-style: normal;
  font-weight: 600;
  color: var(--warn-ink);
}
.pf-space {
  flex: 1 1 auto;
  min-width: 8px;
}
/* 产物：横排小图，没有就不占位 */
.pf-shots {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.pf-shots img {
  height: 54px;
  border-radius: 4px;
  border: 1px solid var(--line);
  display: block;
}
.pf-shots .pf-clip {
  height: 54px;
  border-radius: 4px;
  border: 1px solid var(--accent);
  display: block;
  background: #000;
}
.pf-blockers {
  margin: 0;
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: var(--warn-ink);
}
.pf-blockers .link {
  margin-left: 4px;
}
/* 展开的那一块：贴一条细线，明确是从上面那颗胶囊里长出来的 */
.pf-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 2px 2px;
  border-top: 1px solid var(--line);
  /* 展开的条件/试次自己滚：不允许把正文挤没，也不允许把底栏撑到栏外 */
  max-height: min(320px, 42vh);
  overflow-y: auto;
}
.pf-line {
  display: flex;
  align-items: center;
  gap: 8px;
}
.card {
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
  padding: 9px 10px;
}
.card-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 7px;
}
.card-head h4 {
  margin: 0;
  font-size: var(--fs-lg);
  font-weight: 600;
  color: var(--text);
}
.card-hint {
  font-size: var(--fs-xs);
  color: var(--muted-2);
}
.card-hint.edited {
  color: var(--warn-ink);
}
.card-hint.warn {
  color: var(--warn-ink);
}
.card-meta {
  margin-left: auto;
  font-size: var(--fs-xs);
  font-weight: 500;
  color: var(--label);
  font-variant-numeric: tabular-nums;
}
.card-meta.over {
  color: var(--warn-ink);
}
.card-foot {
  margin-top: 6px;
}
/* 一句话指令：这条模板的全部内容，给足字号 */
.line-box :deep(textarea) {
  font-size: 14.5px;
  line-height: 1.75;
  padding: 10px 12px;
}
.stage-wrap {
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
  padding: 6px;
}
/* 让 AI 改白模：贴着白模底下，改完立刻在画面里看到 */
.ai-stage {
  margin: 6px 2px 2px;
  padding: 8px 9px;
  border-radius: 8px;
  background: var(--panel-inset);
}
.ai-stage-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 6px;
}
.ai-stage-head b {
  font-size: var(--fs-md);
  font-weight: 600;
  color: var(--text);
}
.ai-stage-head span {
  font-size: var(--fs-xs);
  color: var(--muted-2);
}
.ai-stage-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.ai-stage-row :deep(.n-input) {
  flex: 1 1 auto;
}
.ai-stage-note {
  margin: 5px 0 0;
  font-size: var(--fs-xs);
  line-height: 1.5;
  color: var(--warn-ink);
}
/* 第二行：传视频转白模。状态文字常驻，抽帧与模型推理都要等几秒，得看得见在动 */
.ai-video {
  margin-top: 6px;
}
.ai-video-hint {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--fs-xs);
  line-height: 1.4;
  color: var(--muted-2);
}
.ai-video-file {
  display: none;
}
.knobs {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
/* 三项固定等宽：白模下三个都可调、提示词下后两项是派生的，格子对齐才不会跳 */
.knob-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
  align-items: start;
}
.knob {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: var(--fs-sm);
  font-weight: 500;
  color: var(--label);
  min-width: 0;
}
.knob b {
  font-weight: 600;
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
}
/* 派生值：灰底占住同一个位置，写明「由指令决定」而不是留白 */
.knob.der {
  color: var(--muted-2);
}
.der-value {
  display: flex;
  align-items: center;
  height: 30px;
  padding: 0 9px;
  border-radius: 6px;
  background: var(--panel-inset);
  font-size: var(--fs-sm);
  color: var(--muted-2);
}
.prompt-box :deep(textarea) {
  font-family: var(--mono);
  font-size: var(--fs-base);
  line-height: 1.6;
}
/* 英文是提交稿：颜色压一档，和「看的中文」区分开，别让人以为改错了地方 */
.prompt-box.en :deep(textarea) {
  color: var(--text-2);
}
.prompt-foot {
  margin: 6px 0 0;
  font-size: var(--fs-xs);
  line-height: 1.55;
  color: var(--muted-2);
}

/* 看 / 交：两颗胶囊 + 右侧动作，贴着卡片头下沿 */
.pv-switch {
  display: flex;
  align-items: center;
  gap: 2px;
  margin: 2px 0 6px;
}
.pv-tab {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--label);
  font-size: var(--fs-md);
  font-weight: 500;
  line-height: 1;
  padding: 5px 10px;
  border-radius: 999px;
  cursor: pointer;
  transition: background 0.12s, color 0.12s, border-color 0.12s;
}
.pv-tab:hover {
  background: var(--click-bg);
  color: var(--click-ink);
}
.pv-tab.on {
  background: var(--accent-soft);
  border-color: var(--accent-line);
  color: var(--accent-ink);
  font-weight: 600;
}
/* 英文没译 / 过期时那颗点：不拦着看，但一眼能看出「这份还不能交」 */
.pv-tab.lack .pv-dot {
  display: inline-block;
}
.pv-dot {
  display: none;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--warn-ink);
}
.pv-space {
  flex: 1 1 auto;
}
.pv-warn {
  margin: 5px 0 0;
  font-size: var(--fs-sm);
  line-height: 1.5;
  color: var(--warn-ink);
}

.blk-note {
  margin: 0;
  font-size: var(--fs-xs);
  line-height: 1.6;
  color: var(--muted-2);
}
.link {
  margin-left: auto;
  background: transparent;
  border: 0;
  color: var(--accent);
  font-size: var(--fs-md);
  font-weight: 600;
  cursor: pointer;
  padding: 0;
}
.link:hover {
  color: var(--accent-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.link:disabled {
  color: var(--muted-2);
  cursor: default;
  text-decoration: none;
}
.seg {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
  padding: 2px;
  border-radius: 7px;
  background: var(--panel-3);
}
.seg-btn {
  border: 1px solid transparent;
  background: transparent;
  color: var(--label);
  font-size: var(--fs-md);
  font-weight: 500;
  padding: 4px 9px;
  border-radius: 5px;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s, border-color 0.12s, color 0.12s;
}
.seg-btn:hover:not(.on):not(:disabled):not(.locked) {
  background: var(--click-bg);
  border-color: var(--click-line);
  color: var(--click-ink);
}
.seg-btn.on {
  background: var(--panel);
  border-color: var(--accent-line);
  color: var(--accent-ink);
  font-weight: 600;
  box-shadow: var(--shadow-1);
}
.seg-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
/*
 * 白模的人数档：不是不能点，是点了也改不了（人数由槽位决定）。
 * 灰成 disabled 看不出原因，这里保留可点 + 一句提示，只压低对比说明它是派生的。
 */
.seg-btn.locked:not(.on) {
  color: var(--muted-3);
  opacity: 0.6;
}
/* 当前档仍要看得清：它是派生的，但对错得读得出来 */
.seg-btn.locked.on {
  color: var(--text);
  box-shadow: var(--shadow-1), inset 0 0 0 1px var(--line);
}
.seg-btn.locked:not(.on):hover {
  background: var(--hover);
  opacity: 0.85;
}
.seg-note {
  margin-left: auto;
  align-self: center;
  padding-right: 5px;
  font-size: var(--fs-xs);
  color: var(--muted-2);
}
.cast-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.cast-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-base);
}
.cast-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: 0 0 auto;
}
.cast-name {
  color: var(--text-2);
  font-weight: 500;
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cast-ref {
  font-size: var(--fs-xs);
  font-weight: 500;
  color: var(--ok-ink);
}
.cast-ref.warn {
  color: var(--warn-ink);
}
.cast-manage {
  align-self: flex-start;
  border: 1px solid var(--click-line);
  background: var(--click-bg);
  border-radius: 6px;
  color: var(--click-ink);
  font-size: var(--fs-sm);
  font-weight: 600;
  cursor: pointer;
  padding: 2px 9px;
}
.cast-manage:hover {
  border-color: var(--accent);
  background: var(--click-bg-hover);
  color: var(--accent-ink);
}
.slots {
  display: flex;
  flex-direction: column;
  gap: 5px;
  border-top: 1px solid var(--line-soft);
  padding-top: 7px;
}
.slot {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 5px;
  border: 1px solid var(--line-soft);
  border-radius: 7px;
  background: var(--panel-inset);
}
.slot-top {
  display: flex;
  align-items: center;
  gap: 5px;
}
.slot-no {
  width: 15px;
  height: 15px;
  line-height: 15px;
  text-align: center;
  border-radius: 50%;
  font-size: var(--fs-xs);
  background: var(--accent-soft);
  color: var(--accent-ink);
  flex: 0 0 auto;
}
.slot-profile {
  flex: 1 1 auto;
  min-width: 0;
}
.slot-speak {
  flex: 0 0 auto;
  width: 28px;
  height: 23px;
  border-radius: 5px;
  border: 1px solid var(--line);
  background: var(--panel);
  color: var(--label);
  font-size: var(--fs-xs);
  font-weight: 600;
  cursor: pointer;
}
.slot-speak:hover {
  border-color: var(--click-line);
  background: var(--click-bg);
  color: var(--click-ink);
}
.slot-speak.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.slot-bottom {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 5px;
}
/* 「参数」入口：常态是灰字，指过来才显形 —— 这一栏的主语是选配置，不是改参数 */
.check {
  display: grid;
  grid-template-columns: 16px auto 1fr;
  align-items: baseline;
  gap: 6px;
  cursor: pointer;
}
.check-label {
  font-size: var(--fs-base);
  font-weight: 500;
  color: var(--text-2);
}
.check-hint {
  font-size: var(--fs-xs);
  color: var(--muted-2);
}
.issues {
  margin: 0;
  padding-left: 15px;
  font-size: var(--fs-sm);
  color: var(--err);
  line-height: 1.6;
}
.ev-row {
  display: flex;
  align-items: center;
  gap: 7px;
}
.ev-tag {
  padding: 0 7px;
  line-height: 18px;
  border-radius: 999px;
  font-size: var(--fs-xs);
  font-weight: 600;
  background: var(--ok-soft);
  color: var(--ok-ink);
  white-space: nowrap;
}
.ev-tag.hot {
  background: var(--warn-soft);
  color: var(--warn-ink);
}
.ev-src {
  font-size: var(--fs-xs);
  color: var(--muted-2);
  font-family: var(--mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ev-quote {
  margin: 0;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--panel-inset);
  font-size: var(--fs-sm);
  line-height: 1.65;
  color: var(--text-2);
  max-height: 120px;
  overflow-y: auto;
}
</style>
