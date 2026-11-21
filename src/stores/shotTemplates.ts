/**
 * 镜头模板库（前端）。
 *
 * 库里两类模板 —— 白模模板（15 条预置，手工搭）与提示词模板（284 条，从
 * `data/cameraTemplates.ts` + `data/actionTemplates.ts` 导入）。后者是真正在用的知识，
 * 每次都是从头导入，所以 KEY 带版本：数据文件改了就把版本号加一，旧缓存自动作废。
 *
 * 用户产生的只有三样：自己新建的模板、试次记录、验收状态。这三样以前在
 * localStorage 里 —— 几百条模板加上试次与产物文件名，一旦撞上浏览器配额就是
 * 「悄悄存不下」，换台机器打开更是整库消失。现在整库走后端 kv（与测试班子
 * 同一条路），浏览器里那份 v2 只在升级时读一次，落库成功后立刻删掉。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { kvGet, kvSet } from '@/db'
import {
  backendDeleteTemplateAsset,
  backendDeleteTemplateClip,
  backendTemplateAssetUrl
} from '@/core/backend'
import { trialSnapshot } from '@/domain/templateRun'
import { unclaimedClips } from '@/domain/templateRecordings'
import {
  CAST_ORDER,
  briefFromComposed,
  checksFor,
  composeBrief,
  defaultFrame,
  defaultSlots,
  emptyChecks,
  emptyTemplate,
  inferCastFor,
  laneOf,
  seedTemplates,
  type ShotTemplate,
  type TemplateCastKind,
  type TemplateKind,
  type TemplateStatus
} from '@/domain/shotTemplate'
import { CAST_SEED, type TemplateCastMember } from '@/domain/templateCast'
import { useTemplateCastStore } from './templateCast'

/** v3：整库移出浏览器，存后端 kv */
const KV_LIB = 'templateLibrary.v3'
/** 迁移用：旧版浏览器缓存，落库成功后删掉 */
const LEGACY_KEY = 'scriptstage.shotTemplates.v2'

interface StoredLibrary {
  v: number
  items: ShotTemplate[]
}

function readLegacy(): ShotTemplate[] | null {
  try {
    const raw = localStorage.getItem(LEGACY_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    return parsed as ShotTemplate[]
  } catch {
    return null
  }
}

function dropLegacy(): void {
  try {
    localStorage.removeItem(LEGACY_KEY)
  } catch {
    /* 删不掉也不影响：库里已经有一份，下次读到同版本会覆盖 */
  }
}

/** 资产 URL → 文件名（`backendTemplateAssetUrl` 的逆运算，删模板时清产物用） */
function assetNameOf(url: string): string {
  const marker = '/api/templates/assets/'
  const at = url.indexOf(marker)
  if (at < 0) return ''
  return decodeURIComponent(url.slice(at + marker.length).split(/[?#]/)[0])
}

export const useShotTemplateStore = defineStore('shotTemplates', () => {
  const items = ref<ShotTemplate[]>([])
  const loaded = ref(false)
  const loading = ref(false)
  const error = ref('')

  /**
   * 当前测试班子。
   *
   * 提示词里的 subject_definitions 与 <Picture N> 全部来自班子，所以拼装
   * 一律走这一处取数：模板自己不知道「苏禾长什么样」，它只知道槽位指着 p1。
   */
  function cast(): TemplateCastMember[] {
    const store = useTemplateCastStore()
    return store.items.length ? store.items : CAST_SEED
  }

  /**
   * 老结构与死字段的兼容修补。
   *
   * - `any` 人数档已删除（只有单人/双人/三人/四人/多人），按导入规则并到单人；
   * - 老条目没有「镜头线 / 动作线」，按 id 前缀补一次；
   * - `prompt.en / enFrom` 是早期整篇英文缓存，拼装早已不读它，留着只会
   *   在库里留一份对不上中文的旧译文，直接剥掉。
   *
   * 不在这里重推人数：那是迁移时的一次性动作（见 `inferLegacyCast`）。
   * 每次载入都推一遍，用户手动切过的人数会在下次打开时被悄悄改回去。
   */
  function normalize(list: ShotTemplate[]): { list: ShotTemplate[]; changed: boolean } {
    let changed = false
    /** 旧版「不限人数」的默认画面描述，现在没有这一档，跟着改成单人文案 */
    const OLD_ANY_FRAME =
      '按实际入画人数取景：单人时取中景单人，多人时取全景并交代彼此关系；画面干净，没有多余人物。'
    const fix = (cast: unknown): TemplateCastKind => {
      if (cast === 'any' || cast == null) {
        changed = true
        return 1
      }
      return cast as TemplateCastKind
    }
    for (const tpl of list) {
      if (tpl.lane !== 'camera' && tpl.lane !== 'action') {
        tpl.lane = laneOf(tpl)
        changed = true
      }
      const prompt = tpl.prompt as unknown as Record<string, unknown> | undefined
      if (prompt && ('en' in prompt || 'enFrom' in prompt)) {
        delete prompt.en
        delete prompt.enFrom
        changed = true
      }
      const castKind = fix(tpl.cast)
      if (castKind !== tpl.cast) {
        tpl.cast = castKind
        tpl.stage.slots = defaultSlots(castKind)
        tpl.stage.group = castKind === 'many' ? (tpl.stage.group ?? { n: 6, spread: 1.8 }) : undefined
        if (!tpl.frame.trim() || tpl.frame.trim() === OLD_ANY_FRAME) {
          tpl.frame = defaultFrame(castKind, tpl.stage.group?.n)
        }
      }
      /*
       * 提示词从「整份六段式」收成「可编辑的那一段」（见 composeBrief）：
       * 旧库直接把旧稿截出 detailed_description，手改过的字不能丢；
       * 没手改过的按当前结构重拼，避免留着上一版的人名与站位。
       */
      const legacyText = (tpl.prompt.text ?? '').trim()
      if (legacyText.includes('detailed_description:')) {
        tpl.prompt.text = briefFromComposed(legacyText)
        changed = true
      }
      if (!tpl.prompt.locked) {
        const brief = composeBrief(tpl, cast())
        if (brief !== tpl.prompt.text) {
          tpl.prompt.text = brief
          changed = true
        }
      }
      for (const trial of tpl.trials ?? []) {
        const tcast = fix(trial.cast)
        if (tcast !== trial.cast) trial.cast = tcast
      }
    }
    return { list, changed }
  }

  /**
   * 一次性：旧库导入时按覆盖表重推人数。
   *
   * 只对「库导入的、还没跑过试次」的条目生效 —— 有试次的可能已经是用户
   * 手动切过的结论，不能再动。之后每次载入都不再推，手切的结果才留得住。
   */
  function inferLegacyCast(list: ShotTemplate[]): boolean {
    let changed = false
    for (const tpl of list) {
      if (tpl.source !== 'library' || tpl.trials?.length) continue
      const derived = inferCastFor(tpl.name, tpl.line)
      if (derived === tpl.cast) continue
      tpl.cast = derived
      tpl.stage.slots = defaultSlots(derived)
      tpl.stage.group = derived === 'many' ? (tpl.stage.group ?? { n: 6, spread: 1.8 }) : undefined
      tpl.frame = defaultFrame(derived, tpl.stage.group?.n)
      changed = true
    }
    return changed
  }

  /* ── 落库：单写者 + 合并写 ──────────────────────────────────────── *
   *
   * 编辑是连发的（拖一下输入框就是十几次 save），整库几百 KB 每次都序列化
   * 一遍再发一遍，会把主线程和后端都磨死 —— 所以只留「最新的一份快照」，
   * 同一时刻最多一个写请求在飞，飞完发现又有新快照就再写一次。
   */
  let pending: ShotTemplate[] | null = null
  let flushing: Promise<void> | null = null
  let failed = false
  let inflight: Promise<void> | null = null

  function snapshot(): ShotTemplate[] {
    return JSON.parse(JSON.stringify(items.value)) as ShotTemplate[]
  }

  async function write(payload: ShotTemplate[]): Promise<void> {
    try {
      await kvSet(KV_LIB, { v: 3, items: payload } satisfies StoredLibrary)
      error.value = ''
    } catch (e) {
      // 写失败不丢：留住这份，下一次 persist 再试；界面用 error 说出来
      failed = true
      if (!pending) pending = payload
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      flushing = null
    }
  }

  /** 把积压的改动全部写进后端。成功返回 true；失败时保留未写的那份。 */
  async function flush(): Promise<boolean> {
    for (;;) {
      if (flushing) {
        await flushing
        continue
      }
      if (!pending) return !failed
      if (failed) return false
      const payload = pending
      pending = null
      flushing = write(payload)
      await flushing
    }
  }

  function persist(): void {
    pending = snapshot()
    failed = false
    void flush()
  }

  /**
   * 读库。
   *
   * 顺序：后端 → 浏览器旧库（一次性导入）→ 种子。
   * 后端连不上时**不落种子**：种子一写就把真库盖了。错误挂在 `error` 上，
   * 下次进页面 / 重试按钮再读一遍。
   */
  async function load(force = false): Promise<void> {
    if (inflight) return inflight
    if (loaded.value && !force) return
    inflight = (async () => {
      loading.value = true
      error.value = ''
      try {
        const saved = await kvGet<StoredLibrary | null>(KV_LIB, null)
        if (Array.isArray(saved?.items) && saved.items.length) {
          const { list, changed } = normalize(saved.items)
          items.value = list
          loaded.value = true
          if (changed) persist()
          return
        }
        const legacy = readLegacy()
        if (legacy?.length) {
          const { list } = normalize(legacy)
          inferLegacyCast(list)
          items.value = list
          loaded.value = true
          // 必须先 persist 再 flush：flush 只负责把 pending 写掉，自己不建快照。
          // 先确认落到后端，再删浏览器那份：中途失败下次还能再迁一次
          persist()
          if (await flush()) dropLegacy()
          return
        }
        items.value = seedTemplates()
        loaded.value = true
        persist()
        await flush()
      } catch (e) {
        error.value = e instanceof Error ? e.message : String(e)
      } finally {
        loading.value = false
        inflight = null
      }
    })()
    return inflight
  }

  const byId = computed(() => new Map(items.value.map((t) => [t.id, t])))

  function get(id: string): ShotTemplate | null {
    return byId.value.get(id) ?? null
  }

  /**
   * 某个分区有哪些模板 —— 严格按 cast 分组，一条只出现在一个分区。
   * 人数是互斥的一维，不然「这一档有多少条」永远说不清。
   */
  function ofCast(cast: TemplateCastKind): ShotTemplate[] {
    return items.value.filter((t) => t.cast === cast).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 分区顺序固定：单人 → 双人 → 三人 → 四人 → 多人 */
  const sections = computed(() =>
    CAST_ORDER.map((cast) => ({ cast, items: ofCast(cast) })).filter((s) => s.items.length > 0)
  )

  const counts = computed(() => {
    const white = items.value.filter((t) => t.kind === 'white').length
    const prompt = items.value.filter((t) => t.kind === 'prompt').length
    const listed = items.value.filter((t) => t.listed).length
    return {
      total: items.value.length,
      white,
      prompt,
      listed,
      /** 候选池：没被手动加入「模板」的都在这 */
      pool: items.value.length - listed,
      live: items.value.filter((t) => t.status === 'live').length,
      draft: items.value.filter((t) => t.status !== 'live').length,
      trials: items.value.reduce((sum, t) => sum + t.trials.length, 0)
    }
  })

  /** 新建：直接给一个结构完整的草稿，避免"空白页还要先想怎么开始" */
  function create(kind: TemplateKind = 'white', castKind: TemplateCastKind = 1): ShotTemplate {
    const tpl = emptyTemplate(kind, castKind)
    tpl.prompt.text = composeBrief(tpl, cast())
    items.value = [tpl, ...items.value]
    persist()
    return tpl
  }

  /** 保存：只在这里 update 时间戳，编辑过程中的连续改动由调用方 debounce */
  function save(tpl: ShotTemplate): void {
    tpl.updatedAt = Date.now()
    if (!tpl.prompt.locked) tpl.prompt.text = composeBrief(tpl, cast())
    const index = items.value.findIndex((t) => t.id === tpl.id)
    if (index >= 0) items.value[index] = tpl
    else items.value = [tpl, ...items.value]
    persist()
  }

  /**
   * 落英文**词条**（不是整篇）：镜头一句、手改的画面描述、手改的整段描述。
   *
   * 整篇英文是拼出来的，只有这几处需要模型译；把它们的指纹一起记下，
   * 中文改一个字就自动作废，不会继续交上一版英文。
   */
  function setPromptLines(
    id: string,
    patch: {
      lineEn?: string
      lineFrom?: string
      frameEn?: string
      frameFrom?: string
      briefEn?: string
      briefFrom?: string
    }
  ): void {
    const tpl = get(id)
    if (!tpl) return
    if ('lineEn' in patch) tpl.prompt.lineEn = patch.lineEn
    if ('lineFrom' in patch) tpl.prompt.lineFrom = patch.lineFrom
    if ('frameEn' in patch) tpl.prompt.frameEn = patch.frameEn
    if ('frameFrom' in patch) tpl.prompt.frameFrom = patch.frameFrom
    if ('briefEn' in patch) tpl.prompt.briefEn = patch.briefEn
    if ('briefFrom' in patch) tpl.prompt.briefFrom = patch.briefFrom
    persist()
  }

  function clearPromptEn(id: string): void {
    const tpl = get(id)
    if (!tpl) return
    delete tpl.prompt.lineEn
    delete tpl.prompt.lineFrom
    delete tpl.prompt.frameEn
    delete tpl.prompt.frameFrom
    delete tpl.prompt.briefEn
    delete tpl.prompt.briefFrom
    persist()
  }

  /** 复制：已验证的模板要改，一律走"新版本"，旧版本继续被片子引用 */
  function duplicate(id: string): ShotTemplate | null {
    const source = get(id)
    if (!source) return null
    const now = Date.now()
    const copy: ShotTemplate = {
      ...JSON.parse(JSON.stringify(source)),
      id: `tpl_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name: `${source.name} · 新版本`,
      status: 'draft',
      // 新版本还没验过，回候选池：不能因为继承了一条已收录的模板就自动进库
      listed: false,
      ver: 0,
      checks: emptyChecks(),
      trials: [],
      uses: 0,
      createdAt: now,
      updatedAt: now
    }
    copy.prompt.text = composeBrief(copy, cast())
    copy.prompt.locked = false
    items.value = [copy, ...items.value]
    persist()
    return copy
  }

  /**
   * 试次 → 模板状态。
   *
   * 判定不再顺手 `save()`：那会刷 `updatedAt`，卡片在同一个区里瞬间跳到最前。
   * 「这条片子判得怎么样」和「这条模板改过」是两件事。
   */
  function stampTrial(tpl: ShotTemplate, verdict: ShotTemplate['trials'][number]['verdict']): void {
    const passed = checksFor(tpl.kind).every((c) => tpl.checks[c.key])
    if (passed && (verdict === 'pass' || verdict === 'usable')) {
      tpl.status = 'live'
      tpl.ver = Math.max(1, tpl.ver)
    } else if (verdict === 'fail') {
      tpl.status = 'draft'
    }
  }

  /**
   * 记一次试次。
   * 判定为 pass/usable 时把状态推到 live（已验证），fail 回 draft 并留下失败原因；
   * 结论存的是这一条模板的全部试次，最新在前，界面各自汇总。
   */
  function addTrial(id: string, trial: ShotTemplate['trials'][number]): void {
    const tpl = get(id)
    if (!tpl) return
    tpl.trials = [trial, ...tpl.trials].slice(0, 24)
    stampTrial(tpl, trial.verdict)
    save(tpl)
  }

  /**
   * 改一条试次的判定 / 失败原因，不刷 `updatedAt`。
   *
   * 批量看板里逐条判挂是连发的操作，走 `save()` 会让卡片顺序在判定时乱跳；
   * 这里只重算状态并落盘。
   */
  function setTrialVerdict(
    tplId: string,
    trialId: string,
    next: { verdict?: ShotTemplate['trials'][number]['verdict']; faults?: string[] }
  ): void {
    const tpl = get(tplId)
    const trial = tpl?.trials.find((t) => t.id === trialId)
    if (!tpl || !trial) return
    if (next.verdict !== undefined) trial.verdict = next.verdict
    if (next.faults !== undefined) trial.faults = next.faults
    stampTrial(tpl, trial.verdict)
    persist()
  }

  /**
   * 批量补试次字段（留档完成后写 `video`）。
   *
   * **不走 `save()`**：那会重拼提示词、刷 `updatedAt`，把库的排序打乱 ——
   * 而「片子收好了」跟「这条模板改过」是两件事。这里只改内存里的试次，
   * 一次 `persist()` 落盘：收 20 条产物不能把整个库序列化 20 遍。
   */
  function patchTrials(
    entries: Array<{ tplId: string; trialId: string; patch: Partial<ShotTemplate['trials'][number]> }>
  ): number {
    let n = 0
    for (const e of entries) {
      const trial = get(e.tplId)?.trials.find((t) => t.id === e.trialId)
      if (!trial) continue
      Object.assign(trial, e.patch)
      n++
    }
    if (n) persist()
    return n
  }

  /**
   * 认回「有录像、没试次」的白模预演。
   *
   * 早期构建只把录像传进 `templates/assets/`、没写试次（写库失败也一样）：
   * 卡片拿不到 `whiteClip`，有白模也只剩占位。按文件名里的模板 id 与时间戳
   * 补一条试次 —— 卡片、试次列表、参考视频通道就都看见了。
   *
   * 不刷 `updatedAt`：这不是改模板，批次排序不该因为补录而跳。已经在试次里的
   * 录像跳过，重复进页面不会越补越多。
   */
  function adoptRecordedClips(files: string[]): number {
    const clips = unclaimedClips(items.value, files)
    if (!clips.length) return 0
    const members = cast()
    let n = 0
    for (const clip of clips) {
      const tpl = get(clip.tplId)
      if (!tpl) continue
      tpl.trials = [
        {
          ...trialSnapshot(tpl, tpl.cast, members, tpl.prompt.text),
          at: clip.at,
          whiteClip: backendTemplateAssetUrl(clip.whiteName),
          cover: clip.coverName ? backendTemplateAssetUrl(clip.coverName) : undefined,
          verdict: 'unknown' as const,
          faults: [],
          note: `白模预演录像 · ${tpl.stage.durationSec.toFixed(1)}s 整镜 · 补录`
        },
        ...tpl.trials
      ].slice(0, 24)
      n += 1
    }
    if (n) persist()
    return n
  }

  function setStatus(id: string, status: TemplateStatus): void {
    const tpl = get(id)
    if (!tpl) return
    tpl.status = status
    if (status === 'live') tpl.ver = Math.max(1, tpl.ver)
    save(tpl)
  }

  /**
   * 加入 / 移出「模板」。
   *
   * 纯人工动作：验证结论由试次汇总（status，只做标签），收录由人决定（listed，
   * 决定分区与是否只读）。两条轨道分开，才不会"判挂一次就把一条好好的模板踢出库"。
   * 移出只是回到「验证中」，试次与勾选都留着，随时能再加回来。
   */
  function stampListed(tpl: ShotTemplate, next: boolean): boolean {
    if (!!tpl.listed === next) return false
    tpl.listed = next
    // 入架即定版：版本号从 1 起，之后要改一律复制新版本
    if (next) tpl.ver = Math.max(1, tpl.ver)
    return true
  }

  function setListed(id: string, next: boolean): void {
    const tpl = get(id)
    if (!tpl) return
    /*
     * 不走 save()：收录/移出不是内容编辑 —— 重拼提示词没必要，动 updatedAt
     * 还会让卡片在同一个区里跳位置。
     */
    if (stampListed(tpl, next)) persist()
  }

  /**
   * 批量收录 / 移出，一次落盘。
   *
   * 不写成「循环调用 setListed」：虽然落盘已经合并，但每次 persist 都要深拷贝
   * 整个库，299 条遍历下来照样白干 —— 用户点的只是「全选 → 加入模板」。
   */
  function setListedMany(ids: string[], next: boolean): number {
    let changed = 0
    for (const id of ids) {
      const tpl = get(id)
      if (tpl && stampListed(tpl, next)) changed += 1
    }
    if (changed) persist()
    return changed
  }

  /**
   * 班子改了（换人、加参考图）→ 所有没手改过的提示词重拼一遍。
   * 手改过的原样留着：那是用户的文字，不该被一次换图冲掉。
   */
  function recomposeAll(): number {
    const members = cast()
    let touched = 0
    items.value = items.value.map((tpl) => {
      if (tpl.prompt.locked) return tpl
      const next = composeBrief(tpl, members)
      if (next === tpl.prompt.text) return tpl
      touched += 1
      return { ...tpl, prompt: { ...tpl.prompt, text: next } }
    })
    if (touched) persist()
    return touched
  }

  /**
   * 删模板，连同它名下的产物。
   *
   * 只删库里的条目，`templates/assets` 与 `templates/clips` 里的文件会永远
   * 没人认领 —— 参考图有 `templateCast.remove` 在清，模板这一侧以前漏了。
   * 清文件失败不挡删除：条目已经没了，留几个孤儿文件也比删不掉强。
   */
  async function remove(id: string): Promise<void> {
    const tpl = get(id)
    items.value = items.value.filter((t) => t.id !== id)
    persist()
    if (!tpl) return
    const assets = new Set<string>()
    const clips = new Set<string>()
    for (const trial of tpl.trials) {
      for (const url of [trial.cover ?? '', trial.whiteClip ?? '', ...(trial.frames ?? [])]) {
        const name = assetNameOf(url)
        if (name) assets.add(name)
      }
      if (trial.video) clips.add(trial.video)
    }
    await Promise.all([
      ...[...assets].map((name) => backendDeleteTemplateAsset(name).catch(() => undefined)),
      ...[...clips].map((name) => backendDeleteTemplateClip(name).catch(() => undefined))
    ])
  }

  /**
   * 记一次真实使用（剧本台选用时 +1）。
   *
   * 只动 `uses`：不改 `ver`、不碰正文。使用次数是"这条被当真用过几次"的
   * 排序依据，凭它顺手把正文重拼一遍是两件事 —— 那会把别人手改的句子冲掉。
   */
  function markUsed(id: string): void {
    const t = items.value.find((x) => x.id === id)
    if (!t) return
    items.value = items.value.map((x) => (x.id === id ? { ...x, uses: x.uses + 1 } : x))
    persist()
  }

  return {
    items,
    loaded,
    loading,
    error,
    load,
    flush,
    get,
    ofCast,
    create,
    save,
    clearPromptEn,
    setPromptLines,
    duplicate,
    addTrial,
    setTrialVerdict,
    patchTrials,
    adoptRecordedClips,
    setStatus,
    setListed,
    setListedMany,
    remove,
    markUsed,
    recomposeAll,
    sections,
    counts
  }
})
