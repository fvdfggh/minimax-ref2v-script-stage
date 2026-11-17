import { describe, expect, it } from 'vitest'
import { LANE_FIELD, laneOf, seedTemplates, type ShotTemplate } from './shotTemplate'
import { laneCategories, searchLaneTemplates, templatesOfLane } from './shotTemplatePicker'

const all = seedTemplates()

function pick(id: string): ShotTemplate {
  const t = all.find((x) => x.id === id)
  if (!t) throw new Error(`没有这条模板：${id}`)
  return t
}

describe('模板归属：镜头线 / 动作线', () => {
  it('库条目按来源分线，白模模板归镜头线', () => {
    expect(templatesOfLane(all, 'camera')).toHaveLength(150)
    expect(templatesOfLane(all, 'action')).toHaveLength(134)
    const white = all.filter((t) => t.kind === 'white')
    expect(white.length).toBeGreaterThan(0)
    expect(white.every((t) => laneOf(t) === 'camera')).toBe(true)
  })

  it('两条线落到剧本台不同的字段', () => {
    expect(LANE_FIELD.camera).toBe('direction')
    expect(LANE_FIELD.action).toBe('visualDesc')
  })

  it('缺 lane 的老缓存按 id 前缀兜底，不会把运镜写进画面描述', () => {
    expect(laneOf({ id: 'tpl_act_001' })).toBe('action')
    expect(laneOf({ id: 'tpl_cam_001' })).toBe('camera')
    expect(laneOf({ id: 'tpl_white_3' })).toBe('camera')
    expect(laneOf({ id: 'tpl_mw3k_ab12' })).toBe('camera')
    // 存了 lane 就认存的，不猜
    expect(laneOf({ id: 'tpl_cam_001', lane: 'action' })).toBe('action')
  })

  it('同一条正文不会被两条线同时收录', () => {
    const cam = new Set(templatesOfLane(all, 'camera').map((t) => t.line))
    const dup = templatesOfLane(all, 'action').filter((t) => cam.has(t.line))
    expect(dup.map((t) => t.name)).toEqual([])
  })
})

describe('分类胶囊', () => {
  it('按线取自己的分类表，条数只数自己这条线', () => {
    const cam = laneCategories(all, 'camera')
    const act = laneCategories(all, 'action')
    expect(cam.find((c) => c.key === 'push')?.label).toBe('推近')
    expect(act.find((c) => c.key === 'kick')?.label).toBe('腿法与膝肘')
    expect(cam.reduce((s, c) => s + c.count, 0)).toBe(150)
    expect(act.reduce((s, c) => s + c.count, 0)).toBe(134)
  })

  it('combo 两边都有，但各数各的 —— 这就是不能靠分类判归属的原因', () => {
    const cam = laneCategories(all, 'camera').find((c) => c.key === 'combo')
    const act = laneCategories(all, 'action').find((c) => c.key === 'combo')
    expect(cam?.label).toBe('复合与节奏')
    expect(act?.label).toBe('连招与攻防轮换')
    expect(cam?.count).toBeGreaterThan(0)
    expect(act?.count).toBeGreaterThan(0)
  })
})

describe('搜索', () => {
  it('只在自己这条线上找，串线的词一条都不返回', () => {
    const cam = searchLaneTemplates(all, 'camera', 'dolly', '全部')
    const act = searchLaneTemplates(all, 'action', 'dolly', '全部')
    expect(cam.length).toBeGreaterThan(0)
    expect(act).toHaveLength(0)

    const kicks = searchLaneTemplates(all, 'action', '鞭腿', '全部')
    expect(kicks.length).toBeGreaterThan(0)
    expect(searchLaneTemplates(all, 'camera', '鞭腿', '全部')).toHaveLength(0)
  })

  it('搜到的就是库里那几个对象，不是投影出来的副本', () => {
    const [hit] = searchLaneTemplates(all, 'camera', '环绕', '全部')
    expect(all).toContain(hit)
    expect(hit.line).toBeTruthy()
  })

  it('分类筛选与搜索同时生效', () => {
    const rows = searchLaneTemplates(all, 'action', '', 'kick')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((t) => t.cat === 'kick')).toBe(true)
  })

  it('空查询按库顺序返回整条线', () => {
    const rows = searchLaneTemplates(all, 'camera', '', '全部')
    expect(rows).toHaveLength(150)
    expect(rows[0].id).toBe('tpl_cam_001')
  })
})

describe('两类混排（参考视频那一列）', () => {
  it('传一组 kind 就两类都给：白模在前还是后不重要，重要的是都在', () => {
    const rows = searchLaneTemplates(all, 'camera', '', '全部', ['white', 'prompt'])
    const kinds = new Set(rows.map((t) => t.kind))
    expect(kinds.has('white')).toBe(true)
    expect(kinds.has('prompt')).toBe(true)
    expect(templatesOfLane(all, 'camera', ['white', 'prompt'])).toHaveLength(rows.length)
  })

  it('白模模板仍按字面搜名字与标签，不套那句并不存在的正文', () => {
    const rows = searchLaneTemplates(all, 'camera', '跟拍', '全部', ['white', 'prompt'])
    const white = rows.filter((t) => t.kind === 'white')
    expect(white.length).toBeGreaterThan(0)
    expect(white.every((t) => /跟拍/.test(`${t.name} ${t.tags.join(' ')}`))).toBe(true)
  })

  it('只传 white 时不会混进提示词模板', () => {
    const rows = searchLaneTemplates(all, 'camera', '', '全部', 'white')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((t) => t.kind === 'white')).toBe(true)
  })
})
