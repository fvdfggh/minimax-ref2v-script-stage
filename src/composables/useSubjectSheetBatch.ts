/**
 * 主体多选后的两种批量出图：一次性出基模头 / 一次性出三视图。
 *
 * 和面板里「单张出图」共用同一套语义，不另发明一套：
 *   · 提示词走 images.sheetPrompt（master / view 各取各的字段）；
 *   · 尺寸走该主体的拼接版式（逐实体覆盖 → 范围默认）；
 *   · 落库意图是 sheetSlot 的 HubBind，交给后台队列，跑完自己写回 refSheet
 *     （三视图还会顺手拼参考图）—— 关掉页面 / 刷新都不影响。
 *
 * 两种操作都只认「角色」：场景 / 道具是单张参考图，旁白只有声音，没有设定图组。
 *
 * 「一次性出三视图」里那条默认规则是这次的重点：**角色还没有组时，先用基模头
 * 建一组（headId = 基模头），再往这一组出三视图**。组必须先真的落库，因为
 * 后台队列几分钟后按 groupId 找槽位——只记在浏览器内存里，到时候会找不到。
 */
import { useRegistryStore } from '@/stores/registry'
import { useImageStore, type ImageRef } from '@/stores/images'
import { useProjectStore } from '@/stores/project'
import {
  addGroup,
  addView,
  findGroup,
  headGenSizeOf,
  nextGroupLabel,
  sheetOf,
  viewGenSizeOf
} from '@/domain/refSheet'
import { refClause } from '@/domain/references'
import type { HubBindItem } from '@/domain/hubJob'
import type { Asset, ID } from '@/domain/types'
import { now, uid } from '@/core/id'

export type SheetBatchKind = 'master' | 'view'

export interface SheetBatchOptions {
  /** 素材落库的目标项目（集层 = episode id，项目层 = series id） */
  projectId: ID
  /** 已有基模头 / 已有三视图也照样再出一张（不勾 = 只补缺的） */
  redo?: boolean
}

export interface SheetBatchOutcome {
  /** 交给后台队列、跑完自动入库的张数 */
  queued: number
  /** 没走成队列（远端供应商直连），本地已经写回素材库的张数 */
  landed: number
  /** 没组的角色，用基模头新建了几组 */
  createdGroups: number
  /** 跳过的原因，一条一条写给人看 */
  skipped: string[]
  /** 失败的原因 */
  failed: string[]
}

interface PlanItem {
  key: string
  prompt: string
  refs?: ImageRef[]
  size: string
  entityId: ID
  entityName: string
  slot: 'master' | 'view'
  groupId?: ID
  replaceAssetId?: ID
  label: string
}

function imageRefOf(a: Asset): ImageRef {
  return { projectId: a.projectId, fileName: a.fileName }
}

function bindOf(it: PlanItem): HubBindItem {
  return {
    to: 'sheetSlot',
    entityId: it.entityId,
    slot: it.slot,
    groupId: it.groupId,
    replaceAssetId: it.replaceAssetId,
    label: it.label
  }
}

export function useSubjectSheetBatch() {
  const registry = useRegistryStore()
  const images = useImageStore()
  const project = useProjectStore()

  /** 只有角色（且不是「只有声音」）有设定图组 */
  function characterOf(id: ID) {
    const e = registry.entityById.get(id)
    if (!e || e.type !== 'character' || e.voiceOnly) return null
    return e
  }

  async function planMaster(ids: ID[], redo: boolean) {
    const items: PlanItem[] = []
    const skipped: string[] = []
    for (const id of ids) {
      const e = characterOf(id)
      if (!e) continue
      const s = sheetOf(e)
      const master = registry.sheetAssetById(s.masterId)
      if (master && !redo) {
        skipped.push(`${e.name}：已有基模头`)
        continue
      }
      items.push({
        // key 会拼进后端产物文件名（hub-<jobId>-<key>.png），Windows 不允许冒号
        key: `master_${id}`,
        prompt: images.sheetPrompt(id, 'master'),
        // 重出时把旧基模头放进 images[0]：等价于面板里的「图生图」底图，
        // 保持同一张脸，不要从零重画一个人。
        refs: master ? [imageRefOf(master)] : undefined,
        size: headGenSizeOf(registry.resolveCompose(e)),
        entityId: id,
        entityName: e.name,
        slot: 'master',
        replaceAssetId: master?.id ?? undefined,
        label: '基模头'
      })
    }
    return { items, skipped, createdGroups: 0 }
  }

  async function planViews(ids: ID[], redo: boolean) {
    const items: PlanItem[] = []
    const skipped: string[] = []
    let createdGroups = 0
    for (const id of ids) {
      const e = characterOf(id)
      if (!e) continue
      let s = sheetOf(e)
      const master = registry.sheetAssetById(s.masterId)
      if (!s.groups.length) {
        // 没有组：默认用基模头当组头新建一组（用户没选底图时的那条路）。
        // 要先落库，队列几分钟后按 groupId 找槽位才找得到。
        if (!master) {
          skipped.push(`${e.name}：还没有组、也没有基模头，先点「一次性出基模头」`)
          continue
        }
        s = addGroup(s, {
          id: uid('grp'),
          label: nextGroupLabel(s),
          headId: master.id,
          viewIds: [],
          createdAt: now()
        })
        await registry.setRefSheet(id, s)
        createdGroups += 1
      }
      // 有组就认这一组自己的组头：组可能是拿图库 / 上传的图起的，
      // 角色从头到尾没有基模头也照样能出三视图，不能一律退回基模头。
      const headless = s.groups.filter((g) => !g.headId)
      const targets = s.groups.filter((g) => !!g.headId && (redo || !g.viewIds.length))
      if (!targets.length) {
        skipped.push(
          headless.length
            ? `${e.name}：有 ${headless.length} 组还没有组头`
            : `${e.name}：每组都已有三视图`
        )
        continue
      }
      for (const g of headless) skipped.push(`${e.name} · ${g.label}：这组没有组头`)
      for (const g of targets) {
        const head = registry.sheetAssetById(g.headId)
        if (!head) {
          skipped.push(`${e.name} · ${g.label}：这组没有组头`)
          continue
        }
        const name = (e.nameEn ?? '').trim() || e.name
        const prompt = [
          images.sheetPrompt(id, 'view'),
          refClause([{ label: `${name} · 组头`, kind: 'subject' }], 1)
        ]
          .filter(Boolean)
          .join(' ')
        items.push({
          // 同上：key 只能是文件名安全字符
          key: `view_${id}_${g.id}`,
          prompt,
          refs: [imageRefOf(head)],
          size: viewGenSizeOf(registry.resolveCompose(e)),
          entityId: id,
          entityName: e.name,
          slot: 'view',
          groupId: g.id,
          label: '三视图'
        })
      }
    }
    return { items, skipped, createdGroups }
  }

  /**
   * 直连供应商那条腿：generateBatch 直接把 Blob 交回来，队列没帮我们写库，
   * 这里补一次，口径与 hub.writeAsset 的 sheetSlot 分支保持一致。
   */
  async function landLocally(it: PlanItem, blob: Blob, projectId: ID) {
    const asset = await registry.addSheetImage(projectId, it.entityId, blob, it.label)
    const e = registry.entityById.get(it.entityId)
    if (!e) throw new Error('主体已经不在了')
    const s = sheetOf(e)
    if (it.slot === 'master') {
      await registry.setRefSheet(it.entityId, { ...s, masterId: asset.id })
      const old = it.replaceAssetId
      if (old && old !== asset.id) {
        const after = sheetOf(registry.entityById.get(it.entityId) ?? e)
        const shared =
          after.masterId === old || after.groups.some((g) => g.headId === old || g.viewIds.includes(old))
        if (!shared) await registry.removeAsset(old)
      }
      return
    }
    const g = findGroup(s, it.groupId)
    if (!g) throw new Error('这一组已经不在了')
    await registry.setRefSheet(it.entityId, addView(s, g.id, asset.id))
    // 拼参考图是同一笔收尾；拼不上不把图判丢（跟队列落库一个口径）。
    try {
      await registry.composeGroupAsReference(projectId, it.entityId, g.id, asset.id)
    } catch (err) {
      console.warn('[subject-batch] 三视图已入库，但自动拼接没成功：', err)
    }
  }

  async function run(
    kind: SheetBatchKind,
    ids: ID[],
    opts: SheetBatchOptions
  ): Promise<SheetBatchOutcome> {
    const out: SheetBatchOutcome = {
      queued: 0,
      landed: 0,
      createdGroups: 0,
      skipped: [],
      failed: []
    }
    const redo = !!opts.redo
    const plan = kind === 'master' ? await planMaster(ids, redo) : await planViews(ids, redo)
    out.skipped = plan.skipped
    out.createdGroups = plan.createdGroups
    if (!plan.items.length) return out

    /*
     * 一次多选 = 聚合服务里的一次批量任务。逐实体版式可能不一样，但尺寸只写在
     * 每一条 item 上，绝不能按尺寸拆成好几条任务 —— 拆一次就多装一次 TE（CLIP）
     * 和多装一次 DiT（UNet），16G 卡上这两份权重要互相挤下卡再搬回来。
     * 整批在聚合服务里是：全部 prompt 统一编码 → 全部图统一采样 → 统一解码。
     */
    const items = plan.items
    const byKey: Record<string, HubBindItem> = {}
    for (const it of items) byKey[it.key] = bindOf(it)
    const label = kind === 'master' ? '批量出基模头' : '批量出三视图'
    try {
      const results = await images.generateBatch(
        items.map((it) => ({ key: it.key, prompt: it.prompt, refs: it.refs, size: it.size })),
        {
          size: items[0].size,
          task: {
            label: `${label} ${items.length} 张`,
            byKey,
            projectId: String(opts.projectId),
            episodeName: project.current?.name ?? '',
            noWait: true
          }
        }
      )
      const planned = new Map(items.map((it) => [it.key, it]))
      for (const r of results) {
        const it = planned.get(r.key)
        if (!it) continue
        if (r.queued || r.applied) {
          out.queued += 1
        } else if (r.blob) {
          try {
            await landLocally(it, r.blob, opts.projectId)
            out.landed += 1
          } catch (err) {
            out.failed.push(`${it.entityName}：${err instanceof Error ? err.message : String(err)}`)
          }
        } else {
          out.failed.push(`${it.entityName}：${r.error ?? '没有拿到图'}`)
        }
      }
    } catch (err) {
      out.failed.push(`${items.length} 张：${err instanceof Error ? err.message : String(err)}`)
    }
    return out
  }

  return { run }
}
