/**
 * 画面四块在 store 里的唯一出口。
 *
 * 四块分开存、`visualDesc` 只存合成结果 —— 这条口径只在 store 的写库出口实现一次，
 * 所以这里钉两件事：写某一块时 `visualDesc` 必须跟着重算；写整段 `visualDesc` 时
 * 必须把四块清掉，否则旧的块会在下次改块时把整段悄悄覆盖回去。
 */
import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { setDbImpl, setKvImpl } from '@/db'
import { createMemoryDb, createMemoryKv } from '@/db/memory'
import { useProjectStore } from './project'
import { useBeatStore } from './beats'

async function seedBeat() {
  setDbImpl(createMemoryDb())
  setKvImpl(createMemoryKv())
  setActivePinia(createPinia())
  const project = useProjectStore()
  const p = await project.create('画面四块', '原文')
  const beats = useBeatStore()
  await beats.replaceAll(p.id, [
    { title: '林晚擦收银台', kind: 'action' },
    { title: '林晚说话', kind: 'dialogue', dialogue: '你每次都这么说。' }
  ])
  return { beats, first: beats.ordered[0], second: beats.ordered[1] }
}

describe('画面四块与 visualDesc 的同步', () => {
  it('写其中一块时 visualDesc 按固定顺序重算', async () => {
    const { beats, first } = await seedBeat()
    await beats.updateBeat(first.id, { visualAction: '擦着收银台' })
    await beats.updateBeat(first.id, { visualGaze: '看向门口' })
    await beats.updateBeat(first.id, { visualDisplacement: '站着' })
    const b = beats.beatById.get(first.id)!
    expect(b.visualAction).toBe('擦着收银台')
    expect(b.visualDesc).toBe('擦着收银台，看向门口，站着')
  })

  it('一次写多块也按 动作 / 表情 / 视线 / 位移 的顺序合成', async () => {
    const { beats, first } = await seedBeat()
    await beats.updateBeat(first.id, {
      visualDisplacement: '坐着',
      visualExpression: '皱眉',
      visualAction: '抬头'
    })
    expect(beats.beatById.get(first.id)!.visualDesc).toBe('抬头，皱眉，坐着')
  })

  it('写整段 visualDesc 时清掉四块，避免旧块回头覆盖整段', async () => {
    const { beats, first } = await seedBeat()
    await beats.updateBeat(first.id, { visualAction: '擦着收银台', visualGaze: '看向门口' })
    await beats.updateBeat(first.id, { visualDesc: '林晚擦着收银台，抬眼看向门口' })
    const b = beats.beatById.get(first.id)!
    expect(b.visualDesc).toBe('林晚擦着收银台，抬眼看向门口')
    expect(b.visualAction).toBeUndefined()
    expect(b.visualExpression).toBeUndefined()
    expect(b.visualGaze).toBeUndefined()
    expect(b.visualDisplacement).toBeUndefined()
  })

  it('四块全清时 visualDesc 也不留空串', async () => {
    const { beats, first } = await seedBeat()
    await beats.updateBeat(first.id, { visualAction: '擦着收银台' })
    await beats.updateBeat(first.id, { visualAction: '' })
    expect(beats.beatById.get(first.id)!.visualDesc).toBeUndefined()
  })

  it('阶段二返回角色四块时按角色落库，visualDesc 用角色行合成', async () => {
    const { beats, first } = await seedBeat()
    await beats.updateBeat(first.id, { visualDesc: '旧的一段话' })
    await beats.applyDetails(
      first.projectId,
      [
        {
          id: first.id,
          perf: {
            林晚: { action: '擦着收银台', expression: '眉头皱起', gaze: '看向门口', displacement: '站着' },
            老周: { gaze: '看向林晚', displacement: '坐着' }
          }
        }
      ],
      (name) => (name === '林晚' ? 'ent_a' : name === '老周' ? 'ent_b' : undefined),
      (id) => (id === 'ent_a' ? '林晚' : id === 'ent_b' ? '老周' : '')
    )
    const b = beats.beatById.get(first.id)!
    expect(b.perf?.ent_a.action).toBe('擦着收银台')
    expect(b.perf?.ent_b.gaze).toBe('看向林晚')
    expect(b.perfText).toBe('林晚站着，擦着收银台，眉头皱起，看向门口；老周坐着，看向林晚')
    expect(b.visualDesc).toBe(b.perfText)
    // 整拍老字段清掉，避免卡片回落到旧描述
    expect(b.visualAction).toBeUndefined()
  })

  it('阶段二再填时保留没提到的角色，只覆盖它返回的那一格', async () => {
    const { beats, first } = await seedBeat()
    const resolve = (name: string) => (name === '林晚' ? 'ent_a' : name === '老周' ? 'ent_b' : undefined)
    const nameOf = (id: string) => (id === 'ent_a' ? '林晚' : id === 'ent_b' ? '老周' : '')
    await beats.applyDetails(
      first.projectId,
      [{ id: first.id, perf: { 林晚: { action: '推门', displacement: '站着' }, 老周: { action: '抬头', displacement: '坐着' } } }],
      resolve,
      nameOf
    )
    await beats.applyDetails(
      first.projectId,
      [{ id: first.id, perf: { 林晚: { action: '低头整理袖口', displacement: '站着' } } }],
      resolve,
      nameOf
    )
    const b = beats.beatById.get(first.id)!
    expect(b.perf?.ent_a.action).toBe('低头整理袖口')
    expect(b.perf?.ent_b.action).toBe('抬头')
    expect(b.perfText).toContain('老周坐着，抬头')
  })

  it('★ 位移没写就承接上一拍的位置，不补固定词', async () => {
    const { beats, first, second } = await seedBeat()
    const resolve = (name: string) => (name === '林晚' ? 'ent_a' : undefined)
    const nameOf = (id: string) => (id === 'ent_a' ? '林晚' : '')
    await beats.applyDetails(
      first.projectId,
      [{ id: first.id, perf: { 林晚: { action: '擦着收银台', displacement: '站在柜台后' } } }],
      resolve,
      nameOf
    )
    await beats.applyDetails(
      first.projectId,
      [{ id: second.id, perf: { 林晚: { action: '抬头' } } }],
      resolve,
      nameOf
    )
    const b = beats.beatById.get(second.id)!
    expect(b.perf?.ent_a.displacement).toBe('站在柜台后')
    expect(b.perfText).toBe('林晚站在柜台后，抬头')
    // 部位不变：上一拍的动作没有被一起带过来
    expect(b.perf?.ent_a.action).toBe('抬头')
  })

  it('★ 没有上一拍位置时留空，不凭空发明站立 / 坐姿', async () => {
    const { beats, second } = await seedBeat()
    const resolve = (name: string) => (name === '林晚' ? 'ent_a' : undefined)
    await beats.applyDetails(
      second.projectId,
      [{ id: second.id, perf: { 林晚: { action: '抬头' } } }],
      resolve,
      (id) => (id === 'ent_a' ? '林晚' : '')
    )
    const b = beats.beatById.get(second.id)!
    expect(b.perf?.ent_a.displacement).toBeUndefined()
    expect(b.perfText).toBe('林晚抬头')
  })

  it('★ 换场不承接上一场的位置', async () => {
    const { beats, first, second } = await seedBeat()
    const resolve = (name: string) => (name === '林晚' ? 'ent_a' : undefined)
    const nameOf = (id: string) => (id === 'ent_a' ? '林晚' : '')
    await beats.updateBeat(first.id, { sceneId: 'sc_a' })
    await beats.updateBeat(second.id, { sceneId: 'sc_b' })
    await beats.applyDetails(
      first.projectId,
      [{ id: first.id, perf: { 林晚: { action: '擦着收银台', displacement: '站在柜台后' } } }],
      resolve,
      nameOf
    )
    await beats.applyDetails(
      first.projectId,
      [{ id: second.id, perf: { 林晚: { action: '抬头' } } }],
      resolve,
      nameOf
    )
    expect(beats.beatById.get(second.id)!.perf?.ent_a.displacement).toBeUndefined()
  })

  it('纯场景镜：模型回的 visualDesc 直接落库，perf 保持为空', async () => {
    const { beats, first } = await seedBeat()
    await beats.applyDetails(
      first.projectId,
      [{ id: first.id, direction: '全景，平视', visualDesc: '雨点砸在玻璃门上，门外的霓虹被水汽糊成一片橙色' }],
      () => undefined,
      () => ''
    )
    const b = beats.beatById.get(first.id)!
    expect(b.visualDesc).toBe('雨点砸在玻璃门上，门外的霓虹被水汽糊成一片橙色')
    expect(b.perf).toBeUndefined()
    expect(b.enriched).toBe(true)
  })

  it('有四块时 visualDesc 不覆盖按角色合成的那一段', async () => {
    const { beats, first } = await seedBeat()
    await beats.applyDetails(
      first.projectId,
      [
        {
          id: first.id,
          perf: { 林晚: { action: '擦着收银台', displacement: '站在柜台后' } },
          visualDesc: '模型顺手多写的一段，应当被忽略'
        }
      ],
      (name) => (name === '林晚' ? 'ent_a' : undefined),
      (id) => (id === 'ent_a' ? '林晚' : '')
    )
    const b = beats.beatById.get(first.id)!
    expect(b.perfText).toBe('林晚站在柜台后，擦着收银台')
    expect(b.visualDesc).toBe(b.perfText)
  })
})
