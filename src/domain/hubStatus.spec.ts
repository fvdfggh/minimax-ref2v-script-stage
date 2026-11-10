/**
 * 聚合队列读数的口径。
 *
 * 这一组断言守的是"别让界面说谎"：排队时间要算进去、没有可信百分比时不编百分比、
 * 以及最容易漏的那一条 —— **图跑完了但还没变成素材**。那几张字节已经在地盘上，
 * 素材列表里却查不到；不写出来，用户只会说"生成了却没看见"。
 */
import { describe, expect, it } from 'vitest'
import {
  HUB_KIND_LABEL,
  hubDetailOf,
  hubDetailTone,
  hubDurationLabel,
  hubProductLabel,
  hubStatusOf,
  runningPhaseLabel
} from './hubStatus'
import type { HubJob } from './hubJob'

function job(over: Partial<HubJob> = {}): HubJob {
  return {
    id: 'j1',
    kind: 'image-batch',
    label: '批量出图 3 张',
    hubBase: 'http://127.0.0.1:8790',
    path: '/v1/images/generations',
    refCount: 0,
    projectId: 'p1',
    episodeId: 'e1',
    episodeName: '第 1 集',
    bind: null,
    status: 'queued',
    error: '',
    outputs: [],
    text: '',
    progress: { phaseLabel: '', updatedAt: 0 },
    logs: [],
    submittedAt: 1000,
    startedAt: null,
    endedAt: null,
    ms: 0,
    timeoutSec: 1800,
    queuePosition: 0,
    applied: false,
    appliedAt: null,
    ...over
  }
}

describe('hubStatus', () => {
  it('排队中把排位说清楚，而不是含糊的"处理中"', () => {
    expect(hubDetailOf(job({ status: 'queued', queuePosition: 3 }))).toBe('排队中 · 第 3 位')
    // 后端没给排位时不能显示"第 0 位"
    expect(hubDetailOf(job({ status: 'queued', queuePosition: 0 }))).toBe('排队中 · 第 1 位')
  })

  it('正在跑时照抄后端的阶段话术，不自己编百分比', () => {
    expect(
      hubDetailOf(job({ status: 'running', progress: { phaseLabel: '正在装模型', updatedAt: 1 } }))
    ).toBe('正在装模型')
    expect(HUB_KIND_LABEL['image-batch']).toBe('一批图')
  })

  it('状态已翻成在跑、话术还是下单时那句占位 → 不能继续报"排队中"', () => {
    // 后端只在阶段真变了才写 updatedAt，所以下单那一刻是 { 排队中, updatedAt: 0 }
    const stale = job({ status: 'running', progress: { phaseLabel: '排队中', updatedAt: 0 } })
    expect(runningPhaseLabel(stale)).toBe('正在生成')
    expect(hubDetailOf(stale)).toBe('正在生成')
  })

  it('跑完但还没入库 → 警告色 + 一句人话（这一条最容易被漏掉）', () => {
    const j = job({
      status: 'done',
      bind: { one: { to: 'generatedImage', kind: 'plate', refId: 's1' } },
      outputs: [{ key: 's1', kind: 'image', filename: 'a.png', mime: 'image/png', bytes: 1, url: '/x' }]
    })
    expect(hubDetailOf(j)).toBe('跑完了，还没登记进素材库')
    expect(hubDetailTone(j)).toBe('warn')
    // 打勾之后就正常报产物
    expect(hubDetailOf({ ...j, applied: true })).toBe('1 张图')
    expect(hubDetailTone({ ...j, applied: true })).toBe('ok')
  })

  it('入库失败时把原因顶在最前面（比"跑完了"更要紧）', () => {
    const j = job({ status: 'done', bind: { one: { to: 'keyframe', beatId: 'b1' } }, applied: false })
    expect(hubDetailOf(j, '这一张没找到对应的片段')).toBe('这一张没找到对应的片段')
    expect(hubDetailTone(j, '这一张没找到对应的片段')).toBe('warn')
  })

  it('失败的错误优先于一切', () => {
    const j = job({ status: 'error', error: '聚合服务没认这个 size' })
    expect(hubDetailOf(j)).toBe('聚合服务没认这个 size')
    expect(hubDetailTone(j)).toBe('err')
    expect(hubStatusOf(j).text).toBe('失败')
  })

  it('排队时间算进耗时里：排 8 分钟 + 跑 30 秒不该显示成 30 秒', () => {
    // 后端给的是毫秒时间戳（hubwatch.now_ms）
    expect(hubDurationLabel(job({ status: 'queued', submittedAt: 1000 }), 208000)).toBe('排队 3 分 27 秒')
    // 开跑了就从开跑那一刻算，前面的排队已经由「排队中 · 第 N 位」说过
    expect(
      hubDurationLabel(job({ status: 'running', submittedAt: 1000, startedAt: 104000 }), 208000)
    ).toBe('1 分 44 秒')
    // 结束：用 endedAt，不再跟着时钟走
    expect(
      hubDurationLabel(
        job({ status: 'done', submittedAt: 1000, startedAt: 104000, endedAt: 134000 }),
        999999
      )
    ).toBe('30s')
  })

  it('文本任务看正文，不看文件数', () => {
    const t = job({ kind: 'text', status: 'done', applied: true })
    expect(hubProductLabel({ ...t, text: '{"shots":[]}' })).toBe('已拿到正文')
    expect(hubProductLabel({ ...t, text: '' })).toBe('没有正文')
  })

  it('取消掉的这一跑不会有产物，别写成"0 个文件"当成功', () => {
    const c = job({ status: 'cancelled' })
    expect(hubDetailOf(c)).toBe('已取消，这一跑的产物没有入库')
    expect(hubDetailTone(c)).toBe('warn')
  })

  it('音色三种任务各有各的说法，不能都显示成"图像"', () => {
    expect(HUB_KIND_LABEL.voice).toBe('配音')
    expect(HUB_KIND_LABEL['voice-design']).toBe('音色候选')
    expect(HUB_KIND_LABEL['voice-fix']).toBe('固化音色')

    expect(hubProductLabel(job({ kind: 'voice', status: 'done' }))).toBe('没有音频')
    expect(
      hubProductLabel(
        job({
          kind: 'voice',
          status: 'done',
          outputs: [{ key: '', kind: 'audio', filename: 'a.wav', mime: 'audio/wav', bytes: 1, url: '/x' }]
        })
      )
    ).toBe('一段配音')

    const design = job({ kind: 'voice-design', status: 'done', applied: true })
    expect(hubProductLabel(design)).toBe('没有候选')
    expect(hubDetailOf(design)).toBe('候选好了，去主体抽屉里试听')

    expect(
      hubProductLabel(
        job({
          kind: 'voice-fix',
          status: 'done',
          applied: true,
          result: { id: 'pack-1', desc: '', seed: 1, sample: 'c', text: 't', bytes: 1, fixedAt: 1, cached: false }
        })
      )
    ).toBe('音色包 pack-1')
  })
})
