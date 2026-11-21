import { describe, expect, it } from 'vitest'
import { assetNameOfFile, recordedClips, unclaimedClips } from './templateRecordings'
import type { ShotTemplate } from './shotTemplate'

const STAMP = Date.UTC(2026, 10, 17, 21, 35).toString(36)

function tpl(id: string, whiteClips: string[] = []): ShotTemplate {
  return {
    id,
    trials: whiteClips.map((url, i) => ({
      id: `tr_${i}`,
      whiteClip: url
    }))
  } as unknown as ShotTemplate
}

describe('templateRecordings：按文件名认回白模录像', () => {
  it('认出模板 id、时间戳与首帧静图', () => {
    const clips = recordedClips([
      `white_previs_tpl_white_1_${STAMP}.mp4`,
      `white_previs_tpl_white_1_${STAMP}_f0.png`
    ])
    expect(clips).toHaveLength(1)
    expect(clips[0]).toMatchObject({
      tplId: 'tpl_white_1',
      whiteName: `white_previs_tpl_white_1_${STAMP}.mp4`,
      coverName: `white_previs_tpl_white_1_${STAMP}_f0.png`
    })
    expect(clips[0].at).toBe(Date.UTC(2026, 10, 17, 21, 35))
  })

  it('没有首帧静图也能认（早期录制只传了录像）', () => {
    const [clip] = recordedClips([`white_previs_tpl_white_3_${STAMP}.webm`])
    expect(clip.coverName).toBeUndefined()
  })

  it('不合规命名与已删模板的录像都不补', () => {
    expect(recordedClips(['white_previs_foo.mp4', 'other_clip.mp4'])).toEqual([])
    expect(unclaimedClips([tpl('tpl_white_1')], ['white_previs_tpl_gone_mwkqikpl.mp4'])).toEqual([])
  })

  it('已在试次里出现过的录像不重复补', () => {
    const name = `white_previs_tpl_white_1_${STAMP}.mp4`
    const url = `http://127.0.0.1:8787/api/templates/assets/${name}`
    expect(unclaimedClips([tpl('tpl_white_1', [url])], [name])).toEqual([])
    expect(unclaimedClips([tpl('tpl_white_1')], [name])).toHaveLength(1)
  })

  it('多条录像按录制时间从旧到新排', () => {
    const older = (Date.UTC(2026, 10, 17, 21, 35)).toString(36)
    const newer = (Date.UTC(2026, 10, 17, 21, 45)).toString(36)
    const clips = unclaimedClips(
      [tpl('tpl_white_3')],
      [`white_previs_tpl_white_3_${newer}.mp4`, `white_previs_tpl_white_3_${older}.mp4`]
    )
    expect(clips.map((c) => c.at)).toEqual([
      Date.UTC(2026, 10, 17, 21, 35),
      Date.UTC(2026, 10, 17, 21, 45)
    ])
  })

  it('URL 与裸名都能量出文件名', () => {
    expect(assetNameOfFile('http://h/api/templates/assets/a%20b.mp4?x=1')).toBe('a b.mp4')
    expect(assetNameOfFile('a.mp4')).toBe('a.mp4')
    expect(assetNameOfFile('')).toBe('')
  })
})
