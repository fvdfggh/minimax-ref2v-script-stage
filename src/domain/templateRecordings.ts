/**
 * 白模预演录像 → 试次（补录）。
 *
 * 录像落在 `<数据目录>/templates/assets/`，文件名自带模板 id 与录制时间：
 *   white_previs_<tplId>_<base36 时间戳>.mp4
 *   white_previs_<tplId>_<base36 时间戳>_f0.png   （首帧静图，可有可无）
 *
 * 试次本该在「录一段」时一起写进库。但早期构建只上传了文件、没写试次
 * （写库失败也一样），录像就成了没人认领的孤儿：卡片上没有 `whiteClip`，
 * 有白模也只剩占位。这里按文件名把孤儿认回来。
 *
 * 纯函数：只认文件名，不碰网络与 store；补录动作与落盘由调用方做。
 * 幂等性也在这里保证 —— 已经在任一试次 `whiteClip` 里出现过的文件不再返回。
 */
import type { ShotTemplate } from './shotTemplate'

export interface RecordedClip {
  tplId: string
  /** 录制时间（文件名里的 base36 时间戳解出的毫秒） */
  at: number
  /** 录像文件名（assets 下的裸文件名） */
  whiteName: string
  /** 首帧静图文件名，没有就缺省 */
  coverName?: string
}

const ASSET_MARKER = '/api/templates/assets/'
/** Date.now().toString(36) 现在是 8 位；放宽到 5–10 位是为了兼容更早/更晚的记录 */
const STAMP = /^[0-9a-z]{5,10}$/
const VIDEO = /^white_previs_(.+)_([0-9a-z]{5,10})\.(mp4|webm|mov|m4v)$/i
const STILL = /^white_previs_(.+)_([0-9a-z]{5,10})_f0\.png$/i
/** 2006 以后、2100 以前的时间戳才算数（排除把 `_f0` 当成时间戳的误拆） */
const MIN_AT = Date.UTC(2006, 0, 1)
const MAX_AT = Date.UTC(2100, 0, 1)

/** 文件名或资产 URL → 裸文件名（试次里存的是 URL，早期可能存过裸名） */
export function assetNameOfFile(urlOrName: string): string {
  const at = urlOrName.indexOf(ASSET_MARKER)
  if (at < 0) return urlOrName.split(/[?#]/)[0]
  return decodeURIComponent(urlOrName.slice(at + ASSET_MARKER.length).split(/[?#]/)[0])
}

function atOf(stamp: string): number | null {
  if (!STAMP.test(stamp)) return null
  const ms = parseInt(stamp, 36)
  if (!Number.isFinite(ms) || ms < MIN_AT || ms >= MAX_AT) return null
  return ms
}

const keyOf = (tplId: string, stamp: string): string => `${tplId}\u0000${stamp}`

export function recordedClips(files: readonly string[]): RecordedClip[] {
  const videos = new Map<string, { tplId: string; at: number; whiteName: string }>()
  const covers = new Map<string, string>()

  for (const name of files) {
    const still = STILL.exec(name)
    if (still) {
      const at = atOf(still[2])
      if (at != null) covers.set(keyOf(still[1], still[2]), name)
      continue
    }
    const video = VIDEO.exec(name)
    if (!video) continue
    const at = atOf(video[2])
    if (at == null) continue
    videos.set(keyOf(video[1], video[2]), { tplId: video[1], at, whiteName: name })
  }

  const out: RecordedClip[] = []
  for (const [key, rec] of videos) {
    out.push({ ...rec, coverName: covers.get(key) })
  }
  return out
}

/**
 * 库里还没认领的录像，按录制时间从旧到新。
 *
 * 两张表都对不上的文件（模板已删、命名不合规）不返回：那是真孤儿，
 * 补录只会给已删除的模板造出一条幽灵试次。
 */
export function unclaimedClips(
  templates: readonly ShotTemplate[],
  files: readonly string[]
): RecordedClip[] {
  const byId = new Map(templates.map((t) => [t.id, t]))
  const out: RecordedClip[] = []
  for (const clip of recordedClips(files)) {
    const tpl = byId.get(clip.tplId)
    if (!tpl) continue
    const claimed = new Set(
      (tpl.trials ?? []).map((t) => assetNameOfFile(t.whiteClip ?? '')).filter(Boolean)
    )
    if (claimed.has(clip.whiteName)) continue
    out.push(clip)
  }
  return out.sort((a, b) => a.at - b.at)
}
