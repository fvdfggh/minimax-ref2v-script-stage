/**
 * 白模搭景 —— 用一句自然语言改站位 / 动作 / 机位 / 时长。
 *
 * 和意见补丁（advice.ts）同一个路数，但**不能复用**：那边按「第几镜、第几个动作」
 * 定位，模板只有一镜、没有动作时间轴，套过来会把序号全指错。
 *
 * 三条硬规矩：
 *   ① 模型只回补丁，不回整份模板 —— 整份重写会顺手改掉没被点到的人；
 *   ② 定位一律用清单序号与**词表 id**（站位预设、动作、运镜），不收自由坐标：
 *      白模的站位就是那六个预设，模型编一个 (1.37, -0.42) 在界面上根本选不回来；
 *   ③ 应用时逐条校验、越界的丢掉并回报 —— 模型偶尔会给出第 7 个主体、
 *      或把时长写成 30 秒，这些不能静默落库。
 */
import {
  CAMERA_CHOICES,
  CAST_LABEL,
  MANY_DEFAULT_N,
  MOTION_CHOICES,
  POSITION_PRESETS,
  defaultFrame,
  type ShotTemplate,
  type TemplateCastKind,
  type TemplateSlot
} from '@/domain/shotTemplate'
import { castMemberOf, type TemplateCastMember } from '@/domain/templateCast'
import { cleanJsonReply } from './templateEn'
import type { AnyChatMessage } from './types'

/* --------------------------- 补丁结构 --------------------------- */

export interface TemplateSlotPatch {
  /** 主体序号，1 起，对应清单里的编号 */
  index: number
  /** 换成班子里的哪个成员（用成员 id，清单里给了） */
  profileId?: string
  /** 站位预设 id（left-front / left / center / right / right-front / back） */
  position?: string
  /** 朝向（度，0 = 面向镜头，正 = 转向画面右侧），范围 -180..180 */
  faceDeg?: number
  /** 动作 id（见动作词表） */
  motion?: string
  /** 这一镜里是否开口说话 */
  speak?: boolean
}

export interface TemplateStagePatch {
  /** 一句话说明打算怎么改 */
  summary?: string
  slots?: TemplateSlotPatch[]
  add?: Array<{
    profileId?: string
    position?: string
    faceDeg?: number
    motion?: string
    speak?: boolean
  }>
  /** 要删的主体序号，1 起 */
  remove?: number[]
  /** 背景人群（仅多人档） */
  group?: { n?: number; spread?: number }
  camera?: { move?: string; fov?: number }
  /** 整镜时长（秒） */
  durationSec?: number
  /** 补丁表达不了、需要人自己处理的事 */
  notes?: string
}

/* --------------------------- 生成 --------------------------- */

const POSITION_VOCAB = POSITION_PRESETS.map((p) => `${p.id}（${p.label}，x=${p.x} z=${p.z}）`).join(' / ')
const MOTION_VOCAB = MOTION_CHOICES.map((m) => `${m.id}（${m.label}）`).join(' / ')
const CAMERA_VOCAB = CAMERA_CHOICES.map((c) => `${c.id}（${c.group} · ${c.label}）`).join(' / ')

function slotLine(seed: TemplateSlot, index: number, cast: TemplateCastMember[]): string {
  const member = castMemberOf(cast, seed.profileId)
  const pos = POSITION_PRESETS.reduce((best, p) =>
    Math.hypot(p.x - seed.x, p.z - seed.z) < Math.hypot(best.x - seed.x, best.z - seed.z) ? p : best
  )
  const face =
    seed.faceDeg === 0
      ? '面向镜头（0°）'
      : seed.faceDeg > 0
        ? `转向画面右侧（+${seed.faceDeg}°）`
        : `转向画面左侧（${seed.faceDeg}°）`
  const motion = MOTION_CHOICES.find((m) => m.id === seed.motion)
  const speak = seed.speak ? '，开口说话' : ''
  return `- ${index}. ${member.name}（id=${member.id}，${seed.role === 'lead' ? '主角' : '配角'}） 站位 ${pos.id}（${pos.label}） 朝向 ${face} 动作 ${seed.motion}（${motion?.label ?? seed.motion}）${speak}`
}

/**
 * 当前模板的描述块：主体清单 + 班子成员 + 三张词表。
 *
 * 「一句改白模」与「视频转白模」共用这一块 —— 两处各写一份，词表一改就漂。
 */
export function stageContext(tpl: ShotTemplate, cast: TemplateCastMember[]): string {
  const castLabel = CAST_LABEL[String(tpl.cast)]
  const group = tpl.cast === 'many' ? tpl.stage.group : null
  const camera = CAMERA_CHOICES.find((c) => c.id === tpl.camera.move)
  const slots = tpl.stage.slots.map((s, i) => slotLine(s, i + 1, cast)).join('\n')
  const people = cast
    .filter((m) => m.id !== 'p5')
    .map((m) => `- ${m.id}（${m.name}${m.refs.length ? ' · 有参考图' : ''}）`)
    .join('\n')
  return `【当前模板】
名称：${tpl.name}
人数档：${castLabel}${group ? `（背景人群 ${group.n} 人 · 横向 ${group.spread.toFixed(1)}m）` : ''}
时长：${tpl.stage.durationSec.toFixed(1)} 秒
机位：${tpl.camera.move}（${camera?.label ?? tpl.camera.move}）
垂直视角：${Math.round(tpl.camera.fov)}°

【主体清单（共 ${tpl.stage.slots.length} 个）】
${slots || '-（无）'}

【可用的班子成员】
${people}

【站位词表】${POSITION_VOCAB}
【动作词表】${MOTION_VOCAB}
【运镜词表】${CAMERA_VOCAB}`
}

export function buildTemplateStageMessages(
  tpl: ShotTemplate,
  cast: TemplateCastMember[],
  request: string
): [AnyChatMessage, AnyChatMessage] {
  return [
    {
      role: 'system',
      content: `你是白模预演的搭景助手。用户会对当前这一镜提出改法，你要把诉求变成结构化补丁。

这一条模板只有一个镜头，没有分镜序列、没有动作时间轴。你能改的只有：
主体（谁在画面里）、站位、朝向、动作、是否说话、背景人群、机位、时长。

硬性要求：
1. 只输出补丁 JSON，不要输出改好的整份模板，也不要输出提示词正文 ——
   提示词是由这些槽位自动生成的，改槽位就够了。
2. 补丁是「部分」的：只写你要改的字段，没提到的字段一律不出现。
3. 定位一律用清单里的序号（1 起）与词表里的 id，不要编造坐标、id 或成员。
4. 站位只能用站位词表里的 id；动作只能用动作词表里的 id；运镜只能用运镜词表里的 id。
5. 朝向用度：0 = 面向镜头，正数 = 转向画面右侧，负数 = 画面左侧，范围 -180..180。
6. 非多人档最多 4 个具名主体；多人档的具名主体也不超过 4 个，人群用 group.n 表示。
7. 时长 1..10 秒（允许 0.5 秒步进）；视角 20..70 度。
8. 用户没提的东西不要顺手改：不要因为加了一个人就重排所有人的站位。
9. 诉求表达不了（比如要换场景、要加道具）就写进 notes，不要硬改。
10. 输出必须是合法 JSON，不带解释文字、不带 Markdown 代码块。字段如下：
    summary    一句话说明改法（可选）
    slots[]    改既有主体：index 必填，其余 profileId / position / faceDeg / motion / speak 按需
    add[]      新增主体：profileId / position / faceDeg / motion / speak（都可选，缺省给中位）
    remove[]   删除主体：序号数组
    group      背景人群：n（2..12） / spread（横向米数，0.6..3）
    camera     机位：move（运镜 id） / fov（垂直视角）
    durationSec  整镜时长
    notes      补丁表达不了的事（可选）

最小示例 —— 让主角退到后景、机位推近、时长 6 秒：
{"summary":"主角退后，镜头推近","slots":[{"index":1,"position":"back"}],"camera":{"move":"push"},"durationSec":6}`
    },
    {
      role: 'user',
      content: `${stageContext(tpl, cast)}

【用户的改法】
${request}

请输出补丁。`
    }
  ]
}

export function parseStageReply(raw: string): TemplateStagePatch {
  const text = cleanJsonReply(raw)
  let obj: unknown
  try {
    obj = JSON.parse(text)
  } catch {
    throw new Error('白模改景解析失败：模型没按 JSON 回。重试一次通常就好')
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('白模改景解析失败：返回值不是对象')
  return obj as TemplateStagePatch
}

/* --------------------------- 应用 --------------------------- */

export interface StageApplyResult {
  /** 真正落下去的变化，一句一条，给 toast 用 */
  changes: string[]
  /** 被跳过的部分：说明原因，不静默丢弃 */
  warnings: string[]
  /** 模型自己标出的「做不了」 */
  notes: string
}

const POSITION_BY_ID = new Map(POSITION_PRESETS.map((p) => [p.id, p]))
const MOTION_IDS = new Set<string>(MOTION_CHOICES.map((m) => m.id))
const CAMERA_IDS = new Set<string>(CAMERA_CHOICES.map((c) => c.id))

function finite(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v))
}

function round1(v: number): number {
  return Math.round(v * 10) / 10
}

/**
 * 把补丁落到模板上（就地改，调用方之后 `save` 一次）。
 *
 * 只处理 white 模板：提示词模板的站位是测试条件，不该被一句改法悄悄挪掉。
 */
export function applyTemplateStagePatch(
  tpl: ShotTemplate,
  patch: TemplateStagePatch,
  cast: TemplateCastMember[]
): StageApplyResult {
  const changes: string[] = []
  const warnings: string[] = []
  const notes = typeof patch.notes === 'string' ? patch.notes.trim() : ''
  if (tpl.kind !== 'white') {
    return { changes, warnings: ['只有白模模板能改站位与机位；提示词模板请直接改指令'], notes }
  }

  const profileIds = new Set(cast.map((m) => m.id))
  const nameOf = (id: string) => castMemberOf(cast, id).name
  const slots = tpl.stage.slots
  const castBefore = tpl.cast
  const frameBefore = tpl.frame

  for (const p of patch.slots ?? []) {
    const index = Math.round(finite(p.index) ?? 0)
    const slot = slots[index - 1]
    if (!slot) {
      warnings.push(`没有第 ${index} 个主体：那条改动跳过了`)
      continue
    }
    if (p.profileId !== undefined) {
      if (!profileIds.has(p.profileId)) warnings.push(`主体 ${index}：名单里没有「${p.profileId}」，没换人`)
      else {
        slot.profileId = p.profileId
        changes.push(`主体 ${index} 换成 ${nameOf(p.profileId)}`)
      }
    }
    if (p.position !== undefined) {
      const preset = POSITION_BY_ID.get(p.position)
      if (!preset) warnings.push(`主体 ${index}：站位「${p.position}」不在预设里，没改`)
      else {
        slot.x = preset.x
        slot.z = preset.z
        changes.push(`主体 ${index} 移到${preset.label}`)
      }
    }
    if (p.faceDeg !== undefined) {
      const v = finite(p.faceDeg)
      if (v === null) warnings.push(`主体 ${index}：朝向不是数字，没改`)
      else {
        slot.faceDeg = Math.round(clamp(v, -180, 180))
        changes.push(`主体 ${index} 朝向 ${slot.faceDeg}°`)
      }
    }
    if (p.motion !== undefined) {
      if (!MOTION_IDS.has(p.motion)) warnings.push(`主体 ${index}：动作「${p.motion}」不在词表里，没改`)
      else {
        slot.motion = p.motion as TemplateSlot['motion']
        changes.push(`主体 ${index} 动作为 ${MOTION_CHOICES.find((m) => m.id === p.motion)?.label ?? p.motion}`)
      }
    }
    if (p.speak !== undefined) {
      slot.speak = !!p.speak
      changes.push(`主体 ${index} ${slot.speak ? '开口说话' : '不说话'}`)
    }
  }

  for (const add of patch.add ?? []) {
    if (slots.length >= 4) {
      warnings.push('具名主体最多 4 个：新增的那位跳过了')
      continue
    }
    const wanted = add.profileId && profileIds.has(add.profileId) ? add.profileId : ''
    const used = new Set(slots.map((s) => s.profileId))
    const pickId = wanted || cast.find((m) => m.id !== 'p5' && !used.has(m.id))?.id || 'p1'
    const preset = (add.position && POSITION_BY_ID.get(add.position)) || POSITION_BY_ID.get('center')!
    const face = finite(add.faceDeg)
    const motion = add.motion && MOTION_IDS.has(add.motion) ? add.motion : 'wait'
    slots.push({
      id: `s-ai-${Date.now().toString(36)}-${slots.length}`,
      role: slots.some((s) => s.role === 'lead') ? 'support' : 'lead',
      profileId: pickId,
      x: preset.x,
      z: preset.z,
      faceDeg: face === null ? 0 : Math.round(clamp(face, -180, 180)),
      motion: motion as TemplateSlot['motion'],
      speak: !!add.speak
    })
    if (add.motion && !MOTION_IDS.has(add.motion)) warnings.push(`新增主体：动作「${add.motion}」不在词表里，改成 wait`)
    if (add.position && !POSITION_BY_ID.has(add.position)) warnings.push(`新增主体：站位「${add.position}」不在预设里，放在中央`)
    changes.push(`加一位主体：${nameOf(pickId)}`)
  }

  const removeIdx = [...new Set((patch.remove ?? []).map((n) => Math.round(finite(n) ?? 0)))]
    .filter((n) => n >= 1)
    .sort((a, b) => b - a)
  for (const index of removeIdx) {
    if (index > slots.length) {
      warnings.push(`没有第 ${index} 个主体可删`)
      continue
    }
    if (slots.length <= 1) {
      warnings.push('不能把主体删光，最后一位留下了')
      continue
    }
    const [gone] = slots.splice(index - 1, 1)
    changes.push(`删掉主体 ${index}（${nameOf(gone.profileId)}）`)
  }

  if (patch.group) {
    if (tpl.cast !== 'many') warnings.push('这一档没有背景人群，group 那条忽略了')
    else {
      const next = tpl.stage.group ?? { n: MANY_DEFAULT_N, spread: 1.8 }
      const n = finite(patch.group.n)
      const spread = finite(patch.group.spread)
      if (n !== null) next.n = Math.round(clamp(n, 2, 12))
      if (spread !== null) next.spread = round1(clamp(spread, 0.6, 3))
      tpl.stage.group = next
      changes.push(`背景人群 ${next.n} 人 · 横向 ${next.spread.toFixed(1)}m`)
    }
  }

  if (patch.camera) {
    if (patch.camera.move !== undefined) {
      if (!CAMERA_IDS.has(patch.camera.move)) warnings.push(`运镜「${patch.camera.move}」不在词表里，没改`)
      else {
        tpl.camera.move = patch.camera.move as ShotTemplate['camera']['move']
        changes.push(`机位改成 ${CAMERA_CHOICES.find((c) => c.id === patch.camera?.move)?.label ?? patch.camera.move}`)
      }
    }
    const fov = finite(patch.camera.fov)
    if (fov !== null) {
      tpl.camera.fov = Math.round(clamp(fov, 20, 70))
      changes.push(`视角 ${tpl.camera.fov}°`)
    }
  }

  const duration = finite(patch.durationSec)
  if (duration !== null) {
    tpl.stage.durationSec = round1(clamp(duration, 1, 10))
    changes.push(`时长 ${tpl.stage.durationSec.toFixed(1)}s`)
  }

  /* 人数档跟着槽位数走：加人 → 从单人变双人，不是留一个「单人档站 2 人」的坏结构 */
  if (slots.length) {
    if (tpl.cast !== 'many' && slots.length > 4) {
      tpl.cast = 'many'
      tpl.stage.group = tpl.stage.group ?? { n: MANY_DEFAULT_N, spread: 1.8 }
      changes.push('主体超过 4 位：人数档改为多人')
    } else if (tpl.cast !== 'many') {
      tpl.cast = slots.length as TemplateCastKind
    }
  }

  /* 画面描述还是上一档的默认句时跟着换；手改过的（不在默认句里）不动 */
  const stillDefault = !frameBefore.trim() || frameBefore.trim() === defaultFrame(castBefore, tpl.stage.group?.n).trim()
  if (stillDefault && tpl.frame.trim() !== defaultFrame(tpl.cast, tpl.stage.group?.n).trim()) {
    tpl.frame = defaultFrame(tpl.cast, tpl.stage.group?.n)
  }

  return { changes, warnings, notes }
}
