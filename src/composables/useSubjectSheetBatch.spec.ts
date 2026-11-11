/**
 * 主体多选的两种批量出图。
 *
 * 守的是三件容易悄悄出错的事：
 *   1. 一次提交、每个 key 都带 sheetSlot 落点（关页面也由队列写回）；
 *   2. 项目层要用传入的 projectId，不能拿 project.currentId 顶替；
 *   3. 没有组时**先真的落库建组**（组头 = 基模头），再把三视图挂到那个 id 上。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { setDbImpl, setKvImpl } from '@/db'
import { createMemoryDb, createMemoryKv } from '@/db/memory'
import { useRegistryStore } from '@/stores/registry'
import { useImageStore } from '@/stores/images'
import { sheetOf } from '@/domain/refSheet'
import type { Asset, Entity, ID, RefSheet } from '@/domain/types'
import { useSubjectSheetBatch } from './useSubjectSheetBatch'

const PID = 'p-master'

interface SentBatch {
  items: { key: string; prompt: string; refs?: unknown[]; size?: string }[]
  size: string
  task: Record<string, any>
}

const sent: SentBatch[] = []
let replies: Record<string, 'queued' | 'blob' | 'error'> = {}

beforeEach(async () => {
  setActivePinia(createPinia())
  setDbImpl(createMemoryDb())
  setKvImpl(createMemoryKv())
  sent.length = 0
  replies = {}
  await useRegistryStore().load(PID)
  vi.spyOn(useImageStore(), 'generateBatch').mockImplementation(async (items: any, opts: any = {}) => {
    sent.push({ items, size: opts.size ?? '', task: opts.task ?? {} })
    return items.map((it: any) => {
      const how = replies[it.key] ?? 'queued'
      if (how === 'blob') {
        return { key: it.key, blob: new Blob(['IMG'], { type: 'image/png' }) }
      }
      if (how === 'error') return { key: it.key, error: '服务没回这一张' }
      return { key: it.key, queued: true }
    })
  })
})

async function makeChar(
  name: string,
  refSheet: RefSheet = { masterId: null, groups: [], active: null }
): Promise<{ entity: Entity; master: Asset | null }> {
  const registry = useRegistryStore()
  const entity = await registry.addEntity(PID, { name, type: 'character', textDesc: '方脸短发' })
  let master: Asset | null = null
  if (refSheet.masterId === 'AUTO') {
    master = await registry.addSheetImage(PID, entity.id, new Blob(['HEAD']), '基模头')
    refSheet = { ...refSheet, masterId: master.id }
  }
  await registry.updateEntity(entity.id, { refSheet })
  return { entity, master }
}

function bindsOf(i = 0): Record<string, any> {
  return sent[i]?.task?.byKey ?? {}
}

describe('一次性出基模头', () => {
  it('只给还没基模头的角色出图：一次提交、逐张带 sheetSlot 落点', async () => {
    const a = await makeChar('林岚')
    await makeChar('周砚', { masterId: 'AUTO', groups: [], active: null } as RefSheet)
    const out = await useSubjectSheetBatch().run('master', [a.entity.id, secondId()], {
      projectId: PID
    })

    expect(out.queued).toBe(1)
    expect(out.skipped).toEqual(['周砚：已有基模头'])
    expect(sent).toHaveLength(1)
    expect(sent[0].items).toHaveLength(1)
    expect(sent[0].task.noWait).toBe(true)
    expect(sent[0].task.projectId).toBe(PID)
    const bind = Object.values(bindsOf())[0]
    expect(bind).toMatchObject({ to: 'sheetSlot', entityId: a.entity.id, slot: 'master' })
    expect(bind.groupId).toBeUndefined()
    expect(sent[0].items[0].prompt).toContain('head-and-shoulders')
  })

  it('勾了「已有也重出」：两张一起出，旧的基模头当底图并让位', async () => {
    const a = await makeChar('林岚', { masterId: 'AUTO', groups: [], active: null } as RefSheet)
    const b = await makeChar('周砚', { masterId: 'AUTO', groups: [], active: null } as RefSheet)
    const out = await useSubjectSheetBatch().run('master', [a.entity.id, b.entity.id], {
      projectId: PID,
      redo: true
    })
    expect(out.queued).toBe(2)
    expect(sent[0].items).toHaveLength(2)
    const byKey = bindsOf()
    for (const { entity, master } of [a, b]) {
      const key = `master_${entity.id}`
      expect(byKey[key]).toMatchObject({ to: 'sheetSlot', slot: 'master', replaceAssetId: master!.id })
      expect(sent[0].items.find((x) => x.key === key)?.refs).toEqual([
        { projectId: PID, fileName: master!.fileName }
      ])
    }
  })

  it('逐实体版式不同时仍一次提交，逐条带各自尺寸', async () => {
    const a = await makeChar('林岚')
    const b = await makeChar('周砚')
    await useRegistryStore().updateEntity(b.entity.id, {
      compose: { megapixels: 1, ratio: 16 / 9, headProportion: 0.65 }
    })
    const out = await useSubjectSheetBatch().run('master', [a.entity.id, b.entity.id], {
      projectId: PID
    })
    expect(out.queued).toBe(2)
    // 一次提交，不按尺寸拆成多条任务（聚合服务里统一 TE + DiT）
    expect(sent).toHaveLength(1)
    expect(sent[0].items).toHaveLength(2)
    // 逐条 size 不同
    const sizes = new Set(sent[0].items.map((it: any) => it.size))
    expect(sizes.size).toBe(2)
  })

  it('场景 / 道具 / 旁白不参与', async () => {
    const registry = useRegistryStore()
    const a = await makeChar('林岚')
    const scene = await registry.addEntity(PID, { name: '巷口', type: 'scene' })
    const narrator = await registry.addEntity(PID, { name: '旁白', type: 'character', voiceOnly: true })
    const out = await useSubjectSheetBatch().run('master', [a.entity.id, scene.id, narrator.id], {
      projectId: PID
    })
    expect(out.queued).toBe(1)
    expect(sent[0].items).toHaveLength(1)
  })
})

describe('一次性出三视图', () => {
  it('没有组：用基模头先建一组（落库），再把三视图挂到那一组', async () => {
    const a = await makeChar('林岚', { masterId: 'AUTO', groups: [], active: null } as RefSheet)
    const registry = useRegistryStore()
    const out = await useSubjectSheetBatch().run('view', [a.entity.id], { projectId: PID })

    expect(out.queued).toBe(1)
    expect(out.createdGroups).toBe(1)
    const after = sheetOf(registry.entityById.get(a.entity.id)!)
    expect(after.groups).toHaveLength(1)
    expect(after.groups[0].headId).toBe(after.masterId)
    expect(after.groups[0].label).toBe('造型 1')

    expect(sent).toHaveLength(1)
    const bind = Object.values(bindsOf())[0]
    expect(bind).toMatchObject({
      to: 'sheetSlot',
      entityId: a.entity.id,
      slot: 'view',
      groupId: after.groups[0].id
    })
    expect(sent[0].items[0].prompt).toContain('<image1>')
    expect(sent[0].items[0].refs).toEqual([{ projectId: PID, fileName: a.master!.fileName }])
  })

  it('还没有基模头的角色跳过，别悄悄造一个没头的组', async () => {
    const a = await makeChar('林岚')
    const out = await useSubjectSheetBatch().run('view', [a.entity.id], { projectId: PID })
    expect(out.queued).toBe(0)
    expect(out.createdGroups).toBe(0)
    expect(out.skipped[0]).toContain('一次性出基模头')
    expect(sheetOf(useRegistryStore().entityById.get(a.entity.id)!).groups).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('已有组但从头到尾没有基模头：认这一组自己的组头，别退回基模头', async () => {
    const a = await makeChar('林岚')
    const registry = useRegistryStore()
    const head = await registry.addSheetImage(PID, a.entity.id, new Blob(['H']), '组头')
    const gid = 'grp-uploaded'
    await registry.updateEntity(a.entity.id, {
      refSheet: {
        masterId: null,
        groups: [{ id: gid, label: '造型 1', headId: head.id, viewIds: [], createdAt: 1 }],
        active: null
      }
    })
    const out = await useSubjectSheetBatch().run('view', [a.entity.id], { projectId: PID })
    expect(out.queued).toBe(1)
    expect(out.createdGroups).toBe(0)
    expect(bindsOf()[`view_${a.entity.id}_${gid}`].groupId).toBe(gid)
    expect(sent[0].items[0].refs).toEqual([{ projectId: PID, fileName: head.fileName }])
  })

  it('已有组但没三视图：不再建组；已经有三视图的默认跳过，勾了才再加一张', async () => {
    const a = await makeChar('林岚', { masterId: 'AUTO', groups: [], active: null } as RefSheet)
    const registry = useRegistryStore()
    const gid = 'grp-existing'
    await registry.updateEntity(a.entity.id, {
      refSheet: {
        masterId: a.master!.id,
        groups: [{ id: gid, label: '造型 1', headId: a.master!.id, viewIds: [], createdAt: 1 }],
        active: null
      }
    })

    const first = await useSubjectSheetBatch().run('view', [a.entity.id], { projectId: PID })
    expect(first.queued).toBe(1)
    expect(first.createdGroups).toBe(0)
    expect(bindsOf()['view_' + a.entity.id + '_' + gid].groupId).toBe(gid)
    // 模拟队列写完三视图
    const view = await registry.addSheetImage(PID, a.entity.id, new Blob(['V']), '三视图')
    await registry.updateEntity(a.entity.id, {
      refSheet: {
        masterId: a.master!.id,
        groups: [{ id: gid, label: '造型 1', headId: a.master!.id, viewIds: [view.id], createdAt: 1 }],
        active: null
      }
    })

    sent.length = 0
    const skip = await useSubjectSheetBatch().run('view', [a.entity.id], { projectId: PID })
    expect(skip.queued).toBe(0)
    expect(skip.skipped[0]).toContain('每组都已有三视图')
    expect(sent).toHaveLength(0)

    const again = await useSubjectSheetBatch().run('view', [a.entity.id], { projectId: PID, redo: true })
    expect(again.queued).toBe(1)
    expect(bindsOf()['view_' + a.entity.id + '_' + gid].slot).toBe('view')
  })

  it('直连供应商：队列没接手时本地把图写回槽位', async () => {
    const a = await makeChar('林岚', { masterId: 'AUTO', groups: [], active: null } as RefSheet)
    const registry = useRegistryStore()
    vi.spyOn(registry, 'composeGroupAsReference').mockResolvedValue({ id: 'composed' } as Asset)
    // 让所有 key 都走 blob：模拟「不是聚合服务、队列没接手」的那条腿
    vi.mocked(useImageStore().generateBatch).mockImplementation(async (items: any, opts: any = {}) => {
      sent.push({ items, size: opts.size ?? '', task: opts.task ?? {} })
      return items.map((it: any) => ({ key: it.key, blob: new Blob(['V']) }))
    })

    const out = await useSubjectSheetBatch().run('view', [a.entity.id], { projectId: PID })
    expect(out.landed).toBe(1)
    expect(out.queued).toBe(0)
    const after = sheetOf(registry.entityById.get(a.entity.id)!)
    expect(after.groups[0].viewIds).toHaveLength(1)
    expect(registry.sheetAssetById(after.groups[0].viewIds[0])?.label).toBe('三视图')
  })

  it('出图失败只报这一张，不把别的角色连带判死', async () => {
    const a = await makeChar('林岚')
    const b = await makeChar('周砚')
    replies[`master_${b.entity.id}`] = 'error'
    const out = await useSubjectSheetBatch().run('master', [a.entity.id, b.entity.id], { projectId: PID })
    expect(out.queued).toBe(1)
    expect(out.failed).toHaveLength(1)
    expect(out.failed[0]).toContain('周砚')
  })
})

/** 第二个角色的 id：测试里按名字取，别把顺序写死 */
function secondId(): ID {
  return useRegistryStore().entities.find((e) => e.name === '周砚')!.id
}
