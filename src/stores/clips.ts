/**
 * 成片留档：把交付的成片**在剧本台留一份**。
 *
 * 为什么不能只留链接：段片段与整片都在 ComfyUI 那台机器的 output / 缓存里，
 * 那套目录不归剧本台管 —— 换一版工作流、清一次缓存、改了段时间线重跑，
 * 旧片就被顶成 stale 甚至删掉；换台机器打开项目，链接直接 404。而"这一集的
 * 成片"是交付物本身，得跟项目一起活着。
 *
 * 留档是**覆盖**语义：键相同就替换文件（seg01 永远是那一份最新的），
 * 不做版本堆叠 —— 否则每导一次就多一份几百兆的 mp4，磁盘先爆。
 *
 * 而「同一份来源原样再存一次」是**幂等**：后端看出处没变且本地文件还在就
 * 跳过，不下载、不刷 at、不写 clips.json。前端每次刷新页面都会重扫历史
 * 任务，靠这条才不会每进一次就搬一遍。用户显式重留传 force。
 *
 * 键的约定（后端按 ASCII 清洗，这里只用它们）：
 *   `seg01` / `seg01-seg03`  —— 逐段 / 连段导出的文件，按文件名去扩展名
 *   `full`                   —— 整片
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import {
  backendArchiveClips,
  backendClipUrl,
  backendDeleteClip,
  backendListClips,
  type ArchivedClip,
  type ClipSource
} from '@/core/backend'

/** 整片的键：唯一一份，重留即覆盖 */
export const FULL_CLIP_KEY = 'full'

/** 从 ComfyUI 的文件名推留档键：`seg01.mp4` → `seg01` */
export function clipKeyOf(fileName: string): string {
  const base = String(fileName || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop() ?? ''
  return base.replace(/\.[A-Za-z0-9]{1,6}$/, '') || 'clip'
}

export const useClipsStore = defineStore('clips', () => {
  const items = ref<ArchivedClip[]>([])
  const loading = ref(false)
  const archiving = ref(false)
  /** 最近一次留档里失败的条目：不能吞掉，用户以为留好了最糟 */
  const lastFailed = ref<Array<{ key: string; reason: string }>>([])
  const error = ref('')
  /** 当前 items 属于哪个项目：切项目/切集时不能拿旧的去渲染 */
  const projectId = ref('')

  const count = computed(() => items.value.length)
  const totalBytes = computed(() => items.value.reduce((n, x) => n + (x.bytes || 0), 0))

  const byKey = computed(() => {
    const map = new Map<string, ArchivedClip>()
    for (const it of items.value) map.set(it.key, it)
    return map
  })

  /** 按段号排：seg01、seg02……整片永远在最后一个 */
  const ordered = computed(() =>
    [...items.value].sort((a, b) => {
      if (a.kind === 'full' && b.kind !== 'full') return 1
      if (b.kind === 'full' && a.kind !== 'full') return -1
      return a.key.localeCompare(b.key, 'zh-Hans-CN', { numeric: true })
    })
  )

  async function load(pid: string): Promise<void> {
    if (!pid) {
      items.value = []
      projectId.value = ''
      return
    }
    loading.value = true
    error.value = ''
    try {
      items.value = await backendListClips(pid)
      projectId.value = pid
    } catch (err) {
      // 后端没起 / 老版本后端没有这个接口：留档面板显示为空即可，不要拦页面
      error.value = err instanceof Error ? err.message : String(err)
      items.value = []
      projectId.value = pid
    } finally {
      loading.value = false
    }
  }

  /**
   * @param force 跳过后端幂等、强制重新拉一份。只给用户显式点的「留档 /
   *              导出」用；自动留档必须走幂等，否则每进一次页面就重搬一遍。
   */
  async function archive(
    pid: string,
    sources: ClipSource[],
    force = false
  ): Promise<ArchivedClip[]> {
    if (!pid || !sources.length) return []
    archiving.value = true
    lastFailed.value = []
    try {
      const res = await backendArchiveClips(pid, sources, force)
      items.value = res.items ?? []
      projectId.value = pid
      lastFailed.value = res.failed ?? []
      return res.saved ?? []
    } finally {
      archiving.value = false
    }
  }

  async function remove(pid: string, key: string): Promise<void> {
    if (!pid) return
    items.value = await backendDeleteClip(pid, key)
    projectId.value = pid
  }

  function urlOf(key: string): string {
    const pid = projectId.value
    return pid && key ? backendClipUrl(pid, key) : ''
  }

  function reset(): void {
    items.value = []
    projectId.value = ''
    loading.value = false
    archiving.value = false
    lastFailed.value = []
    error.value = ''
  }

  return {
    items,
    ordered,
    byKey,
    count,
    totalBytes,
    loading,
    archiving,
    lastFailed,
    error,
    projectId,
    load,
    archive,
    remove,
    urlOf,
    reset
  }
})
