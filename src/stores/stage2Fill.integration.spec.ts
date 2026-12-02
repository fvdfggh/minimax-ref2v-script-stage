/**
 * ② 「AI 填充细节」的端到端口径：待填筛选 → 提示词 → 返回 → 落库。
 *
 * 钉的是踩过的那个坑：旧口径按 `!enriched || !entities.length` 选目标，
 * 纯场景镜永远待填、有角色的段（哪怕只有旧版整段 visualDesc）永远不重填。
 * 现在按四块内容选，且纯场景镜的返回要能落进 `visualDesc` —— 少任何一环，
 * 表现都是「点了填充什么都没返回」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { setDbImpl, setKvImpl } from '@/db'
import { createMemoryDb, createMemoryKv } from '@/db/memory'
import { needsStage2Fill } from '@/domain/beats'
import type { Entity, ID } from '@/domain/types'
import { useBeatStore } from './beats'
import { usePipelineStore } from './pipeline'
import { useProjectStore } from './project'
import { useProviderStore } from './provider'

let lastBody: any = null
let replyJson: any = {}

function okJson(content: string) {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  )
}

async function seed() {
  setDbImpl(createMemoryDb())
  setKvImpl(createMemoryKv())
  setActivePinia(createPinia())
  const provider = useProviderStore()
  await provider.load()
  await provider.update(provider.current!.id, {
    baseUrl: 'http://mock.local/v1',
    apiKey: 'sk-test',
    model: 'mock'
  })

  const project = useProjectStore()
  const p = await project.create('阶段二重放', '原文')
  const beats = useBeatStore()
  await beats.replaceAll(p.id, [
    { title: '雨夜便利店', kind: 'establishing' },
    { title: '林晚擦收银台', kind: 'action' },
    { title: '林晚抬头', kind: 'action' },
    { title: '林晚说话', kind: 'dialogue', dialogue: '你每次都这么说。' }
  ])
  const [est, old, done, line] = beats.ordered
  // 空镜：没有角色、也没有画面描述 —— 旧口径下它永远待填
  await beats.updateBeat(est.id, { sceneId: 'sc_shop' })
  // 只有旧版整段 visualDesc、没有四块 —— 新口径必须把它重新发出去
  await beats.updateBeat(old.id, { sceneId: 'sc_shop', entities: ['ent_lin'], visualDesc: '林晚擦着收银台' })
  // 四块已填 —— 不该再发
  await beats.updateBeat(done.id, {
    sceneId: 'sc_shop',
    entities: ['ent_lin'],
    perf: { ent_lin: { action: '抬头', displacement: '站在柜台后' } },
    perfText: '林晚站在柜台后，抬头'
  })
  await beats.updateBeat(line.id, { sceneId: 'sc_shop', entities: ['ent_lin'], speakerId: 'ent_lin' })

  const entities: Entity[] = [
    { id: 'sc_shop', name: '便利店', type: 'scene' } as Entity,
    { id: 'ent_lin', name: '林晚', type: 'character', kind: 'speaking' } as unknown as Entity
  ]
  // 页面用的是注册表里的实体表，这里给同名的 Map
  const entityById = new Map(entities.map((e) => [e.id, e]))
  const names: Record<ID, string> = { sc_shop: '便利店', ent_lin: '林晚' }
  const resolve = (name: string) => Object.keys(names).find((id) => names[id] === name)
  const nameOf = (id: ID) => names[id] ?? ''

  return { project: p, beats, est, old, done, line, entities, entityById, resolve, nameOf }
}

beforeEach(() => {
  lastBody = null
  replyJson = {}
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    lastBody = JSON.parse(String(init?.body ?? '{}'))
    return okJson(JSON.stringify(replyJson))
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('阶段二端到端', () => {
  it('只发待填的段；纯场景镜的视觉描述与角色四块都能落库', async () => {
    const { project, beats, est, old, done, line, entities, entityById, resolve, nameOf } = await seed()
    const all = beats.ordered
    // 旧口径下这里的待填只有空镜 1 条；新口径必须把「只有旧版整段描述」的那条也算上
    const pending = all.filter((b) => needsStage2Fill(b, entityById))
    expect(pending.map((b) => b.id)).toEqual([est.id, old.id, line.id])

    replyJson = {
      details: [
        {
          id: est.id,
          scene: '便利店',
          entities: [],
          perf: {},
          visualDesc: '雨点砸在玻璃门上，店内灯光昏黄'
        },
        {
          id: old.id,
          scene: '便利店',
          entities: ['林晚'],
          focus: '林晚',
          perf: { 林晚: { action: '擦着收银台', gaze: '看向门口', displacement: '站在柜台后' } }
        },
        {
          id: line.id,
          scene: '便利店',
          entities: ['林晚'],
          speaker: '林晚',
          focus: '林晚',
          perf: { 林晚: { action: '放下手里的抹布', expression: '皱眉', displacement: '站在柜台后' } }
        }
      ]
    }

    const settings = project.settings
    const pipeline = usePipelineStore()
    const details = await pipeline.runStage2(pending, entities, settings)

    // 请求本身：系统提示词要求纯场景镜改用 visualDesc，且不要把已填过的段带上
    const system = String(lastBody.messages[0].content)
    expect(system).toContain('改用 visualDesc')
    const user = String(lastBody.messages[1].content)
    expect(user).toContain(est.id)
    expect(user).toContain(old.id)
    expect(user).toContain(line.id)
    expect(user).not.toContain(done.id)

    const touched = await beats.applyDetails(project.id, details, resolve, nameOf)
    expect(touched).toBe(3)

    const byId = (id: ID) => beats.beatById.get(id)!
    // 空镜：整拍画面写进 visualDesc，没有角色四块
    expect(byId(est.id).visualDesc).toBe('雨点砸在玻璃门上，店内灯光昏黄')
    expect(byId(est.id).perf).toBeUndefined()
    expect(byId(est.id).enriched).toBe(true)
    // 旧整段描述被四块合成结果替换
    expect(byId(old.id).perf?.ent_lin.action).toBe('擦着收银台')
    expect(byId(old.id).visualDesc).toBe('林晚站在柜台后，擦着收银台，看向门口')
    // 已经填过的段原样保留
    expect(byId(done.id).perf?.ent_lin.action).toBe('抬头')
    expect(byId(done.id).perfText).toBe('林晚站在柜台后，抬头')
    // 落库之后整片不再有待填 —— 下次点按钮不会又只发那一条
    expect(beats.ordered.filter((b) => needsStage2Fill(b, entityById))).toHaveLength(0)
  })
})
