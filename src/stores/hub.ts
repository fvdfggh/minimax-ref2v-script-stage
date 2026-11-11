/**
 * 聚合模型队列的 store：下单、读状态、把落地的产物登记成素材。
 *
 * 和 `stores/run.ts` 是同一个形状 —— 活都在后端那条线程里干
 * （`server/hubwatch.py`：一次只让一条占卡，产物直接写进项目素材目录），
 * 浏览器退化成「下单 + 读 + 登记」。于是切页面、刷新、关标签都不影响那一跑，
 * 界面也不再挂着一条 3 分钟的 HTTP 请求干转圈。
 *
 * 为什么落库这一步要放在这里而不是发起它的组件里：任务跑完的那一刻，
 * 发起它的弹窗可能早就关了。组件卸载不该等于「产物丢了」。
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import {
  hubCancelJob,
  hubClearFinished,
  hubForgetJob,
  hubListJobs,
  hubMarkApplied,
  hubOutputBlob,
  hubSubmit,
  hubWatchStatus
} from '@/core/backend'
import {
  bindForOutput,
  hasLandingPoint,
  isHubActive,
  needsApply,
  pendingOutputKeys,
  HUB_RESULT_KEY,
  type HubBind,
  type HubBindItem,
  type HubJob,
  type HubJobKind,
  type HubOutput,
  type HubSubmitBody,
  type HubWatchStatus
} from '@/domain/hubJob'
import { runningPhaseLabel } from '@/domain/hubStatus'
import { addGroup, addView, composeNoteOf, findGroup, nextGroupLabel, patchGroup, sheetOf } from '@/domain/refSheet'
import { uid, now } from '@/core/id'
import type { VoiceCandidate, VoicePackMeta } from '@/core/voice'
import { useRegistryStore } from './registry'
import { useVoiceoverStore } from './voiceover'
import { useProjectStore } from './project'

/** 有活着的任务时读得勤；全静了也留着慢读 —— 别的标签页、后端重启都要能看见 */
const POLL_ACTIVE_MS = 1500
const POLL_IDLE_MS = 15000

/** 后端把任务从表里去掉了几次还没回话，才判定"这条没了"（一次抖动不算） */
const MISSING_LIMIT = 2

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function terminalText(job: HubJob): string {
  if (job.status === 'cancelled') return `${job.label || '这一跑'}已取消`
  return job.error || `${job.label || '这一跑'}失败（${job.status}）`
}

export const useHubStore = defineStore('hub', () => {
  const jobs = ref<HubJob[]>([])
  const watch = ref<HubWatchStatus | null>(null)
  /** 读后端队列本身失败（后端没起 / 旧版没有 /api/hub）—— 和聚合服务死活是两件事 */
  const readError = ref('')
  const loaded = ref(false)
  /** jobId → 落库失败的原因。产物已经在地盘上，但不能就这么无声地不进素材库 */
  const applyErrors = ref<Record<string, string>>({})

  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let polling = false
  const applying = new Set<string>()
  /** 登记动作串行执行：同一轮 poll 里多条 done 任务不能同时改同一份素材表 */
  let applyChain: Promise<void> = Promise.resolve()
  const queuedApply = new Set<string>()
  const waiters = new Map<string, Array<{ resolve: (j: HubJob) => void; reject: (e: Error) => void }>>()
  const missingCount = new Map<string, number>()

  const active = computed(() => jobs.value.filter((j) => isHubActive(j.status)))
  const hasActive = computed(() => active.value.length > 0)

  /**
   * 队列能不能用 —— 读过一次后端、而且那次没失败，才算能用。
   *
   * 注意：**不是**"要不要走后端"的开关。回环聚合服务的出图 / 文本一律走后端，
   * 不看这个值（读失败就该报错，不能悄悄退回浏览器直连）。它现在只用来决定
   * 界面读哪份数据（音色候选、错误信息）这类展示问题。
   */
  const queueReady = computed(() => loaded.value && !readError.value)
  const queued = computed(() => jobs.value.filter((j) => j.status === 'queued'))
  const running = computed(() => jobs.value.find((j) => j.status === 'running') ?? null)

  function byId(id: string): HubJob | undefined {
    return jobs.value.find((j) => j.id === id)
  }

  /* ------------------------------ 轮询 ------------------------------ */

  /** 排进串行链，不阻塞 poll 自己读状态 */
  function enqueueApply(job: HubJob): void {
    if (queuedApply.has(job.id) || applying.has(job.id)) return
    queuedApply.add(job.id)
    applyChain = applyChain
      .then(() => applyOne(job))
      .catch(() => {})
      .finally(() => queuedApply.delete(job.id))
  }

  async function poll(): Promise<void> {
    if (polling) return
    polling = true
    try {
      const list = await hubListJobs()
      jobs.value = list
      readError.value = ''
      watch.value = await hubWatchStatus()
      loaded.value = true
      for (const j of list) {
        if (needsApply(j)) enqueueApply(j)
      }
      settleWaiters()
    } catch (err) {
      // 读不到就保留上一次的样子：后端重启这几秒里，界面不该闪成空白
      readError.value = msg(err)
    } finally {
      polling = false
    }
    scheduleNext()
  }

  function scheduleNext(): void {
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = setTimeout(() => {
      pollTimer = null
      void poll()
    }, hasActive.value ? POLL_ACTIVE_MS : POLL_IDLE_MS)
  }

  /** 开始读。重复调用没事：已经排着下一次就直接返回 */
  function startWatch(): void {
    if (pollTimer) return
    void poll()
  }

  async function load(): Promise<void> {
    await poll()
  }

  /* ------------------------------ 等待 ------------------------------ */

  /** 把挂在某条任务上的 await 全部唤醒（终态才唤醒） */
  function settleWaiters(): void {
    for (const [id, list] of [...waiters.entries()]) {
      const job = byId(id)
      if (job) {
        missingCount.delete(id)
        if (isHubActive(job.status)) continue
        /*
         * 带 bind 的那条，"跑完"不等于"能用"：产物还在半路上，素材库里查不到。
         * 发起者（批量出图弹窗）接着就要拿这张图去重排每一行的底图 —— 早半步
         * 就是拿着一张还不存在的图算提示词。所以等入库这一步落地再唤醒，
         * 唤醒方看到的界面状态才是真的。
         * 入库彻底失败时照样唤醒：让人看到"跑完了但没登记上"，比永远卡在
         * 「正在生成」强，重试交给运行状态页那颗「重新入库」。
         */
        if (job.status === 'done' && needsApply(job) && !applyErrors.value[id]) continue
        waiters.delete(id)
        for (const w of list) {
          if (job.status === 'done') w.resolve(job)
          else w.reject(new Error(terminalText(job)))
        }
        continue
      }
      // 后端把这条清掉了 / 忘了：等下去没有意义，给个说法
      const n = (missingCount.get(id) ?? 0) + 1
      missingCount.set(id, n)
      if (n < MISSING_LIMIT) continue
      missingCount.delete(id)
      waiters.delete(id)
      for (const w of list) w.reject(new Error('这条任务已经从队列里去掉，重提交一次'))
    }
  }

  /**
   * 等到这条任务进终态。成功给任务本身，失败/取消抛人话。
   *
   * 这里**不**替浏览器掐表：后端自己有 `timeoutSec`，排队要等多久算不准，
   * 前端再设一层只会出现「还在排就说我超时」。
   */
  function wait(jobId: string, signal?: AbortSignal): Promise<HubJob> {
    const now = byId(jobId)
    if (now && !isHubActive(now.status)) {
      return now.status === 'done' ? Promise.resolve(now) : Promise.reject(new Error(terminalText(now)))
    }
    startWatch()
    return new Promise<HubJob>((resolve, reject) => {
      const drop = () => {
        const list = waiters.get(jobId)
        if (!list) return
        const i = list.findIndex((w) => w.reject === fail)
        if (i >= 0) list.splice(i, 1)
        if (!list.length) waiters.delete(jobId)
      }
      const fail = (e: Error) => {
        drop()
        reject(e)
      }
      if (signal) {
        if (signal.aborted) {
          reject(new Error('已取消等待'))
          return
        }
        // 放弃等待 ≠ 放弃这一跑：任务照旧在后端排着，产物照旧落盘
        signal.addEventListener('abort', () => fail(new Error('已取消等待')), { once: true })
      }
      const list = waiters.get(jobId) ?? []
      list.push({ resolve, reject: fail })
      waiters.set(jobId, list)
    })
  }

  /* ------------------------------ 下单 ------------------------------ */

  async function submit(meta: HubSubmitBody): Promise<HubJob> {
    const job = await hubSubmit(meta)
    jobs.value = [job, ...jobs.value.filter((j) => j.id !== job.id)]
    startWatch()
    return job
  }

  /** 一条产物 → Blob。字节是后端落好之后按 url 读的，不再经手 base64 */
  function blobOf(output: HubOutput): Promise<Blob> {
    return hubOutputBlob(output.url)
  }

  /**
   * 下单并等它跑完，取回单张产物。
   *
   * 调用方拿到的还是 Blob，签名不用改 —— 变的只是「等的方式」：
   * 原来是一条挂在浏览器上的长请求，现在是后端队列里的一条任务。
   */
  async function submitAndWait(meta: HubSubmitBody, signal?: AbortSignal): Promise<HubJob> {
    const job = await submit(meta)
    return await wait(job.id, signal)
  }

  /**
   * 取回单张产物。`onJob` 在等待结束后给出那条任务的最新状态：
   * `job.applied` 为 true 才代表队列真的按 bind 把产物写回了槽位
   * （空 bind / 落库失败都是 false），发起方据此决定还要不要自己补写一次。
   */
  async function submitForBlob(
    meta: HubSubmitBody,
    signal?: AbortSignal,
    onJob?: (job: HubJob) => void
  ): Promise<Blob> {
    const job = await submitAndWait(meta, signal)
    onJob?.(job)
    const first = (job.outputs ?? [])[0]
    if (!first) throw new Error(`${job.label || '这一跑'}没有产出文件`)
    return await blobOf(first)
  }

  /** 批量：一次提交，按 key 取回。没有这一张（服务少给）时给个原因，不静默少一张 */
  async function submitForBlobs(
    meta: HubSubmitBody,
    signal?: AbortSignal
  ): Promise<Map<string, Blob>> {
    const job = await submitAndWait(meta, signal)
    const out = new Map<string, Blob>()
    for (const o of job.outputs ?? []) {
      out.set(o.key, await blobOf(o))
    }
    return out
  }

  async function submitForText(meta: HubSubmitBody, signal?: AbortSignal): Promise<string> {
    const job = await submitAndWait(meta, signal)
    return job.text || ''
  }

  /* ------------------------------ 干预 ------------------------------ */

  async function cancel(id: string): Promise<HubJob> {
    const job = await hubCancelJob(id)
    jobs.value = jobs.value.map((j) => (j.id === id ? job : j))
    return job
  }

  async function forget(id: string): Promise<void> {
    await hubForgetJob(id)
    jobs.value = jobs.value.filter((j) => j.id !== id)
  }

  async function clearFinished(): Promise<number> {
    const n = await hubClearFinished()
    await poll()
    return n
  }

  /* --------------------------- 产物登记成素材 --------------------------- */

  /**
   * 把一份产物按 bind 写进素材库。
   *
   * 只认现有的那几个写入函数（关键帧 / 生成图 / 主体参考图 / 设定图 / 配音），
   * 不发明第二套素材语义 —— 编号、去重、帧位这些规则一处有一份就够。
   */
  async function writeAsset(
    job: HubJob,
    output: HubOutput,
    bind: HubBindItem,
    blob: Blob
  ): Promise<{ id: string } | null> {
    const registry = useRegistryStore()
    // 保留队列落盘时的文件名当 originalName：它含 jobId，既是幂等查重的凭据，
    // 也让「这条是机器合成的」有据可认（重配音要删的就是这类）。
    const file = new File([blob], output.filename, { type: output.mime || 'image/png' })
    if (bind.to === 'voiceover') {
      /*
       * 配音的落库比图片多两件收尾（旧的那条让位、段帧长按音频改），
       * 都在 voiceover 那一份语义里 —— 浏览器直连那条路跑的也是同一份。
       */
      return await useVoiceoverStore().attach(job.projectId, bind.beatId, file, {
        voiceId: bind.voiceId,
        frameIdx: bind.frameIdx,
        actAs: bind.actAs,
        replaceAssetId: bind.replaceAssetId,
        label: bind.label
      })
    }
    if (bind.to === 'keyframe') {
      const asset = await registry.addGeneratedKeyframe(job.projectId, bind.beatId, file, {
        placement: bind.placement,
        frameIdx: bind.frameIdx,
        label: bind.label || job.label,
        actAs: bind.actAs,
        genPrompt: bind.genPrompt,
        genContext: bind.genContext,
        genDialogue: bind.genDialogue,
        plateId: bind.plateId,
        plateRect: bind.plateRect,
        prompt: bind.prompt,
        promptBrief: bind.promptBrief,
        refAssetIds: bind.refAssetIds
      })
      /*
       * 占位让位 —— 和新图入库是同一步，不能留给发起它的那个弹窗。
       * 删不掉就留着：图已经挂上了，多一个空槽用户手删即可，
       * 反过来（为了删占位把整条登记判失败）会重试出一张重复图。
       */
      const extras = [bind.replaceAssetId, ...(bind.extraReplaceAssetIds ?? [])].filter(
        (id): id is string => !!id && id !== asset.id
      )
      for (const old of extras) {
        try {
          await registry.removeAsset(old)
        } catch {
          /* 忽略 */
        }
      }
      return asset
    }
    if (bind.to === 'generatedImage') {
      if (bind.kind === 'sheet') {
        throw new Error('设定图请改用 sheetSlot 落点：只登记素材不会更新主体的三视图')
      }
      const asset = await registry.addGeneratedImage(job.projectId, file, {
        kind: bind.kind,
        refId: bind.refId,
        label: bind.label || job.label
      })
      // 场景总图一场一张、场景图一段一张：新的存好就换掉旧的
      // （与 images.attachPlateImage / attachSceneImage 同一条规矩）
      if (bind.refId && (bind.kind === 'plate' || bind.kind === 'scene')) {
        const prev =
          bind.kind === 'plate'
            ? registry.plateFor(bind.refId)
            : registry.sceneImageFor?.(bind.refId)
        if (prev && prev.id !== asset.id) {
          try {
            await registry.removeAsset(prev.id)
          } catch {
            /* 忽略 */
          }
        }
      }
      return asset
    }
    if (bind.to === 'entityImage') {
      const asset = await registry.attachEntityImage(job.projectId, bind.entityId, file, file.name)
      if (!asset) throw new Error('要写回的主体已经不在了')
      return asset
    }
    if (bind.to === 'sheetImage') {
      // 旧落点：只登记素材、不写 refSheet，正是「重新生成没更新」的旧形态。
      // 没有 slot 信息就没法判断该挂 master / 组头 / 三视图，宁可显式报错，
      // 也不能一声不响地登记完就打卡。
      throw new Error('sheetImage 落点已废弃，请改用 sheetSlot 指定槽位')
    }
    if (bind.to === 'sheetSlot') {
      /*
       * 单张设定图出图的落库：不只登记素材，还要把它挂到主体的槽位上。
       * 这条路径是「页面刷新 / 弹窗被卸载」时的唯一保证 —— 发起方可能早就不在了，
       * 所以和 onDone 里那份写入必须是同一套语义，且要能重复调用不产生第二张。
       */
      const e = registry.entityById.get(bind.entityId)
      if (!e) throw new Error('要写回的主体已经不在了')
      const s = sheetOf(e)
      const label =
        bind.label || (bind.slot === 'master' ? '基模头' : bind.slot === 'head' ? '组头' : '三视图')

      // 幂等闸：要替换的旧 id 已经不在目标槽位了 ⇒ 这条任务之前已经落过库
      // （打卡接口超时、前端重试都会走到这儿），别再造一份孤儿素材。
      if (bind.replaceAssetId) {
        const old = bind.replaceAssetId
        const stillThere =
          bind.slot === 'master'
            ? s.masterId === old
            : bind.slot === 'head'
              ? findGroup(s, bind.groupId)?.headId === old
              : !!findGroup(s, bind.groupId)?.viewIds.includes(old)
        if (!stillThere) return { id: old } // 已经落过库，只补打卡
      }

      const asset = await registry.addSheetImage(job.projectId, bind.entityId, file, label)
      if (bind.slot === 'master') {
        await registry.setRefSheet(bind.entityId, { ...s, masterId: asset.id })
      } else if (bind.slot === 'head') {
        if (bind.groupId) {
          await registry.setRefSheet(bind.entityId, patchGroup(s, bind.groupId, { headId: asset.id }))
        } else {
          await registry.setRefSheet(
            bind.entityId,
            addGroup(s, {
              id: uid('grp'),
              label: nextGroupLabel(s),
              headId: asset.id,
              viewIds: [],
              variant: bind.variant?.trim() || undefined,
              createdAt: now()
            })
          )
        }
      } else {
        const gid = bind.groupId
        if (!gid) throw new Error('三视图没有指定要落进哪一组')
        const g = findGroup(s, gid)
        if (!g) throw new Error('这一组已经不在了')
        if (bind.replaceAssetId) {
          const viewIds = g.viewIds.map((id) => (id === bind.replaceAssetId ? asset.id : id))
          const patch = {
            viewIds,
            ...(g.pickedViewId === bind.replaceAssetId ? { pickedViewId: asset.id } : {})
          }
          await registry.setRefSheet(bind.entityId, patchGroup(s, gid, patch))
        } else {
          await registry.setRefSheet(bind.entityId, addView(s, gid, asset.id))
        }
        // 拼参考图是同一笔收尾。失败只记警告：三视图已经落库了，
        // 若把整条判失败让前端重试，反而会再出一张重复的三视图。
        try {
          const refAsset = await registry.composeGroupAsReference(
            job.projectId,
            bind.entityId,
            gid,
            asset.id
          )
          // 和面板里 autoCompose 写的是同一条 asset.desc：图换了说明也得跟着换
          const after = registry.entityById.get(bind.entityId) ?? e
          const note = composeNoteOf(after, sheetOf(after))
          if (refAsset?.id && note) await registry.updateAsset(refAsset.id, { desc: note })
        } catch (err) {
          console.warn('[hub] 三视图已落库，但自动拼接没成功：', err)
        }
      }

      // 被替换的旧素材：还被别的槽位引用就留着，否则删掉。
      if (bind.replaceAssetId) {
        const old = bind.replaceAssetId
        const after = sheetOf(registry.entityById.get(bind.entityId) ?? e)
        const shared =
          after.masterId === old ||
          after.groups.some((g) => g.headId === old || g.viewIds.includes(old))
        if (!shared) await registry.removeAsset(old)
      }
      return asset
    }
    // voicePack / voiceDesign 的产物是 result 不是文件：由 applyOne 那一步写回主体。
    // 走到这里说明 bind.to 拼错了或来自旧版本 —— 绝不能静默返回让上层打卡，
    // 那是「一个产物都没写却显示已登记」的老毛病。
    throw new Error(`未知的产物落点：${String((bind as HubBindItem).to)}`)
  }

  /** 固化出来的音色包写回主体 —— 原来这一步挂在面板那次 await 后面，面板一关就没人写 */
  async function writeVoicePack(entityId: string, result: unknown): Promise<void> {
    const pack = result as Partial<VoicePackMeta> | null
    if (!pack?.id) throw new Error('音色服务没返回音色包 id')
    await useRegistryStore().updateEntity(entityId, {
      voicePack: {
        id: pack.id,
        desc: pack.desc ?? '',
        sample: pack.sample ?? '',
        seed: pack.seed ?? 0,
        text: pack.text ?? '',
        fixedAt: pack.fixedAt || Date.now()
      }
    })
  }

  /**
   * 跨标签页的轻量互斥。后端登记进度是单点，但「写素材」这个动作仍由浏览器执行，
   * 两个标签页同时轮询到同一条 done 任务就会写出两份。同一标签页内可重入，
   * 锁带过期时间，标签页崩了也不会把任务永久卡住。
   */
  const APPLY_LOCK_TTL = 120_000
  const TAB_OWNER = uid('tab')
  function claimApply(jobId: string): boolean {
    try {
      const key = `scriptstage:hub-apply:${jobId}`
      const raw = window.localStorage.getItem(key)
      if (raw) {
        const prev = JSON.parse(raw) as { owner?: string; t?: number }
        if (prev.owner !== TAB_OWNER && Date.now() - Number(prev.t || 0) < APPLY_LOCK_TTL) {
          return false
        }
      }
      window.localStorage.setItem(key, JSON.stringify({ owner: TAB_OWNER, t: Date.now() }))
      return true
    } catch {
      return true // 隐私模式 / 没有 localStorage：退回单标签页行为
    }
  }
  function releaseApply(jobId: string): void {
    try {
      const key = `scriptstage:hub-apply:${jobId}`
      const raw = window.localStorage.getItem(key)
      if (raw && (JSON.parse(raw) as { owner?: string }).owner === TAB_OWNER) {
        window.localStorage.removeItem(key)
      }
    } catch {
      /* 忽略 */
    }
  }

  /** 一条任务：只补登记后台说「还没写」的那几份，每写成功一份立刻打勾 */
  async function applyOne(job: HubJob): Promise<void> {
    if (applying.has(job.id)) return
    // 空意图 ({}) 没有落点：不能空跑一趟还去打卡 —— 那正是「显示已登记、
    // 主体其实没动过」的假成功，还会把「重新入库」按钮一起吃掉。
    if (!hasLandingPoint(job.bind)) return
    if (!pendingOutputKeys(job).length) return
    /*
     * registry 是按「当前项目」加载的内存视图：编号、去重、让位、帧长都读它。
     * 用户切到 B 项目时 A 项目的任务跑完，拿 B 的上下文去写 A 的数据必然错位。
     * 这里不切项目（那会把用户正在看的页面换掉），只把登记推迟到切回来 ——
     * 后台那条记录一直等着，不会丢，也不会写错。
     */
    const project = useProjectStore()
    const registry = useRegistryStore()
    /*
     * 「拿的是哪个项目的上下文」以 registry 真正载入的那份为准。
     * 项目层（母版）打开的是 series，project.currentId 却可能还停在某一集 ——
     * 只比 currentId 会把 projectId=series 的任务永远挂起，图明明出了却没人入库。
     * 老数据 / 测试桩没有 loadedProjectId 时退回原来的口径。
     */
    const loadedPid = registry.loadedProjectId ?? project.currentId
    if (loadedPid && loadedPid !== job.projectId) return
    if (!claimApply(job.id)) return
    applying.add(job.id)
    const failed: string[] = []
    const done = new Set(job.appliedFiles ?? [])
    let resultDone = !!job.appliedResult
    const syncLocal = () => {
      jobs.value = jobs.value.map((j) =>
        j.id === job.id ? { ...j, appliedFiles: [...done], appliedResult: resultDone } : j
      )
    }
    try {
      /*
       * 固化音色的产物是任务行里那份 result（音色文件在 C:/s2/voices 下），
       * 没有 output 可循环。音色候选按设计不写回主体，但也得打卡，
       * 否则它会永远挂在「待登记」上被反复轮询。
       */
      if (job.result && !resultDone && pendingOutputKeys(job).includes(HUB_RESULT_KEY)) {
        const one = job.bind?.one
        let ok = false
        if (one?.to === 'voicePack') {
          try {
            await writeVoicePack(one.entityId, job.result)
            ok = true
          } catch (e) {
            failed.push(`固定音色：${msg(e)}`)
          }
        } else if (one?.to === 'voiceDesign') {
          ok = true
        } else {
          failed.push('结果类产物没有可写的落点')
        }
        if (ok) {
          await hubMarkApplied(job.id, [], true)
          resultDone = true
          syncLocal()
        }
      }
      for (const output of job.outputs ?? []) {
        if (done.has(output.filename)) continue
        const bind = bindForOutput(job, output.key)
        // byKey 没覆盖到的产物不能静默跳过：记成失败，让人看得见、能补
        if (!bind) {
          failed.push(`${output.key || output.filename}：没有对应的落点`)
          continue
        }
        try {
          /*
           * 幂等：这份产物之前已经写过（打卡请求丢了 / 别的标签页刚写过）就只补打卡。
           * 素材的 originalName 保留的是队列落盘时的文件名，含 jobId，天然唯一。
           */
          const already = (registry.assets ?? []).some(
            (a) => a.originalName === output.filename
          )
          if (already) {
            await hubMarkApplied(job.id, [output.filename])
            done.add(output.filename)
            syncLocal()
            continue
          }
          const blob = await hubOutputBlob(output.url)
          const asset = await writeAsset(job, output, bind, blob)
          if (!asset) throw new Error('写入素材失败（要写回的主体可能已经不在了）')
          await hubMarkApplied(job.id, [output.filename])
          done.add(output.filename)
          syncLocal()
          // 长批量里顺手续一下锁，别让另一个标签页中途抢过去
          claimApply(job.id)
        } catch (e) {
          failed.push(`${output.key || output.filename}：${msg(e)}`)
        }
      }
      if (failed.length) {
        // 不置 applied：后端那份进度也停在「还差这几份」，下轮只重试它们
        applyErrors.value = { ...applyErrors.value, [job.id]: failed.join('；') }
      } else {
        const rest = { ...applyErrors.value }
        delete rest[job.id]
        applyErrors.value = rest
        // 本地先把这条标成已入库，唤醒等待方不必等下一次轮询
        jobs.value = jobs.value.map((j) =>
          j.id === job.id
            ? { ...j, applied: true, appliedFiles: [...done], appliedResult: resultDone }
            : j
        )
      }
    } catch (e) {
      applyErrors.value = { ...applyErrors.value, [job.id]: msg(e) }
    } finally {
      applying.delete(job.id)
      releaseApply(job.id)
      settleWaiters()
    }
  }

  /** 手动重试入库（运行状态页那颗「重新入库」按钮） */
  async function retryApply(id: string): Promise<void> {
    const job = byId(id)
    if (!job) return
    await applyOne(job)
  }

  /* ------------------------------ 查询 ------------------------------ */

  /** 某一段（或某张图）现在排在队列里什么样：界面行内那句「排队中 / 正在生成」读它 */
  function forBeat(beatId: string): HubJob[] {
    if (!beatId) return []
    return jobs.value.filter((j) => {
      const bind = j.bind as HubBind | null
      if (!bind) return false
      const items = [bind.one, ...Object.values(bind.byKey ?? {})]
      return items.some((it) => it && 'beatId' in it && it.beatId === beatId)
    })
  }

  function forEntity(entityId: string): HubJob[] {
    if (!entityId) return []
    return jobs.value.filter((j) => {
      const bind = j.bind as HubBind | null
      if (!bind) return false
      const items = [bind.one, ...Object.values(bind.byKey ?? {})]
      return items.some(
        (it) =>
          !!it &&
          (('entityId' in it && it.entityId === entityId) ||
            (it.to === 'generatedImage' && it.refId === entityId))
      )
    })
  }

  /**
   * 这个主体的音色候选清单 —— 从任务行读，不读面板的局部 ref。
   *
   * 一次设计三条候选要两分钟，人很可能中途把抽屉关掉去做别的事；回来时那三条
   * 早跑完了，就该还在原地（按提交顺序，种子还是那三个）。
   *
   * 只留**最近一批**：一次设计 = 三条背靠背下单，两批之间隔着一整轮设计，
   * 拿间隔就能认出来。否则「换一批」之后上一批还挂在下面，人会分不清哪三条是新的。
   */
  function voiceCandidates(entityId: string): VoiceCandidate[] {
    if (!entityId) return []
    // 固定过音色之后，那一批候选就用完了：再挂着三条「固定这个」只会让人以为还没定
    const fixedAt = jobs.value
      .filter((j) => j.kind === 'voice-fix' && j.status === 'done')
      .filter((j) => {
        const one = j.bind?.one
        return one?.to === 'voicePack' && one.entityId === entityId
      })
      .reduce((max, j) => Math.max(max, j.submittedAt), 0)
    const rows = jobs.value
      .filter((j) => j.kind === 'voice-design' && j.status === 'done' && !!j.result)
      .filter((j) => j.submittedAt > fixedAt)
      .filter((j) => {
        const one = j.bind?.one
        return one?.to === 'voiceDesign' && one.entityId === entityId
      })
      .sort((a, b) => a.submittedAt - b.submittedAt)
    const batch: HubJob[] = []
    for (const j of rows) {
      if (batch.length && j.submittedAt - batch[batch.length - 1].submittedAt > 2000) batch.length = 0
      batch.push(j)
    }
    return batch.map((j) => j.result as VoiceCandidate)
  }

  /** 行内标签用：这一批任务现在排到哪儿了，给一句最短的话 */
  function phaseLabelOf(list: HubJob[]): string {
    const live = list.filter((j) => isHubActive(j.status))
    if (!live.length) return ''
    const one = live.find((j) => j.status === 'running')
    if (one) return runningPhaseLabel(one)
    const pos = Math.min(...live.map((j) => j.queuePosition || 1))
    return `排队中 · 第 ${pos} 位`
  }

  function phaseForBeat(beatId: string): string {
    return phaseLabelOf(forBeat(beatId))
  }

  /** 场景总图、主体图这些挂在实体上的图，行内同样给一句 */
  function phaseForEntity(entityId: string): string {
    return phaseLabelOf(forEntity(entityId))
  }

  function jobsForKind(kind: HubJobKind): HubJob[] {
    return jobs.value.filter((j) => j.kind === kind)
  }

  return {
    jobs,
    watch,
    readError,
    loaded,
    applyErrors,
    active,
    hasActive,
    queueReady,
    queued,
    running,
    byId,
    poll,
    load,
    startWatch,
    wait,
    submit,
    submitAndWait,
    submitForBlob,
    submitForBlobs,
    submitForText,
    blobOf,
    cancel,
    forget,
    clearFinished,
    retryApply,
    forBeat,
    forEntity,
    voiceCandidates,
    phaseLabelOf,
    phaseForBeat,
    phaseForEntity,
    jobsForKind
  }
})
