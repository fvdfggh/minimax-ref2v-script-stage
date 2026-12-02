/**
 * 模板 prompt 的英文终稿 —— **拼出来的**，不是整篇翻出来的。
 *
 * 之前的做法是把中文六段式整份丢给模型译，问题很明显：
 *   · 段名、句式、`N/A`、`[reference generation]` 这些常量段落根本不需要译，
 *     每译一次都可能被模型「顺手改写」，等于每次提交的实验条件都不一样；
 *   · 换人数档 / 换班子只改了几个词，却让整份英文过期，得重新花钱译一遍。
 *
 * 事实是：六段里只有三处真的随模板变 —— 主体定义（人）、镜头一句、画面一句。
 * 其余（summary / retention / soundscape / 机位句式）都是定死的常量，
 * 主体外观在主体模块里、运镜在运镜库里，本来就都是结构化的。
 * 所以英文按结构拼：**常量段落一个字都不译**，只翻用户自己写的那两三句。
 *
 * 白模模板的 detailed_description 也在这里拼：站位、朝向、动作、运镜全是枚举，
 * 各自有英文说法，没有一句话需要模型翻。
 */

import { CAMERA_TEMPLATES } from '@/previs/core/cameraTemplates'
import {
  MANY_DEFAULT_N,
  castMemberOf,
  defaultFrame,
  picturePlan,
  promptDigest,
  type PromptEnState,
  type ShotTemplate,
  type TemplateCastMember
} from './shotTemplate'
import { REF_SECTION_TITLE } from './assetPrompt'

/** 测试棚的英文说法：和 TEST_SCENE 是同一间棚，不是重新描述一遍 */
export const TEST_SCENE_EN =
  'a plain indoor test stage with a light grey backdrop, soft top light, level floor, no furniture, no windows, no props and no outdoor environment'

export interface PromptEnResult {
  /** 拼好的英文全文。缺词条时对应位置仍是中文 —— 那种不能提交 */
  text: string
  /** 还缺英文的词条（中文原文）。非空就说明这份英文不完整 */
  missing: string[]
}

/* ------------------------------------------------------------------ *
 * 枚举的英文说法
 *
 * 都是「固定值 → 固定说法」，不进翻译池：同一个动作/运镜永远同一个英文词，
 * 换模板不会变，也不该变。
 * ------------------------------------------------------------------ */

const MOTION_EN: Record<string, string> = {
  stand: 'stands still, only breathing naturally',
  wait: 'waits in place, shifting weight slightly',
  walk: 'walks slowly forward with short strides',
  'fast-walk': 'walks briskly forward with clear purpose',
  'step-forward': 'steps forward, closing in on the other person',
  'step-back': 'steps half a pace back, opening the distance',
  turn: 'turns in place, head and shoulders leading',
  'look-at': 'turns the head toward the other person',
  'look-back': 'looks back over the shoulder',
  speak: 'speaks with restrained gestures',
  listen: 'listens with the body angled open toward the speaker',
  nod: 'nods in acknowledgement',
  reach: 'reaches out of frame',
  hold: 'holds an object in front with both hands',
  'pass-by': 'passes by the other person',
  'face-to-face': 'turns to face the other person squarely'
}

const CAMERA_EN: Record<string, [string, string]> = {
  static: ['locked-off camera', 'completely fixed, emphasising performance and composition'],
  push: ['dolly in', 'moves steadily closer along the line of sight'],
  pull: ['dolly out', 'retreats from the subject and reveals the environment'],
  'zoom-in': ['optical zoom in', 'the camera stays put, only the angle of view narrows'],
  'zoom-out': ['optical zoom out', 'the camera stays put, the angle of view widens'],
  'dolly-zoom': ['dolly zoom', 'the camera and focal length move in opposite directions, warping the space'],
  'truck-left': ['truck left', 'the camera moves parallel to the left'],
  'truck-right': ['truck right', 'the camera moves parallel to the right'],
  'pan-left': ['pan left', 'the camera stays put, the gaze searches to the left'],
  'pan-right': ['pan right', 'the camera stays put, the gaze searches to the right'],
  'tilt-up': ['tilt up', 'reveals higher ground from a low angle'],
  'tilt-down': ['tilt down', 'falls from high ground toward a person or a detail'],
  'whip-pan-left': ['whip pan left', 'a fast whip to the left, braking at the target'],
  'whip-pan-right': ['whip pan right', 'a fast whip to the right, braking at the target'],
  'crane-up': ['crane up', 'rises vertically and expands the space'],
  'crane-down': ['crane down', 'descends vertically and closes in on the subject'],
  'jib-up': ['jib up', 'camera and point of interest rise together'],
  'jib-down': ['jib down', 'camera and point of interest descend together'],
  orbit: ['half orbit', 'circles the subject to establish the spatial relation'],
  'arc-left': ['arc left', 'a small arc around the subject from the left'],
  'arc-right': ['arc right', 'a small arc around the subject from the right'],
  follow: ['follow from behind', 'follows the subject at a constant distance'],
  tracking: ['side tracking', 'tracks the subject motion in parallel'],
  steadicam: ['steadicam follow', 'a smooth follow with a slight breathing float'],
  handheld: ['light handheld', 'subtle breathing and body feedback'],
  'handheld-intense': ['intense handheld', 'pronounced shake for conflict scenes'],
  'roll-left': ['roll left reveal', 'the frame gradually tilts to the left'],
  'roll-right': ['roll right reveal', 'the frame gradually tilts to the right']
}

/** 站位：中文是「画面左侧前景」，英文拆成两段，位置描述不依赖语序 */
function positionEn(x: number, z: number): string {
  const side = x < -0.45 ? 'left of frame' : x > 0.45 ? 'right of frame' : 'centre of frame'
  const depth = z >= 0.45 ? 'foreground' : z <= -0.45 ? 'background' : 'midground'
  return `${side}, ${depth}`
}

function cameraEn(move: string): [string, string] {
  const hit = CAMERA_EN[move]
  if (hit) return hit
  const fallback = CAMERA_TEMPLATES.find((c) => c.id === move)
  return fallback ? [fallback.label, fallback.description] : ['locked-off camera', 'completely fixed']
}

/* ------------------------------------------------------------------ *
 * 画面描述：手改过才需要译，默认那几档直接拼
 * ------------------------------------------------------------------ */

/** `defaultFrame` 的英文版。改中文那份时这里要跟上 —— 两句必须说的是同一件事 */
export function defaultFrameEn(cast: TemplateCastType, groupN = MANY_DEFAULT_N): string {
  if (cast === 1) return '<Subject 1> stands centre of frame, medium shot, about a third of the frame, clean background with nobody else.'
  if (cast === 2)
    return '<Subject 1> stands left of centre, <Subject 2> about one step to their right; both in a medium two-shot, neither blocking the other face.'
  if (cast === 3)
    return '<Subject 1> in the foreground left of centre, <Subject 2> to their right, <Subject 3> behind the two in the middle; a medium-wide three-shot.'
  if (cast === 4)
    return 'The four stand spread across the frame, <Subject 4> half a step further back at the far right; a medium full shot, no one overlapping.'
  if (cast === 'many')
    return `Two subjects in the foreground, about ${groupN} background people spread unevenly behind them; a full shot, the crowd never blocking the subjects.`
  return '<Subject 1> stands centre of frame, medium shot, about a third of the frame, clean background with nobody else.'
}

type TemplateCastType = ShotTemplate['cast']

/* ------------------------------------------------------------------ *
 * 拼装
 * ------------------------------------------------------------------ */

/**
 * 拼一份英文终稿。
 *
 * 拼的时候会把「缺英文的词条」记下来（而不是悄悄留中文当没事）：
 * 界面据此显示「待译」，提交前必须补齐，绝不会拿中文顶上去跑。
 */
export function composePromptEn(tpl: ShotTemplate, cast: TemplateCastMember[]): PromptEnResult {
  const missing: string[] = []
  const pick = (en: string | undefined, zh: string): string => {
    const value = (en ?? '').trim()
    if (value) return value
    const fallback = (zh ?? '').trim()
    if (fallback && !missing.includes(fallback)) missing.push(fallback)
    return fallback
  }

  const seeds = tpl.stage.slots
  const named = seeds.filter((s) => s.role !== 'extra')
  const group = tpl.cast === 'many' ? tpl.stage.group : null
  const pictures = picturePlan(named, cast)
  const lines: string[] = []

  /* ── 1. subject_definitions ─────────────────────────────────── */
  lines.push('subject_definitions:')
  if (!named.length && tpl.kind === 'white') {
    lines.push('(this template uses only the background crowd; no named subject is defined)')
  }
  named.forEach((seed, index) => {
    const member = castMemberOf(cast, seed.profileId)
    const name = pick(member.nameEn, member.name)
    const look = pick(member.lookEn, member.look)
    const wear = pick(member.wearEn, member.wear)
    const voice = seed.speak && member.voice ? `, ${pick(member.voiceEn, member.voice)}` : ''
    const pic = pictures.get(member.id)
    const lock = pic ? `, appearance and clothing follow <Picture ${pic}>` : ''
    lines.push(`<Subject ${index + 1}> is ${name}, ${look}, ${wear}${voice}${lock} (S${index + 1})`)
  })
  if (group) {
    lines.push(
      `<Subject ${named.length + 1}> is the background crowd, about ${group.n} people, faces not emphasised, in plain muted clothing, present only as ambient foot traffic.`
    )
  }

  /* ── 2. summary ─────────────────────────────────────────────── */
  lines.push('', 'summary:')
  if (tpl.kind === 'white') {
    lines.push(
      pictures.size
        ? '[reference generation] This shot is a template test: the subjects are defined jointly by the text in subject_definitions above and the reference images at the end (face and clothing follow the images); blocking and action are fixed by the template slots, one continuous take.'
        : '[reference generation] This shot is a template test: the subjects are defined purely by the text in subject_definitions above; no reference images are used, no keyframes are generated, and the performance follows the single template instruction below.'
    )
  } else {
    lines.push(
      pictures.size
        ? `[reference generation] ${named.length} subjects are defined jointly by the text in subject_definitions above and the reference images at the end (face and clothing follow the images); this segment generates no keyframes and composites no shots — the performance follows the single template instruction below. The scene is ${TEST_SCENE_EN}.`
        : `[reference generation] The subjects are defined purely by the text in subject_definitions above; this segment uses no reference images, generates no keyframes and composites no shots — the performance follows the single template instruction below. The scene is ${TEST_SCENE_EN}.`
    )
  }

  /* ── 3. retention_analysis ──────────────────────────────────── */
  lines.push('', 'retention_analysis:')
  if (!named.length) lines.push('No named subject needs to be retained.')
  named.forEach((_seed, index) => {
    lines.push(
      `<Subject ${index + 1}> (appears in [Shot 1]): fully_preserved - appearance, clothing, and voice are retained exactly as defined in subject_definitions and do not change with the template.`
    )
  })

  /* ── 4. detailed_description ────────────────────────────────── */
  lines.push('', 'detailed_description:')
  const zhBrief = tpl.prompt.text.trim()
  if (tpl.prompt.locked && zhBrief) {
    /*
     * 手改过的那一段是自由中文，没法再拆成「镜头一句 / 画面一句」——
     * 整段作为一个词条译，指纹对不上就记为缺口，绝不交旧译文。
     */
    const fresh = tpl.prompt.briefFrom === promptDigest(zhBrief)
    const briefEn = fresh ? pick(tpl.prompt.briefEn, zhBrief) : pick(undefined, zhBrief)
    lines.push(...briefEn.split('\n'))
  } else if (tpl.kind === 'prompt') {
    const zhLine = tpl.line.trim()
    /* 译文只认「译的就是现在这句中文」：改过字就作废，绝不交旧译文 */
    const lineFresh = zhLine !== '' && tpl.prompt.lineFrom === promptDigest(zhLine)
    const lineEn = zhLine
      ? lineFresh
        ? pick(tpl.prompt.lineEn, zhLine)
        : pick(undefined, zhLine)
      : '(no instruction yet)'
    /*
     * 画面描述的默认那几句是**固定句式**，直接拼英文，不该进翻译池：
     * 换人数档时 tpl.frame 会被重写成新一档的默认句，如果这里认不出来，
     * 每次换档都会平白多一条「待译」。
     */
    const zhFrame = (tpl.frame || defaultFrame(tpl.cast, group?.n)).trim()
    const frameFresh = tpl.prompt.frameFrom === promptDigest(zhFrame)
    const frameEn =
      zhFrame === defaultFrame(tpl.cast, group?.n).trim()
        ? defaultFrameEn(tpl.cast, group?.n)
        : frameFresh
          ? pick(tpl.prompt.frameEn, zhFrame)
          : pick(undefined, zhFrame)
    lines.push(`Shot: ${lineEn}`)
    lines.push(`Frame: ${frameEn}`)
  } else {
    /*
     * 与中文 briefWhite 逐句对应：主体只写 <Subject N>，不点名、不写人群
     * 人数、不写时长 / 画幅 / 视角 —— 这些都是测试条件或工作流参数，
     * 不是模板要表达的方向，写进来就会和换项目后的实际出片对不上。
     */
    named.forEach((seed, index) => {
      const face = seed.faceDeg === 0 ? 'the camera' : seed.faceDeg > 0 ? 'frame right' : 'frame left'
      lines.push(`<Subject ${index + 1}> stands ${positionEn(seed.x, seed.z)}, facing ${face}, ${MOTION_EN[seed.motion] ?? 'stands still'}.`)
    })
    if (group) {
      lines.push(
        'Background people stand spread laterally behind <Subject 1>, only walking slowly or waiting, not drawing focus and not looking at the camera.'
      )
    }
    const [camLabel, camDesc] = cameraEn(tpl.camera.move)
    lines.push(`Camera: ${camLabel}, ${camDesc}; one continuous take, no cut and no camera reset.`)
    lines.push('Facing direction and blocking stay continuous for the whole shot; nobody teleports or passes through another person.')
  }

  /* ── 5-6. 声音两段：模板不写声音，固定 N/A ──────────────────── */
  lines.push('', 'overall_soundscape:', 'N/A', '', 'non_diegetic_music:', 'N/A')

  /* ── 参考图段：编号规则与导演包一致，按入画顺序连续编号 ─────── */
  const refs = [...pictures.entries()].sort((a, b) => a[1] - b[1])
  if (refs.length) {
    lines.push('', REF_SECTION_TITLE)
    for (const [memberId, pictureN] of refs) {
      const m = castMemberOf(cast, memberId)
      const name = pick(m.nameEn, m.name)
      const desc = [pick(m.lookEn, m.look), pick(m.wearEn, m.wear)].filter(Boolean).join(', ')
      lines.push(`<Picture ${pictureN}> ${name}${desc ? ` — ${desc}` : ''}`)
    }
  }

  return { text: lines.join('\n'), missing }
}

/* ------------------------------------------------------------------ *
 * 对外：英文终稿
 * ------------------------------------------------------------------ */

/**
 * 英文终稿全文。
 *
 * 就是拼装结果 —— 不再读 `prompt.en`：那一份是缓存，过期了也不该被当成
 * 提交内容（否则「界面改了、跑的却是上一版英文」会重新冒出来）。
 */
export function promptEnOf(tpl: ShotTemplate, cast: TemplateCastMember[]): string {
  return composePromptEn(tpl, cast).text
}

/** 英文终稿的缺口：要译哪几个词条（中文原文） */
export function promptEnMissing(tpl: ShotTemplate, cast: TemplateCastMember[]): string[] {
  return composePromptEn(tpl, cast).missing
}

/**
 * 英文状态：
 *   missing = 还缺词条（从没译过）；
 *   stale   = 有旧译文，但中文改过了 —— 要按新中文重译；
 *   ok      = 全部齐，直接提交。
 */
export function promptEnState(tpl: ShotTemplate, cast: TemplateCastMember[]): PromptEnState {
  const { missing } = composePromptEn(tpl, cast)
  if (!missing.length) return 'ok'
  const had =
    !!(tpl.prompt.lineEn ?? '').trim() ||
    !!(tpl.prompt.frameEn ?? '').trim() ||
    !!(tpl.prompt.briefEn ?? '').trim()
  return had ? 'stale' : 'missing'
}
