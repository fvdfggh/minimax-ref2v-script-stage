/**
 * 把两种来源的节点定义归一成同一套 ParamSpec。
 *
 * 为什么要归一：ComfyUI 的 `/object_info` 只在进程活着时给得出，而用户的大半
 * 时间是"先配参数、待会儿再起服务"。所以又加了从节点包源码静态抽的一条路。
 * 两条路的原始结构完全不同，UI 不该关心它拿到的是哪一份 —— 归一之后，
 * 参数中心在两种状态下长得一样，只是标注一下来源和覆盖程度。
 *
 * 参数键统一是 `class_type#序号.参数名`，和模板的键完全一致：
 * 这样在"全部参数"里配好的值，导入工作流后能被 applyTemplateToApi 直接命中，
 * 不需要任何迁移。
 */

import type { NodeGroup, ParamKind, ParamSpec, ParamValue } from './workflow'

export interface NodeSchema {
  /** class_type。模板键的前半段就是它。 */
  type: string
  display: string
  category: string
  group: NodeGroup
  params: ParamSpec[]
  source: 'object_info' | 'source'
}

/** object_info 里单个参数的原始形态：`[类型或候选数组, 配置]` */
type RawInput = [unknown, Record<string, unknown>?] | unknown

interface RawNodeInfo {
  input?: { required?: Record<string, RawInput>; optional?: Record<string, RawInput> }
  display_name?: string
  category?: string
  description?: string
}

const SCALAR_KINDS: Record<string, ParamKind> = {
  INT: 'int',
  FLOAT: 'float',
  STRING: 'text',
  BOOLEAN: 'bool',
  COMBO: 'enum'
}

/** object_info 的 category → 本项目的分组。匹配不上就落 other。 */
const CATEGORY_GROUPS: Array<{ test: RegExp; group: NodeGroup }> = [
  { test: /lora|adapter/i, group: 'lora' },
  { test: /model|loader|unet|checkpoint|diffusion/i, group: 'model' },
  { test: /sampl|sigmas|scheduler|guid/i, group: 'sample' },
  { test: /upscal|second|refine/i, group: 'second' },
  { test: /accel|speed|chunk|offload|memory|cache|multigpu|pipeline/i, group: 'accel' },
  { test: /video|audio|save|output|export/i, group: 'output' },
  { test: /preview|image[-_ ]?show|display|view/i, group: 'preview' }
]

export function groupOf(type: string, category: string): NodeGroup {
  const hay = `${type} ${category}`
  if (/director|timeline/i.test(hay)) return 'sample'
  for (const c of CATEGORY_GROUPS) if (c.test.test(hay)) return c.group
  return 'other'
}

function toParamValue(v: unknown): ParamValue | null {
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
  return null
}

/** 候选列表只认标量，复合结构（DYNAMICCOMBO 的分支对象）留给专用面板处理 */
function toStringList(list: unknown[]): string[] {
  const out: string[] = []
  for (const x of list) {
    if (typeof x !== 'string' && typeof x !== 'number') continue
    const s = String(x)
    if (!out.includes(s)) out.push(s)
  }
  return out
}

function normalizeOne(name: string, raw: RawInput, section: 'required' | 'optional'): ParamSpec | null {
  if (!Array.isArray(raw)) return null
  const [typeOrList, opts = {}] = raw as [unknown, Record<string, unknown>]

  // 候选数组直接当枚举（ComfyUI 的 COMBO 就这么表示）
  if (Array.isArray(typeOrList)) {
    const options = toStringList(typeOrList)
    if (!options.length) return null
    const def = toParamValue(opts.default) ?? options[0]
    return {
      key: name,
      label: name,
      kind: 'enum',
      default: def,
      options,
      hint: typeof opts.tooltip === 'string' ? opts.tooltip : ''
    }
  }

  // 新式 COMBO：`["COMBO", { options: [...] }]`（2026 版节点把候选挪进了配置，
  // 类型名只剩 "COMBO" 这个壳）。不认这一条，模型/卡号这类下拉就只剩空列表。
  if (String(typeOrList).toUpperCase() === 'COMBO' && Array.isArray(opts.options)) {
    const options = toStringList(opts.options as unknown[])
    if (options.length) {
      return {
        key: name,
        label: name,
        kind: 'enum',
        default: toParamValue(opts.default) ?? options[0],
        options,
        hint: typeof opts.tooltip === 'string' ? opts.tooltip : ''
      }
    }
  }

  const kind = SCALAR_KINDS[String(typeOrList).toUpperCase()]
  // 其它类型名（MODEL / CLIP / LATENT …）都是连线，值来自上游，不给手填入口
  if (!kind) return null

  const spec: ParamSpec = {
    key: name,
    label: name,
    kind,
    default: toParamValue(opts.default) ?? defaultOf(kind),
    hint: typeof opts.tooltip === 'string' ? opts.tooltip : ''
  }
  if (kind === 'int' || kind === 'float') {
    for (const k of ['min', 'max', 'step'] as const) {
      const v = opts[k]
      if (typeof v === 'number' && Number.isFinite(v)) spec[k] = v
    }
  }
  if (section === 'optional') spec.hint = spec.hint ? `${spec.hint}（可选）` : '（可选）'
  return spec
}

function defaultOf(kind: ParamKind): ParamValue {
  if (kind === 'int' || kind === 'float') return 0
  if (kind === 'bool') return false
  return ''
}

/**
 * `/object_info` 的完整响应 → NodeSchema 列表。
 *
 * 只保留带参数的类型：接线类节点（Note / Reroute 之类）没有可配输入，
 * 列出来只会让列表变长。
 */
export function normalizeObjectInfo(doc: unknown): NodeSchema[] {
  if (!doc || typeof doc !== 'object') return []
  const out: NodeSchema[] = []
  for (const [type, info] of Object.entries(doc as Record<string, RawNodeInfo>)) {
    if (!info || typeof info !== 'object') continue
    const params: ParamSpec[] = []
    for (const section of ['required', 'optional'] as const) {
      const block = info.input?.[section]
      if (!block || typeof block !== 'object') continue
      for (const [name, raw] of Object.entries(block)) {
        const spec = normalizeOne(name, raw, section)
        // 同名只保留一份（optional 里重复定义时以 required 为准）
        if (spec && !params.some((p) => p.key === name)) params.push(spec)
      }
    }
    if (!params.length) continue
    const category = String(info.category ?? '')
    out.push({
      type,
      display: String(info.display_name || type),
      category,
      group: groupOf(type, category),
      params,
      source: 'object_info'
    })
  }
  return out
}

/** 后端 `?kind=nodes` 的返回 → NodeSchema 列表（离线兜底） */
export function normalizeSourceScan(doc: unknown): NodeSchema[] {
  if (!doc || typeof doc !== 'object') return []
  const nodes = (doc as { nodes?: Record<string, unknown> }).nodes
  if (!nodes || typeof nodes !== 'object') return []
  const out: NodeSchema[] = []
  for (const [type, raw] of Object.entries(nodes as Record<string, Record<string, unknown>>)) {
    const list = Array.isArray(raw?.params) ? raw.params : []
    const params: ParamSpec[] = []
    for (const p of list) {
      if (!p || typeof p !== 'object') continue
      const name = String((p as { name?: unknown }).name ?? '')
      const kind = String((p as { kind?: unknown }).kind ?? '')
      if (!name || !['int', 'float', 'bool', 'text', 'enum'].includes(kind)) continue
      const spec: ParamSpec = {
        key: name,
        label: name,
        kind: kind as ParamKind,
        default: toParamValue((p as { default?: unknown }).default) ?? defaultOf(kind as ParamKind),
        hint: String((p as { tooltip?: unknown }).tooltip ?? '')
      }
      if (kind === 'int' || kind === 'float') {
        for (const k of ['min', 'max', 'step'] as const) {
          const v = (p as Record<string, unknown>)[k]
          if (typeof v === 'number' && Number.isFinite(v)) spec[k] = v
        }
      }
      const options = (p as { options?: unknown }).options
      if (Array.isArray(options)) spec.options = options.map(String)
      params.push(spec)
    }
    if (!params.length) continue
    const category = String((raw as { category?: unknown })?.category ?? '')
    out.push({
      type,
      display: String((raw as { display?: unknown })?.display ?? type),
      category,
      group: groupOf(type, category),
      params,
      source: 'source'
    })
  }
  return out
}

/**
 * 合并两源：在线优先。
 *
 * 在线那份是 ComfyUI 自己报的，连枚举候选都给全；静态那份是源码猜的，
 * 动态构造的 INPUT_TYPES 会漏参数。所以**只用来补缺失的类型**，
 * 不拿它覆盖在线结果。
 */
export function mergeSchemas(online: NodeSchema[], offline: NodeSchema[]): NodeSchema[] {
  const map = new Map<string, NodeSchema>()
  for (const n of offline) map.set(n.type, n)
  for (const n of online) map.set(n.type, n)
  return [...map.values()].sort((a, b) => a.type.localeCompare(b.type))
}

/* ------------------------------------------------------------------ *
 * 用节点定义修正「从 API 工作流推断出来的参数」
 * ------------------------------------------------------------------ */

/**
 * 把 ComfyUI 报的节点定义贴到参数规格上。
 *
 * 为什么需要：控制台的参数表是从**导入的 API 工作流**反推的，而 API format
 * 里一个 Combo 输入只剩**当前值**（`"sampler_name": "euler"`），反推只能得到
 * 「这是个字符串」—— 于是采样器、调度器、任务类型全渲染成自由输入框，
 * 用户既看不到合法取值，也没法确认自己拼的字符串对不对。
 *
 * `/object_info` 给出的才是权威清单（ComfyUI 里 45 个采样器、11 个调度器都在上面），
 * 所以这里让定义**覆盖**推断结果：枚举候选、数值上下限、提示文案都以节点定义为准。
 *
 * 唯一的例外是手写规格已经写死的东西：放大节点那套三/四模式联动不靠 schema
 * （它的 `mode` 是 DYNAMICCOMBO，object_info 里根本没有扁平候选），所以只在
 * 「定义确实给了候选」时才改 kind，绝不把已写死的枚举清空。
 */
export function refineParamsWithSchema(params: ParamSpec[], node: NodeSchema | null): ParamSpec[] {
  if (!node || !node.params.length) return params
  const byKey = new Map(node.params.map((p) => [p.key, p]))
  return params.map((spec) => {
    const s = byKey.get(spec.key)
    if (!s) return spec
    const out: ParamSpec = { ...spec }

    if (s.kind === 'enum' && s.options?.length) {
      // 定义给了候选 → 一律是选择器（这正是用户要的「能选」）
      out.kind = 'enum'
      out.options = s.options
    } else if (spec.kind === 'text' || spec.kind === 'enum') {
      // 定义说是布尔/数字就按它走；反过来不认 —— 手写规格更懂这个节点的语义
      if (s.kind === 'bool' || s.kind === 'int' || s.kind === 'float') out.kind = s.kind
    }

    if (s.kind === 'int' || s.kind === 'float') {
      for (const k of ['min', 'max', 'step'] as const) {
        const v = s[k]
        if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
      }
    }
    if (!out.hint && s.hint) out.hint = s.hint
    return out
  })
}
