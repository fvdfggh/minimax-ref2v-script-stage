import { defineStore } from 'pinia'
import { ref } from 'vue'
import { useProviderStore } from './provider'
import { useRegistryStore } from './registry'
import { useProjectStore } from './project'
import { useBeatStore } from './beats'
import { useHubStore } from './hub'
import {
  hubTargetFor,
  type HubBind,
  type HubBindItem,
  type HubGeneratedImageBind,
  type HubKeyframeBind
} from '@/domain/hubJob'
import {
  BatchUnsupported,
  generateImage,
  generateImageBatch,
  resolveImageModel,
  toImageBase64,
  type ImageBatchItem
} from '@/core/llm/image'
import { DEFAULT_SIZE } from '@/domain/imageSize'
import { PLACEMENT_LABEL, frameOf, keyframesOf } from '@/domain/references'
import {
  PLATE_HEIGHT,
  PLATE_WIDTH,
  castOfScene,
  groupByScene,
  layoutSlots,
  planForBeat,
  planLabel,
  plateEditPromptOf,
  platePromptOf,
  type PlateRect,
  type PlateSlot
} from '@/domain/plate'
import { beatFrames } from '@/domain/timing'
import { BEAT_KIND_LABEL } from '@/domain/beats'
import { MAX_SHOTS_PER_BEAT, parseKeyframePlan, type KeyframePlanRow } from '@/domain/keyframePlan'
import { buildAssetPromptMessages, buildKeyframePlanMessages, type KeyframePlanBeat } from '@/core/llm/prompts'
import {
  composeMaterialPrompt,
  promptRefsOf,
  stripReferenceSection,
  unnumberedRefs,
  type PromptRef
} from '@/domain/assetPrompt'
import type {
  Asset,
  AssetActAs,
  Beat,
  Entity,
  ID,
  KeyframePlacement,
  Provider,
  SheetSlot
} from '@/domain/types'
import { sheetPromptOf } from '@/domain/refSheet'

/* ------------------------------------------------------------------ *
 * 图片生成编排：
 *   subjectPrompt / scenePrompt  —— 由实体 / 片段构造英文生图提示词
 *   generate                     —— 纯调用，返回 Blob（不持久化）
 *   attachSubjectImage           —— 存为主体参考图（PictureN）并回写 entity
 *   attachSceneImage             —— 存为片段场景图（pictureN=0，不进 reference 槽）
 *
 * 出图只有一条路：提示词 + 参考图交给当前供应商（模型聚合服务）的
 * /v1/images/generations。本地 ComfyUI 那条通道已经删了 —— 聚合服务自己
 * 就在单卡上同时管着生图与图片编辑两份能力，前端再摆一个「通道」开关、
 * 一份工作流下拉，只是把服务侧已经做好的选择又重做一遍，还容易选歪。
 * ComfyUI 现在只剩生视频用得到（见 core/comfy.ts）。
 * ------------------------------------------------------------------ */

/**
 * 一张参考图 = 数据目录里的一个素材文件。
 *
 * 出图前由前端取成 base64 塞进 body.images：聚合服务收 base64，也收它自己
 * 落在 ComfyUI input 目录里的文件名，但剧本台的图在 scriptstage-data 下，
 * 所以统一走 base64（少一次「先上传再引用」的往返）。
 */
export interface ImageRef {
  /** 项目内素材：项目 id + 文件名（后端按这两个定位） */
  projectId?: string
  fileName?: string
  /**
   * 还没入库的本地图（弹窗里刚上传的那张）。
   *
   * 有它就完全不走项目目录：直接当字节用。上传图默认"用完即弃"，
   * 不落库也就不该占一个假的 projectId/fileName 去骗后端。
   */
  blob?: Blob
}

/**
 * 一张可当参考图的素材。
 *
 * 参考图不是"随便一张图"，而是**这一段的出场主体长什么样**：人物的 Picture N、
 * 场景图、场景总图。它们会按勾选顺序进 body.images（image_1 是第一个），
 * 这样同一个角色跨关键帧才是同一张脸，而不是每张随机长一个人。
 */
export interface RefCandidate {
  /** 素材 id，勾选状态就按它记 */
  key: ID
  label: string
  /**
   * plate = 场景总图（整场一张，带人物站位）。
   * 它的地位比普通参考图高：编辑时**只许动机位**，场景和人不许重画。
   */
  kind: 'subject' | 'scene' | 'plate'
  ref: ImageRef
  url: string | null
}

export const useImageStore = defineStore('images', () => {
  const provider = useProviderStore()
  const registry = useRegistryStore()
  const project = useProjectStore()
  const beats = useBeatStore()
  /** 出图的后台队列（本机聚合服务才走它，见 generate / generateBatch） */
  const hub = useHubStore()

  const busy = ref(false)
  const lastError = ref<string | null>(null)
  /**
   * 最近一次 generate 的落库归属，供发起它的弹窗决定还要不要自己写回。
   * `queued` = 这趟走了本机后台队列；`applied` = 队列已按 bind 真的写回槽位
   * （没带 bind 或写回失败都是 false，此时仍由组件本地补写，行为不变）。
   */
  const lastGenerate = ref<{ queued: boolean; applied: boolean }>({ queued: false, applied: false })

  function resolved(): Provider | null {
    const p = provider.resolved()
    if (!p) return null
    if (!provider.ready) {
      lastError.value = '模型未配置完整（缺 Base URL / Key / 模型名）'
      return null
    }
    return p
  }

  /* --------------------------- 参考图 → base64 --------------------------- */

  /**
   * 取过的参考图留在内存里。
   *
   * 批量出图时 N 行往往共用同一张场景总图；不缓存就是 N 次两兆的下载 +
   * N 次 base64 编码。上限压着走：一张 2K PNG 的 dataURL 约 4 MB，24 张就
   * 是 100 MB 上下，再多只会被浏览器丢掉，不如自己按先进先出扔。
   *
   * ★ key 必须是「带内容版本号的 URL」，不能是 projectId/fileName：重拼主体
   * 参考图写回的还是同一个 PictureN.png，光按文件名缓存会把旧 base64 在
   * 进程里钉一辈子，发给聚合模型服务的 body.images 永远是旧脸，「重出」
   * 自然怎么点都不变。版本号变了 key 就变，同一批出图仍然命中缓存。
   */
  const refCache = new Map<string, string>()
  const REF_CACHE_MAX = 24

  async function refToDataUrl(ref: ImageRef): Promise<string> {
    // 上传图没有项目路径可拼，直接用字节；也不进缓存（它的地址下次就失效了）
    if (ref.blob) return toImageBase64(ref.blob)
    const { projectId, fileName } = ref
    if (!projectId || !fileName) {
      throw new Error('参考图缺少来源：既没有项目文件，也没有本地图')
    }
    const url = registry.assetUrlForFile(projectId, fileName)
    const hit = refCache.get(url)
    if (hit) return hit
    // no-store 兜住跨集 / 还没登记进 registry 的素材，别让浏览器启发式缓存
    // 又把同名覆盖前的旧像素递回来
    const resp = await fetch(url, { cache: 'no-store' })
    if (!resp.ok) throw new Error(`参考图读不到：${fileName}（HTTP ${resp.status}）`)
    const data = await toImageBase64(await resp.blob())
    if (refCache.size >= REF_CACHE_MAX) {
      const oldest = refCache.keys().next().value
      if (oldest) refCache.delete(oldest)
    }
    refCache.set(url, data)
    return data
  }

  /**
   * 底图 + 勾上的参考图 → body.images 那一个数组。
   *
   * 底图排最前：它就是"要被改的那张画"，模型把它当 image_1 才改得动构图。
   */
  async function imagesFor(baseImage?: Blob | string, refs?: ImageRef[]): Promise<string[] | undefined> {
    const out: string[] = []
    if (baseImage) out.push(await toImageBase64(baseImage))
    for (const ref of refs ?? []) out.push(await refToDataUrl(ref))
    return out.length ? out : undefined
  }

  /* --------------------------- 提示词 --------------------------- */

  /**
   * 主体参考图：角色给"头肩特写（基模头）"，场景实体给"空镜环境"，道具给"物件定妆照"。
   *
   * 角色的这一句**只用来出基模头**。真正的参考图是"设定图组"：
   *   基模头 → 编辑 → 组头 → 编辑 → 三视图（见 domain/refSheet.ts）
   * 所以这里不能再说"全身正面"——那是三视图那一步的事，写在这里会让
   * 模型把有限的一张画布分给全身，脸就糊了。三视图 / 组头的提示词走 sheetPrompt()。
   */
  function subjectPrompt(entity: Entity): string {
    const name = (entity.nameEn ?? '').trim() || entity.name
    const desc = ((entity.textDescEn ?? '') || (entity.textDesc ?? '')).trim()
    if (entity.type === 'scene') {
      return [
        'Cinematic environment reference image, wide establishing shot, no people',
        `Location: ${name}`,
        desc || 'Detailed, atmospheric lighting, realistic.',
        'High detail, film still.'
      ].join('. ')
    }
    // 道具要的是"物件定妆照"：全身正面 + 棚拍背景用在道具上，会生成一个奇怪的拟人化东西
    if (entity.type === 'prop') {
      return [
        'Product-style reference photo of a single object, isolated on a neutral seamless background',
        `Object: ${name}`,
        desc || 'Clean edges, accurate material, even soft lighting.',
        'High detail, no people, no text overlay.'
      ].join('. ')
    }
    return sheetPromptOf('master', { name, design: desc })
  }

  /** 设定图三步（基模头 / 组头 / 三视图）的提示词，界面只调这一个入口 */
  function sheetPrompt(entityId: ID, slot: SheetSlot, variant?: string): string {
    const e = registry.entityById.get(entityId)
    if (!e) return ''
    return sheetPromptOf(slot, {
      name: (e.nameEn ?? '').trim() || e.name,
      // 长相只进头部两步，服装只进三视图 —— 两者的分工在 refSheet.ts 里定，
      // 这里各取各的字段，别再拼成一句
      design: ((e.textDescEn ?? '') || (e.textDesc ?? '')).trim(),
      costume: ((e.costumeDescEn ?? '') || (e.costumeDesc ?? '')).trim(),
      variant
    })
  }

  /** 片段场景图：场景 + 画面 + 运镜 + 出场主体 */
  function scenePrompt(beatId: ID): string {
    const beat = beats.ordered.find((b) => b.id === beatId)
    if (!beat) return 'Cinematic film still, 16:9 widescreen, detailed lighting, photorealistic.'
    const scene = beat.sceneId ? registry.entityById.get(beat.sceneId) : undefined
    const sceneName = scene ? (scene.nameEn ?? '').trim() || scene.name : ''
    const vis = ((beat.visualDescEn ?? '') || (beat.visualDesc ?? '') || (beat.title ?? '')).trim()
    const dir = ((beat.directionEn ?? '') || (beat.direction ?? '')).trim()
    const subjects = (beat.entities ?? [])
      .map((id) => registry.entityById.get(id))
      .filter((e): e is Entity => !!e)
      .map((e) => (e.nameEn ?? '').trim() || e.name)
      .filter(Boolean)
      .join(', ')
    return [
      'Cinematic film still, 16:9 widescreen',
      dir ? `Shot: ${dir}` : '',
      sceneName ? `Setting: ${sceneName}` : '',
      vis ? `Scene: ${vis}` : '',
      subjects ? `With: ${subjects}` : '',
      'Detailed lighting, photorealistic.'
    ]
      .filter(Boolean)
      .join('. ')
  }

  /**
   * 段级关键帧：和"场景图"不是一回事。
   *
   *   场景图（scene）  —— 这个地点长什么样，宽幅空镜，给整段做环境参考；
   *   关键帧（keyframe）—— 这一拍的第 N 帧就该长这样，要带上景别、动作、
   *                        出场主体，并强调与主体参考图一致（它会被导演台
   *                        当成画面锚点，人物长相跑偏会直接毁掉这一段）。
   */
  /**
   * 一段的场景与出场主体。
   * keyframePrompt（模板拼词）和 AI 排关键帧（喂给模型）共用这一份，
   * 免得两边对"这段里有谁、在哪儿"各说一套。
   */
  function beatContextOf(beat: Beat): { scene?: Entity; cast: Entity[] } {
    const scene = beat.sceneId ? registry.entityById.get(beat.sceneId) : undefined
    const cast = (beat.entities ?? [])
      .map((id) => registry.entityById.get(id))
      .filter((e): e is Entity => !!e && e.type !== 'scene')
    return { scene, cast }
  }

  function entityName(e: Entity): string {
    return (e.nameEn ?? '').trim() || e.name
  }

  /**
   * 关键帧 / 场景总图里"这个人长什么样"的一句话。
   *
   * 长相和穿着都要带上：这些图没有走设定图组，文字就是唯一依据；
   * 只写脸的话每张关键帧都会自己配一套衣服。
   */
  function entityDesc(e: Entity): string {
    const look = ((e.textDescEn ?? '') || (e.textDesc ?? '')).trim()
    const wear = ((e.costumeDescEn ?? '') || (e.costumeDesc ?? '')).trim()
    return [look, wear].filter(Boolean).join(', ')
  }

  function keyframePrompt(beatId: ID, placement: KeyframePlacement = 'head'): string {
    const beat = beats.ordered.find((b) => b.id === beatId)
    if (!beat) return 'Cinematic film still, 16:9 widescreen, detailed lighting, photorealistic.'
    const { scene, cast } = beatContextOf(beat)
    const sceneName = scene ? entityName(scene) : ''
    const sceneDesc = scene ? entityDesc(scene) : ''
    const vis = ((beat.visualDescEn ?? '') || (beat.visualDesc ?? '') || (beat.title ?? '')).trim()
    const dir = ((beat.directionEn ?? '') || (beat.direction ?? '')).trim()
    const subjects = cast.map(entityName).filter(Boolean).join(', ')
    // 外观描述必须带上：没勾参考图时，提示词里的长相就是模型唯一的依据。
    // 只写名字的话，同一个人每张关键帧都会长得不一样。
    const look = cast
      .map((e) => {
        const desc = entityDesc(e)
        return desc ? `${entityName(e)} (${desc})` : ''
      })
      .filter(Boolean)
      .join('; ')
    const phase =
      placement === 'tail'
        ? 'Final frame of the shot, the moment just before the cut'
        : placement === 'at'
          ? 'Key frame inside the shot'
          : 'Opening frame of the shot, first frame'
    return [
      'Cinematic film still, 16:9 widescreen',
      phase,
      dir ? `Shot: ${dir}` : '',
      sceneName ? `Setting: ${sceneName}${sceneDesc ? ` — ${sceneDesc}` : ''}` : '',
      vis ? `Action: ${vis}` : '',
      subjects ? `Characters on screen: ${subjects}` : '',
      look ? `Character design: ${look}` : '',
      'Keep faces, costumes and props consistent with the reference subject images, detailed lighting, photorealistic.'
    ]
      .filter(Boolean)
      .join('. ')
  }

  /**
   * 生成 / 编辑，返回 Blob（不落库）。
   *
   * `baseImage` 或 `refs` 只要有一个，这句话就从"从零画"变成"照这张改" ——
   * 图都是同一份 body.images，不用选通道，也不用第二条路由。
   *
   * 本机聚合服务交给后台队列跑（`stores/hub` → `server/hubwatch.py`）：
   * 一次只让一条占卡，产物由后端直接写进素材目录，浏览器只等状态。
   * 原来是浏览器直连 8790 的一条长请求 —— 切页面就断，卡上明明还在跑，
   * 界面却只能一直转「正在出图」，图也永远取不回来。
   * 远端供应商继续直连：队列在后端直连目标，不该替远端保管 Key。
   */
  async function generate(opts: {
    prompt: string
    size?: string
    baseImage?: Blob | string
    model?: string
    /** 参考图（勾上的主体图 / 场景总图） */
    refs?: ImageRef[]
    /** 挂进队列时带上的一句名字与"跑完该进哪儿"（不给就只取回 Blob） */
    task?: { label?: string; bind?: HubBind; episodeId?: string; episodeName?: string }
    signal?: AbortSignal
  }): Promise<Blob> {
    busy.value = true
    lastError.value = null
    lastGenerate.value = { queued: false, applied: false }
    try {
      const p = resolved()
      if (!p) throw new Error(lastError.value || '未配置模型供应商')
      const images = await imagesFor(opts.baseImage, opts.refs)
      const target = hubTargetFor(p.baseUrl, 'images')
      const pid = String(project.currentId ?? '')
      // 本机聚合服务只走后端队列（不看队列读没读通：浏览器直连本机服务这条路不该有）。
      // 没项目时落不了盘，才退回直连取 Blob。
      if (target && pid) {
        return await hub.submitForBlob(
          {
            kind: 'image',
            hubBase: target.hubBase,
            path: target.path,
            projectId: pid,
            episodeId: opts.task?.episodeId,
            episodeName: opts.task?.episodeName,
            label: opts.task?.label ?? '生图',
            bind: opts.task?.bind,
            body: {
              model: resolveImageModel(p, opts.model),
              prompt: opts.prompt,
              n: 1,
              size: opts.size ?? DEFAULT_SIZE,
              images,
              response_format: 'b64_json'
            }
          },
          opts.signal,
          (job) => {
            lastGenerate.value = { queued: true, applied: !!job.applied }
          }
        )
      }
      const res = await generateImage(p, {
        prompt: opts.prompt,
        size: opts.size,
        model: opts.model,
        images
      })
      return res.blob
    } catch (e) {
      lastError.value = e instanceof Error ? e.message : String(e)
      throw e
    } finally {
      busy.value = false
    }
  }

  /* ----------------------------- 批量出图 ----------------------------- */

  /**
   * 批量：一次提交所有提示词。
   *
   * 一次提交是这批图唯一划算的走法：单卡上装不下两套加载器，逐张调用等于每张
   * 都把文本编码器与 UNet 互相挤下去再装回来（采样 21s，装卸却要 70s）。
   * 服务不认 items（不是聚合服务，只是普通图片接口）时退回逐条 —— 慢，但出得来。
   */
  const batchRunning = ref(false)
  const batchLabel = ref('')
  const batchDone = ref(0)
  const batchTotal = ref(0)

  async function generateBatch(
    items: { key: string; prompt: string; seed?: number; refs?: ImageRef[]; size?: string }[],
    opts: {
      size?: string
      /**
       * 这批挂进队列时的名字，以及每一格跑完该落到哪儿（key → bind）。
       *
       * `noWait` 只在对每一格都给了 bind 时才有效：既然产物由队列落库，
       * 发起方就没有必要守在一条几分钟的请求上 —— 下单即返回，界面立刻还给你，
       * 图跑完自己出现在片段上。这正是"切页面不会把任务带走"的那一半。
       */
      task?: {
        label?: string
        byKey?: Record<string, HubBindItem>
        episodeId?: string
        episodeName?: string
        /**
         * 素材落库的目标项目。默认取 `project.currentId`（当前打开的集），
         * 但「项目层主体管理」打开的是母版（series），当前集可能完全是另一个 ——
         * 不给这一项，批量出的图会落错目录，队列几分钟后按 job.projectId 也就
         * 找不到主体。
         */
        projectId?: string
        noWait?: boolean
      }
      signal?: AbortSignal
    } = {}
  ): Promise<{ key: string; blob?: Blob; error?: string; applied?: boolean; queued?: boolean }[]> {
    if (!items.length) return []
    batchRunning.value = true
    batchDone.value = 0
    batchTotal.value = items.length
    batchLabel.value = ''
    lastError.value = null
    try {
      const p = resolved()
      if (!p) throw new Error(lastError.value || '未配置模型供应商')
      // 参考图先全部取成 base64：这一段是本地读文件，不该混进"第几张失败了"的口径里
      const batch: ImageBatchItem[] = []
      for (const it of items) {
        batch.push({
          key: it.key,
          prompt: it.prompt,
          seed: it.seed ?? Math.floor(Math.random() * 2 ** 31),
          images: await imagesFor(undefined, it.refs),
          size: it.size
        })
      }
      const target = hubTargetFor(p.baseUrl, 'images')
      const pid = String(opts.task?.projectId ?? project.currentId ?? '')
      if (target && pid) {
        // 一次提交 = 后端队列里的一条任务：装卸一次权重，采样 N 张
        batchLabel.value = `一次提交 ${items.length} 张 · 后端排队中`
        const meta = {
          kind: 'image-batch' as const,
          hubBase: target.hubBase,
          path: target.path,
          projectId: pid,
          episodeId: opts.task?.episodeId,
          episodeName: opts.task?.episodeName,
          label: opts.task?.label ?? `批量出图 ${items.length} 张`,
          bind: opts.task?.byKey ? { byKey: opts.task.byKey } : undefined,
          body: {
            model: resolveImageModel(p),
            size: opts.size ?? DEFAULT_SIZE,
            items: batch.map((b) => ({
              key: b.key,
              prompt: b.prompt,
              seed: b.seed,
              images: b.images,
              // 逐条尺寸：一批里混着不同版式也只提交一次，聚合服务内部
              // 仍然是「全部 TE → 全部 DiT」，不会为尺寸多装一次权重。
              size: b.size
            })),
            response_format: 'b64_json'
          }
        }
        if (opts.task?.byKey && opts.task.noWait) {
          await hub.submit(meta)
          batchDone.value = items.length
          return items.map((it) => ({ key: it.key, queued: true }))
        }
        const job = await hub.submitAndWait(meta, opts.signal)
        batchDone.value = items.length
        if (opts.task?.byKey) {
          /*
           * 有 bind 就把「登记成素材」交给队列：跑完那一刻发起它的弹窗
           * 可能已经关了，组件再写一遍等于同一格落两张。
           * 这里连字节都不取 —— 队列会按 url 读一次，浏览器少搬几十兆 base64。
           *
           * 「这一张算不算成功」看的是后端逐份入库进度，不是「服务返回了没有」：
           * 服务给了图、写回主体却失败时，如实报错让人去运行状态页重试，
           * 否则界面报全绿、那一格其实还空着，盘上多一张没人认领的图。
           */
          const landed = new Set(job.appliedFiles ?? [])
          const byKeyOut = new Map((job.outputs ?? []).map((o) => [o.key, o]))
          return items.map((it) => {
            const o = byKeyOut.get(it.key)
            if (!o) return { key: it.key, error: '服务没有返回这一张' }
            if (job.applied || landed.has(o.filename)) return { key: it.key, applied: true }
            return {
              key: it.key,
              applied: false,
              error: '已出图，但没写回素材库（到「运行状态」页点重新入库）'
            }
          })
        }
        batchLabel.value = `取回 ${items.length} 张`
        const byKey = new Map<string, Blob>()
        for (const o of job.outputs ?? []) byKey.set(o.key, await hub.blobOf(o))
        return items.map((it) => {
          const blob = byKey.get(it.key)
          return blob ? { key: it.key, blob } : { key: it.key, error: '服务没有返回这一张' }
        })
      }
      /*
       * 直连供应商（不是本机聚合服务）：它可能只认请求顶层那一个 size，
       * 所以按尺寸分桶，每桶仍是一次请求。聚合服务那条腿在下面永远只发
       * 一次 —— 它能逐条吃尺寸，TE 与 DiT 各只装一次。
       */
      const groups = new Map<string, ImageBatchItem[]>()
      for (const b of batch) {
        const size = b.size ?? opts.size ?? DEFAULT_SIZE
        const list = groups.get(size) ?? []
        list.push(b)
        groups.set(size, list)
      }
      try {
        const byKey = new Map<string, Blob>()
        let done = 0
        for (const [size, group] of groups) {
          batchLabel.value = `一次提交 ${group.length} 张 · 先统一编码，再逐张采样`
          const got = await generateImageBatch(p, { items: group, size })
          for (const x of got) byKey.set(x.key, x.blob)
          done += group.length
          batchDone.value = done
        }
        return items.map((it) => {
          const blob = byKey.get(it.key)
          return blob ? { key: it.key, blob } : { key: it.key, error: '服务没有返回这一张' }
        })
      } catch (e) {
        if (!(e instanceof BatchUnsupported)) throw e
        const out: { key: string; blob?: Blob; error?: string }[] = []
        for (const [i, it] of batch.entries()) {
          batchLabel.value = `逐张生成 ${i + 1}/${batch.length}`
          try {
            const res = await generateImage(p, {
              prompt: it.prompt,
              size: it.size ?? opts.size,
              images: it.images
            })
            out.push({ key: it.key, blob: res.blob })
          } catch (one) {
            out.push({ key: it.key, error: one instanceof Error ? one.message : String(one) })
          }
          batchDone.value = i + 1
        }
        return out
      }
    } catch (e) {
      lastError.value = e instanceof Error ? e.message : String(e)
      throw e
    } finally {
      batchRunning.value = false
      batchLabel.value = ''
    }
  }

  /* ----------------------------- 参考图 ----------------------------- */

  /**
   * 这一段能用哪些图当参考：**场景总图排第一**，然后是出场主体，最后是场景空镜。
   *
   * 总图必须排最前：提示词里 "<image1> 就是这场戏" 是整段编辑的锚点，
   * 顺序变了这句话就指到别人的脸上去了。
   */
  function refCandidatesFor(beatId: ID): RefCandidate[] {
    const beat = beats.ordered.find((b) => b.id === beatId)
    if (!beat) return []
    const out: RefCandidate[] = []
    const seen = new Set<ID>()
    const plate = plateRefFor(beatId)
    if (plate) {
      seen.add(plate.key)
      out.push(plate)
    }
    for (const id of beat.entities ?? []) {
      const ent = registry.entityById.get(id)
      if (!ent || ent.type === 'scene') continue
      const asset = registry.subjectImageFor(id)
      if (!asset || seen.has(asset.id)) continue
      seen.add(asset.id)
      out.push({
        key: asset.id,
        label: ent.name,
        kind: 'subject',
        ref: { projectId: asset.projectId, fileName: asset.fileName },
        url: registry.assetUrl(asset)
      })
    }
    const scene = registry.sceneImageFor(beatId)
    if (scene && !seen.has(scene.id)) {
      out.push({
        key: scene.id,
        label: '场景图',
        kind: 'scene',
        ref: { projectId: scene.projectId, fileName: scene.fileName },
        url: registry.assetUrl(scene)
      })
    }
    return out
  }

  /** 这一段的场景总图（没有就 null） */
  function plateRefFor(beatId: ID): RefCandidate | null {
    const beat = beats.ordered.find((b) => b.id === beatId)
    const sceneId = beat?.sceneId
    if (!sceneId) return null
    const asset = registry.plateFor(sceneId)
    if (!asset) return null
    return {
      key: asset.id,
      label: '场景总图',
      kind: 'plate',
      ref: { projectId: asset.projectId, fileName: asset.fileName },
      url: registry.assetUrl(asset)
    }
  }

  /**
   * 素材 id → 「能当参考图的一条」。
   *
   * 重开编辑时要按上一次勾的那几张还原，而它们常常不在**这一次**的候选里
   * （上次是从图库补挑的、或者是另一组的组头），只有 id 也得能变回带缩略图的一张。
   * 找不到（素材已删）就返回 null —— 少一张参考图好过整个弹窗打不开。
   */
  function refCandidateOf(assetId: ID): RefCandidate | null {
    const asset = registry.assets.find((a) => a.id === assetId)
    if (!asset) return null
    if (asset.media === 'audio' || asset.media === 'video') return null
    const ent = asset.refId ? registry.entityById.get(asset.refId) : undefined
    const kind: RefCandidate['kind'] =
      asset.kind === 'plate' ? 'plate' : asset.kind === 'scene' ? 'scene' : 'subject'
    const label =
      kind === 'plate'
        ? '场景总图'
        : kind === 'scene'
          ? asset.label || '场景图'
          : ent
            ? ent.name
            : asset.label || asset.fileName
    return {
      key: asset.id,
      label,
      kind,
      ref: { projectId: asset.projectId, fileName: asset.fileName },
      url: registry.assetUrl(asset)
    }
  }

  /**
   * 按场景总图编辑这一镜的提示词（没有总图时返回空串，调用方退回文生图）。
   *
   * action 给 AI 排布的行用：模型对画面的描述比字段更具体，把它接在
   * "动作"那一句里，比整段丢掉强。
   */
  function plateEditPromptFor(beatId: ID, action?: string): string {
    const beat = beats.ordered.find((b) => b.id === beatId)
    if (!beat || !beat.sceneId) return ''
    if (!registry.plateFor(beat.sceneId)) return ''
    const plan = planForBeat(beatId, beats.ordered, registry.entityById)
    if (!plan) return ''
    const scene = registry.entityById.get(beat.sceneId)
    const { cast } = beatContextOf(beat)
    const fallback = (beat.visualDescEn ?? '') || (beat.visualDesc ?? '') || (beat.title ?? '')
    const vis = (action ?? fallback).trim()
    return plateEditPromptOf({
      sceneName: scene ? entityName(scene) : 'the location',
      sceneDesc: scene ? entityDesc(scene) : '',
      subjectName: plan.subject ? entityName(plan.subject) : '',
      otherName: plan.other ? entityName(plan.other) : '',
      scale: plan.scale,
      tilt: plan.tilt,
      side: plan.side,
      turn: plan.turn,
      action: vis,
      dialogue: (beat.dialogue ?? '').trim(),
      cast: cast.filter((e) => e.type === 'character').map(entityName)
    })
  }

  /** 这一镜的中文机位说明（界面上显示："中近景 · 右侧机位 · 正面"） */
  function shotLabelFor(beatId: ID): string {
    const plan = planForBeat(beatId, beats.ordered, registry.entityById)
    return plan ? planLabel(plan) : ''
  }

  /**
   * 默认勾哪些：出场主体的图全勾上，场景图**不**默认勾。
   *
   * 理由：主体图决定"这个人长什么样"，是编辑的目的；场景图是氛围参考，
   * 默认塞进去会让模型把构图也一起搬过来，反而限制住运镜。
   */
  function defaultRefsFor(beatId: ID): ImageRef[] {
    return refCandidatesFor(beatId)
      .filter((c) => c.kind === 'subject')
      .map((c) => c.ref)
  }

  /* --------------------------- 场景占位图 --------------------------- */

  /** 一个场景下的片段（按片序），以及它们出场的主体 */
  function sceneCastOf(sceneId: ID): Entity[] {
    const group = groupByScene(beats.ordered, registry.entityById).find((g) => g.sceneId === sceneId)
    return group ? castOfScene(group.beats, registry.entityById) : []
  }

  /** 站位表：先出场的角色站左边，后面的往右排 —— 与 plate.ts 的提示词用同一份 */
  function plateSlotsOf(sceneId: ID): PlateSlot[] {
    const cast = sceneCastOf(sceneId).filter((e) => e.type === 'character')
    const xs = layoutSlots(cast.length)
    return cast.map((e, i) => ({
      name: entityName(e),
      desc: entityDesc(e) || undefined,
      x: xs[i] ?? 0.5
    }))
  }

  /** 场景占位图的默认提示词：地点 + 全员站位，人物要全身站开（后面才裁得动） */
  function platePrompt(sceneId: ID): string {
    const scene = registry.entityById.get(sceneId)
    const props = sceneCastOf(sceneId)
      .filter((e) => e.type === 'prop')
      .map((e) => entityName(e))
    return platePromptOf({
      sceneName: scene ? entityName(scene) : 'the location',
      sceneDesc: scene ? entityDesc(scene) : '',
      slots: plateSlotsOf(sceneId),
      props,
      width: PLATE_WIDTH,
      height: PLATE_HEIGHT
    })
  }

  /**
   * 出占位图时能挂哪些参考图：**地点自己**排第一（先给环境），再是全员。
   *
   * 都标成 subject 而不是 scene：ImageGenModal 会默认勾上 subject 那一路，
   * 而占位图恰恰需要"照着这个地点画"；标成 scene 会被默认排除，出出来的
   * 便利店跟用户已经定好的门面完全不是一间。
   */
  function plateRefCandidates(sceneId: ID): RefCandidate[] {
    const out: RefCandidate[] = []
    const seen = new Set<ID>()
    const push = (ent: Entity, label: string) => {
      const asset = registry.subjectImageFor(ent.id)
      if (!asset || seen.has(asset.id)) return
      seen.add(asset.id)
      out.push({
        key: asset.id,
        label,
        kind: 'subject',
        ref: { projectId: asset.projectId, fileName: asset.fileName },
        url: registry.assetUrl(asset)
      })
    }
    const scene = registry.entityById.get(sceneId)
    if (scene) push(scene, `场景·${scene.name}`)
    for (const e of sceneCastOf(sceneId)) push(e, e.name)
    return out
  }

  /** 存为该场景的占位图（一个场景只留最新一张：旧的留着只会让人点错） */
  /**
   * 场景总图出完该落到哪儿（挂进队列时用的那份说明）。
   *
   * 和 `keyframeBind` 同样的理由：立刻落库和队列落库得用同一个 label、
   * 同一个 kind，否则两条路出来的图在素材库里长得不一样。
   */
  function plateBind(sceneId: ID): HubGeneratedImageBind {
    const scene = registry.entityById.get(sceneId)
    return {
      to: 'generatedImage',
      kind: 'plate',
      refId: sceneId,
      label: `${scene?.name || '场景'} · 占位图`
    }
  }

  async function attachPlateImage(sceneId: ID, blob: Blob): Promise<Asset> {
    const pid = project.currentId
    if (!pid) throw new Error('当前没有项目')
    const prev = registry.plateFor(sceneId)
    const asset = await registry.addGeneratedImage(pid, blob, plateBind(sceneId))
    // 新图已经存好了，旧图删不掉不该让这次"换底图"失败：plateFor 取的是最新一张，
    // 旧图留着最多占点磁盘，界面上不会用错
    if (prev && prev.id !== asset.id) {
      try {
        await registry.removeAsset(prev.id)
      } catch {
        /* 忽略 */
      }
    }
    return asset
  }

  /* --------------------------- AI 排关键帧 --------------------------- */

  /**
   * 让文本模型给这些片段排关键帧：哪几帧、每帧画什么。
   *
   * 只出**建议**：不落库、不出图。用户看完、改完、点「开始出图」才真的跑 ——
   * 一张图要几十秒，绝不能因为"AI 觉得该有"就自己开跑。
   */
  const planBusy = ref(false)
  const planNote = ref('')

  async function planKeyframes(beatIds: ID[], note = ''): Promise<KeyframePlanRow[]> {
    if (!provider.ready) throw new Error('请先在模型设置里配置供应商：AI 排关键帧要用文本模型')
    const list = beatIds
      .map((id) => beats.ordered.find((b) => b.id === id))
      .filter((b): b is Beat => !!b)
    if (!list.length) return []

    // 模型看不见片子，只能靠这些文字判断"哪一帧发生了变化"
    const briefs: KeyframePlanBeat[] = list.map((b, i) => {
      const frames = beatFrames(b, project.settings)
      const { scene, cast } = beatContextOf(b)
      const sceneText = scene
        ? entityDesc(scene)
          ? `${entityName(scene)} — ${entityDesc(scene)}`
          : entityName(scene)
        : ''
      return {
        index: i + 1,
        title: b.title || '',
        kind: BEAT_KIND_LABEL[b.kind] ?? String(b.kind),
        frames,
        fps: project.settings.fps,
        direction: ((b.directionEn ?? '') || (b.direction ?? '')).trim(),
        visualDesc: ((b.visualDescEn ?? '') || (b.visualDesc ?? '')).trim(),
        dialogue: (b.dialogue ?? '').trim(),
        scene: sceneText,
        cast: cast.map((e) => (entityDesc(e) ? `${entityName(e)}（${entityDesc(e)}）` : entityName(e))),
        existingFrames: keyframesOf(registry.assets, b.id).map((a) => frameOf(a, frames))
      }
    })

    planBusy.value = true
    planNote.value = ''
    lastError.value = null
    try {
      const raw = await provider.callJson<unknown>(
        buildKeyframePlanMessages({ beats: briefs, maxPerBeat: MAX_SHOTS_PER_BEAT, note }),
        { label: 'AI 排关键帧' }
      )
      const rows = parseKeyframePlan(
        raw,
        list.map((b, i) => ({ id: b.id, frames: briefs[i].frames }))
      )
      const total = rows.reduce((n, r) => n + r.shots.length, 0)
      planNote.value = total
        ? `AI 排了 ${total} 张，覆盖 ${rows.length}/${list.length} 段`
        : 'AI 没有给出可用建议：可以自己填帧位与提示词'
      return rows
    } catch (e) {
      lastError.value = e instanceof Error ? e.message : String(e)
      throw e
    } finally {
      planBusy.value = false
    }
  }

  /** 存为主体参考图：占 PictureN 并回写 entity.pictureN（替换旧图） */  async function attachSubjectImage(entityId: ID, blob: Blob): Promise<void> {
    const pid = project.currentId
    if (!pid) throw new Error('当前没有项目')
    const entity = registry.entityById.get(entityId)
    if (!entity) return
    const prev = registry.subjectImageFor(entityId)
    const asset = await registry.addGeneratedImage(pid, blob, {
      label: entity.name,
      kind: 'subject',
      refId: entityId
    })
    await registry.updateEntity(entityId, { pictureN: asset.pictureN })
    if (prev && prev.id !== asset.id) await registry.removeAsset(prev.id)
  }

  /** 存为片段场景图：pictureN=0，不进 reference 槽（替换同一片段旧图） */
  async function attachSceneImage(beatId: ID, blob: Blob): Promise<void> {
    const pid = project.currentId
    if (!pid) throw new Error('当前没有项目')
    const beat = beats.ordered.find((b) => b.id === beatId)
    const prev = registry.sceneImageFor(beatId)
    await registry.addGeneratedImage(pid, blob, {
      label: beat?.title || '场景图',
      kind: 'scene',
      refId: beatId
    })
    if (prev) await registry.removeAsset(prev.id)
  }

  /**
   * 存为本段的关键帧。
   *
   * 与场景图的区别：它属于**这一段**，会被导演台当成画面锚点（首帧 / 中间 / 尾帧），
   * 不占 <Picture N>、不写进提示词；换一段不受影响。
   */
  /* --------------------------- 素材提示词 --------------------------- */

  /** 素材 id → 素材 / 实体：引用段现拼，不改库里的正文 */
  const promptLookup = {
    assetOf: (id: ID) => registry.assets.find((a) => a.id === id),
    entityOf: (id: ID) => registry.entityById.get(id)
  }

  /**
   * 一条素材**最终会发出去**的那句：正文 + 参考图引用段。
   *
   * 参考方式的素材这里会带上 `<Picture N> 名字 — 外观`：导演包的正文要求
   * 出现 <Picture N>，不写的话那张图进了参考槽却没被点名（打包会警告，
   * 成片里等于白给）。
   */
  function materialPrompt(asset: Asset): string {
    return composeMaterialPrompt(asset, promptLookup)
  }

  /** 这条素材引用了哪几张图（含"没有 Picture 编号"的，UI 要提醒） */
  function materialRefs(asset: Asset): PromptRef[] {
    return promptRefsOf(asset, promptLookup)
  }

  /** 引用了但没有编号的那些：不会进参考槽，只会以名字 + 外观出现在提示词里 */
  function materialUnnumberedRefs(asset: Asset): PromptRef[] {
    return unnumberedRefs(materialRefs(asset))
  }

  /** 正文（不含引用段）—— 编辑器里只该看到这段，引用段是另外生成的 */
  function materialPromptBody(asset: Asset): string {
    return stripReferenceSection(asset.prompt ?? '').trim()
  }

  /**
   * 让模型把用户那句要求写成一条英文出图提示词。
   *
   * 只返回文本，不落库：写不写、改不改，由用户在编辑器里按「采用」决定。
   * 直接覆盖用户手写的提示词是最容易招骂的一种"贴心"。
   */
  async function suggestAssetPrompt(opts: {
    beatId: ID
    /** 用户那句口语要求（必填，否则模型只会把画面描述复述一遍） */
    brief: string
    /** 勾上的参考图（素材 id） */
    refAssetIds?: ID[]
    /** 参考方式：正文里要写 <Picture N> */
    asReference?: boolean
    note?: string
  }): Promise<string> {
    if (!provider.ready) throw new Error('请先在模型设置里配置供应商：AI 写提示词要用文本模型')
    const brief = (opts.brief ?? '').trim()
    if (!brief) throw new Error('先写一句要求，比如"雨夜巷口，他回头看一眼"')
    const beat = beats.ordered.find((b) => b.id === opts.beatId)
    if (!beat) throw new Error('这一段已经不存在了')

    const { scene, cast } = beatContextOf(beat)
    const refs = promptRefsOf({ refAssetIds: opts.refAssetIds ?? [] }, promptLookup)
    const raw = await provider.callText(
      buildAssetPromptMessages({
        brief,
        beat: {
          title: beat.title || '',
          kind: BEAT_KIND_LABEL[beat.kind] ?? String(beat.kind),
          frames: beatFrames(beat, project.settings),
          fps: project.settings.fps,
          direction: ((beat.directionEn ?? '') || (beat.direction ?? '')).trim(),
          visualDesc: ((beat.visualDescEn ?? '') || (beat.visualDesc ?? '')).trim(),
          dialogue: (beat.dialogue ?? '').trim(),
          scene: scene
            ? entityDesc(scene)
              ? `${entityName(scene)} — ${entityDesc(scene)}`
              : entityName(scene)
            : ''
        },
        cast: cast.map((e) => (entityDesc(e) ? `${entityName(e)}（${entityDesc(e)}）` : entityName(e))),
        refs: refs.map((r) => ({ pictureN: r.pictureN, name: r.name, desc: r.desc })),
        asReference: !!opts.asReference,
        note: opts.note
      }),
      { temperature: 0.7, label: 'AI 写提示词' }
    )
    return cleanPromptText(raw)
  }

  /** 模型偶尔会套一层 ``` 或 "Prompt:" 前缀，去掉再给用户看 */
  function cleanPromptText(raw: string): string {
    let t = (raw ?? '').trim()
    t = t.replace(/^```[a-zA-Z]*\s*/m, '').replace(/```\s*$/m, '')
    t = t.replace(/^(prompt|提示词)\s*[:：]\s*/i, '')
    t = t.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    // 单段：模型偶尔分行，分行在出图时不会出错，但会让人以为有好几个版本
    return t.replace(/\s*\n+\s*/g, ' ').trim()
  }

  /**
   * 这一格出完图该落到哪儿。
   *
   * 「立刻落库」（attachBeatKeyframe）和「挂进后端队列，跑完由队列落库」
   * 共用这一份算法：那些 label、按 'at' 算的指纹、退回模板的 genPrompt，
   * 两处各写一遍迟早对不上 —— 对不上的表现是同一句配置，走队列出来的那张
   * 卡片上显示「提示词已改动」，走直连的不显示。
   */
  function keyframeBind(
    beatId: ID,
    placement: KeyframePlacement = 'head',
    frameIdx?: number,
    /** 真正发给模型的那句提示词（用户可能改过）；不传就按模板算 */
    prompt?: string,
    /** 少量附加溯源：从场景占位图裁出来的图要记下它来自哪张、哪个框 */
    extra?: {
      plateId?: ID
      plateRect?: PlateRect
      /** 作用方式：参考图生成后还是参考图，不能悄悄变成关键帧 */
      actAs?: AssetActAs
      /** 这条素材自己的提示词（正文）与那句口语要求 */
      prompt?: string
      promptBrief?: string
      /** 出图时选用的参考图：留着下次重出用同一批 */
      refAssetIds?: ID[]
      /** 入库后要腾掉的那一格（待合成占位） */
      replaceAssetId?: ID
      /** 覆盖按落点算的那句 label */
      label?: string
    }
  ): HubKeyframeBind {
    const beat = beats.ordered.find((b) => b.id === beatId)
    const isRef = extra?.actAs === 'reference'
    const label = isRef ? '参考图' : PLACEMENT_LABEL[placement]
    return {
      to: 'keyframe',
      beatId,
      placement,
      frameIdx,
      /*
       * 存一份"当时的上下文"。
       *
       * 统一按 'at' 算指纹而不是按实际 placement：段首 / 段尾 / 中间只差一句
       * "这是第几帧"的措辞，同一张图换个落点不该被判成"提示词变了"。
       */
      genContext: keyframePrompt(beatId, 'at'),
      label: extra?.label ?? (beat?.title ? `${beat.title} · ${label}` : label),
      actAs: extra?.actAs,
      genPrompt: (prompt ?? '').trim() || keyframePrompt(beatId, placement),
      genDialogue: (beat?.dialogue ?? '').trim(),
      plateId: extra?.plateId,
      plateRect: extra?.plateRect,
      prompt: extra?.prompt,
      promptBrief: extra?.promptBrief,
      refAssetIds: extra?.refAssetIds,
      replaceAssetId: extra?.replaceAssetId
    }
  }

  async function attachBeatKeyframe(
    beatId: ID,
    blob: Blob,
    placement: KeyframePlacement = 'head',
    frameIdx?: number,
    prompt?: string,
    extra?: Parameters<typeof keyframeBind>[4]
  ): Promise<Asset> {
    const pid = project.currentId
    if (!pid) throw new Error('当前没有项目')
    const bind = keyframeBind(beatId, placement, frameIdx, prompt, extra)
    return registry.addGeneratedKeyframe(pid, beatId, blob, bind)
  }

  return {
    busy,
    lastError,
    lastGenerate,
    subjectPrompt,
    sheetPrompt,
    scenePrompt,
    keyframePrompt,
    generate,
    generateBatch,
    batchRunning,
    batchLabel,
    batchDone,
    batchTotal,
    /* 参考图（按主体图片编辑） */
    refCandidatesFor,
    refCandidateOf,
    defaultRefsFor,
    /* 场景总图 → 按图编辑各镜 */
    plateEditPromptFor,
    plateRefFor,
    shotLabelFor,
    /* 场景占位图（一个场景一张，供各片段裁起始帧） */
    platePrompt,
    plateRefCandidates,
    attachPlateImage,
    plateBind,
    sceneCastOf,
    /* AI 排关键帧（只出建议，出图仍由用户点按钮触发） */
    planKeyframes,
    planBusy,
    planNote,
    /* 素材提示词：正文 + 参考图引用段（参考方式带 <Picture N>） */
    materialPrompt,
    materialRefs,
    materialUnnumberedRefs,
    materialPromptBody,
    suggestAssetPrompt,
    attachSubjectImage,
    attachSceneImage,
    attachBeatKeyframe,
    keyframeBind
  }
})
