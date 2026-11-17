/**
 * 剧本台的镜头模板入口 —— **一个库，两条线**。
 *
 * 剧本台原来有两套独立数据：`data/cameraTemplates`（150 条运镜）填「镜头描述」，
 * `data/actionTemplates`（134 条动作）填「画面描述」。两套各自的弹窗、各自的搜索、
 * 各自一张同义词表 —— 而模板台早就把它们导进同一个库了（`seedPromptTemplates`）。
 * 同一句话在两处各存一份，改一处另一处不知道，这正是这次要收掉的东西。
 *
 * 现在只有一份库：`useShotTemplateStore`。这个文件回答三个问题：
 *
 *   ① 这条模板属于哪条线 —— `lane`，选用时据此落 `direction` 还是 `visualDesc`。
 *      不看 `cat`：两条线的分类表里都有一个 `combo`，看分类分不出来。
 *   ② 这条线有哪些分类、各多少条（弹窗顶部的筛选胶囊）。
 *   ③ 搜索 —— **复用两条线各自调好的模糊引擎**，不重写一套打分。做法是把库条目
 *      投影成旧引擎认得的形状，搜完按对象同一性映射回模板。绕这一圈值得：那两套
 *      规则是拿 284 条真实条目调出来的（多词 AND、中英同义、短字段漏字容错、
 *      「打斗」这类总括词当打开全库），重写一遍必然退化，而且会退化在没人测的地方。
 */
import {
  ACTION_CATEGORIES,
  ACTION_CATEGORY_LABELS,
  type ActionTemplate
} from '@/data/actionTemplates'
import {
  CAMERA_CATEGORIES,
  CAMERA_CATEGORY_LABELS,
  type CameraTemplate
} from '@/data/cameraTemplates'
import { searchActionTemplates } from './actionTemplateSearch'
import { searchCameraTemplates } from './cameraTemplateSearch'
import { laneOf, type ShotTemplate, type TemplateKind, type TemplateLane } from './shotTemplate'

/** 这条线在剧本台落哪个字段 —— 与 `LANE_FIELD` 同一张表，这里只做收口 */
export function laneFieldOf(tpl: ShotTemplate): 'direction' | 'visualDesc' {
  return laneOf(tpl) === 'action' ? 'visualDesc' : 'direction'
}

/** 某条线上的模板（默认只要能在剧本台填字的提示词模板） */
export function templatesOfLane(
  items: ShotTemplate[],
  lane: TemplateLane,
  kind: TemplateKind | TemplateKind[] = 'prompt'
): ShotTemplate[] {
  const kinds = Array.isArray(kind) ? kind : [kind]
  return items.filter((t) => kinds.includes(t.kind) && laneOf(t) === lane)
}

export interface LaneCategory {
  key: string
  label: string
  count: number
}

/**
 * 筛选胶囊：固定的分类顺序 + 当前条数。
 *
 * count 为 0 的也留着 —— 胶囊位置不随数据变动而跳，用户的手不用重新找。
 */
export function laneCategories(
  items: ShotTemplate[],
  lane: TemplateLane,
  kind: TemplateKind | TemplateKind[] = 'prompt'
): LaneCategory[] {
  const keys = lane === 'camera' ? CAMERA_CATEGORIES : ACTION_CATEGORIES
  const labels = lane === 'camera' ? CAMERA_CATEGORY_LABELS : ACTION_CATEGORY_LABELS
  const list = templatesOfLane(items, lane, kind)
  return keys.map((key) => ({
    key,
    label: labels[key] ?? key,
    count: list.filter((t) => t.cat === key).length
  }))
}

/**
 * 白模模板的搜索：按名字 / 标签 / 分类的字面包含，多词 AND。
 *
 * 为什么不套两条线那套模糊引擎：它搜的是 `line`（一句可直接复用的指令），
 * 而白模模板**根本没有正文** —— 拿空串去搜，除了关键词为空以外永远不命中。
 * 白模模板的识别信息全在名字和标签上（「围坐降镜」「跟拍」这类），
 * 字面包含足够，也不该为了"像搜索"而编一套打分。
 */
export function searchWhiteTemplates(
  items: ShotTemplate[],
  query: string,
  category = '全部'
): ShotTemplate[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return items.filter((t) => {
    if (category !== '全部' && t.cat !== category) return false
    if (!words.length) return true
    const hay = `${t.name} ${t.tags.join(' ')} ${t.cat}`.toLowerCase()
    return words.every((w) => hay.includes(w))
  })
}

/** 库条目 → 旧镜头引擎认的形状（屏幕之外没人看它，只为喂打分函数） */
function asCameraRow(t: ShotTemplate): CameraTemplate {
  return {
    c: t.cat,
    t: t.name,
    k: t.tags.join(' / '),
    p: t.line,
    s: t.evidence?.src ?? '',
    tag2: t.evidence?.tag ?? ''
  }
}

/** 库条目 → 旧动作引擎认的形状；证据字段一起带上，卡片要摊开原文与结论 */
function asActionRow(t: ShotTemplate): ActionTemplate {
  return {
    c: t.cat,
    t: t.name,
    k: t.tags.join(' / '),
    p: t.line,
    s: t.evidence?.src ?? '',
    tag2: t.evidence?.tag ?? '',
    q: t.evidence?.quote,
    ev: t.evidence?.result,
    sw: t.evidence?.swap
  }
}

/**
 * 在一条线里搜。
 *
 * 投影是「一条模板 → 一行旧形状」，搜完按 Map 换回模板对象：两条引擎都只做
 * 过滤 + 排序，原样返回传进去的对象，所以同一性映射是稳的 —— 不用猜 id、
 * 也不用怕用户改过正文（搜的就是当前这条正文，不是库文件里的原文）。
 *
 * **两类模板混在一列时各搜各的**，不把它们都丢进同一个引擎：
 * 白模模板没有 `line`，拿空串去喂镜头引擎，它只能靠名字碰运气，排序也失真。
 * 拼回来的顺序是「提示词命中在前、白模命中在后」—— 前者是几百条里的绝大多数，
 * 后者是个位数，混排反而让那几条更难找。
 */
export function searchLaneTemplates(
  items: ShotTemplate[],
  lane: TemplateLane,
  query: string,
  category = '全部',
  kind: TemplateKind | TemplateKind[] = 'prompt'
): ShotTemplate[] {
  const kinds = Array.isArray(kind) ? kind : [kind]
  const list = templatesOfLane(items, lane, kinds)
  const out: ShotTemplate[] = []
  if (kinds.includes('prompt')) {
    out.push(...searchPromptRows(list.filter((t) => t.kind === 'prompt'), lane, query, category))
  }
  if (kinds.includes('white')) {
    out.push(...searchWhiteTemplates(list.filter((t) => t.kind === 'white'), query, category))
  }
  return out
}

/** 提示词模板走旧引擎（这一批就是当年那 284 条） */
function searchPromptRows(
  list: ShotTemplate[],
  lane: TemplateLane,
  query: string,
  category: string
): ShotTemplate[] {
  if (lane === 'action') {
    const back = new Map<ActionTemplate, ShotTemplate>()
    const rows = list.map((t) => {
      const row = asActionRow(t)
      back.set(row, t)
      return row
    })
    return searchActionTemplates(rows, query, category, ACTION_CATEGORY_LABELS).map(
      (row) => back.get(row) as ShotTemplate
    )
  }
  const back = new Map<CameraTemplate, ShotTemplate>()
  const rows = list.map((t) => {
    const row = asCameraRow(t)
    back.set(row, t)
    return row
  })
  return searchCameraTemplates(rows, query, category, CAMERA_CATEGORY_LABELS).map(
    (row) => back.get(row) as ShotTemplate
  )
}

