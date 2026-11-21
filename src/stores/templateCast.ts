/**
 * 测试班子 store —— 镜头模板页「主体模块」的数据源。
 *
 * 为什么不放 localStorage：参考图是真文件（几 MB），浏览器配额一崩就是
 * "图突然没了，试次结论也就对不上"。所以班子本身走后端 kv（`templateCast`），
 * 图片走 `<数据目录>/templates/assets/`，前端只记文件名。
 *
 * 班子的改动会影响所有模板的提交 prompt（subject_definitions 与 <Picture N>），
 * 所以每次存完都让模板库重拼一遍提示词：手改过的（locked）不动。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { kvGet, kvSet } from '@/db'
import {
  backendDeleteTemplateAsset,
  backendTemplateAssetUrl,
  backendUploadTemplateAsset
} from '@/core/backend'
import { CROWD_ID, defaultCast, newCastMember, peopleOf, type CastRefImage, type TemplateCastMember } from '@/domain/templateCast'

const KV_CAST = 'templateCast.v1'
/** 一个人最多几张参考图：正脸 / 侧面 / 全身（三视图），再多模型也分不清主次 */
export const MAX_REFS_PER_MEMBER = 3

interface StoredCast {
  items: TemplateCastMember[]
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function extOf(file: File | Blob, fallback = 'png'): string {
  const name = (file as File).name ?? ''
  const m = /\.([A-Za-z0-9]{2,5})$/.exec(name)
  if (m) return m[1].toLowerCase()
  const type = (file.type || '').split('/').pop() ?? ''
  return type && type !== 'octet-stream' ? type.replace('+xml', '') : fallback
}

export const useTemplateCastStore = defineStore('templateCast', () => {
  const items = ref<TemplateCastMember[]>(defaultCast())
  const loaded = ref(false)
  const loading = ref(false)
  const error = ref('')

  const people = computed(() => peopleOf(items.value))
  const crowd = computed(() => items.value.find((m) => m.id === CROWD_ID) ?? null)
  const missingRefCount = computed(() => people.value.filter((m) => !m.refs.length).length)

  async function load(force = false): Promise<void> {
    if (loading.value) return
    if (loaded.value && !force) return
    loading.value = true
    error.value = ''
    try {
      const saved = await kvGet<StoredCast | null>(KV_CAST, null)
      const rows = Array.isArray(saved?.items) ? saved.items : null
      if (rows?.length) {
        // 内置成员补全字段：老数据可能没有 refs / note
        items.value = rows.map((m) => ({
          ...m,
          refs: Array.isArray(m.refs) ? m.refs : [],
          heightM: Number(m.heightM) || 1.68,
          color: m.color || '#9aa3b2'
        }))
      } else {
        items.value = defaultCast()
      }
      loaded.value = true
    } catch (e) {
      // 后端没起时别把界面清空：用内置班子照常能测模板
      error.value = e instanceof Error ? e.message : String(e)
      if (!loaded.value) items.value = defaultCast()
    } finally {
      loading.value = false
    }
  }

  async function persist(): Promise<void> {
    try {
      await kvSet(KV_CAST, { items: clone(items.value) })
      error.value = ''
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
      throw e
    }
  }

  /**
   * 改一个成员：只覆盖传进来的字段，其余保持。
   *
   * `clearEn` 是给「界面上先把中文改完了、再回头落库」的调用方用的：
   * 那种情况下对象里的中文已经是新值，上面那条「比较出变化才清英文」的
   * 规则永远看不到差异，只能由调用方点名作废哪几栏英文。
   */
  async function patch(
    id: string,
    next: Partial<TemplateCastMember>,
    opts: { clearEn?: Array<keyof TemplateCastMember> } = {}
  ): Promise<void> {
    const index = items.value.findIndex((m) => m.id === id)
    if (index < 0) return
    const current = items.value[index]
    const merged: TemplateCastMember = { ...current, ...next, refs: next.refs ?? current.refs }
    /*
     * 中文改了、英文没跟着给 → 旧英文作废。
     *
     * 主体英文是「这个人」的属性，跨模板复用；它和中文必须说同一件事。
     * 不清掉的话，用户改完外观、下一条模板仍会拿旧英文去跑 —— 界面上看着改了，
     * 出片还是老样子。清掉之后提交前会重新译这一条，代价最小也最不容易出错。
     */
    const pairs: Array<[keyof TemplateCastMember, keyof TemplateCastMember]> = [
      ['name', 'nameEn'],
      ['look', 'lookEn'],
      ['wear', 'wearEn'],
      ['voice', 'voiceEn']
    ]
    for (const [zh, en] of pairs) {
      const changedZh = next[zh] !== undefined && next[zh] !== current[zh]
      const gaveEn = next[en] !== undefined
      if (changedZh && !gaveEn) delete (merged as unknown as Record<string, unknown>)[en as string]
    }
    for (const en of opts.clearEn ?? []) {
      delete (merged as unknown as Record<string, unknown>)[en as string]
    }
    items.value[index] = merged
    await persist()
  }

  async function add(): Promise<TemplateCastMember> {
    const member = newCastMember(people.value.length + 1)
    // 插在人群前面：人群永远是列表最后一个，它不进正片
    const at = items.value.findIndex((m) => m.id === CROWD_ID)
    items.value = at < 0 ? [...items.value, member] : [...items.value.slice(0, at), member, ...items.value.slice(at)]
    await persist()
    return member
  }

  async function remove(id: string): Promise<boolean> {
    if (id === CROWD_ID) return false
    if (people.value.length <= 1) return false
    const member = items.value.find((m) => m.id === id)
    // 先删图再删人：否则文件会永远留在 templates/assets 里没人认领
    for (const ref of member?.refs ?? []) {
      await backendDeleteTemplateAsset(ref.fileName).catch(() => undefined)
    }
    items.value = items.value.filter((m) => m.id !== id)
    await persist()
    return true
  }

  /* ------------------------------ 参考图 ------------------------------ */

  function refUrl(ref: CastRefImage): string {
    return backendTemplateAssetUrl(ref.fileName)
  }

  async function putBlob(memberId: string, blob: Blob, label: string, from: CastRefImage['from'], source?: string): Promise<CastRefImage | null> {
    const member = items.value.find((m) => m.id === memberId)
    if (!member) return null
    if (member.refs.length >= MAX_REFS_PER_MEMBER) return null
    const fileName = `cast_${memberId}_${Date.now().toString(36)}.${extOf(blob)}`
    await backendUploadTemplateAsset(fileName, blob)
    const ref: CastRefImage = { id: `r_${Date.now().toString(36)}`, fileName, label, at: Date.now(), from, source }
    await patch(memberId, { refs: [...member.refs, ref] })
    return ref
  }

  /** 上传一张：直接落模板资产目录 */
  async function uploadRef(memberId: string, file: File): Promise<CastRefImage | null> {
    return putBlob(memberId, file, file.name.replace(/\.[^.]+$/, ''), 'upload')
  }

  /** 刚生成出来的一张（AI 定妆照）：同样落在模板资产目录，来源记 upload */
  async function addBlobRef(memberId: string, blob: Blob, label: string): Promise<CastRefImage | null> {
    return putBlob(memberId, blob, label, 'upload')
  }

  /**
   * 从本集主体借一张。
   *
   * 是**复制**不是引用：项目素材可能随那一集一起被删，模板库不能因为
   * 某一集删了就丢掉测试班子的脸。所以先取回字节，再存进模板资产目录。
   */
  async function borrowRef(memberId: string, url: string, label: string, source: string): Promise<CastRefImage | null> {
    const resp = await fetch(url, { cache: 'no-store' })
    if (!resp.ok) throw new Error(`取不到这张图（HTTP ${resp.status}）`)
    return putBlob(memberId, await resp.blob(), label, 'project', source)
  }

  async function removeRef(memberId: string, refId: string): Promise<void> {
    const member = items.value.find((m) => m.id === memberId)
    if (!member) return
    const ref = member.refs.find((r) => r.id === refId)
    if (!ref) return
    await patch(memberId, { refs: member.refs.filter((r) => r.id !== refId) })
    await backendDeleteTemplateAsset(ref.fileName).catch(() => undefined)
  }

  /** 有多少条模板用到了这个成员 —— 删人之前先让人知道影响面 */
  function usageOf(memberId: string, used: string[]): number {
    return used.filter((id) => id === memberId).length
  }

  return {
    items,
    people,
    crowd,
    loaded,
    loading,
    error,
    missingRefCount,
    load,
    persist,
    patch,
    add,
    remove,
    refUrl,
    uploadRef,
    addBlobRef,
    borrowRef,
    removeRef,
    usageOf
  }
})
