/**
 * 两套模型配置的行模型，以及「没有 ComfyUI 工作流模板时直接写 extras」的映射。
 *
 * 剧本台走 h3svc 原生链路后，模型配置本不该再依赖 ComfyUI 导出的 API 工作流：
 * 一采 / 二采各一套 checkpoint / LoRA / Star7 加速，最终都落到请求体的
 * `model|loras|attention_backend` 与 `second.*`（见后端 `h3svc.build_series`）。
 * 以前这两行是从模板的模型口反推出来的，没有导入工作流就整块不可用。
 *
 * 这里给出一个纯函数版：模板没有模型口时合成两行，读写直接落在 `RunConfig.extras`
 * 上；模板有模型口时仍沿用模板（由调用方决定，不在这个文件里）。
 */

import type { RunConfig } from '@/domain/run'

/** 一采写顶层、二采写 second_*，与 `server/h3svc.py` 的 `MODEL_EXTRA_KEYS` 一致 */
export interface NativeModelKeys {
  unet: 'model' | 'second_model'
  loras: 'loras' | 'second_loras'
  accel: 'attention_backend' | 'second_attention_backend'
}

export function nativeModelKeys(port: string): NativeModelKeys {
  return port === 'model_b'
    ? { unet: 'second_model', loras: 'second_loras', accel: 'second_attention_backend' }
    : { unet: 'model', loras: 'loras', accel: 'attention_backend' }
}

/**
 * LoRA 下拉里「显式不加」的哨兵值。
 *
 * n-select 把空串和「没选」看成同一个东西，所以「不加 LoRA」要单独占一个值；
 * 选中后写进 extras 的是 `loras: []`（h3svc 里这才是「这一路不带 LoRA」，
 * 字段缺省是另一回事：走服务默认的生产 LoRA）。
 */
export const NO_LORA_VALUE = '__no_lora__'

/** 与 `UnifiedRunParams` / `useSegmentProducts` 里模板行同形的字段 */
export interface ModelConfigRow {
  port: string
  label: string
  unet: string
  lora: string
  /** LoRA 显式为空（extras 里是 `[]` / 模板 LoRA 节点没选文件名）= 不加 LoRA */
  loraExplicitEmpty: boolean
  accel: string
  /** 这一路能不能配（模板行看有没有 loader 节点；合成行恒为真） */
  present: boolean
  canUnet: boolean
  canLora: boolean
  canAccel: boolean
  /** 合成行 = 直接写 extras，没有模板节点 */
  native: boolean
  loaderKey: string | null
  loraKey: string | null
  chunkKey: string | null
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** `loras` 里第一个文件名（面板一行只放一个 LoRA） */
export function firstLoraName(value: unknown): string {
  if (!Array.isArray(value)) return ''
  for (const entry of value) {
    if (typeof entry === 'string' && entry.trim()) return entry.trim()
    if (entry && typeof entry === 'object') {
      const name = asString((entry as { name?: unknown }).name)
      if (name) return name
    }
  }
  return ''
}

/** 合成两行（模板没有模型口时的退路）；值来自 extras，写入也回 extras */
export function nativeModelRows(extras: Record<string, unknown> | null | undefined): ModelConfigRow[] {
  const src = extras ?? {}
  const make = (port: 'model' | 'model_b', label: string): ModelConfigRow => {
    const keys = nativeModelKeys(port)
    return {
      port,
      label,
      unet: asString(src[keys.unet]),
      lora: firstLoraName(src[keys.loras]),
      loraExplicitEmpty: Array.isArray(src[keys.loras]) && (src[keys.loras] as unknown[]).length === 0,
      accel: asString(src[keys.accel]),
      present: true,
      canUnet: true,
      canLora: true,
      canAccel: true,
      native: true,
      loaderKey: null,
      loraKey: null,
      chunkKey: null
    }
  }
  return [make('model', '一采模型配置'), make('model_b', '二采模型配置')]
}

/**
 * 把一次模型改动写进 extras，返回**新的完整 extras**（`patchConfig` 是整体替换）。
 *
 * - unet → `model` / `second_model`（空串=删掉，走服务默认）
 * - accel → `attention_backend` / `second_attention_backend`
 * - lora → `loras` / `second_loras`：保留同名项的强度；清空时两路都写 `[]`
 *   （`[]` 在 h3svc 里是「这一路显式不带 LoRA」；一采删字段反而是走服务默认的
 *   生产 LoRA，所以不能拿删字段表示「不加」）
 */
export function patchNativeModelKnob(
  extras: Record<string, unknown> | null | undefined,
  port: string,
  field: 'unet' | 'lora' | 'accel',
  value: string
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(extras ?? {}) }
  const keys = nativeModelKeys(port)
  const v = (value ?? '').trim()
  if (field === 'unet') {
    if (v) next[keys.unet] = v
    else delete next[keys.unet]
    return next
  }
  if (field === 'accel') {
    if (v) next[keys.accel] = v
    else delete next[keys.accel]
    return next
  }
  // lora
  if (!v) {
    next[keys.loras] = []
    return next
  }
  let strength = 1
  const prev = Array.isArray(next[keys.loras]) ? (next[keys.loras] as unknown[]) : []
  for (const entry of prev) {
    if (entry && typeof entry === 'object' && asString((entry as { name?: unknown }).name) === v) {
      const s = Number((entry as { strength?: unknown }).strength)
      if (Number.isFinite(s)) strength = s
      break
    }
  }
  next[keys.loras] = [{ name: v, strength }]
  return next
}

/**
 * 整 job 级的文本编码器后端（`te_backend`）：native（原生 Qwen3-VL）/ pk
 * （Qwen3.5 donor + Plato's Key）。一次 job 一二采共用同一段编码，所以它不是
 * 一采/二采各一份，而是整个运行配置上的一个字段。
 */
export function nativeTeBackend(extras: Record<string, unknown> | null | undefined): string {
  return asString((extras ?? {}).te_backend)
}

/** 写 job 级 `te_backend`；空串 = 删字段，走服务默认（`--te-backend`）。 */
export function patchTeBackend(
  extras: Record<string, unknown> | null | undefined,
  value: string
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(extras ?? {}) }
  const v = (value ?? '').trim()
  if (v) next.te_backend = v
  else delete next.te_backend
  return next
}

/**
 * 提交前拿目标服务的清单核对这套配置里点名的权重。
 *
 * 只核对「真会发出去」的东西（和 `server/h3svc.py` 的 `_apply_model_extras` 同口径）：
 * 一采的 `model/loras/attention_backend`、二采开着时的 `second_*`。`model` 就是
 * 服务上的 unet 文件名，直接对清单；清单里没有就返回一句人话，调用方直接拦下
 * 这跑 —— 别等素材传完才被对面 400。
 *
 * 清单缺项（服务没报某类）时该类别不校验：老服务没上报不能因此封死提交。
 */
export function missingServiceAssets(
  cfg: RunConfig,
  inventory: {
    modelFiles: string[]
    loras: string[]
    backends: string[]
    teBackends?: string[]
  } | null,
  secondOn: boolean
): string[] {
  if (!inventory) return []
  const extras = (cfg.extras ?? {}) as Record<string, unknown>
  const out: string[] = []

  const check = (
    label: string,
    model: unknown,
    loras: unknown,
    accel: unknown
  ): void => {
    const ckpt = asString(model)
    // 老配置里可能还存着 'ref2va' / 'fl2va'；那不指向具体文件，服务端自己认，这里不拦
    const legacyKind = /^(ref2va|fl2va)$/i.test(ckpt)
    if (ckpt && !legacyKind && inventory.modelFiles.length && !inventory.modelFiles.includes(ckpt)) {
      out.push(`${label}模型「${ckpt}」目标服务没有（可选：${inventory.modelFiles.join(' / ')}）`)
    }
    const loraNames = Array.isArray(loras)
      ? loras
          .map((e) =>
            typeof e === 'string' ? e.trim() : asString((e as { name?: unknown })?.name)
          )
          .filter(Boolean)
      : []
    for (const name of loraNames) {
      if (inventory.loras.length && !inventory.loras.includes(name)) {
        out.push(`${label}LoRA「${name}」目标服务没有`)
      }
    }
    const acc = asString(accel)
    if (acc && inventory.backends.length && !inventory.backends.includes(acc)) {
      out.push(`${label}Star7 加速「${acc}」目标服务不支持（可选：${inventory.backends.join(' / ')}）`)
    }
  }

  check('一采', extras.model, extras.loras, extras.attention_backend)
  if (secondOn) {
    check('二采', extras.second_model, extras.second_loras, extras.second_attention_backend)
  }
  // job 级文本编码器：点名了就必须在这台上能用（清单缺这类时不校验）
  const te = asString(extras.te_backend)
  if (te && inventory.teBackends && inventory.teBackends.length
      && !inventory.teBackends.includes(te)) {
    out.push(`文本编码器「${te}」目标服务不支持（可选：${inventory.teBackends.join(' / ')}）`)
  }
  return out
}
