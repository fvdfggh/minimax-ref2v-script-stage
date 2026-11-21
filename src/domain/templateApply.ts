/**
 * 镜头模板的**作用方式**：一条模板有三种用法，落到三个互不相同的地方。
 *
 *   prompt（提示词）—— 把模板的**文字**写进镜头 / 画面描述。
 *                      不产生素材、不占槽、不进时间轴，改完立刻能看见。
 *                      提示词模板带一句正文，落一栏；白模模板的正文是按槽位
 *                      现拼的，站位落画面描述、机位落镜头描述，并把 `<Subject N>`
 *                      换成这一拍真正绑定的主体名字 —— 编号是全片重排的，
 *                      写死编号过两天就指到别人身上。
 *   video（参考视频）—— 把这条模板的**影像**搬进本段的参考视频槽（`refVideos`）。
 *                      `actAs: 'reference'` 决定它**不占**这一段时间轴：包里
 *                      `anchored = false`，强度再高也不钉帧。
 *                      影像有两个来源，都是这条模板自己的产物：
 *                        提示词模板 —— AI 按它出的试拍成片（`video`）；
 *                        白模模板   —— 灰模台上真走一遍录下的预演（`whiteClip`）。
 *                      白模也有"参考视频"这一档，是因为三张静帧说不清节奏：
 *                      「先推到中景再右摇」在首 / 中 / 尾三帧里是三个位置，
 *                      看不出中间怎么过渡；整段录像才有运镜的连续与人物走位。
 *   white（参考白模）—— 把试次的白模抽帧搬进本段的参考图槽（`refImages`），
 *                      每张占一个 `<Picture N>`。图进了槽只是"摆在桌上"，
 *                      正文里还得点名，模型才知道那张图干嘛用 —— 所以
 *                      这里的 `whiteRefCaption()` 和素材是**一起**落地的。
 *
 * 为什么三种方式要有"门禁"（`applyGateOf`）而不是一律允许：
 * 参考类的两种都要**有产物**才谈得上参考。没试拍就没成片，没抽帧就没白模帧，
 * 这时按钮不只是置灰 —— 必须说清卡在哪一步（去出片 / 去抽帧），否则用户会
 * 以为是坏了。拒绝也一样：`verdict === 'fail'` 的试次已经判过"这条不行"，
 * 拿它当参考等于把翻车的机位抄进来。
 *
 * 纯函数，不碰 store：弹窗只读它决定按钮能不能点，剧本台只读它决定落地什么。
 */
import { isZh, entityName, type Lang } from './lang'
import { entityIdsOf } from './beats'
import { whiteBriefParts, type ShotTemplate, type TemplateTrial } from './shotTemplate'
import { isVoiceOnly, type ApplyMode, type Beat, type BeatTemplateUse, type Entity, type ID } from './types'

export const APPLY_MODES: ApplyMode[] = ['prompt', 'video', 'white']

export const APPLY_LABEL: Record<ApplyMode, string> = {
  prompt: '提示词',
  video: '参考视频',
  white: '参考白模'
}

/** 卡片按钮上的动词：点下去会发生什么，比名词更好读 */
export const APPLY_ACTION: Record<ApplyMode, string> = {
  prompt: '写进描述',
  // 不写「用其成片」：白模模板走这条路落的是预演录像，不是成片
  video: '用其视频',
  white: '用其白模'
}

/** 顶栏选中某种方式后，右侧那一行解释 */
export const APPLY_HINT: Record<ApplyMode, string> = {
  prompt:
    '把模板的文字写进这一拍：提示词模板落一句指令；白模模板把站位写进画面描述、机位写进镜头描述，并按本拍绑定的主体换掉 <Subject N>；不产生素材、不占参考槽，模板改了这里不会跟着变',
  video:
    '把这条模板的影像放进本段参考视频：提示词模板用试拍成片、白模模板用预演录像；只借动作与运镜，不占时间轴、不抢帧位',
  white: '把试次的白模首 / 中 / 尾帧放进本段参考图：每张占一个 <Picture N>，正文同步点名'
}

/**
 * 参考视频的默认强度。
 *
 * 试拍成片是在**灰棚**里拍的，画面里的人是模板班子。强度越高，模型越倾向
 * 把灰棚的光和灰模的材质一起抄过来。50 是"看得出动作、但不认这层皮"的档位：
 * 低于 `STRENGTH_MEDIA_ANCHOR`（80）本来就不钉帧，这里只是把混噪调松一点。
 */
export const TEMPLATE_VIDEO_STRENGTH = 50

/** 白模抽帧的帧序标签，与模板台「抽 3 帧」的顺序一致 */
export const WHITE_FRAME_LABEL = ['首帧', '中帧', '尾帧']

const EN_FRAME = ['first frame', 'middle frame', 'last frame']

export function whiteFrameLabel(i: number): string {
  return WHITE_FRAME_LABEL[i] ?? `第 ${i + 1} 帧`
}

export interface ApplyGate {
  ok: boolean
  /** 不可用的原因。置灰的按钮旁边必须能读到这句，否则等于没说 */
  reason: string
}

const OK: ApplyGate = { ok: true, reason: '' }

/**
 * 挑本次该用哪条试次。
 *
 * 优先结论好的（pass / usable），其次"没判过但收了产物"（unknown），
 * 只有全被判 fail 时才返回 null —— 那种情况下面拒绝比允许更诚实。
 * 同一档里取**最后一条**：`trials` 是追加顺序，最后一条就是最新的条件。
 */
function pickTrial(
  t: ShotTemplate,
  usable: (x: TemplateTrial) => boolean
): TemplateTrial | null {
  const has = t.trials.filter(usable)
  if (!has.length) return null
  const good = has.filter((x) => x.verdict === 'pass' || x.verdict === 'usable')
  if (good.length) return good[good.length - 1]
  const unknown = has.filter((x) => x.verdict === 'unknown')
  if (unknown.length) return unknown[unknown.length - 1]
  return null
}

/** 有留档成片的试次（`video` 是本地文件名，没有就说明还没收） */
function hasClip(x: TemplateTrial): boolean {
  return !!x.video
}

/** 抽过白模帧的试次 */
function hasFrames(x: TemplateTrial): boolean {
  return !!x.frames?.length
}

/** 录过白模预演的试次（`whiteClip` 是模板资产 URL，录完就指着它） */
function hasWhiteClip(x: TemplateTrial): boolean {
  return !!x.whiteClip
}

/**
 * 一段能当参考视频的影像 —— 它从哪儿来、怎么取。
 *
 * `ref` 是两种不同的东西，调用方必须看 `previs` 决定怎么取：
 *   预演录像 —— 完整 URL（`templates/assets/` 下），直接 fetch；
 *   试拍成片 —— 只是文件名（`templates/clips/` 下），要拼成产物地址。
 * 合并成一个字段会让"猜它是文件名还是 URL"变成调用方的事，那迟早会有人猜错。
 */
export interface ClipProduct {
  ref: string
  /** true = 白模预演录像（灰模），false = AI 试拍成片 */
  previs: boolean
}

export function clipOfApply(trial: TemplateTrial | null): ClipProduct | null {
  if (!trial) return null
  if (trial.whiteClip) return { ref: trial.whiteClip, previs: true }
  if (trial.video) return { ref: trial.video, previs: false }
  return null
}

/** 这条模板以某种方式作用时，用的是哪条试次；没有可用试次就是 null */
export function trialOfApply(t: ShotTemplate, mode: ApplyMode): TemplateTrial | null {
  if (mode === 'white') return pickTrial(t, hasFrames)
  if (mode !== 'video') return null
  /*
   * 白模模板先找**它自己的**预演录像：灰模真走一遍，才是这一镜的节奏。
   * 没录像才退到 AI 成片 —— 成片是"模型听懂了什么"，不是模板本身的画面。
   * 提示词模板反过来：它没有白模可演，只有成片。
   */
  return t.kind === 'white'
    ? pickTrial(t, hasWhiteClip) ?? pickTrial(t, hasClip)
    : pickTrial(t, hasClip)
}

/** 某种方式现在能不能用；不能用时给出"卡在哪一步" */
export function applyGateOf(t: ShotTemplate, mode: ApplyMode): ApplyGate {
  if (mode === 'prompt') {
    // 白模模板的正文是按槽位现拼的，`line` 本来就是空的：槽位在就有话可写
    if (t.kind === 'white') return OK
    if (!t.line.trim()) {
      return { ok: false, reason: '这条还没有正文：去「镜头模板」台补一句再来选用' }
    }
    return OK
  }

  if (trialOfApply(t, mode)) return OK

  if (mode === 'video') {
    const any = t.trials.filter((x) => hasWhiteClip(x) || hasClip(x))
    if (any.length) {
      return {
        ok: false,
        reason: '这条的录像 / 成片都判了不过（verdict = fail）：拿它当参考会把翻车的机位抄进来'
      }
    }
    return {
      ok: false,
      reason:
        t.kind === 'white'
          ? '这条白模模板还没录过预演：去「镜头模板」台点「录一段」（本地画布，耗时约等于时长、不花额度），回来就能当参考视频'
          : '这条还没留档成片：去「镜头模板」台出片并点「收留档」，回来就能当参考视频'
    }
  }

  const frames = t.trials.filter(hasFrames)
  if (frames.length) {
    return {
      ok: false,
      reason: '这条抽过帧的试次都判了不过（verdict = fail）：参考白模同理'
    }
  }

  return {
    ok: false,
    reason: '这条还没抽过白模帧：去「镜头模板」台点「抽 3 帧」（本地画布，秒出、不花额度）'
  }
}


/** 这种方式的产物是不是**独立于模板**的副本（参考类落地后不再跟着模板变） */
export function isCopyMode(mode: ApplyMode): boolean {
  return mode !== 'prompt'
}

/**
 * 本拍真正在画面里、能被"站位"的主体，按镜头主次排：
 * 说话人 → 聚焦主体 → 其余绑定主体。
 *
 * 跳过只有声音的（旁白不在画面里）和场景（环境不是一个人）。
 * 去重：说话人通常也在 `entities` 里，不去重会让模板的第二个槽位落回他身上。
 */
export function beatSubjectsForTemplate(
  beat: Beat,
  entityById: Map<ID, Entity>,
  lang: Lang
): string[] {
  const seen = new Set<ID>()
  const names: string[] = []
  const add = (id: ID | null | undefined) => {
    if (!id || seen.has(id)) return
    const e = entityById.get(id)
    if (!e || isVoiceOnly(e) || e.type === 'scene') return
    seen.add(id)
    names.push(entityName(e, lang))
  }
  if (beat.kind === 'dialogue') add(beat.speakerId)
  add(beat.focusEntityId)
  for (const id of entityIdsOf(beat)) add(id)
  return names
}

/**
 * 把白模模板的通用正文落到具体这一拍：
 * 槽位 1..k 依次对到本拍的主体，多的主体不编、少的主体不补。
 *
 * 落的是**名字**不是 `<Subject N>`：编号由 `computeNumbering` 全片统一分配，
 * 切段、加人、应用意见都会重排 —— 写死在正文里的编号过两天就指到别人身上，
 * 而名字过期至多是"这个人已经不在这拍了"，肉眼就能看出来。
 */
export function whiteTextForBeat(
  t: ShotTemplate,
  subjects: string[]
): { stage: string; camera: string } {
  return whiteBriefParts(t, (i) => subjects[i] ?? null)
}

/**
 * 白模参考图写进正文的那一句。
 *
 * `<Picture N>` 不是装饰：打包时正文里出现的编号才是"这一段用了这张图"的
 * 唯一凭据（`pack.ts` 的 `extractPictureNumbers`）。图进了槽、正文没点名，
 * 那张图在成片里等于白给 —— 所以落地时**必须**同时写这一句。
 *
 * 措辞只借机位与站位，明确否掉灰模外观：不写这句，模型会把灰棚的塑料质感
 * 一起当成"要还原的东西"。
 */
export function whiteRefCaption(
  t: Pick<ShotTemplate, 'name'>,
  pictures: Array<{ pictureN: number; frame: number }>,
  lang: Lang
): string {
  if (!pictures.length) return ''
  if (isZh(lang)) {
    const list = pictures
      .map((p) => `<Picture ${p.pictureN}>（${whiteFrameLabel(p.frame)}）`)
      .join('、')
    return `参考图 ${list}取自模板「${t.name}」的白模预演：只借机位与人物站位，不沿用灰模外观。`
  }
  const list = pictures
    .map((p) => `<Picture ${p.pictureN}> (${EN_FRAME[p.frame] ?? `frame ${p.frame + 1}`})`)
    .join(', ')
  return `Reference pictures ${list} are the white-model previs of template "${t.name}": borrow only the camera and the blocking, not the grey model look.`
}

/**
 * 参考视频落地时给用户看的那句说明（视频没有正文要写，只有素材）。
 *
 * 两句话必须分开写：成片里有 AI 猜的场景与光，预演录像里只有灰模与灰底。
 * 合一句"成片是灰棚测试画面"会让白模录像看起来像模型跑出来的东西 ——
 * 用户下次就会拿它当"这一镜大概长这样"去对片，然后对不上。
 */
export function videoRefNote(
  t: Pick<ShotTemplate, 'name'>,
  lang: Lang,
  previs = false
): string {
  if (previs) {
    return isZh(lang)
      ? `参考视频取自模板「${t.name}」的白模预演：只借人物走位、动作节奏与运镜，不占时间轴；画面里是灰模与灰底，人物外观、材质、场景全部按本段描述重做。`
      : `Reference clip from the white-model previs of template "${t.name}": borrow only the blocking, the timing and the camera work. It does not occupy the timeline. The clip shows grey mannequins on a grey stage, so rebuild the look, the materials and the scene from this segment's description.`
  }
  return isZh(lang)
    ? `参考视频取自模板「${t.name}」的试拍成片：只借动作与运镜，不占时间轴；成片是灰棚测试画面，场景仍需写实。`
    : `Reference clip from the test shoot of template "${t.name}": borrow only the action and camera work, it does not occupy the timeline. The clip was shot on a grey stage, so keep the scene photoreal.`
}

/**
 * 把上一次落的**白模参考句**从正文里剥掉。
 *
 * 为什么要剥：重取一次会重新分配 `<Picture N>`，旧句子里的编号就指到别的图上
 * 去了 —— 那比没有这句话更糟（模型照着错号取图）。所以重取时先剥旧句再拼新句，
 * 正文里始终只有一组对得上的编号。
 *
 * 只认整行（我们是按行追加的）：用户自己写的句子里恰好有"白模预演"不会被吃掉。
 */
export function stripWhiteCaption(text: string): string {
  if (!text) return ''
  return text
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      if (!t) return true
      if (/^参考图 .*<Picture \d+>.*白模预演/.test(t)) return false
      if (/^Reference pictures .*<Picture \d+>.*white-model previs/i.test(t)) return false
      return true
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\s+$/, '')
}

/** 落地时给素材打的标签前缀：重取同一条模板时靠它认回旧的，先删后加，不堆两套 */
export function whiteLabelOf(templateName: string, frame: number): string {
  return `模板白模·${whiteFrameLabel(frame)}·${templateName}`
}

export function videoLabelOf(templateName: string): string {
  return `模板参考·${templateName}`
}

/**
 * 白模预演录像的素材标签。
 *
 * 与 `videoLabelOf` 分开：同一条模板可能先后落过"成片"和"预演录像"，
 * 两者都是参考视频但内容不同（一个带 AI 材质，一个是灰模）。同名的后果是
 * 重取时把上一次那句说明也一起摘掉，用户看不出自己现在借的是哪一份。
 */
export function whiteClipLabelOf(templateName: string): string {
  return `模板白模录像·${templateName}`
}

/** 参考视频的两种标签，重取时两个都要摘（用户可能刚换了另一种影像） */
export const VIDEO_LABEL_PREFIXES = ['模板参考·', '模板白模录像·']

/** 这一拍记的用量是否已经过期（模板改过版） */
export function useStaleOf(
  t: Pick<ShotTemplate, 'ver'> | undefined | null,
  use: Pick<BeatTemplateUse, 'ver'> | undefined | null
): boolean {
  if (!t || !use) return false
  return t.ver !== use.ver
}

/** 构造要落到 `Beat.tpl` 上的记录 */
export function useOf(
  t: Pick<ShotTemplate, 'id' | 'ver'>,
  mode: ApplyMode,
  trialId?: ID
): BeatTemplateUse {
  return { id: t.id, mode, ver: t.ver, trialId, at: Date.now() }
}

/**
 * 某条线里有多少条模板能以这种方式作用 —— 弹窗顶部的统计。
 *
 * 只数"现在就能点"的：把不可用的也算进去，用户点开一片灰会以为是库的问题。
 */
export function usableCountOf(templates: ShotTemplate[], mode: ApplyMode): number {
  return templates.filter((t) => applyGateOf(t, mode).ok).length
}
