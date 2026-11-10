/**
 * 场景 → 白模粗模的 AI 搭景 / 动作编排。
 *
 * 环境体块和道具形状不再由固定词表 + 默认盒子决定，人物的动作、机位与开场站位
 * 也不再只靠镜头描述里的正则和平均摊位：把场景设定、这一场的分镜描述和道具说明
 * 交给接入的模型，让它给出体块方案、每一拍的动作 / 机位、每个角色的起始站位。
 * 这里只负责提示词、结构校验和夹取 —— 模型不可用时调用方退回默认模板与正则，
 * 预演页不能空着。
 *
 * 坐标口径和播放一致：米，原点在场景地面中心，+Z 朝机位，-Z 朝背景。
 */
import type { Beat, Entity, EntityPrevisLook } from '@/domain/types'
import { defaultRoomOf, PREVIS_PROP_SIZE, type EnvKind, type PrevisRoom } from '@/domain/previsLook'
import type { ChatMessage } from '@/core/llm/types'
import { CAMERA_TEMPLATES } from './core/cameraTemplates'
import { MOTION_TEMPLATES } from './core/motionTemplates'
import type { DirectorActionId, DirectorCameraMove, Vec3 } from './core/types'

export type LayoutPrimitiveKind = 'box' | 'sphere' | 'cylinder' | 'wall'

export interface LayoutPalette {
  floor: string
  wall: string
  accent: string
  block: string
}

/** 一个环境体块：position 是体块中心（米），size 是包围盒（米） */
export interface LayoutPart {
  id: string
  kind: LayoutPrimitiveKind
  name: string
  position: Vec3
  size: { w: number; h: number; d: number }
  rotationY: number
  color: string
}

export interface LayoutPropPlacement {
  sceneId: string
  x: number
  z: number
  rotationY: number
}

/** 道具粗模：形状 + 尺寸 + 在哪些场景、摆在哪儿 */
export interface LayoutProp {
  entityId: string
  kind: LayoutPrimitiveKind
  size: { w: number; h: number; d: number }
  color: string
  placements: LayoutPropPlacement[]
}

export interface SceneLayout {
  envKind: EnvKind
  room: PrevisRoom
  palette: LayoutPalette
  summary: string
  parts: LayoutPart[]
}

/** 模型给某一拍编排的动作：谁做、往哪走、转多少、演多久 */
export interface LayoutAction {
  beatId: string
  action: DirectorActionId
  /** 做动作的角色实体；null = 交给适配器按说话人 / 聚焦主体推断 */
  actorEntityId: string | null
  /** 相对当前站位的位移（米），只有走位类动作有意义 */
  moveX: number
  moveZ: number
  /** 转身角（度，正 = 向右）；0 = 不改朝向 */
  turnDeg: number
  durationSec: number
}

/** 模型给某一拍的机位：怎么动 + 取景参数 */
export interface LayoutCamera {
  move: DirectorCameraMove
  /** 机位距离系数，1 = 按景别算出的默认距离；压近 = <1，拉远 = >1 */
  distanceFactor: number
  /** 机位高度覆盖（米）；null = 按景别 / 俯仰的默认值 */
  heightM: number | null
  /** 注视高度覆盖（米）；null = 按景别默认 */
  targetHeightM: number | null
  /** 机位绕聚焦主体的方位角（度，正 = 往画面右侧绕）；0 = 正面 */
  angleDeg: number
}

export interface LayoutShot {
  beatId: string
  camera: LayoutCamera
}

/** 角色第一次出现在画面里时的站位（米 + 朝向） */
export interface LayoutStagingActor {
  actorEntityId: string
  x: number
  z: number
  facingDeg: number
}

export interface LayoutStaging {
  sceneKey: string
  actors: LayoutStagingActor[]
}

export interface PrevisLayout {
  scenes: Record<string, SceneLayout>
  props: LayoutProp[]
  /** 模型编排的动作；缺省 / 旧记录 = 用镜头描述里的正则兜底 */
  actions?: LayoutAction[]
  /** 模型编排的机位；缺省 = 按镜头描述正则兜底 */
  shots?: LayoutShot[]
  /** 模型给的开场站位；缺省 = 按出场顺序平均摊在舞台上 */
  staging?: LayoutStaging[]
  source: 'llm'
  model: string
  generatedAt: number
}

/* ------------------------------------------------------------------ *
 * 送进模型的上下文
 * ------------------------------------------------------------------ */

export interface SceneModelBeat {
  id: string
  title: string
  kind: string
  direction: string
  visualDesc: string
  cast: string[]
  /** 这一拍出场的角色（id + 名字）：模型只能从这里挑执行动作的人 */
  actors: Array<{ id: string; name: string }>
}

export interface SceneModelScene {
  key: string
  name: string
  textDesc: string
  /** 主体上明确绑定的环境类型（auto = null，交给模型判断） */
  envKind: EnvKind | null
  /** 主体上明确绑定的空间尺寸；缺的维度由模型补 */
  room: Partial<PrevisRoom> | null
  beats: SceneModelBeat[]
}

export interface SceneModelProp {
  id: string
  name: string
  textDesc: string
  size: Partial<{ w: number; h: number; d: number }> | null
  sceneKeys: string[]
}

export interface SceneModelInput {
  projectName: string
  scenes: SceneModelScene[]
  props: SceneModelProp[]
  characters: string[]
}

export type LayoutJsonCall = (
  messages: ChatMessage[],
  options: { temperature?: number; max_tokens?: number; label?: string }
) => Promise<unknown>

/* ------------------------------------------------------------------ *
 * 场景 / 道具的上下文整理
 * ------------------------------------------------------------------ */

function trimmed(value: string | null | undefined, max: number): string {
  return (value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function partialRoomOf(room: { width?: number; depth?: number; wallH?: number } | null | undefined): Partial<PrevisRoom> | null {
  if (!room) return null
  const out: Partial<PrevisRoom> = {}
  for (const key of ['width', 'depth', 'wallH'] as const) {
    const value = room[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) out[key] = value
  }
  return Object.keys(out).length ? out : null
}

function partialSizeOf(
  size: { w?: number; h?: number; d?: number } | null | undefined
): Partial<{ w: number; h: number; d: number }> | null {
  if (!size) return null
  const out: Partial<{ w: number; h: number; d: number }> = {}
  for (const key of ['w', 'h', 'd'] as const) {
    const value = size[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) out[key] = value
  }
  return Object.keys(out).length ? out : null
}

export function sceneModelInputOf(input: {
  projectName: string
  beats: Beat[]
  entities: Entity[]
}): SceneModelInput {
  const byId = new Map(input.entities.map((entity) => [entity.id, entity]))
  const order: string[] = []
  const groups = new Map<string, SceneModelScene>()

  for (const beat of input.beats) {
    const key = beat.sceneId ?? ''
    if (!groups.has(key)) {
      order.push(key)
      const scene = beat.sceneId ? byId.get(beat.sceneId) : null
      const isScene = scene?.type === 'scene'
      const look = isScene ? scene.previs : null
      const boundKind = look?.envKind && look.envKind !== 'auto' ? look.envKind : null
      groups.set(key, {
        key,
        name: isScene ? scene.name || '未指定场景' : '未指定场景',
        textDesc: trimmed(isScene ? scene.textDesc : '', 300),
        envKind: boundKind,
        room: partialRoomOf(look?.room),
        beats: []
      })
    }
    const group = groups.get(key)!
    const cast: string[] = []
    const actors: Array<{ id: string; name: string }> = []
    for (const id of beat.entities ?? []) {
      const entity = byId.get(id)
      const name = entity?.name?.trim()
      if (!entity || !name) continue
      cast.push(name)
      if (entity.type === 'character' && !entity.voiceOnly) actors.push({ id: entity.id, name })
    }
    group.beats.push({
      id: beat.id,
      title: trimmed(beat.title, 40),
      kind: beat.kind,
      direction: trimmed(beat.direction, 160),
      visualDesc: trimmed(beat.visualDesc, 200),
      cast,
      actors
    })
  }

  const boundProps = new Set<string>()
  for (const beat of input.beats) for (const id of beat.entities ?? []) boundProps.add(id)

  const props: SceneModelProp[] = input.entities
    .filter((entity) => entity.type === 'prop' && boundProps.has(entity.id))
    .map((entity) => ({
      id: entity.id,
      name: entity.name || '未命名道具',
      textDesc: trimmed(entity.textDesc, 200),
      size: partialSizeOf(entity.previs?.size),
      sceneKeys: order.filter((key) =>
        input.beats.some(
          (beat) => (beat.sceneId ?? '') === key && (beat.entities ?? []).includes(entity.id)
        )
      )
    }))

  const characters = input.entities
    .filter((entity) => entity.type === 'character' && !entity.voiceOnly)
    .map((entity) => entity.name)
    .filter((name): name is string => !!name && !!name.trim())

  return {
    projectName: input.projectName,
    scenes: order.map((key) => groups.get(key)!),
    props,
    characters
  }
}

/* ------------------------------------------------------------------ *
 * 提示词
 * ------------------------------------------------------------------ */

const STAGE_RULE = `【坐标与尺度】单位米。场景原点在地面中心；+Z 朝机位（观众），-Z 朝背景，+X 画面右。
- 人物默认活动带是 |x| ≤ 3、|z| ≤ 1.8（起始站位在 z=0 一排）。
- 除非分镜明确人物要走向某个东西，不要把高于 0.6m 的体块压在活动带中间；
  必须放在带里时放到边缘，并留出至少 0.8m 的通道。
- 体块 position 是包围盒中心；底面贴地时 y = 高度 / 2。`

const OUTPUT_RULE = `【输出】只输出一个 JSON 对象，不要 Markdown、不要解释。
{
  "scenes": [
    {
      "id": "场景 id（必须原样返回）",
      "envKind": "indoor | outdoor | neutral",
      "room": { "width": 12, "depth": 9, "wallH": 2.8 },
      "palette": { "floor": "#34383e", "wall": "#4b525a", "accent": "#424950", "block": "#586570" },
      "summary": "一句话说这段空间的关键体块",
      "parts": [
        {
          "kind": "wall | box | cylinder | sphere",
          "name": "地面 / 后墙 / 货架 / 木箱 …",
          "position": { "x": 0, "y": -0.04, "z": 0 },
          "size": { "w": 12, "h": 0.08, "d": 9 },
          "rotationY": 0,
          "color": "#34383e"
        }
      ]
    }
  ],
  "props": [
    {
      "entityId": "道具实体 id（必须原样返回）",
      "kind": "box | cylinder | sphere | wall",
      "size": { "w": 0.8, "h": 0.8, "d": 0.8 },
      "color": "#8a9099",
      "placements": [
        { "sceneId": "场景 id", "x": 2.1, "z": 0.6, "rotationY": 0 }
      ]
    }
  ],
  "actions": [
    {
      "beatId": "分镜 id（必须原样返回；没有动作的分镜不要写）",
      "action": "walk",
      "actorEntityId": "执行动作的角色实体 id（必须是这一拍出场的角色）",
      "move": { "x": 0.6, "z": -1.2 },
      "turnDeg": 0,
      "durationSec": 1.4
    }
  ],
  "staging": [
    {
      "sceneId": "场景 id",
      "actors": [
        { "actorEntityId": "角色实体 id", "x": -1.2, "z": 0.2, "facingDeg": 0 }
      ]
    }
  ],
  "shots": [
    {
      "beatId": "分镜 id（每个分镜一条）",
      "camera": {
        "move": "static",
        "distanceFactor": 1,
        "heightM": 1.6,
        "targetHeightM": 1.2,
        "angleDeg": 0
      }
    }
  ]
}`

export function buildSceneLayoutMessages(input: SceneModelInput): ChatMessage[] {
  const sceneLines = input.scenes.map((scene, index) => {
    const bound: string[] = []
    if (scene.envKind) bound.push(`类型=${scene.envKind}`)
    if (scene.room) {
      const dims = (['width', 'depth', 'wallH'] as const)
        .filter((key) => scene.room?.[key] != null)
        .map((key) => `${key === 'width' ? '宽' : key === 'depth' ? '深' : '高'}${scene.room![key]}m`)
      if (dims.length) bound.push(`尺寸=${dims.join(' ')}`)
    }
    const beats = scene.beats
      .slice(0, 12)
      .map((beat, beatIndex) => {
        // 角色名后面直接挂 id，模型挑 actorEntityId 时不用猜
        const actorIdByName = new Map(beat.actors.map((actor) => [actor.name, actor.id]))
        const cast = beat.cast
          .map((name) => (actorIdByName.has(name) ? `${name}(id=${actorIdByName.get(name)})` : name))
          .join('、')
        const bits = [
          `${beatIndex + 1}. [${beat.id}] ${beat.title || '未命名'}`,
          beat.kind,
          beat.direction ? `镜头：${beat.direction}` : '',
          beat.visualDesc ? `画面：${beat.visualDesc}` : '',
          cast ? `出场：${cast}` : ''
        ].filter(Boolean)
        return `  - ${bits.join(' · ')}`
      })
      .join('\n')
    return `【场景 ${index + 1}】id=${scene.key || '（空）'} · ${scene.name}${
      bound.length ? ` · 手动绑定：${bound.join('；')}（必须遵守）` : ''
    }
${scene.textDesc ? `设定：${scene.textDesc}\n` : ''}分镜：
${beats || '  -（这一场还没有分镜描述）'}`
  })

  const propLines = input.props.length
    ? input.props
        .map((prop, index) => {
          const parts = [
            `${index + 1}. id=${prop.id} · ${prop.name}`,
            prop.textDesc ? `设定：${prop.textDesc}` : '',
            prop.size
              ? `手动绑定尺寸：${prop.size.w ?? '?'}×${prop.size.h ?? '?'}×${prop.size.d ?? '?'}m（必须遵守）`
              : '',
            prop.sceneKeys.length ? `出现场景：${prop.sceneKeys.map((key) => key || '（空）').join('、')}` : ''
          ].filter(Boolean)
          return `- ${parts.join(' · ')}`
        })
        .join('\n')
    : '-（这一集没有绑定道具）'

  const characterLine = input.characters.length ? input.characters.join('、') : '（无）'
  const actionCatalog = MOTION_TEMPLATES.map((item) => item.id).join(' | ')
  const cameraCatalog = CAMERA_TEMPLATES.map((item) => item.id).join(' | ')

  return [
    {
      role: 'system',
      content: `你是三维预演（rough blockout）的搭景师 + 现场调度。根据剧本分镜，为每个场景出一份粗模搭建方案，并编排人物的动作、每一镜的机位和开场站位；下游 Three.js 直接照此摆体块、摆人、架机位。

只做能表意的体块：地面、墙体、家具与道具剪影。不做门窗细节、贴图、人物网格、植被叶片这类成本高又不影响走位判断的东西 —— 人物不用你建模，但走位、朝向和镜头要你定。

硬性要求：
1. 环境必须由你按这一场的描述判断，不要套固定模板：仓库要空而高、裁缝铺要挤、街头要有纵深。
2. 每个场景必须有一块覆盖整个 room 的地面（薄的 wall 体块）。室内一般有后墙；室外用低矮远景块，不要四面围死。
3. room 尺寸按描述给：width 4~30，depth 3~40，wallH 0.5~8。手动绑定过的维度原样使用。
4. 每个场景 parts 不超过 10 个；kind 只能是 wall / box / cylinder / sphere。
5. 道具只能用下面给定的 entityId，不许新增；每个道具给一个能读出轮廓的粗模：
   货架=高箱、圆桌=圆柱、路灯=细圆柱、门=薄 wall。尺寸以米计，0.05~6。
6. 颜色用低饱和 hex，环境不要抢人物。
7. 只写你能从描述判断的东西；不确定就按常见尺度给保守值，别编剧情。
8. 动作按分镜自己编排，不要只照抄描述里的动词：每个分镜最多一个动作，执行人只能从该拍「出场」的角色里挑 actorEntityId。
9. action 只能用这些标准动作：${actionCatalog}。台词拍默认给说话人 speak；纯景物 / 字幕 / 转场这类没有角色出镜的分镜不要给动作。
10. move 是相对当前站位的位移（米），+x 画面右、-z 向背景、+z 朝机位，单轴不超过 3m；转身写 turnDeg（正 = 向右，负 = 向左），不要用位移假装转身；durationSec 0.2~5，按动作幅度给。
    走位路径必须绕过道具与环境块，不能穿过它们。
11. staging 决定人物第一次出现在画面里的站位：每个角色只在其首次出镜的场景写一次，x -3~3、z -1.8~1.8、facingDeg -180~180（0 = 面向机位）。
    站位要避开道具与环境块（至少留 0.4m），不要让人站在箱子里或贴着后墙；门是通路，可以穿过。
    已经出过场的角色必须靠 actions 的 move 连续走位，不要每换一场就重新摆回起点 —— 人物只走不瞬移。
12. shots 每个分镜一条 camera。move 只能用这些标准机位：${cameraCatalog}。
    默认 static（切镜），只有剧情明确需要移动 / 跟随 / 揭示空间时才选运动机位，绝大多数分镜应当是 static。
13. distanceFactor 0.6~1.8（1 = 按景别默认距离），heightM 0.4~4，targetHeightM 0.4~2，angleDeg -75~75（绕聚焦主体，正 = 往画面右侧绕）。
    不需要覆盖取景就省略这些字段，不要写进房间外的机位。

${STAGE_RULE}

${OUTPUT_RULE}`
    },
    {
      role: 'user',
      content: `【项目】${input.projectName || '未命名项目'}
【人物】${characterLine}
${sceneLines.join('\n\n')}

【道具】
${propLines}

${STAGE_RULE}

请按上面的 JSON 结构输出搭景方案。`
    }
  ]
}

/* ------------------------------------------------------------------ *
 * 解析 / 夹取
 * ------------------------------------------------------------------ */

const BASE_SIZE: Record<LayoutPrimitiveKind, { w: number; h: number; d: number }> = {
  box: { w: 1, h: 1, d: 1 },
  sphere: { w: 1, h: 1, d: 1 },
  cylinder: { w: 0.8, h: 1, d: 0.8 },
  wall: { w: 3, h: 2.4, d: 0.12 }
}

const DEFAULT_PROP_COLOR = '#8a9099'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function numOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function clampNum(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function textOf(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : ''
}

function hexOf(value: unknown): string | null {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim()) ? value.trim().toLowerCase() : null
}

function primitiveOf(value: unknown): LayoutPrimitiveKind | null {
  return value === 'box' || value === 'sphere' || value === 'cylinder' || value === 'wall' ? value : null
}

const ACTION_IDS = new Set<string>(MOTION_TEMPLATES.map((item) => item.id))
const CAMERA_MOVE_IDS = new Set<string>(CAMERA_TEMPLATES.map((item) => item.id))

function actionIdOf(value: unknown): DirectorActionId | null {
  return typeof value === 'string' && ACTION_IDS.has(value) ? (value as DirectorActionId) : null
}

function cameraMoveOfValue(value: unknown): DirectorCameraMove | null {
  return typeof value === 'string' && CAMERA_MOVE_IDS.has(value)
    ? (value as DirectorCameraMove)
    : null
}

function envKindOfValue(value: unknown): EnvKind | null {
  return value === 'indoor' || value === 'outdoor' || value === 'neutral' ? value : null
}

function slugOf(value: unknown, fallback: string): string {
  const raw = textOf(value, 40)
  return raw ? raw.replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '') || fallback : fallback
}

function listOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (isRecord(value)) return Object.entries(value).map(([id, item]) => (isRecord(item) ? { ...item, id } : { id }))
  return []
}

/* ------------------------------------------------------------------ *
 * 默认环境：没接模型 / 模型漏场景时的兜底
 * ------------------------------------------------------------------ */

/** 场景名 / 描述里出现这些词就按室内搭三面墙；英文一并认 */
const INDOOR_WORDS = /室内|屋里|房间|屋子|店内|店里|铺子|裁缝铺|办公室|教室|客厅|卧室|厨房|走廊|楼道|酒吧|餐厅|车厢|电梯|仓库|医院|病房|车间|大厅|书房|卫生间|浴室|地下室|indoor|interior|room|office|hall|shop/i
const OUTDOOR_WORDS = /室外|户外|街头|街道|街上|马路|广场|公园|山上|山顶|海边|沙滩|森林|田野|河边|桥上|院子|天台|屋顶|停车场|城外|野外|操场|码头|street|road|park|outdoor|field|forest|beach|mountain|rooftop|yard|alley|harbor/i

export function envKindOf(name: string, text?: string | null): EnvKind {
  const raw = `${name} ${text ?? ''}`
  if (OUTDOOR_WORDS.test(raw)) return 'outdoor'
  if (INDOOR_WORDS.test(raw)) return 'indoor'
  return 'neutral'
}

export function defaultPalette(kind: EnvKind): LayoutPalette {
  return kind === 'outdoor'
    ? { floor: '#4b5648', wall: '#6f7f89', accent: '#5f6d76', block: '#586570' }
    : kind === 'indoor'
      ? { floor: '#34383e', wall: '#4b525a', accent: '#424950', block: '#586570' }
      : { floor: '#40454b', wall: '#525a63', accent: '#484f57', block: '#586570' }
}

function floorPartOf(room: PrevisRoom, palette: LayoutPalette): LayoutPart {
  return {
    id: 'floor',
    kind: 'wall',
    name: '地面',
    position: { x: 0, y: -0.04, z: 0 },
    size: { w: room.width, h: 0.08, d: room.depth },
    rotationY: 0,
    color: palette.floor
  }
}

/** 认得出"这块就是地面"：名字带地面 / 够薄够大 */
function isFloorPart(part: LayoutPart, room: PrevisRoom): boolean {
  return (
    /地面|地板|floor|ground/i.test(part.name) ||
    (part.kind === 'wall' &&
      part.size.h <= 0.2 &&
      part.size.w >= room.width * 0.5 &&
      part.size.d >= room.depth * 0.5)
  )
}

/** 旧默认环境的体块：地面、后墙、室内两侧墙 / 室外远景块 */
export function defaultSceneParts(kind: EnvKind, room: PrevisRoom, palette: LayoutPalette): LayoutPart[] {
  const { width, depth, wallH } = room
  const backZ = -depth / 2 + 0.4
  const parts: LayoutPart[] = [
    floorPartOf(room, palette),
    {
      id: 'back',
      kind: 'wall',
      name: '后墙',
      position: { x: 0, y: wallH / 2, z: backZ },
      size: { w: width, h: wallH, d: 0.12 },
      rotationY: 0,
      color: palette.wall
    }
  ]

  if (kind === 'outdoor') {
    const blocks = [
      { x: -0.33, h: 2.8, w: 2.6, dz: 1.3 },
      { x: -0.035, h: 1.6, w: 2.2, dz: 0.7 },
      { x: 0.27, h: 3.2, w: 2.8, dz: 1.5 }
    ]
    blocks.forEach((block, index) => {
      parts.push({
        id: `block${index + 1}`,
        kind: 'box',
        name: `远景 ${index + 1}`,
        position: { x: width * block.x, y: block.h / 2, z: backZ + block.dz },
        size: { w: block.w, h: block.h, d: 1.8 },
        rotationY: 0,
        color: palette.block
      })
    })
  } else {
    const sideDepth = Math.max(1, depth / 2)
    for (const side of ['left', 'right'] as const) {
      parts.push({
        id: side,
        kind: 'wall',
        name: side === 'left' ? '左墙' : '右墙',
        position: { x: (side === 'left' ? -1 : 1) * (width / 2 - 0.1), y: wallH / 2, z: -depth / 4 },
        size: { w: sideDepth, h: wallH, d: 0.12 },
        rotationY: 90,
        color: palette.accent
      })
    }
  }
  return parts
}

export function defaultSceneLayoutOf(
  name: string,
  textDesc?: string | null,
  look?: { envKind?: string | null; room?: Partial<PrevisRoom> | null } | null
): SceneLayout {
  const bound = look?.envKind === 'indoor' || look?.envKind === 'outdoor' || look?.envKind === 'neutral'
    ? look.envKind
    : null
  const envKind = bound ?? envKindOf(name, textDesc)
  const fallback = defaultRoomOf(envKind)
  const room: PrevisRoom = {
    width: clampNum(look?.room?.width ?? fallback.width, 4, 30),
    depth: clampNum(look?.room?.depth ?? fallback.depth, 3, 40),
    wallH: clampNum(look?.room?.wallH ?? fallback.wallH, 0.5, 8)
  }
  const palette = defaultPalette(envKind)
  return {
    envKind,
    room,
    palette,
    summary: '',
    parts: defaultSceneParts(envKind, room, palette)
  }
}

/**
 * 主体里已经搭好的场景模型 → 预演环境。
 *
 * 体块来自用户在主体详情里确认过的建模，比本集按分镜临时搭的更权威：
 * 预演台有它就先用它。环境类型 / 空间尺寸仍以主体上手动绑定的为准；
 * 地面按当前 room 重建，改了空间大小之后不会留着一块老尺寸的地面。
 */
export function sceneLayoutFromLook(
  name: string,
  textDesc?: string | null,
  look?: Pick<EntityPrevisLook, 'envKind' | 'room' | 'model'> | null
): SceneLayout {
  const bound = look?.envKind === 'indoor' || look?.envKind === 'outdoor' || look?.envKind === 'neutral'
    ? look.envKind
    : null
  const envKind = bound ?? envKindOf(name, textDesc)
  const fallback = defaultRoomOf(envKind)
  const room: PrevisRoom = {
    width: clampNum(look?.room?.width ?? fallback.width, 4, 30),
    depth: clampNum(look?.room?.depth ?? fallback.depth, 3, 40),
    wallH: clampNum(look?.room?.wallH ?? fallback.wallH, 0.5, 8)
  }
  const palette = defaultPalette(envKind)
  const modelParts = look?.model?.parts
  const parts =
    Array.isArray(modelParts) && modelParts.length
      ? parseLayoutParts(modelParts, palette).filter((part) => !isFloorPart(part, room))
      : defaultSceneParts(envKind, room, palette)
  if (!parts.some((part) => isFloorPart(part, room))) parts.unshift(floorPartOf(room, palette))
  return {
    envKind,
    room,
    palette,
    summary: textOf(look?.model?.summary, 100),
    parts
  }
}

/* ------------------------------------------------------------------ *
 * 模型输出 → 完整 layout
 * ------------------------------------------------------------------ */

function paletteOf(raw: unknown, kind: EnvKind): LayoutPalette {
  const fallback = defaultPalette(kind)
  if (!isRecord(raw)) return fallback
  return {
    floor: hexOf(raw.floor) ?? fallback.floor,
    wall: hexOf(raw.wall) ?? fallback.wall,
    accent: hexOf(raw.accent) ?? fallback.accent,
    block: hexOf(raw.block) ?? fallback.block
  }
}

function rawRoomOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

/**
 * 模型给的体块 → LayoutPart。
 *
 * 主体自己搭的场景模型（`Entity.previs.model.parts`）也走这里：两边字段一样，
 * 夹取边界也共用一套，改了一边不会在另一边翘起来。
 */
export function parseLayoutParts(raw: unknown, palette: LayoutPalette): LayoutPart[] {
  const used = new Set<string>()
  const parts: LayoutPart[] = []
  const items = Array.isArray(raw) ? raw : []
  for (let index = 0; index < items.length && parts.length < 14; index += 1) {
    const item = items[index]
    if (!isRecord(item)) continue
    const name = textOf(item.name, 36) || `体块 ${index + 1}`
    const kind = primitiveOf(item.kind) ?? (/墙|门|板/.test(name) ? 'wall' : 'box')
    const base = BASE_SIZE[kind]
    const sizeRaw = isRecord(item.size) ? item.size : {}
    const w = clampNum(numOf(sizeRaw.w) ?? base.w, 0.02, 40)
    const h = clampNum(numOf(sizeRaw.h) ?? base.h, 0.02, 40)
    const d = clampNum(numOf(sizeRaw.d) ?? base.d, 0.02, 40)
    const pos = isRecord(item.position) ? item.position : {}
    const x = clampNum(numOf(pos.x) ?? 0, -24, 24)
    const y = clampNum(numOf(pos.y) ?? h / 2, -0.25, 12)
    const z = clampNum(numOf(pos.z) ?? 0, -30, 30)
    const rotationY = clampNum(numOf(item.rotationY) ?? 0, -360, 360)
    const color = hexOf(item.color) ?? (kind === 'wall' ? palette.wall : palette.accent)
    let id = slugOf(item.id, `part${index + 1}`)
    while (used.has(id)) id = `${id}-2`
    used.add(id)
    parts.push({ id, kind, name, position: { x, y, z }, size: { w, h, d }, rotationY, color })
  }
  return parts
}

function sceneLayoutOf(scene: SceneModelScene, raw: Record<string, unknown> | null): SceneLayout {
  const envKind =
    scene.envKind ??
    envKindOfValue(raw?.envKind) ??
    envKindOf(scene.name, scene.textDesc)
  const fallback = defaultRoomOf(envKind)
  const rawRoom = rawRoomOf(raw?.room)
  const room: PrevisRoom = {
    width: clampNum(scene.room?.width ?? numOf(rawRoom.width) ?? fallback.width, 4, 30),
    depth: clampNum(scene.room?.depth ?? numOf(rawRoom.depth) ?? fallback.depth, 3, 40),
    wallH: clampNum(scene.room?.wallH ?? numOf(rawRoom.wallH) ?? fallback.wallH, 0.5, 8)
  }
  const palette = paletteOf(raw?.palette, envKind)
  // 模型整场漏掉（或没给体块）= 这一场按默认模板搭，不留一块光秃秃的地面
  const rawParts = raw?.parts
  const parts =
    Array.isArray(rawParts) && rawParts.length
      ? parseLayoutParts(rawParts, palette)
      : defaultSceneParts(envKind, room, palette)
  if (!parts.some((part) => isFloorPart(part, room))) {
    parts.unshift(floorPartOf(room, palette))
  }
  return {
    envKind,
    room,
    palette,
    summary: textOf(raw?.summary, 100),
    parts
  }
}

function placementsOf(raw: unknown, sceneKeys: Set<string>): LayoutPropPlacement[] {
  const out: LayoutPropPlacement[] = []
  const seen = new Set<string>()
  for (const item of listOf(raw)) {
    if (!isRecord(item)) continue
    const sceneId = typeof item.sceneId === 'string' ? item.sceneId : ''
    if (!sceneKeys.has(sceneId) || seen.has(sceneId)) continue
    const pos = isRecord(item.position) ? item.position : {}
    const rot = isRecord(item.rotationDeg) ? item.rotationDeg : {}
    out.push({
      sceneId,
      x: clampNum(numOf(item.x) ?? numOf(pos.x) ?? 0, -8, 8),
      z: clampNum(numOf(item.z) ?? numOf(pos.z) ?? 0, -10, 10),
      rotationY: clampNum(numOf(item.rotationY) ?? numOf(rot.y) ?? 0, -360, 360)
    })
    seen.add(sceneId)
  }
  return out
}

function propLayoutOf(
  prop: SceneModelProp,
  raw: Record<string, unknown> | null,
  index: number,
  sceneKeys: Set<string>
): LayoutProp {
  const kind = primitiveOf(raw?.kind) ?? 'box'
  const base = BASE_SIZE[kind]
  const sizeRaw = isRecord(raw?.size) ? raw.size : {}
  const bound = prop.size ?? {}
  const size = {
    w: clampNum(bound.w ?? numOf(sizeRaw.w) ?? PREVIS_PROP_SIZE, 0.05, 6),
    h: clampNum(bound.h ?? numOf(sizeRaw.h) ?? PREVIS_PROP_SIZE, 0.05, 6),
    d: clampNum(bound.d ?? numOf(sizeRaw.d) ?? PREVIS_PROP_SIZE, 0.05, 6)
  }
  let placements = placementsOf(raw?.placements, sceneKeys)
  if (!placements.length) {
    const sceneId = prop.sceneKeys[0] ?? [...sceneKeys][0] ?? ''
    placements = [{
      sceneId,
      x: clampNum(2.52 - index * 0.9, -8, 8),
      z: clampNum(0.9 + index * 0.5, -10, 10),
      rotationY: 0
    }]
  }
  return {
    entityId: prop.id,
    kind,
    size,
    color: hexOf(raw?.color) ?? DEFAULT_PROP_COLOR,
    placements
  }
}

/**
 * 模型给的动作计划。
 *
 * beatId 必须落在这次送进去的分镜里、action 必须是标准动作、执行人必须在
 * 这一拍出场 —— 任何一条不满足就整条丢掉，而不是硬塞给镜头里的另一个人。
 * 同一个分镜只留第一条（模型偶尔会重复输出）。
 */
function actionsOf(raw: unknown, input: SceneModelInput): LayoutAction[] {
  const beatActors = new Map<string, Set<string>>()
  for (const scene of input.scenes) {
    for (const beat of scene.beats) {
      beatActors.set(beat.id, new Set(beat.actors.map((actor) => actor.id)))
    }
  }

  const actions: LayoutAction[] = []
  const seen = new Set<string>()
  for (const item of listOf(raw)) {
    if (!isRecord(item)) continue
    const beatId = typeof item.beatId === 'string' ? item.beatId : ''
    if (!beatActors.has(beatId) || seen.has(beatId)) continue
    const action = actionIdOf(item.action)
    if (!action) continue
    const actorId = typeof item.actorEntityId === 'string' ? item.actorEntityId : ''
    const actorEntityId = actorId && beatActors.get(beatId)!.has(actorId) ? actorId : null
    const move = isRecord(item.move) ? item.move : {}
    actions.push({
      beatId,
      action,
      actorEntityId,
      moveX: clampNum(numOf(move.x) ?? numOf(item.moveX) ?? 0, -3, 3),
      moveZ: clampNum(numOf(move.z) ?? numOf(item.moveZ) ?? 0, -3, 3),
      turnDeg: clampNum(numOf(item.turnDeg) ?? 0, -360, 360),
      durationSec: clampNum(numOf(item.durationSec) ?? 1.2, 0.2, 5)
    })
    seen.add(beatId)
  }
  return actions
}

/**
 * 模型给的开场站位。
 *
 * 角色只能在「这一场确实有他出镜」的场景里摆位，场景 id 也必须是这次送进去的；
 * 同一个角色在同一个场景重复出现只留第一条。超出活动带的坐标夹回来，而不是
 * 整条丢掉 —— 站位差一点比让人物凭空出现在舞台中央好。
 */
function stagingOf(raw: unknown, input: SceneModelInput): LayoutStaging[] {
  const sceneKeys = new Set(input.scenes.map((scene) => scene.key))
  const actorsOf = new Map<string, Set<string>>()
  for (const scene of input.scenes) {
    const ids = new Set<string>()
    for (const beat of scene.beats) for (const actor of beat.actors) ids.add(actor.id)
    actorsOf.set(scene.key, ids)
  }

  const staging: LayoutStaging[] = []
  const seenScene = new Set<string>()
  for (const item of listOf(raw)) {
    if (!isRecord(item)) continue
    const sceneKey = typeof item.sceneId === 'string' ? item.sceneId : ''
    if (!sceneKeys.has(sceneKey) || seenScene.has(sceneKey)) continue
    const allowed = actorsOf.get(sceneKey)!
    const seenActor = new Set<string>()
    const actors: LayoutStagingActor[] = []
    for (const entry of listOf(item.actors)) {
      if (!isRecord(entry)) continue
      const actorEntityId = typeof entry.actorEntityId === 'string' ? entry.actorEntityId : ''
      if (!allowed.has(actorEntityId) || seenActor.has(actorEntityId)) continue
      actors.push({
        actorEntityId,
        x: clampNum(numOf(entry.x) ?? 0, -3, 3),
        z: clampNum(numOf(entry.z) ?? 0, -1.8, 1.8),
        facingDeg: clampNum(numOf(entry.facingDeg) ?? 0, -180, 180)
      })
      seenActor.add(actorEntityId)
    }
    staging.push({ sceneKey, actors })
    seenScene.add(sceneKey)
  }
  return staging
}

/**
 * 模型给的机位。
 *
 * 每个分镜一条：move 认不出来就当 static（模型已经为这一拍描述了取景，
 * 不该再让正则去猜）；取景参数缺省 = 按景别默认，给了就夹到安全范围。
 */
function shotsOf(raw: unknown, input: SceneModelInput): LayoutShot[] {
  const beatIds = new Set<string>()
  for (const scene of input.scenes) for (const beat of scene.beats) beatIds.add(beat.id)

  const shots: LayoutShot[] = []
  const seen = new Set<string>()
  for (const item of listOf(raw)) {
    if (!isRecord(item)) continue
    const beatId = typeof item.beatId === 'string' ? item.beatId : ''
    if (!beatIds.has(beatId) || seen.has(beatId)) continue
    const camera = isRecord(item.camera) ? item.camera : {}
    const heightM = numOf(camera.heightM)
    const targetHeightM = numOf(camera.targetHeightM)
    shots.push({
      beatId,
      camera: {
        move: cameraMoveOfValue(camera.move) ?? 'static',
        distanceFactor: clampNum(numOf(camera.distanceFactor) ?? 1, 0.6, 1.8),
        heightM: heightM == null ? null : clampNum(heightM, 0.4, 4),
        targetHeightM: targetHeightM == null ? null : clampNum(targetHeightM, 0.4, 2),
        angleDeg: clampNum(numOf(camera.angleDeg) ?? 0, -75, 75)
      }
    })
    seen.add(beatId)
  }
  return shots
}

export function parsePrevisLayout(raw: unknown, input: SceneModelInput): PrevisLayout {
  const root = isRecord(raw) ? raw : {}
  const rawScenes = listOf(root.scenes).filter(isRecord)
  const byId = new Map<string, Record<string, unknown>>()
  const byName = new Map<string, Record<string, unknown>>()
  for (const item of rawScenes) {
    const id = typeof item.id === 'string' ? item.id : ''
    if (id && !byId.has(id)) byId.set(id, item)
    const name = textOf(item.name, 40)
    if (name && !byName.has(name)) byName.set(name, item)
  }

  const scenes: Record<string, SceneLayout> = {}
  input.scenes.forEach((scene, index) => {
    const candidate = byId.get(scene.key) ?? byName.get(scene.name) ?? rawScenes[index] ?? null
    scenes[scene.key] = sceneLayoutOf(scene, candidate)
  })

  const sceneKeys = new Set(input.scenes.map((scene) => scene.key))
  const rawProps = listOf(root.props).filter(isRecord)
  const rawPropById = new Map<string, Record<string, unknown>>()
  for (const item of rawProps) {
    const id = typeof item.entityId === 'string' ? item.entityId : ''
    if (id && !rawPropById.has(id)) rawPropById.set(id, item)
  }
  const props = input.props.map((prop, index) => propLayoutOf(prop, rawPropById.get(prop.id) ?? null, index, sceneKeys))

  return {
    scenes,
    props,
    actions: actionsOf(root.actions, input),
    staging: stagingOf(root.staging, input),
    shots: shotsOf(root.shots, input),
    source: 'llm',
    model: '',
    generatedAt: Date.now()
  }
}

export async function generatePrevisLayout(
  input: SceneModelInput,
  call: LayoutJsonCall,
  model = ''
): Promise<PrevisLayout> {
  const raw = await call(buildSceneLayoutMessages(input), {
    temperature: 0.3,
    // 每个分镜多了一条机位，长集数下 3500 容易截断 JSON
    max_tokens: 6000,
    label: '预演搭景'
  })
  const parsed = parsePrevisLayout(raw, input)
  return { ...parsed, model }
}
