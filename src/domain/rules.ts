import { AUTO_KINDS } from './types'
import { beatFrames, countHanzi, dialogueFrames, timecode } from './timing'
import {
  familyLabel,
  fitSegmentFrames,
  isAligned,
  padTotalOf,
  paddedBeatFrames,
  sumPaddedFrames
} from './frames'
import {
  allEntityIdsOf,
  collectEntities,
  collectScenes,
  sceneIdOf,
  firstNarrativeBeat,
  firstSpeakerId,
  lastNarrativeBeat,
  resolveSubjectId
} from './beats'
import { computeNumbering, normalizeVoiceDesc, pictureTag, subjectTag, sxTag } from './registry'
import { entityVoiceDesc, hasCjkOutsideD, isZh, langOf } from './lang'
import { isScenePerfNA } from './perf'
import type { Beat, Entity, FieldSchema, ID, Lang, ProjectSettings, SeamAnalysis } from './types'
import { DEFAULT_SETTINGS, isSceneEntity, isVoiceOnly } from './types'

/* ------------------------------------------------------------------ *
 * 校验引擎 —— 把「检查清单」变成可执行代码
 * 约束已前移到结构里（Beat 级实体绑定），这里做兜底
 * ------------------------------------------------------------------ */

export type RuleLevel = 'error' | 'warn' | 'info'

export interface RuleIssue {
  ruleId: string
  level: RuleLevel
  field?: string
  beatId?: ID
  message: string
}

export interface ValidateContext {
  settings: ProjectSettings
  entityById: Map<ID, Entity>
  schema: FieldSchema[]
  /**
   * 本段字段「应当处于」的语言。
   * zh = 还在中文工作阶段，跳过中英校验；en = 必须已是规范英文终稿。
   * 缺省跟随 settings.workLanguage；已本地化的段由调用方显式传 en。
   */
  lang?: Lang
}

/** 解析本段应校验的语言 */
export function contextLang(ctx: ValidateContext): Lang {
  return ctx.lang ?? langOf(ctx.settings)
}

/**
 * 注册表里该角色的全部合法音色写法。
 *
 * 音色有中英两份词条，而交付口径是逐字段英文优先：本地化之后的
 * `subject_definitions` 整行取英文，此时拿中文词条去逐字比对，
 * 每一段都会报「音色描述与注册表不一致」—— 被判错的其实是引擎自己刚生成的
 * 正确英文。两种写法都算合法，两种都对不上才是真的漂移。
 */
function voiceVariantsOf(e: Entity): string[] {
  const out = new Set<string>()
  for (const l of ['zh', 'en'] as Lang[]) {
    const v = normalizeVoiceDesc(entityVoiceDesc(e, l))
    if (v) out.add(v)
  }
  return [...out]
}

const D = '<d>[Chinese] '

const REVERSE_PATTERNS = [
  /离开/,
  /消失/,
  /淡出/,
  /\bleaves?\b/i,
  /\bleaving\b/i,
  /\bfades?\s+out\b/i,
  /\bfading\b/i,
  /\bdisappears?\b/i,
  /\bwalks?\s+away\b/i
]

const TIMECODE_RE = /\[Shot\s+\d+\]\s+At\s+\d{2}:\d{2}\.\d{3},/
/** 台词句式：对白 says: / 画外音与内心话 says in an off-screen voiceover: */
const SAYS_RE = /says(?:\s+in\s+an\s+off-screen\s+voiceover)?:/
const DIALOGUE_LINE_RE =
  /<Subject\s+\d+>\s*\(S\d+\)\s+says(?:\s+in\s+an\s+off-screen\s+voiceover)?:\s*<d>/
const SPEAKER_SAYS_RE = /<Subject\s+(\d+)>\s*\(S(\d+)\)\s+says(?:\s+in\s+an\s+off-screen\s+voiceover)?:/
const VOICEOVER_SAYS_RE = /says\s+in\s+an\s+off-screen\s+voiceover:/

/**
 * 官方 ref-en §4 的留存行：`<Subject N> (appears in [Shot 1], [Shot 3]): marker - 具体特征`。
 * 标记是固定英文值，后面必须写保留了什么，不能只写一句「取自 <Picture N>」。
 */
const RETENTION_LINE_RE =
  /^<(?:Subject|Picture)\s+\d+>\s*\([^)]*\):\s*(?:fully_preserved|partially_preserved|attribute_transfer|weak_reference)\s+-\s+\S/

/* --------------------------- 单段校验 --------------------------- */

export interface SegmentValidateInput {
  /** 已素材化：含 preshoot / tail_cut / black */
  beats: Beat[]
  /** 纯叙事片段 */
  narrativeBeats: Beat[]
  fields: Record<string, string>
  /**
   * 中文工作稿（没经过交付口径挑拣的那一份），只在中文模式下用于
   * 「这里该不该是中文」的判断。
   *
   * `fields` 是**交付口径**：逐字段英文优先、没翻的补中文
   * （domain/lang.promptFields）。拿它判「该是中文」必然误判 —— 已经译好的字段
   * 在交付口径里本来就该是英文，于是每一段已本地化的内容都被标成"现在是英文"。
   * 调用方不传就退回 `fields`，老行为不变。
   */
  draft?: Record<string, string>
  seam: SeamAnalysis | null
  nextSeam?: SeamAnalysis | null
  /** 本段是否引用上一段（决定帧长度家族） */
  refPrev?: boolean
  /** 额外副帧 */
  pad?: Record<ID, number> | null
}

export function validateSegment(input: SegmentValidateInput, ctx: ValidateContext): RuleIssue[] {
  const { beats, narrativeBeats, fields } = input
  const issues: RuleIssue[] = []
  const settings = ctx.settings
  const lang = contextLang(ctx)
  const zhMode = isZh(lang)

  // --- 字段齐全 ---
  for (const f of [...ctx.schema].sort((a, b) => a.order - b.order)) {
    if (f.required && !(fields[f.key] ?? '').trim()) {
      issues.push({ ruleId: 'field:missing', level: 'error', field: f.key, message: `字段 ${f.key} 为空` })
    }
  }

  // --- 帧数：家族对齐 + 上限 ---
  const refPrev = input.refPrev ?? false
  const pad = input.pad ?? null
  const rawFrames = beats.reduce((s, b) => s + beatFrames(b, settings), 0)
  const frames = sumPaddedFrames(beats, settings, pad)
  // 压缩下限：台词不能短于它自己的台词时长
  const floorFrames = narrativeBeats
    .filter((b) => b.kind === 'dialogue')
    .reduce((s, b) => s + dialogueFrames(b.dialogue, settings.fps), 0)
  const fit = fitSegmentFrames(rawFrames, refPrev, settings.maxSegmentFrames, floorFrames)

  if (!isAligned(frames, refPrev)) {
    const delta = fit.target - frames
    issues.push({
      ruleId: 'frames:not-aligned',
      level: 'error',
      message: `本段 ${frames} 帧不满足 ${familyLabel(refPrev)}（目标 ${fit.target} 帧，还差 ${delta > 0 ? `补 ${delta}` : `压 ${-delta}`} 帧）`
    })
  }

  if (fit.overLimit) {
    // 上限可以是「设定值」，也可以是该帧长家族的网格上限（设定 90 → 引用上段只能到 85）。
    // 两者不同时都说出来，否则"下限 90（上限 90）"这种自相矛盾的说法只会让人怀疑是不是算错了。
    const capNote =
      fit.cap === settings.maxSegmentFrames
        ? `超过上限 ${settings.maxSegmentFrames} 帧`
        : `超过 ${familyLabel(refPrev)} 的上限 ${fit.cap} 帧（设定上限 ${settings.maxSegmentFrames} 帧）`
    issues.push({
      ruleId: 'frames:limit',
      level: 'error',
      message: `本段所需 ${fit.target} 帧，${capNote}，必须拆段`
    })
  } else if (frames > fit.cap) {
    issues.push({
      ruleId: 'frames:limit',
      level: 'error',
      message: `本段 ${frames} 帧，超过上限 ${fit.cap} 帧`
    })
  }

  // --- 副帧合计必须对得上 ---
  if (pad && padTotalOf(pad) !== fit.padTotal) {
    const padTotal = padTotalOf(pad)
    issues.push({
      ruleId: 'frames:pad-mismatch',
      level: 'warn',
      message: `副帧合计 ${padTotal > 0 ? '+' : ''}${padTotal} 与所需补正量 ${fit.padTotal > 0 ? '+' : ''}${fit.padTotal} 不一致（合计应为 ${fit.target} 帧）`
    })
  }

  // --- 台词时长不得超出段时长 ---
  const dialogueTotal = narrativeBeats
    .filter((b) => b.kind === 'dialogue')
    .reduce((s, b) => s + dialogueFrames(b.dialogue, settings.fps), 0)
  if (dialogueTotal > frames) {
    issues.push({
      ruleId: 'frames:dialogue-overflow',
      level: 'error',
      message: `台词总时长 ${dialogueTotal} 帧 > 段时长 ${frames} 帧`
    })
  }

  // --- 汉字数÷5 校验（复算，防手改帧数导致不匹配） ---
  for (const b of narrativeBeats) {
    if (b.kind !== 'dialogue') continue
    const hanzi = countHanzi(b.dialogue)
    const need = dialogueFrames(b.dialogue, settings.fps)
    const actual = paddedBeatFrames(b, settings, pad)
    if (actual + 1 < need) {
      issues.push({
        ruleId: 'dialogue:too-tight',
        level: 'error',
        beatId: b.id,
        message: `台词 ${hanzi} 字需要 ${need} 帧，实际只有 ${actual} 帧`
      })
    }
  }

  // --- subject_definitions ---
  const defs = fields.subject_definitions ?? ''
  const defSubjectNs = new Set<number>()
  for (const m of defs.matchAll(/<Subject\s+(\d+)>/g)) defSubjectNs.add(Number(m[1]))

  /*
   * 本段真正有台词的人。
   *
   * `speaking with` 不是"这个角色会说话"，而是"这个人此刻在说话"（现在分词）。
   * 一段里两个会说话的角色同框，两个都写 speaking with，H3 就会让两个人
   * 一起动嘴 —— 纯画面段（一句台词都没有）也一样。所以音色槽（speaking with
   * 与 (Sx)）只在真有台词时才要求；画外音 / 内心话也算，台词行要引用 (Sx)。
   */
  const speakers = new Set(
    narrativeBeats.filter((b) => b.kind === 'dialogue' && b.speakerId).map((b) => b.speakerId)
  )

  /*
   * 只有声音的主体（旁白）不进画面：它不占 <Subject N>，也不该被要求
   * 在 subject_definitions 里出现。把它留在出场名单里，这段就永远报
   * 「实体没有分配 <Subject N>」——那条错对旁白没有意义。
   */
  const presentEntities = collectEntities(narrativeBeats)
    .map((id) => ctx.entityById.get(id))
    .filter((e): e is Entity => !!e && !isVoiceOnly(e))

  for (const e of presentEntities) {
    if (e.subjectN == null) {
      issues.push({
        ruleId: 'registry:no-number',
        level: 'error',
        beatId: undefined,
        message: `实体「${e.name}」没有分配 <Subject N>`
      })
      continue
    }
    if (!defSubjectNs.has(e.subjectN)) {
      issues.push({
        ruleId: 'defs:missing-entity',
        level: 'error',
        field: 'subject_definitions',
        message: `出场实体 ${subjectTag(e)}（${e.name}）未在 subject_definitions 中定义`
      })
    }
  }

  // 反向：定义了但本段没出场
  for (const n of defSubjectNs) {
    if (!presentEntities.some((e) => e.subjectN === n)) {
      issues.push({
        ruleId: 'defs:unused-entity',
        level: 'warn',
        field: 'subject_definitions',
        message: `<Subject ${n}> 已定义但本段并未出场`
      })
    }
  }

  // 音色描述逐字一致 / speaking 标记正确
  for (const e of presentEntities) {
    const line = findDefinitionLine(defs, e.subjectN)
    if (!line) continue
    const hasSpeaking = /\bspeaking with\b/.test(line)
    const speaks = speakers.has(e.id)
    if (e.kind === 'speaking') {
      if (!hasSpeaking) {
        /*
         * 本段没他的台词就不要求音色槽：只写外观才是对的。
         * 以前这里按 `kind === 'speaking'` 一刀切，逼着纯画面段也给每个人
         * 挂 speaking with，结果 H3 让画面里所有人一起开口。
         */
        if (speaks) {
          issues.push({
            ruleId: 'voice:missing',
            level: 'error',
            field: 'subject_definitions',
            message: `${e.name} 本段有台词，出场必须带 speaking with ... (S${e.subjectN})`
          })
        }
      } else {
        if (e.voiceDesc) {
          // 音色描述必须与注册表逐字一致（中文词条 / 英文词条都算数，见 voiceVariantsOf）
          const expected = voiceVariantsOf(e)
          if (expected.length && !expected.some((v) => line.includes(v))) {
            issues.push({
              ruleId: 'voice:verbatim-mismatch',
              level: 'error',
              field: 'subject_definitions',
              message: `${e.name} 的音色描述与注册表不一致（必须逐字一致）`
            })
          }
        }
        if (speaks && e.sx != null && !new RegExp(`\\(S${e.sx}\\)`).test(line)) {
          issues.push({
            ruleId: 'voice:sx-missing',
            level: 'error',
            field: 'subject_definitions',
            message: `${e.name} 缺少 (S${e.sx}) 标记`
          })
        }
      }
    } else if (hasSpeaking) {
      issues.push({
        ruleId: 'voice:unexpected',
        level: 'error',
        field: 'subject_definitions',
        message: `${e.name} 是不说话角色，不应写 speaking with`
      })
    }

    if (e.pictureN != null && !line.includes(pictureTag(e))) {
      issues.push({
        ruleId: 'defs:picture-missing',
        level: 'error',
        field: 'subject_definitions',
        message: `${e.name} 有素材但未绑定 ${pictureTag(e)}`
      })
    }
  }

  // --- 台词格式 ---
  const dd = fields.detailed_description ?? ''
  const dialogueLines = dd.split('\n').filter((l) => SAYS_RE.test(l))
  for (const line of dialogueLines) {
    if (!DIALOGUE_LINE_RE.test(line)) {
      issues.push({
        ruleId: 'dialogue:format',
        level: 'error',
        field: 'detailed_description',
        message: `台词行格式不正确，应为 <Subject N> (Sx) says: <d>...</d>（画外音 / 内心话用 says in an off-screen voiceover:）→ ${line.slice(0, 60)}`
      })
    }
    const idx = line.indexOf('<d>')
    if (idx >= 0 && /<Subject\s+\d+>/.test(line.slice(idx))) {
      issues.push({
        ruleId: 'dialogue:id-inside-d',
        level: 'error',
        field: 'detailed_description',
        message: '说话人 ID 写进了 <d> 标签内部'
      })
    }
  }

  // --- 谁说话镜头给谁 ---
  for (const line of dialogueLines) {
    const says = line.match(SPEAKER_SAYS_RE)
    if (!says) continue
    /*
     * 画外音 / 内心话不要求 Only 说话人：镜头本来就可以给听他说话的人，
     * 画面里也可以有别人。硬套「谁说话只给谁」会把合法的画外音镜头判成错的。
     */
    if (VOICEOVER_SAYS_RE.test(line)) continue
    const only = line.match(/Only\s+([^,]+?)\s+is in frame/i)
    const speakerN = Number(says[1])
    if (!only) {
      issues.push({
        ruleId: 'shot:no-only',
        level: 'warn',
        field: 'detailed_description',
        message: `<Subject ${speakerN}> 的台词镜头未写 Only [说话人] is in frame.`
      })
      continue
    }
    const otherNums = [...line.matchAll(/<Subject\s+(\d+)>/g)].map((m) => Number(m[1]))
    const other = otherNums.find((n) => n !== speakerN)
    if (other != null) {
      issues.push({
        ruleId: 'shot:wrong-speaker',
        level: 'error',
        field: 'detailed_description',
        message: `台词属于 <Subject ${speakerN}>，但镜头里出现了 <Subject ${other}>`
      })
    }
  }

  // --- 留存分析：官方标记 + 具体保留特征 ---
  for (const line of (fields.retention_analysis ?? '').split('\n')) {
    const t = line.trim()
    if (!t) continue
    if (!RETENTION_LINE_RE.test(t)) {
      issues.push({
        ruleId: 'retention:shape',
        level: 'warn',
        field: 'retention_analysis',
        message: `留存分析应为 <Subject N> (appears in [Shot 1]): fully_preserved - 保留的具体特征。→ ${t.slice(0, 60)}`
      })
    }
  }

  /*
   * 下面两条（预备镜头 / 尾帧切镜黑屏）只在 legacy 策略下成立。
   * guide 策略把段间衔接交给"引导 + 关键帧"，段内不再有这两个自动片段，
   * 还按旧口径要求它们，等于逼着用户把刚删掉的补丁加回来。
   */
  const legacySeam = (settings.seamPolicy ?? 'guide') === 'legacy'

  // --- 预备镜头（legacy）---
  const speaker = firstSpeakerId(narrativeBeats, ctx.entityById)
  if (legacySeam && speaker && settings.autoPreshoot) {
    const firstShot = beats[0]
    if (!firstShot || firstShot.kind !== 'preshoot') {
      issues.push({
        ruleId: 'shot:missing-preshoot',
        level: 'error',
        field: 'detailed_description',
        message: '每段第一个说话镜头前必须有 0.3 秒说话人独占预备镜头'
      })
    } else if (resolveSubjectId(firstShot, ctx.entityById) !== speaker) {
      issues.push({
        ruleId: 'shot:preshoot-wrong-subject',
        level: 'error',
        field: 'detailed_description',
        message: '预备镜头的主体不是本段第一个说话人'
      })
    }
  }

  // --- 时间戳格式 ---
  for (const line of dd.split('\n').filter(Boolean)) {
    if (!TIMECODE_RE.test(line)) {
      issues.push({
        ruleId: 'shot:timecode',
        level: 'error',
        field: 'detailed_description',
        message: `镜头行时间戳格式错误：${line.slice(0, 50)}`
      })
    }
  }

  // --- 段尾切镜 / 黑屏兜底（legacy）---
  const tail = beats[beats.length - 1]
  if (legacySeam && input.nextSeam) {
    if (input.nextSeam.blackFallback) {
      if (!tail || tail.kind !== 'black') {
        issues.push({
          ruleId: 'seam:black-required',
          level: 'error',
          field: 'detailed_description',
          message: '本段与下段无法合法切镜，最后一帧必须黑屏'
        })
      }
    } else if (input.nextSeam.needsTailCut) {
      if (!tail || tail.kind !== 'tail_cut') {
        issues.push({
          ruleId: 'seam:tail-cut-required',
          level: 'error',
          field: 'detailed_description',
          message: '段尾最后 0.3 秒需要切到下一段主体，但尾帧切镜片段缺失'
        })
      }
    }
  }

  // --- 反向叙事禁止 ---
  for (const line of dd.split('\n')) {
    for (const p of REVERSE_PATTERNS) {
      if (p.test(line)) {
        issues.push({
          ruleId: 'shot:reverse-narrative',
          level: 'error',
          field: 'detailed_description',
          message: `禁止反向叙事（离开/消失/淡出）：${line.slice(0, 60)}`
        })
        break
      }
    }
  }

  // --- 中文只允许出现在 <d> 内 ---
  // 中文工作阶段（阶段①~③）自由描述本来就是中文，跳过；
  // 本地化完成后（lang = en）这条规则就是「是否还有漏译」的门禁。
  if (!zhMode) {
    if (hasCjkOutsideD(dd)) {
      issues.push({
        ruleId: 'lang:cjk-outside-d',
        level: 'error',
        field: 'detailed_description',
        message: '六段主体必须为英文，中文台词只能写在 <d> 标签内'
      })
    }
    for (const key of ['subject_definitions', 'retention_analysis', 'overall_soundscape']) {
      if (hasCjkOutsideD(fields[key])) {
        issues.push({
          ruleId: 'lang:cjk',
          level: 'error',
          field: key,
          message: `${key} 必须为英文`
        })
      }
    }
  } else {
    /*
     * 中文工作稿的镜像检查：本地化之前（阶段①~③）这几个字段本来就该是中文。
     *
     * 少这一条，本地化前的页面可能整段是英文却毫无提示 —— 看着像"已经做好了"，
     * 实际是旧版规则 / 桩模型留下的内容；到了 ⑤ 再把英文译成英文，越走越偏。
     * N/A（无配乐）是结构字面量，不算漏写中文。
     *
     * ★ 看的是**中文工作稿**（ctx.draft），不是交付口径的 `fields`。
     *   交付口径本来就会在英文译好之后取英文，拿它判「该是中文」等于把
     *   已完成本地化的段全部标成"这里是英文"，一条真问题都不剩。
     */
    const draft = input.draft ?? fields
    for (const key of ['summary', 'overall_soundscape', 'non_diegetic_music']) {
      const v = (draft[key] ?? '').trim()
      if (!v || /^N\/A$/i.test(v)) continue
      if (countHanzi(v) === 0) {
        issues.push({
          ruleId: 'lang:not-zh',
          level: 'warn',
          field: key,
          message: `${key} 现在是英文。本地化之前（阶段①~③）应当用中文写；从英文终稿切回中文时，已译成英文的模型字段不会自动还原，需要在「③ 组合与缝合」下面那块字段补全区重新生成或手工改写`
        })
      }
    }
  }

  // --- 无配乐写 N/A ---
  const music = (fields.non_diegetic_music ?? '').trim()
  if (!music) {
    issues.push({
      ruleId: 'music:empty',
      level: 'warn',
      field: 'non_diegetic_music',
      message: '无配乐时应填 N/A'
    })
  }

  // --- soundscape 不得重复对白 ---
  const sound = fields.overall_soundscape ?? ''
  for (const b of narrativeBeats.filter((x) => x.kind === 'dialogue')) {
    const d = (b.dialogue ?? '').trim()
    if (d && sound.includes(d)) {
      issues.push({
        ruleId: 'sound:repeat-dialogue',
        level: 'warn',
        field: 'overall_soundscape',
        message: 'overall_soundscape 不应重复对白'
      })
      break
    }
  }

  // --- 场景：必填，且与主体分开综合校验 ---
  for (const b of narrativeBeats) {
    if (!sceneIdOf(b)) {
      issues.push({
        ruleId: 'scene:missing',
        level: 'error',
        beatId: b.id,
        message: `片段「${b.title}」未指定场景（场景是必填项，其他主体可选）`
      })
    }
  }

  const sceneIds = collectScenes(narrativeBeats)
  for (const id of sceneIds) {
    const e = ctx.entityById.get(id)
    if (!e) {
      issues.push({
        ruleId: 'scene:unknown',
        level: 'error',
        message: `引用了一个不存在的场景（${id}）`
      })
      continue
    }
    if (!isSceneEntity(e)) {
      issues.push({
        ruleId: 'scene:not-scene',
        level: 'error',
        field: 'subject_definitions',
        message: `「${e.name}」被当作场景使用，但它在注册表里的类型不是场景`
      })
    }
    if (e.subjectN == null || !defSubjectNs.has(e.subjectN)) {
      issues.push({
        ruleId: 'scene:undefined',
        level: 'error',
        field: 'subject_definitions',
        message: `场景 ${subjectTag(e)}（${e.name}）未在 subject_definitions 中定义（场景同样占 Subject 编号）`
      })
    }
  }

  if (sceneIds.length > 1 && !narrativeBeats.some((b) => b.kind === 'scene_switch')) {
    issues.push({
      ruleId: 'scene:multiple',
      level: 'warn',
      message: `本段跨了 ${sceneIds.length} 个场景，但没有换场片段，建议按场景拆段或补一个换场镜头`
    })
  }

  // --- 台词必须指定说话人（其他主体可选，台词除外） ---
  for (const b of narrativeBeats) {
    if (b.kind === 'dialogue' && !b.speakerId) {
      issues.push({
        ruleId: 'beat:no-speaker',
        level: 'error',
        beatId: b.id,
        message: `台词「${(b.dialogue ?? '').slice(0, 20)}」未指定说话人`
      })
    }
  }

  return issues
}

function findDefinitionLine(defs: string, subjectN: number | null): string | null {
  if (subjectN == null) return null
  const re = new RegExp(`^.*<Subject\\s+${subjectN}>.*$`, 'm')
  const m = defs.match(re)
  return m ? m[0] : null
}

/* --------------------------- 全局校验 --------------------------- */

export interface GlobalValidateInput {
  entities: Entity[]
  beats: Beat[]
  segments: Array<{ beats: Beat[]; fields: Record<string, string> }>
}

export function validateGlobal(input: GlobalValidateInput, ctx: ValidateContext): RuleIssue[] {
  const issues: RuleIssue[] = []

  // 编号是否与规则一致
  const expected = computeNumbering(input.entities, input.beats)
  for (const e of input.entities) {
    const a = expected.get(e.id)
    if (!a) continue
    if (e.subjectN !== a.subjectN) {
      issues.push({
        ruleId: 'registry:stale-number',
        level: 'error',
        message: `实体「${e.name}」编号应为 <Subject ${a.subjectN}>，当前为 ${e.subjectN ?? '未分配'}`
      })
    }
    if (e.kind === 'speaking' && e.sx !== a.subjectN) {
      issues.push({
        ruleId: 'registry:sx-mismatch',
        level: 'error',
        message: `实体「${e.name}」的 (Sx) 与 <Subject N> 不对应`
      })
    }
  }

  // 说话角色必须有音色
  for (const e of input.entities) {
    if (e.kind === 'speaking' && !(e.voiceDesc ?? '').trim()) {
      issues.push({
        ruleId: 'registry:voice-missing',
        level: 'error',
        message: `说话角色「${e.name}」缺少音色描述`
      })
    }
  }

  // 英文终稿：出场的实体必须自带英文词条。
  //
  // 主体定义（subject_definitions）是**从主体自己的词条拼出来的**，段落里不存副本：
  // 名字 / 长相 / 服装 / 音色 哪一个没有英文，拼出来的那一行就退回中文，
  // 英文终稿里出现中英混排。模型字段检查覆盖不到这块，所以在这里拦。
  if (!isZh(contextLang(ctx))) {
    const usedEntityIds = new Set<ID>()
    for (const seg of input.segments) {
      for (const b of seg.beats) for (const id of allEntityIdsOf(b)) usedEntityIds.add(id)
    }
    for (const e of input.entities) {
      if (!usedEntityIds.has(e.id)) continue
      const missing: string[] = []
      if (e.name.trim() && !e.nameEn?.trim()) missing.push('名字')
      if ((e.textDesc ?? '').trim() && !e.textDescEn?.trim()) missing.push('长相')
      if ((e.costumeDesc ?? '').trim() && !e.costumeDescEn?.trim()) missing.push('服装')
      if (e.kind === 'speaking' && (e.voiceDesc ?? '').trim() && !e.voiceDescEn?.trim()) missing.push('音色')
      if (!missing.length) continue
      issues.push({
        ruleId: 'lang:glossary-missing',
        level: 'error',
        message: `实体「${e.name}」缺英文${missing.join(' / ')}：主体定义由主体词条拼装，缺了会在英文终稿里回退中文`
      })
    }

    /*
     * 全片场景总述同样由引擎拼进场景定义行：它是全片一条，不在实体表里，
     * 所以上面那圈查不到，得单独报。
     */
    const sceneZh = (ctx.settings?.scenePerf ?? '').trim()
    if (sceneZh && !isScenePerfNA(sceneZh)) {
      const sceneEn = (ctx.settings?.scenePerfEn ?? '').trim()
      if (!sceneEn || hasCjkOutsideD(sceneEn)) {
        issues.push({
          ruleId: 'lang:glossary-missing',
          level: 'error',
          message: '全片场景总述缺英文：它会拼进每段 subject_definitions 的场景定义行'
        })
      }
    }
  }

  // 跨段音色逐字一致
  /*
   * 判"漂移"时把注册表的两种合法写法归并成同一个值：
   * 中文段取中文词条、已本地化的段取英文词条，这是交付口径的正常结果，
   * 不是声音在变。真正要抓的是「同一角色在不同段写了不一样的字」。
   */
  const voiceByEntity = new Map<ID, Set<string>>()
  for (const seg of input.segments) {
    const defs = seg.fields.subject_definitions ?? ''
    for (const e of input.entities) {
      if (e.kind !== 'speaking' || e.subjectN == null) continue
      const line = findDefinitionLine(defs, e.subjectN)
      if (!line) continue
      const m = line.match(/speaking with ([\s\S]*?)\(S\d+\)/)
      if (!m) continue
      const text = m[1].trim()
      const key = voiceVariantsOf(e).includes(text) ? '\u0000registry' : text
      const set = voiceByEntity.get(e.id) ?? new Set<string>()
      set.add(key)
      voiceByEntity.set(e.id, set)
    }
  }
  for (const [id, set] of voiceByEntity) {
    if (set.size > 1) {
      const e = ctx.entityById.get(id)
      issues.push({
        ruleId: 'voice:drift',
        level: 'error',
        message: `角色「${e?.name ?? id}」的音色描述在不同段落不一致（跨段声音漂移）`
      })
    }
  }

  return issues
}

export function issueSummary(issues: RuleIssue[]): { error: number; warn: number; info: number } {
  return {
    error: issues.filter((i) => i.level === 'error').length,
    warn: issues.filter((i) => i.level === 'warn').length,
    info: issues.filter((i) => i.level === 'info').length
  }
}

/* ------------------------------------------------------------------ *
 * 问题归属：哪些能靠改字段文本修，哪些必须回前面的阶段
 * 交给 AI 之前先分好类，避免模型对结构性问题瞎改字段
 * ------------------------------------------------------------------ */

export type FixScope = 'field' | 'structure' | 'registry'

/** 只靠改写字段文本就能修的规则 */
export const FIELD_FIXABLE_RULES = new Set<string>([
  'field:missing',
  // 实体定义 / 音色
  'voice:missing',
  'voice:verbatim-mismatch',
  'voice:sx-missing',
  'voice:unexpected',
  'voice:drift',
  'defs:missing-entity',
  'defs:unused-entity',
  'defs:picture-missing',
  // 台词包装格式（只修标签，不动台词本身）
  'dialogue:format',
  'dialogue:id-inside-d',
  // 镜头写法
  'shot:no-only',
  'shot:wrong-speaker',
  'shot:preshoot-wrong-subject',
  'shot:timecode',
  'shot:reverse-narrative',
  'seam:tail-cut-required',
  'seam:black-required',
  // 语言
  'lang:cjk',
  'lang:cjk-outside-d',
  'lang:not-zh',
  // 声场 / 配乐
  'music:empty',
  'sound:repeat-dialogue'
])

/** 场景 / 注册表问题：改字段没用，得回注册表或片段页 */
const REGISTRY_SCOPE_RULES = new Set<string>([
  'scene:unknown',
  'scene:undefined',
  'registry:no-number',
  'registry:stale-number',
  'registry:sx-mismatch',
  'registry:voice-missing',
  'lang:glossary-missing'
])

export function issueScope(issue: RuleIssue): FixScope {
  if (FIELD_FIXABLE_RULES.has(issue.ruleId)) return 'field'
  if (issue.ruleId.startsWith('registry:')) return 'registry'
  if (REGISTRY_SCOPE_RULES.has(issue.ruleId)) return 'registry'
  return 'structure'
}

export function splitIssuesByScope(issues: RuleIssue[]): {
  field: RuleIssue[]
  structure: RuleIssue[]
  registry: RuleIssue[]
} {
  const out = { field: [], structure: [], registry: [] } as {
    field: RuleIssue[]
    structure: RuleIssue[]
    registry: RuleIssue[]
  }
  for (const i of issues) out[issueScope(i)].push(i)
  return out
}

/** 结构性问题该去哪儿改 */
export const SCOPE_HINT: Record<FixScope, string> = {
  field: '可由 AI 改写字段修',
  structure: '需回到「③ 组合与缝合」或「① 拆解」「② 细节填充」调整片段',
  registry: '需回到「主体登记」tab 修正主体表'
}
