/**
 * 镜头模板库（前端）。
 *
 * 库里两类模板 —— 白模模板（15 条预置，手工搭）与提示词模板（284 条，从
 * `data/cameraTemplates.ts` + `data/actionTemplates.ts` 导入）。后者是真正在用的知识，
 * 每次都是从头导入，所以 KEY 带版本：数据文件改了就把版本号加一，旧缓存自动作废。
 *
 * 用户产生的只有三样：自己新建的模板、试次记录、验收状态。这三样存在 localStorage。
 * 量级几百条，先不惊动后端；结构上按全局库设计（不挂某一集）。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import {
  CAST_ORDER,
  checksFor,
  composePrompt,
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

/** v2：模板分「白模 / 提示词」两类，并导入 284 条库条目 —— 旧结构不兼容 */
const KEY = 'scriptstage.shotTemplates.v2'

function readLocal(): ShotTemplate[] | null {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    return parsed as ShotTemplate[]
  } catch {
    return null
  }
}

function writeLocal(list: ShotTemplate[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(list))
  } catch {
    /* 存不下就算了：模板页不能因为配额把界面卡死 */
  }
}

export const useShotTemplateStore = defineStore('shotTemplates', () => {
  const items = ref<ShotTemplate[]>([])
  const loaded = ref(false)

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
   * 读旧缓存时把已经不存在的「不限人数」并到单人档。
   *
   * 人数只有五档（单人/双人/三人/四人/多人）。旧版给判不出人数的指令留了
   * 一个 `any`，库里有 151 条落在那一档；档位删掉后它们不能凭空消失，
   * 按导入规则回到同一个兜底 —— 单人（在试拍台切档即可）。
   */
  function migrate(list: ShotTemplate[]): { list: ShotTemplate[]; changed: boolean } {
    let changed = false
    /** 旧版「不限人数」的默认画面描述，现在没有这一档，跟着改成单人文案 */
    const OLD_ANY_FRAME = '按实际入画人数取景：单人时取中景单人，多人时取全景并交代彼此关系；画面干净，没有多余人物。'
    const fix = (cast: unknown): TemplateCastKind => {
      if (cast === 'any' || cast == null) {
        changed = true
        return 1
      }
      return cast as TemplateCastKind
    }
    for (const tpl of list) {
      // 老缓存没有「镜头线 / 动作线」：按 id 前缀补一次，剧本台选用时才知道落哪一栏
      if (tpl.lane !== 'camera' && tpl.lane !== 'action') {
        tpl.lane = laneOf(tpl)
        changed = true
      }
      let cast = fix(tpl.cast)
      // 库导入的条目人数是纯派生值：覆盖表更新后，还没产生过试次的旧缓存
      // 直接重推（有试次的不动 —— 那档可能已经是用户手动切过的结论）
      if (tpl.source === 'library' && tpl.trials?.length === 0) {
        const derived = inferCastFor(tpl.name, tpl.line)
        if (derived !== cast) {
          cast = derived
          changed = true
        }
      }
      if (cast !== tpl.cast) {
        tpl.cast = cast
        tpl.stage.slots = defaultSlots(cast)
        tpl.stage.group = cast === 'many' ? (tpl.stage.group ?? { n: 6, spread: 1.8 }) : undefined
        if (!tpl.frame.trim() || tpl.frame.trim() === OLD_ANY_FRAME) tpl.frame = defaultFrame(cast)
      }
      for (const trial of tpl.trials ?? []) {
        const tcast = fix(trial.cast)
        if (tcast !== trial.cast) trial.cast = tcast
      }
    }
    return { list, changed }
  }

  function load(): void {
    if (loaded.value) return
    const saved = readLocal()
    if (saved?.length) {
      const { list, changed } = migrate(saved)
      items.value = list
      if (changed) writeLocal(list)
    } else {
      items.value = seedTemplates()
      writeLocal(items.value)
    }
    loaded.value = true
  }

  function persist(): void {
    writeLocal(items.value)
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
    tpl.prompt.text = composePrompt(tpl, cast())
    items.value = [tpl, ...items.value]
    persist()
    return tpl
  }

  /** 保存：只在这里 update 时间戳，编辑过程中的连续改动由调用方 debounce */
  function save(tpl: ShotTemplate): void {
    tpl.updatedAt = Date.now()
    if (!tpl.prompt.locked) tpl.prompt.text = composePrompt(tpl, cast())
    const index = items.value.findIndex((t) => t.id === tpl.id)
    if (index >= 0) items.value[index] = tpl
    else items.value = [tpl, ...items.value]
    persist()
  }

  /**
   * 记下这一条模板的英文终稿（提交给模型的那一份）。
   *
   * `fromDigest` 是翻译那一刻**中文**的指纹，由调用方算好传进来：
   * 落库时再算一遍就会把「译的当中模板被改过」这件事抹平，那份英文其实
   * 对不上现在的中文，却会被当成可用 —— 这类错最难查（改了没生效）。
   *
   * 不走 save()：译文不是内容编辑，不该重拼中文、也不该把卡片顶到最前。
   */
  function setPromptEn(id: string, en: string, fromDigest: string): void {
    const tpl = get(id)
    if (!tpl) return
    tpl.prompt.en = en.trim()
    tpl.prompt.enFrom = fromDigest
    persist()
  }

  /** 手改英文框：改的是这一份，指纹沿用当前中文（改中文后仍会自动过期） */
  function editPromptEn(id: string, en: string, fromDigest: string): void {
    setPromptEn(id, en, fromDigest)
  }

  /**
   * 落英文**词条**（不是整篇）：镜头一句、手改的画面描述。
   *
   * 整篇英文是拼出来的，只有这两处需要模型译；把它们的指纹一起记下，
   * 中文改一个字就自动作废，不会继续交上一版英文。
   */
  function setPromptLines(
    id: string,
    patch: { lineEn?: string; lineFrom?: string; frameEn?: string; frameFrom?: string }
  ): void {
    const tpl = get(id)
    if (!tpl) return
    if ('lineEn' in patch) tpl.prompt.lineEn = patch.lineEn
    if ('lineFrom' in patch) tpl.prompt.lineFrom = patch.lineFrom
    if ('frameEn' in patch) tpl.prompt.frameEn = patch.frameEn
    if ('frameFrom' in patch) tpl.prompt.frameFrom = patch.frameFrom
    persist()
  }

  function clearPromptEn(id: string): void {
    const tpl = get(id)
    if (!tpl) return
    delete tpl.prompt.en
    delete tpl.prompt.enFrom
    delete tpl.prompt.lineEn
    delete tpl.prompt.lineFrom
    delete tpl.prompt.frameEn
    delete tpl.prompt.frameFrom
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
    copy.prompt.text = composePrompt(copy, cast())
    copy.prompt.locked = false
    items.value = [copy, ...items.value]
    persist()
    return copy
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
    const passed = checksFor(tpl.kind).every((c) => tpl.checks[c.key])
    if (passed && (trial.verdict === 'pass' || trial.verdict === 'usable')) {
      tpl.status = 'live'
      tpl.ver = Math.max(1, tpl.ver)
    } else if (trial.verdict === 'fail') {
      tpl.status = 'draft'
    }
    save(tpl)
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

  function setStatus(id: string, status: TemplateStatus): void {    const tpl = get(id)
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
   * 不写成「循环调用 setListed」是本轮的关键：每次 persist 都全量
   * JSON.stringify 整个库（几百条、几百 KB），299 条遍历下来会把主线程占死
   * 好几秒，而用户点的只是「全选 → 加入模板」。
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
      const next = composePrompt(tpl, members)
      if (next === tpl.prompt.text) return tpl
      touched += 1
      return { ...tpl, prompt: { ...tpl.prompt, text: next } }
    })
    if (touched) persist()
    return touched
  }

  function remove(id: string): void {
    items.value = items.value.filter((t) => t.id !== id)
    persist()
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
    load,
    get,
    ofCast,
    create,
    save,
    setPromptEn,
    editPromptEn,
    clearPromptEn,
    setPromptLines,
    duplicate,
    addTrial,
    patchTrials,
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
