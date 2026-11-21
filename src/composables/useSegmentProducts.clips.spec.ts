import { describe, expect, it } from 'vitest'
import { clipsOfRun, newestWholeFilmJob } from './useSegmentProducts'
import type { RunOutput } from '@/domain/runJob'

function out(partial: Partial<RunOutput>): RunOutput {
  return {
    kind: 'video',
    filename: 'episode.mp4',
    subfolder: 'job-1',
    type: 'output',
    url: '/api/run/file?job=job-1&name=episode.mp4',
    ...partial
  }
}

describe('clipsOfRun：一次运行该给剧本台留哪些成片', () => {
  it('单段产物按 segNN 收', () => {
    const picks = clipsOfRun(
      [out({ filename: 'seg01.mp4', segments: [0] }), out({ filename: 'seg04.mp4', segments: [3] })],
      true
    )
    expect(picks).toEqual([
      { key: 'seg01', label: 'seg01', kind: 'segment', filename: 'seg01.mp4' },
      { key: 'seg04', label: 'seg04', kind: 'segment', filename: 'seg04.mp4' }
    ])
  })

  it('整集运行：没有 segments 的那份是整片，键固定 full', () => {
    const picks = clipsOfRun(
      [out({ filename: 'episode.mp4' }), out({ filename: 'episode.wav', kind: 'audio' })],
      true
    )
    expect(picks).toEqual([
      { key: 'full', label: '整片', kind: 'full', filename: 'episode.mp4' }
    ])
  })

  it('选择运行：合并片只覆盖被勾的段，不能当整片收', () => {
    const picks = clipsOfRun(
      [out({ filename: 'episode.mp4' }), out({ filename: 'seg02.mp4', segments: [1] })],
      false
    )
    expect(picks).toEqual([
      { key: 'seg02', label: 'seg02', kind: 'segment', filename: 'seg02.mp4' }
    ])
  })

  it('图片 / 音频、没有文件名的条目一律不收', () => {
    expect(
      clipsOfRun(
        [
          out({ kind: 'image', filename: 'frame.png' }),
          out({ kind: 'audio', filename: 'episode.wav' }),
          out({ filename: '' })
        ],
        true
      )
    ).toEqual([])
  })
})

describe('newestWholeFilmJob：整片只跟最近一版整集运行', () => {
  function job(partial: {
    id: string
    status?: string
    episodeId?: string
    onlySegments?: number[]
    outputs?: RunOutput[]
  }) {
    return {
      id: partial.id,
      status: partial.status ?? 'done',
      episodeId: partial.episodeId ?? 'ep1',
      onlySegments: partial.onlySegments,
      outputs: partial.outputs ?? [out({ filename: `${partial.id}.mp4` })]
    }
  }

  it('整片只认最新那一版整集运行（jobs 最新在前）', () => {
    const got = newestWholeFilmJob([job({ id: 'v2' }), job({ id: 'v1' })], 'ep1')
    expect(got?.id).toBe('v2')
  })

  it('选择运行（onlySegments 非空）不算整集', () => {
    const got = newestWholeFilmJob(
      [job({ id: 'sel', onlySegments: [0, 1] }), job({ id: 'whole' })],
      'ep1'
    )
    expect(got?.id).toBe('whole')
  })

  it('只跑了段、没有整片的任务不算', () => {
    const got = newestWholeFilmJob(
      [
        job({ id: 'segOnly', outputs: [out({ filename: 'seg01.mp4', segments: [0] })] }),
        job({ id: 'whole' })
      ],
      'ep1'
    )
    expect(got?.id).toBe('whole')
  })

  it('只看这一集、只看跑完的任务', () => {
    expect(
      newestWholeFilmJob([job({ id: 'other', episodeId: 'ep2' })], 'ep1')
    ).toBeNull()
    expect(
      newestWholeFilmJob([job({ id: 'running', status: 'running' })], 'ep1')
    ).toBeNull()
  })
})
