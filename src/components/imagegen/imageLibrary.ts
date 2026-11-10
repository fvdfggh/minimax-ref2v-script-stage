/**
 * 「项目里有哪些图能当出图图源」—— 一个只读汇总层。
 *
 * 为什么单独拎出来：主体参考图、设定图（基模头 / 组头 / 三视图）、场景总图
 * 分散在三套字段里（entity.pictureN、assets.kind='sheet'、assets.kind='plate'），
 * 每个出图入口过去只挑自己认识的那一种，于是「给这一段关键帧借另一个角色的脸」
 * 这种事在哪里都做不了。这里只做一件事：把三类图摊平成同一张清单，
 * 每张图自带「这是谁」（label）和「它在提示词里算哪一类」（kind）。
 *
 * label 必须是**主体名**而不是「第 3 张设定图」：refClause 会把它拼成
 * `<image2> is 林岚`，写错就等于告诉模型换个人。
 */
import { computed } from 'vue'
import { useRegistryStore } from '@/stores/registry'
import type { ImageRef } from '@/stores/images'
import type { Asset, EntityType, ID } from '@/domain/types'

export interface LibraryImage {
  assetId: ID
  url: string
  /** 拼进提示词的"这是谁"，取主体名 */
  title: string
  /** 图块上的小字：参考图 / 设定图 / 场景总图 */
  hint: string
  kind: 'subject' | 'scene' | 'plate'
  ref: ImageRef
  entityId: ID
}

export interface LibraryGroup {
  id: ID
  title: string
  type: EntityType
  images: LibraryImage[]
}

export function useImageLibrary() {
  const registry = useRegistryStore()

  /** 按 <Subject N> 排，和主体登记页同一个顺序 —— 找人时不用换一套记忆 */
  const groups = computed<LibraryGroup[]>(() => {
    const out: LibraryGroup[] = []
    for (const e of registry.sortedEntities) {
      const images: LibraryImage[] = []
      const seen = new Set<ID>()
      const push = (asset: Asset, hint: string, kind: LibraryImage['kind']) => {
        if (seen.has(asset.id)) return
        const url = registry.assetUrl(asset)
        if (!url) return
        seen.add(asset.id)
        images.push({
          assetId: asset.id,
          url,
          title: e.name,
          hint,
          kind,
          ref: { projectId: asset.projectId, fileName: asset.fileName },
          entityId: e.id
        })
      }

      // 场景实体的"参考图"是空镜环境，当场景图用：只借光线氛围，不搬构图
      const main = registry.subjectImageFor(e.id)
      if (main) push(main, e.type === 'scene' ? '场景图' : '参考图', e.type === 'scene' ? 'scene' : 'subject')

      // 设定图原图里既有基模头也有三视图，对人物来说都是"这个人的脸"
      for (const s of registry.sheetAssetsOf(e.id)) push(s, '设定图', 'subject')

      if (e.type === 'scene') {
        const plate = registry.plateFor(e.id)
        if (plate) push(plate, '场景总图', 'plate')
      }

      if (images.length) out.push({ id: e.id, title: e.name, type: e.type, images })
    }
    return out
  })

  const total = computed(() => groups.value.reduce((n, g) => n + g.images.length, 0))

  return { groups, total }
}
