/**
 * 工作流参数中心的数据模型。
 *
 * 为什么要单独一层，而不是直接把 ComfyUI 的 widgets_values 搬过来：
 *
 * 1. **UI 工作流的 widgets_values 是位置数组**，前端控件增删/折叠组/派生控件
 *    都会让它整体移位。节点作者在 tools/run_director_direct.py 头部记录了四种
 *    位置对齐方式全部失败的实测（timeline_data 拿到 2186、run_model 拿到时间线
 *    JSON）。所以这里**只认 API format 的命名 inputs**。
 *
 * 2. **参数键不能用节点 id**。同一套参数换一个工作流，节点 id 就变了（当前工作流
 *    放大节点是 41，换个图可能是 12）。这里统一用 `class_type#序号.参数名` 做键，
 *    模板才能跨工作流复用；提交时再解析回真实 node id。
 *
 * 3. **放大节点（MiniMaxH3LatentUpscaleModelOpt）要手写**。它是 DynamicCombo：
 *    三个模式各自的子参数不在同一个扁平结构里，自动推断只能猜出 `mode` 一个字符串，
 *    拼不出 `{mode, scale, width, height, megapixels}`。所以给它一份精确 spec。
 */

import { secondTargetSize } from './secondPass'

/** 参数值的原子类型。对象/数组是连线或复合输入，不在这里出现。 */
export type ParamValue = string | number | boolean
export type ParamKind = 'int' | 'float' | 'bool' | 'text' | 'enum'

export type NodeGroup =
  | 'model'
  | 'lora'
  | 'sample'
  | 'second'
  | 'accel'
  | 'output'
  | 'preview'
  | 'other'

export interface ParamSpec {
  /** inputs 里的键名，必须与 API format 完全一致 */
  key: string
  label: string
  kind: ParamKind
  default: ParamValue
  min?: number
  max?: number
  step?: number
  options?: string[]
  hint?: string
  /** 仅当另一参数取到给定值时显示（放大节点的模式联动靠它） */
  visibleWhen?: { key: string; in: ParamValue[] }
}

export interface NodeSpec {
  /** `class_type#序号` —— 与具体工作流的节点 id 解耦 */
  key: string
  type: string
  title: string
  group: NodeGroup
  params: ParamSpec[]
  /** 有专用面板时，弹窗改用该面板而不是通用表单 */
  panel?: 'upscale'
  /** 该节点是否出现在 API 基线里（没出现就只能看，不能改） */
  present: boolean
}

export type ApiNode = {
  class_type?: string
  inputs?: Record<string, unknown>
  _meta?: { title?: string }
}

export type ApiWorkflow = Record<string, ApiNode>

/**
 * 模板里带的「统一运行参数」快照。
 *
 * 字段名与 domain/run.ts 的 RunConfig 完全一致，去掉配置自身的身份字段
 * （id / name / desc / 时间戳）—— 模板才是身份，运行参数只是它的一组值。
 * 用 Record 而不是 import RunConfig，是为了不让 workflow 层反向依赖 run 层。
 */
export type TemplateConfig = Record<string, unknown>

export interface WorkflowTemplate {
  id: string
  name: string
  desc: string
  /** `class_type#序号.参数名` → 值 */
  values: Record<string, ParamValue>
  /** 导入的 API format 基线；没有它就只能编辑放大节点 */
  api: ApiWorkflow | null
  /** 统一运行参数（seed / steps / 选卡 / 二采…），和节点参数合成一份完整模板 */
  config?: TemplateConfig | null
  createdAt: number
  updatedAt: number
}

/* ------------------------------------------------------------------ *
 * 分组
 * ------------------------------------------------------------------ */

export const GROUP_LABELS: Record<NodeGroup, string> = {
  model: '模型',
  lora: 'LoRA',
  sample: '采样',
  second: '二采与放大',
  accel: '加速与多卡',
  output: '输出',
  preview: '预览',
  other: '其他'
}

export const GROUP_ORDER: NodeGroup[] = [
  'second',
  'model',
  'lora',
  'sample',
  'accel',
  'output',
  'preview',
  'other'
]

/** 节点类型 → 分组。没列到的进 other，不会被丢掉。 */
const GROUP_BY_TYPE: Record<string, NodeGroup> = {
  MiniMaxH3LatentUpscaleModelOpt: 'second',
  ManualSigmas: 'sample',
  CLIPLoader: 'model',
  VAELoader: 'model',
  MiniMaxH3FP16LoaderStar7: 'model',
  LoraLoaderModelOnly: 'lora',
  MiniMaxH3ActivationChunkStar7: 'accel',
  TESpeedMiniMaxH3: 'accel',
  H3TextEncoderAccel: 'accel',
  MiniMaxH3FastVideoVAEOpt: 'accel',
  H3MultiGPUPatchModel: 'accel',
  MiniMaxH3CreateVideoU8Opt: 'output',
  SaveVideo: 'output',
  PreviewAny: 'preview'
}

/** 这些节点不出现在参数卡片里：导演节点自己就是一个工作台，其余是纯连线节点。 */
const HIDDEN_TYPES = new Set(['ComfyMiniMaxH3DirectorOpt', 'MiniMaxH3DirectorOpt'])

/* ------------------------------------------------------------------ *
 * 放大节点：精确参数（照抄 nodes/latent_upscaler_3d.py）
 * ------------------------------------------------------------------ */

/**
 * 三个模式的实际枚举值。
 * 注意 `scale by multiplier` 中间是**空格**，不是下划线 —— 源码
 * lib/latent_upscaler_3d.py:86 就是这么写的，改成 scale_by 会导致
 * 后端 DynamicCombo 匹配不到分支、静默退回默认值。
 */
export const UPSCALE_MODES = [
  'scale by multiplier',
  'target dimensions',
  'megapixels',
  'p'
] as const

export const UPSCALE_MODE_LABELS: Record<string, string> = {
  'scale by multiplier': '按倍率缩放',
  'target dimensions': '指定目标尺寸',
  megapixels: '按目标像素量',
  p: '按 p 档（精确 720p）'
}

/** 当前工作流实测可用的放大模型。导入 API 后会被真实值覆盖。 */
export const UPSCALE_MODEL_FALLBACK = [
  'minimax_h3_latent_upscaler_3d_fp16.safetensors'
]

export function upscaleParamSpecs(): ParamSpec[] {
  return [
    {
      key: 'model_name',
      label: '放大模型',
      kind: 'enum',
      default: UPSCALE_MODEL_FALLBACK[0],
      options: UPSCALE_MODEL_FALLBACK,
      hint: 'MiniMax H3 Latent Upscaler (3D)。二采必须先有这个模型，没接会直接报错。'
    },
    {
      key: 'mode',
      label: '尺寸模式',
      kind: 'enum',
      default: 'megapixels',
      options: [...UPSCALE_MODES],
      hint: '决定目标尺寸怎么算。四种模式互斥，切换后下面只显示对应的一项。'
    },
    {
      key: 'scale',
      label: '放大倍率',
      kind: 'float',
      default: 2,
      min: 1,
      max: 4,
      step: 0.05,
      visibleWhen: { key: 'mode', in: ['scale by multiplier'] }
    },
    {
      key: 'width',
      label: '目标宽度',
      kind: 'int',
      default: 1280,
      min: 64,
      max: 8192,
      step: 8,
      visibleWhen: { key: 'mode', in: ['target dimensions'] }
    },
    {
      key: 'height',
      label: '目标高度',
      kind: 'int',
      default: 704,
      min: 64,
      max: 8192,
      step: 8,
      visibleWhen: { key: 'mode', in: ['target dimensions'] }
    },
    {
      key: 'megapixels',
      label: '目标像素量',
      kind: 'float',
      default: 1,
      min: 0.1,
      max: 16,
      step: 0.1,
      hint: '二采自己的 1.0 = 1024²（1,048,576 px）：一采 864×480 会得到 1376×768。',
      visibleWhen: { key: 'mode', in: ['megapixels'] }
    },
    {
      key: 'p',
      label: 'p 档',
      kind: 'int',
      default: 720,
      min: 240,
      max: 2160,
      step: 8,
      hint: '按短边查表：480p = 864×480、720p = 1280×720、1080p = 1920×1088。这一档内部按 16 对齐。',
      visibleWhen: { key: 'mode', in: ['p'] }
    },
    {
      key: 'align',
      label: '像素对齐',
      kind: 'int',
      default: 32,
      min: 1,
      max: 512,
      step: 1,
      hint: '32 是官方强烈建议值。改小会产生接缝，改大没有收益。p 档不看这一项（内部固定 16）。'
    },
    {
      key: 'enable_temporal_chunking',
      label: '时序分块',
      kind: 'bool',
      default: true,
      hint: '长视频省显存，同时修掉尾帧闪烁。关掉会在长片上吃满显存。'
    },
    {
      key: 'force_unload',
      label: '用完卸载到 CPU',
      kind: 'bool',
      default: true,
      hint: '每次推理后释放显存给后续节点。反复调用这个节点时关掉可以省加载开销。'
    },
    {
      key: 'device',
      label: '设备',
      kind: 'enum',
      default: 'cuda',
      options: ['cuda', 'rocm', 'cpu']
    },
    {
      key: 'precision',
      label: '精度',
      kind: 'enum',
      default: 'fp16',
      options: ['fp32', 'fp16', 'bf16'],
      hint: 'fp16 是默认；fp32 更稳但显存翻倍，bf16 在 T10（sm75）上没有原生支持。'
    }
  ]
}

/**
 * 把扁平值组装成放大节点真正吃的 `mode` 结构。
 *
 * 源码 execute 里是 `if not isinstance(mode, dict): mode = {"mode": mode}`
 * 之后再取 scale/width/height/megapixels —— 也就是说模式子参数必须**和模式
 * 一起**放进同一个 dict，单独塞 `megapixels=1` 到 inputs 顶层会被忽略。
 */
/**
 * 把放大模式写回节点的 inputs。
 *
 * ★ `mode` 是 `COMFY_DYNAMICCOMBO_V3`，**不是**一个能塞整个 dict 的参数。
 * 它的 API 序列化是：主键 `mode` 放**选中的字符串**，子参数各自平铺成
 * `mode.<子键>`（实测导出图里就是 `"mode": "megapixels"` + `"mode.megapixels": 1`）。
 *
 * 早期版本把整组值塞成一个 dict（`{mode: 'megapixels', megapixels: 1}`），
 * ComfyUI 那边 DYNAMICCOMBO 认不出来，直接把 `mode` 当成没传 ——
 * 于是跑到二采时才炸 `execute() missing 1 required positional argument: 'mode'`，
 * 而一采二十分钟已经白跑了。
 *
 * 顺带清掉上一次留下的 `mode.*`（切模式时会残留旧子键）。
 */
export function applyUpscaleMode(
  inputs: Record<string, unknown>,
  values: Record<string, ParamValue>
): void {
  const mode = String(values.mode ?? inputs.mode ?? 'megapixels')
  for (const k of Object.keys(inputs)) {
    if (k.startsWith('mode.')) delete inputs[k]
  }
  inputs.mode = mode
  if (mode === 'scale by multiplier') inputs['mode.scale'] = Number(values.scale ?? 2)
  else if (mode === 'target dimensions') {
    inputs['mode.width'] = Number(values.width ?? 1280)
    inputs['mode.height'] = Number(values.height ?? 704)
  } else if (mode === 'p') inputs['mode.p'] = Number(values.p ?? 720)
  else inputs['mode.megapixels'] = Number(values.megapixels ?? 1)
}

/** 只用于面板上的预览/试算，不参与提交。 */
export function buildUpscaleMode(values: Record<string, ParamValue>): Record<string, ParamValue> {
  const mode = String(values.mode ?? 'megapixels')
  const out: Record<string, ParamValue> = { mode }
  if (mode === 'scale by multiplier') out.scale = Number(values.scale ?? 2)
  else if (mode === 'target dimensions') {
    out.width = Number(values.width ?? 1280)
    out.height = Number(values.height ?? 704)
  } else if (mode === 'p') out.p = Number(values.p ?? 720)
  else out.megapixels = Number(values.megapixels ?? 1)
  return out
}

/**
 * 由画布尺寸 + 参数推算二采输出尺寸，用于面板上的实时预览。
 *
 * 直接调 `secondTargetSize`（与 `lib/latent_upscaler_3d.py` 逐字对齐的那份）：
 * 以前这里自己写了一遍换算，`megapixels` 用的是 1e6 而不是二采自己的 1024²，
 * 于是面板说 1344×736、实际出 1376×768 —— 尺寸对不上，分段素材的探测也跟着错位。
 */
export function estimateUpscaleSize(
  baseWidth: number,
  baseHeight: number,
  values: Record<string, ParamValue>
): { width: number; height: number; megapixels: number } {
  const r = secondTargetSize(baseWidth, baseHeight, {
    mode: String(values.mode ?? 'megapixels'),
    megapixels: Number(values.megapixels ?? 1) || 1,
    p: Number(values.p ?? 720) || 720,
    scale: Number(values.scale ?? 2) || 2,
    width: Number(values.width ?? baseWidth) || baseWidth,
    height: Number(values.height ?? baseHeight) || baseHeight,
    align: Number(values.align ?? 32) || 32
  })
  return {
    width: r.width,
    height: r.height,
    megapixels: Math.round(((r.width * r.height) / 1_000_000) * 100) / 100
  }
}

/* ------------------------------------------------------------------ *
 * API format 解析
 * ------------------------------------------------------------------ */

function isLink(value: unknown): boolean {
  // 连线在 API format 里是 [上游节点 id, 输出序号]
  return Array.isArray(value) && value.length === 2 && typeof value[0] === 'string'
}

/**
 * 遍历节点 id 的固定顺序：按数值升序，非数字 id 排后面。
 *
 * 为什么不能直接用 `Object.keys` 的顺序：那是 JSON 文件里的插入顺序，用户在
 * ComfyUI 里新增/删除节点后重新导出，同一个 VAELoader 可能从第 2 位变成第 1 位。
 * 而序号参与参数键（`VAELoader#1.vae_name`），顺序一变，模板里三个 VAE 的值
 * 就会互相串位 —— 这种错误跑起来不报错，只是 VAE 用错了文件。
 */
function orderedNodeIds(api: ApiWorkflow): string[] {
  return Object.keys(api).sort((a, b) => {
    const na = Number(a)
    const nb = Number(b)
    const aNum = Number.isFinite(na)
    const bNum = Number.isFinite(nb)
    if (aNum && bNum) return na - nb
    if (aNum) return -1
    if (bNum) return 1
    return a.localeCompare(b)
  })
}

/** 类型 → 该类型的节点 id 列表，顺序与 :func:`orderedNodeIds` 一致。 */
function nodesByType(api: ApiWorkflow): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const nodeId of orderedNodeIds(api)) {
    const type = String(api[nodeId]?.class_type ?? '')
    if (!type) continue
    const list = out.get(type) ?? []
    list.push(nodeId)
    out.set(type, list)
  }
  return out
}

function inferSpec(key: string, value: unknown): ParamSpec | null {
  if (isLink(value)) return null
  if (value === null || typeof value === 'object') return null

  if (typeof value === 'boolean') {
    return { key, label: key, kind: 'bool', default: value }
  }
  if (typeof value === 'number') {
    const isInt = Number.isInteger(value)
    return {
      key,
      label: key,
      kind: isInt ? 'int' : 'float',
      default: value,
      step: isInt ? 1 : 0.01
    }
  }
  const text = String(value)
  return {
    key,
    label: key,
    kind: 'text',
    default: text,
    hint: text.length > 60 ? `当前值较长（${text.length} 字符）` : undefined
  }
}

/** 自动生成的参数名是英文键名，这里补一层常见语义的中文标签。 */
const LABEL_OVERRIDES: Record<string, string> = {
  model_name: '模型文件',
  lora_name: 'LoRA 文件',
  strength_model: '模型强度',
  strength_clip: 'CLIP 强度',
  clip_name: 'CLIP 模型',
  vae_name: 'VAE 文件',
  unet_name: 'UNET 文件',
  mode: '模式',
  align: '对齐',
  device: '设备',
  precision: '精度',
  steps: '步数',
  cfg: 'CFG',
  seed: '种子',
  sampler: '采样器',
  sampler_name: '采样器',
  scheduler: '调度器',
  filename_prefix: '文件名前缀',
  attention_backend: 'Star7 加速类型',
  format: '格式',
  codec: '编码',
  fps: '帧率',
  /* 导演节点（ComfyMiniMaxH3DirectorOpt）里最常改的那批 */
  task_type: '任务类型',
  run_model: '运行模型',
  second_run_model: '二采运行模型',
  second_sampler: '二采采样器',
  second_seed: '二采种子',
  second_only: '只跑二采',
  pipeline_cards: '流水线选卡',
  ref_max_size: '参考图最长边',
  total_frames: '总帧数',
  frame_rate: '帧率',
  shift_video: '视频 shift',
  shift_audio: '音频 shift',
  use_sigmas: '自定义 sigmas',
  upscale_model: '二采放大模型',
  global_prompt: '全局提示词',
  width: '宽度',
  height: '高度'
}

/**
 * 从 API format 生成节点表。
 *
 * 只认「值不是数组/对象」的 input —— 数组是连线，对象是复合输入，两类都不该
 * 在通用表单里出现（硬塞进去只会在提交时把图改坏）。
 */
export function parseApiWorkflow(api: ApiWorkflow | null | undefined): NodeSpec[] {
  if (!api) return []

  const counters = new Map<string, number>()
  const specs: NodeSpec[] = []

  for (const nodeId of orderedNodeIds(api)) {
    const node = api[nodeId]
    const type = String(node?.class_type ?? '')
    if (!type || HIDDEN_TYPES.has(type)) continue

    const ordinal = counters.get(type) ?? 0
    counters.set(type, ordinal + 1)

    const params: ParamSpec[] = []
    for (const [key, value] of Object.entries(node.inputs ?? {})) {
      const spec = inferSpec(key, value)
      if (!spec) continue
      const label = LABEL_OVERRIDES[key]
      params.push(label ? { ...spec, label } : spec)
    }

    specs.push({
      key: `${type}#${ordinal}`,
      type,
      title: node._meta?.title || type,
      group: GROUP_BY_TYPE[type] ?? 'other',
      panel: type === 'MiniMaxH3LatentUpscaleModelOpt' ? 'upscale' : undefined,
      params,
      present: true
    })
  }

  return specs.sort((a, b) => {
    const ga = GROUP_ORDER.indexOf(a.group)
    const gb = GROUP_ORDER.indexOf(b.group)
    return ga === gb ? a.title.localeCompare(b.title) : ga - gb
  })
}

/** 没导入 API 基线时，控制台仍然要能编辑放大节点。 */
export function fallbackNodeSpecs(): NodeSpec[] {
  return [
    {
      key: 'MiniMaxH3LatentUpscaleModelOpt#0',
      type: 'MiniMaxH3LatentUpscaleModelOpt',
      title: '二采放大（Latent Upscaler 3D）',
      group: 'second',
      panel: 'upscale',
      params: upscaleParamSpecs(),
      present: false
    }
  ]
}

/* ------------------------------------------------------------------ *
 * 值 <-> API
 * ------------------------------------------------------------------ */

/** 从 API 基线抽出所有可配参数的初始值。 */
export function valuesFromApi(api: ApiWorkflow | null | undefined): Record<string, ParamValue> {
  const out: Record<string, ParamValue> = {}
  const counters = new Map<string, number>()
  if (!api) return out

  for (const nodeId of orderedNodeIds(api)) {
    const node = api[nodeId]
    const type = String(node?.class_type ?? '')
    if (!type || HIDDEN_TYPES.has(type)) continue
    const ordinal = counters.get(type) ?? 0
    counters.set(type, ordinal + 1)

    for (const [key, value] of Object.entries(node.inputs ?? {})) {
      if (isLink(value) || value === null || typeof value === 'object') continue
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        out[`${type}#${ordinal}.${key}`] = value
      }
    }
  }
  return out
}

/** 放大节点的值单独取，因为它的 mode 是个嵌套结构。 */
export function upscaleValuesFromApi(
  api: ApiWorkflow | null | undefined
): Record<string, ParamValue> | null {
  if (!api) return null
  for (const nodeId of Object.keys(api)) {
    const node = api[nodeId]
    if (node?.class_type !== 'MiniMaxH3LatentUpscaleModelOpt') continue
    const inputs = (node.inputs ?? {}) as Record<string, unknown>
    const modeRaw = inputs.mode
    const mode = typeof modeRaw === 'object' && modeRaw !== null
      ? (modeRaw as Record<string, unknown>)
      : { mode: typeof modeRaw === 'string' ? modeRaw : undefined }
    // 三种写法都要认：旧版 dict（mode.megapixels 在 dict 里）、扁平键
    // （inputs['mode.megapixels']，真实导出就是这个）、以及兜底的裸 inputs[k]。
    const pick = (k: string, fallback: ParamValue): ParamValue => {
      const v = mode[k] ?? inputs[k] ?? inputs[`mode.${k}`]
      return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? v : fallback
    }
    return {
      model_name: pick('model_name', UPSCALE_MODEL_FALLBACK[0]),
      mode: pick('mode', 'megapixels'),
      scale: pick('scale', 2),
      width: pick('width', 1280),
      height: pick('height', 704),
      megapixels: pick('megapixels', 1),
      align: pick('align', 32),
      enable_temporal_chunking: pick('enable_temporal_chunking', true),
      force_unload: pick('force_unload', true),
      device: pick('device', 'cuda'),
      precision: pick('precision', 'fp16')
    }
  }
  return null
}

/* ------------------------------------------------------------------ *
 * 三条模型支路（主模型 / 模型 B / 模型 C）
 * ------------------------------------------------------------------ */

/**
 * 导演节点上的三个模型口。
 *
 * `run_model` 只是"这次用哪一条"，三条支路本身各挂着一整套
 * loader → LoRA → Star7 分块。所以配模型文件不能按 `MiniMaxH3FP16LoaderStar7#0/1/2`
 * 硬编码 —— 导出图里节点 id 的顺序和主/B/C 并不一致（实测主=1、C=18、B=22），
 * 序号一错，"模型 B"就会改到模型 C 上。这里按导演节点的 `model` / `model_b` /
 * `model_c` 连线往上反查。
 */
export const MODEL_PORTS = [
  { port: 'model', label: '主模型' },
  { port: 'model_b', label: '模型 B' },
  { port: 'model_c', label: '模型 C' }
] as const

export type ModelPort = (typeof MODEL_PORTS)[number]['port']

export interface ModelBranch {
  port: ModelPort
  label: string
  /** `MiniMaxH3FP16LoaderStar7#序号`；支路里没有该节点时为 null */
  loaderKey: string | null
  /** `LoraLoaderModelOnly#序号` */
  loraKey: string | null
  /** `MiniMaxH3ActivationChunkStar7#序号`（Star7 加速类型挂在这里） */
  chunkKey: string | null
}

const MODEL_DIRECTOR_TYPES = ['ComfyMiniMaxH3DirectorOpt', 'MiniMaxH3DirectorOpt']

/** 沿模型连线往上走时可能遇到的节点；只认这些，避免顺着 VAE / CLIP 走偏 */
const MODEL_CHAIN_TYPES = new Set([
  'MiniMaxH3FP16LoaderStar7',
  'LoraLoaderModelOnly',
  'MiniMaxH3ActivationChunkStar7',
  'TESpeedMiniMaxH3',
  'H3MultiGPUPatchModel'
])

/** node id → `class_type#序号`，序号规则与 :func:`parseApiWorkflow` 完全一致 */
export function nodeKeysById(api: ApiWorkflow): Map<string, string> {
  const counters = new Map<string, number>()
  const out = new Map<string, string>()
  for (const nodeId of orderedNodeIds(api)) {
    const type = String(api[nodeId]?.class_type ?? '')
    if (!type) continue
    const ordinal = counters.get(type) ?? 0
    counters.set(type, ordinal + 1)
    out.set(nodeId, `${type}#${ordinal}`)
  }
  return out
}

/** 取节点自己的上游 MODEL 连线（`inputs.model` 优先，其次任一模型链上的连线） */
function modelUpstream(api: ApiWorkflow, node: ApiNode | undefined): unknown {
  let fallback: unknown
  for (const [key, value] of Object.entries(node?.inputs ?? {})) {
    if (!isLink(value)) continue
    const upType = String(api[(value as [string, number])[0]]?.class_type ?? '')
    if (key === 'model' || MODEL_CHAIN_TYPES.has(upType)) return value
    if (fallback === undefined) fallback = value
  }
  return fallback
}

/** 找导演节点：顺序口径与 nodeKeysById / parseApiWorkflow 一致 */
function directorNodeId(api: ApiWorkflow): string | undefined {
  return orderedNodeIds(api).find((id) => {
    const t = api[id]?.class_type
    return typeof t === 'string' && MODEL_DIRECTOR_TYPES.includes(t)
  })
}

/**
 * 沿导演节点的一个模型口走一遍，记下整条链上的节点与三类核心节点。
 *
 * `modelBranchesOf`（交付页配模型文件）和 `groupNodesByBranch`（控制台分模块）
 * 共用这一份走法 —— 两边必须认同一条链，否则控制台里的「模型 B」和交付页改的
 * 就不是同一个 loader。
 *
 * 走法：沿着 `model` 连线一层层往上游，最近的同类型节点算这条支路的。同一类
 * 节点串了两个时取离导演节点最近的那个 —— 那才是决定最终权重的那个。
 */
function walkModelPort(
  api: ApiWorkflow,
  directorId: string | undefined,
  port: ModelPort,
  keys: Map<string, string>
): { ids: string[]; branch: ModelBranch } {
  const label = MODEL_PORTS.find((p) => p.port === port)?.label ?? port
  const branch: ModelBranch = { port, label, loaderKey: null, loraKey: null, chunkKey: null }
  const ids: string[] = []
  if (!directorId) return { ids, branch }

  let link: unknown = (api[directorId].inputs ?? {})[port]
  const seen = new Set<string>()
  while (isLink(link)) {
    const id = (link as [string, number])[0]
    if (seen.has(id)) break
    seen.add(id)
    ids.push(id)
    const node = api[id]
    const type = String(node?.class_type ?? '')
    if (type === 'MiniMaxH3ActivationChunkStar7' && !branch.chunkKey) {
      branch.chunkKey = keys.get(id) ?? null
    } else if (type === 'LoraLoaderModelOnly' && !branch.loraKey) {
      branch.loraKey = keys.get(id) ?? null
    } else if (type === 'MiniMaxH3FP16LoaderStar7') {
      branch.loaderKey = keys.get(id) ?? null
      break
    }
    link = modelUpstream(api, node)
  }
  return { ids, branch }
}

/** 从导演节点的三个模型口反查每条支路上的 loader / LoRA / Star7 分块。 */
export function modelBranchesOf(api: ApiWorkflow): ModelBranch[] {
  const keys = nodeKeysById(api)
  const directorId = directorNodeId(api)
  return MODEL_PORTS.map(({ port }) => walkModelPort(api, directorId, port, keys).branch)
}

/** 导演台的模型口选择（`主模型 (model)` / `备用模型 1 (model_b)` …）→ 支路 */
export function modelPortOfChoice(choice: string): ModelPort {
  if (choice.includes('(model_b)')) return 'model_b'
  if (choice.includes('(model_c)')) return 'model_c'
  return 'model'
}

/** 请求体里的模型旋钮（h3svc 的 `model` / `loras` / `attention_backend`） */
export interface ModelKnobs {
  /** 服务上的 unet 文件名；h3svc 按文件名自己找 checkpoint */
  model?: string
  loras?: Array<{ name: string; strength: number }>
  attention_backend?: string
}

/**
 * 模型口那条支路上、界面上真正显示的模型旋钮。
 *
 * 交付页 / 控制台改的是模板里的 LoRA 与 Star7 节点，h3svc 的请求体只认
 * `loras` / `attention_backend` 两个字段 —— 不翻这一次，面板上写着 pika 4 步、
 * sol 全 int8，跑的还是服务默认的权重。值优先取模板覆盖（`values`），
 * 没覆盖过才回落到 API 图里的原始 widget。
 */
export function modelKnobsOf(
  api: ApiWorkflow | null | undefined,
  values: Record<string, ParamValue>,
  choice: string
): ModelKnobs {
  if (!api) return {}
  const port = modelPortOfChoice(choice)
  const branch = modelBranchesOf(api).find((b) => b.port === port)
  if (!branch) return {}
  // branch 里存的是节点键（`LoraLoaderModelOnly#0`），取原始 widget 得换回节点 id
  const idByKey = new Map<string, string>()
  for (const [id, key] of nodeKeysById(api)) idByKey.set(key, id)
  const read = (key: string | null, param: string): ParamValue | undefined => {
    if (!key) return undefined
    const overridden = values[`${key}.${param}`]
    if (overridden !== undefined) return overridden
    const raw = api[idByKey.get(key) ?? '']?.inputs?.[param]
    return typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean'
      ? raw
      : undefined
  }
  const out: ModelKnobs = {}
  const unet = String(read(branch.loaderKey, 'unet_name') ?? '').trim()
  if (unet) out.model = unet
  if (branch.loraKey) {
    const lora = String(read(branch.loraKey, 'lora_name') ?? '').trim()
    // 有 LoRA 节点但没选文件名 = 这一路显式不带（ComfyUI 空名就是不合并），
    // 发 `[]`；省略字段在 h3svc 里是另一回事：按模型种类套默认生产 LoRA。
    if (lora) {
      const strength = Number(read(branch.loraKey, 'strength_model'))
      out.loras = [{ name: lora, strength: strength > 0 ? strength : 1 }]
    } else {
      out.loras = []
    }
  }
  const accel = String(read(branch.chunkKey, 'attention_backend') ?? '').trim()
  if (accel) out.attention_backend = accel
  return out
}

/**
 * 一采 / 二采两套模型配置。
 *
 * 导演节点的模型支路（model / model_b）以前是「主模型 / 备用模型」，h3svc 没有
 * 备用权重，现在借用成**两个模型配置**：一采用 `model` 这条，二采用 `model_b`
 * 这条；`model_b` 没接线时二采就跟随一采（返回空对象）。
 */
export function passModelKnobsOf(
  api: ApiWorkflow | null | undefined,
  values: Record<string, ParamValue>
): { first: ModelKnobs; second: ModelKnobs } {
  return {
    first: modelKnobsOf(api, values, '主模型 (model)'),
    second: modelKnobsOf(api, values, '备用模型 1 (model_b)')
  }
}

/** 两套模型配置 → 运行配置的 extras（提交时翻译成请求体字段）。 */
export function modelExtrasOf(knobs: { first: ModelKnobs; second: ModelKnobs }): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (knobs.first.model) out.model = knobs.first.model
  if (knobs.first.loras) out.loras = knobs.first.loras
  if (knobs.first.attention_backend) out.attention_backend = knobs.first.attention_backend
  if (knobs.second.model) out.second_model = knobs.second.model
  if (knobs.second.loras) out.second_loras = knobs.second.loras
  if (knobs.second.attention_backend) out.second_attention_backend = knobs.second.attention_backend
  return out
}

export interface BranchNodeSection {
  port: ModelPort
  label: string
  /** 这一路的核心节点（模型文件 / LoRA / Star7 各挂在哪） */
  branch: ModelBranch
  /** 链上的节点卡片，按离导演节点由近到远排 */
  nodes: NodeSpec[]
}

export interface BranchNodeLayout {
  sections: BranchNodeSection[]
  /** 不接在任何一个模型口上的节点（CLIP / VAE、采样、输出、预览…） */
  shared: NodeSpec[]
}

/**
 * 把参数表节点按导演节点的三个模型口分模块，供工作流控制台用。
 *
 * 以前控制台只按功能类别分（模型 / LoRA / 加速…），三条支路各自的 loader、
 * LoRA、Star7 全混在一起，看不出哪个属于主模型、哪个属于 B / C。这里按
 * `model` / `model_b` / `model_c` 的连线反查，不按 `类型#序号` 硬编码 ——
 * 导出图里节点顺序和主/B/C 对不上（实测主=1、C=18、B=22）。
 *
 * 返回 null = 这份图认不出模型支路（没导入 / 没有导演节点 / 三个口都没接线），
 * 调用方应退回按功能分组，而不是摆三个空模块。
 */
export function groupNodesByBranch(
  api: ApiWorkflow | null | undefined,
  nodes: NodeSpec[]
): BranchNodeLayout | null {
  if (!api) return null
  const directorId = directorNodeId(api)
  if (!directorId) return null

  const keys = nodeKeysById(api)
  const walks = MODEL_PORTS.map(({ port }) => walkModelPort(api, directorId, port, keys))
  if (!walks.some((w) => w.ids.length)) return null

  /** 节点 key → 独占它的支路；被两条以上支路共用时记 null */
  const owner = new Map<string, ModelPort | null>()
  for (const w of walks) {
    for (const id of w.ids) {
      const key = keys.get(id)
      if (!key) continue
      if (!owner.has(key)) owner.set(key, w.branch.port)
      else if (owner.get(key) !== w.branch.port) owner.set(key, null)
    }
  }

  const byKey = new Map(nodes.map((n) => [n.key, n]))
  const sections: BranchNodeSection[] = walks.map((w) => ({
    port: w.branch.port,
    label: w.branch.label,
    branch: w.branch,
    nodes: w.ids
      .map((id) => keys.get(id) ?? '')
      .filter((key) => key && owner.get(key) === w.branch.port)
      .map((key) => byKey.get(key))
      .filter((n): n is NodeSpec => !!n)
  }))

  // 共用的 loader 两条支路都不独占，统一落到「通用」，不让同一张卡片出现两次。
  const inBranch = new Set(sections.flatMap((s) => s.nodes.map((n) => n.key)))
  return { sections, shared: nodes.filter((n) => !inBranch.has(n.key)) }
}

/**
 * h3svc 真正实现的 `attention_backend`。
 *
 * 原来的这份列表抄的是 ComfyUI 节点源码的全部候选（20 个），但剧本台只连
 * h3svc，其余模式发过去一律 400。这里只留服务端 `ATTENTION_BACKENDS` 认识的
 * 四个，schema 里若是从旧模板带进了别的值，也要按这份交集滤掉。
 */
export const STAR7_ATTENTION_BACKENDS = [
  'existing',
  'comfy_kitchen_int8',
  'sol',
  'sol_sm75_all_int8'
]

/** 把候选表（可能来自旧模板的 object_info）收窄到 h3svc 支持的那几个。 */
export function supportedAttentionBackends(list: string[]): string[] {
  return list.filter((v) => STAR7_ATTENTION_BACKENDS.includes(v))
}

/**
 * 把模板值写回 API 工作流（深拷贝，不改原对象）。
 *
 * 返回 `{ api, applied, skipped }`：
 * - `applied` 实际写入的参数个数
 * - `skipped` 在工作流里找不到对应节点/键的参数（换工作流后会出现，要如实报出来，
 *   不能静默丢弃 —— 静默丢弃意味着用户以为生效了但跑的是默认值）
 */
export function applyTemplateToApi(
  api: ApiWorkflow,
  values: Record<string, ParamValue>
): { api: ApiWorkflow; applied: number; skipped: string[] } {
  const next: ApiWorkflow = JSON.parse(JSON.stringify(api))
  const byType = nodesByType(next)

  const upscaleBuckets = new Map<string, Record<string, ParamValue>>()
  let applied = 0
  const skipped: string[] = []

  for (const [fullKey, value] of Object.entries(values)) {
    const dot = fullKey.indexOf('.')
    if (dot < 0) {
      skipped.push(fullKey)
      continue
    }
    const nodeKey = fullKey.slice(0, dot)
    const param = fullKey.slice(dot + 1)
    const hash = nodeKey.lastIndexOf('#')
    if (hash < 0) {
      skipped.push(fullKey)
      continue
    }
    const type = nodeKey.slice(0, hash)
    const ordinal = Number(nodeKey.slice(hash + 1))
    const nodeId = byType.get(type)?.[ordinal]
    if (!nodeId) {
      skipped.push(fullKey)
      continue
    }

    if (type === 'MiniMaxH3LatentUpscaleModelOpt') {
      const bucket = upscaleBuckets.get(nodeId) ?? {}
      bucket[param] = value
      upscaleBuckets.set(nodeId, bucket)
      continue
    }

    const inputs = next[nodeId].inputs ?? (next[nodeId].inputs = {})
    if (!(param in inputs)) {
      skipped.push(fullKey)
      continue
    }
    inputs[param] = value
    applied += 1
  }

  for (const [nodeId, bucket] of upscaleBuckets) {
    const inputs = next[nodeId].inputs ?? (next[nodeId].inputs = {})
    if (bucket.mode !== undefined || 'mode' in inputs) {
      applyUpscaleMode(inputs, bucket)
      applied += 1
    }
    for (const [k, v] of Object.entries(bucket)) {
      // mode 与它的子键（mode.*）以及三套子参数都已由 applyUpscaleMode 处理；
      // 这里再写一遍会把切模式前残留的旧子键带回来。
      if (
        k === 'mode' ||
        k.startsWith('mode.') ||
        k === 'scale' ||
        k === 'width' ||
        k === 'height' ||
        k === 'megapixels'
      ) {
        continue
      }
      inputs[k] = v
      applied += 1
    }
  }

  return { api: next, applied, skipped }
}

/* ------------------------------------------------------------------ *
 * 导演节点的 IMAGE 出口是 uint8 —— 原生 CreateVideo 会把整片做成负片
 * ------------------------------------------------------------------ */

/** 接受 uint8 [0,255] 帧的建视频节点（H3 包自带，参数与原生完全兼容） */
export const UINT8_CREATE_VIDEO = 'MiniMaxH3CreateVideoU8Opt'

const DIRECTOR_TYPES = ['ComfyMiniMaxH3DirectorOpt', 'MiniMaxH3DirectorOpt']

/**
 * 把 `CreateVideo` 换成 `MiniMaxH3CreateVideoU8Opt`。
 *
 * 为什么必须换：导演节点的 `images` 出口自 r360-cp 起是 **uint8 [0,255]**
 * （省 3/4 内存，19 段从 25.8 GiB 降到 6.6 GiB）。ComfyUI 原生 `CreateVideo`
 * 假定输入是 float32 [0,1]，写帧时执行 `(frame * 255).byte()` —— 对 uint8
 * 就是整数回绕：`x * 255 mod 256 == 256 - x`，**整片正好变成负片**（白↔黑、
 * 暖↔冷），而写进缓存的段 clip 走的是另一条编码路径（识别 uint8），完全正常。
 * 结果就是"四段片段和合成完全不一致"。
 *
 * U8 版节点认 uint8 直接把字节交给编码器，float32 输入也照样处理，所以是
 * drop-in。只有模板里有导演节点时才动 —— 别的图里的 CreateVideo 没这个前提。
 */
export function upgradeUint8CreateVideo(api: ApiWorkflow): {
  api: ApiWorkflow
  upgraded: number
} {
  const hasDirector = Object.values(api).some(
    (n) => typeof n?.class_type === 'string' && DIRECTOR_TYPES.includes(n.class_type)
  )
  if (!hasDirector) return { api, upgraded: 0 }

  let upgraded = 0
  const next: ApiWorkflow = JSON.parse(JSON.stringify(api))
  for (const node of Object.values(next)) {
    if (!node || node.class_type !== 'CreateVideo') continue
    node.class_type = UINT8_CREATE_VIDEO
    const inputs = (node.inputs ??= {})
    // U8 节点的 bit_depth 是字符串枚举（"8" / "10"），原生是 auto/8/10；
    // 直接透传数字 8 会被 ComfyUI 的 combo 校验拒掉。
    const depth = inputs.bit_depth
    inputs.bit_depth = depth === 10 || depth === '10' ? '10' : '8'
    upgraded += 1
  }
  return { api: next, upgraded }
}

/**
 * 关掉采样时的实时预览（`liveTaePreview`）。
 *
 * 那个预览是"每一步把预测的 x0 用 TAE 解成一张小图 → JPEG → base64 → 推给
 * 界面"，而看它的只有 ComfyUI 原生界面 —— 剧本台从头到尾没有消费它。也就是说
 * 凡是从剧本台提交的每一跑，都在为一块没人看的画面付采样时间：GPU 那半（TAE
 * 解码）每步都得跑，插件侧即便把 CPU 那半（PIL/base64/推送）挪到独立线程并做
 * 了"上一帧没发完就丢这一帧"，也省不掉 GPU 这一下。
 *
 * 这里把它钉成 `false`，动的是**这次提交用的那份 API** 里的 `timeline_data`：
 * 模板不动、节点默认值不动、ComfyUI 里手点运行照样有预览。改的是解出来的副本，
 * 传进来的对象不会被就地改写。
 *
 * 想恢复预览：删掉 `stores/run.ts` 里那两处 `disableDirectorLivePreview` 调用即可。
 *
 * 返回改了几个导演节点（0 表示本来就没开，或者这份工作流里没有导演节点）。
 */
export function disableDirectorLivePreview(api: ApiWorkflow): number {
  let patched = 0
  for (const node of Object.values(api)) {
    if (!node || !DIRECTOR_TYPES.includes(String(node.class_type ?? ''))) continue
    const inputs = node.inputs
    if (!inputs) continue
    const raw = inputs.timeline_data
    let timeline: Record<string, unknown>
    if (typeof raw === 'string') {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        timeline = parsed as Record<string, unknown>
      } catch {
        // timeline_data 不是 JSON：不猜，原样留着让节点自己报错
        continue
      }
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      timeline = { ...(raw as Record<string, unknown>) }
    } else {
      continue
    }
    if (timeline.liveTaePreview === false) continue
    timeline.liveTaePreview = false
    inputs.timeline_data = typeof raw === 'string' ? JSON.stringify(timeline) : timeline
    patched += 1
  }
  return patched
}
