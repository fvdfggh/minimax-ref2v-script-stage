import { describe, expect, it } from 'vitest'
import { emptyTemplate, type ShotTemplate, type TemplateTrial } from './shotTemplate'
import {
  TEMPLATE_VIDEO_STRENGTH,
  applyGateOf,
  beatSubjectsForTemplate,
  clipOfApply,
  isCopyMode,
  stripWhiteCaption,
  trialOfApply,
  usableCountOf,
  useOf,
  useStaleOf,
  videoLabelOf,
  videoRefNote,
  whiteClipLabelOf,
  whiteFrameLabel,
  whiteLabelOf,
  whiteRefCaption,
  whiteTextForBeat
} from './templateApply'
import type { Beat, Entity } from './types'

function tpl(patch: Partial<ShotTemplate> = {}): ShotTemplate {
  return { ...emptyTemplate('prompt'), name: '环绕推近', line: '固定机位，中景，缓推', ...patch }
}

function trial(patch: Partial<TemplateTrial> = {}): TemplateTrial {
  return {
    id: 'tr1',
    line: '',
    frame: '',
    cast: 1,
    prompt: '',
    setup: '',
    verdict: 'unknown',
    faults: [],
    note: '',
    at: 1,
    ...patch
  }
}

describe('作用方式：三种方式落到三处，不是同一次写入的三个选项', () => {
  it('提示词方式不产生素材，参考类方式都是副本', () => {
    expect(isCopyMode('prompt')).toBe(false)
    expect(isCopyMode('video')).toBe(true)
    expect(isCopyMode('white')).toBe(true)
  })

  it('参考视频的默认强度落在"松参考"区间，不会钉住时间轴', () => {
    // 80 是 pack.ts 的 kfVideos / refVideos 分界。标了 actAs: reference 本来
    // 就不会钉，这里再保证一次：别哪天把它调成"强"档，卡片说参考、包里钉帧。
    expect(TEMPLATE_VIDEO_STRENGTH).toBeLessThan(80)
  })
})

describe('门禁：没产物就说不清"卡在哪一步"', () => {
  it('提示词方式只要正文非空就能用', () => {
    expect(applyGateOf(tpl(), 'prompt').ok).toBe(true)
    const empty = applyGateOf(tpl({ line: '   ' }), 'prompt')
    expect(empty.ok).toBe(false)
    expect(empty.reason).toContain('没有正文')
  })

  it('白模模板的正文按槽位现拼，提示词方式照样能用', () => {
    // 白模的 `line` 永远是空的，正文在 composeBrief 里现拼 —— 不能拿 line 判门禁
    expect(applyGateOf(tpl({ kind: 'white', line: '' }), 'prompt').ok).toBe(true)
  })

  it('没有留档成片 → 不许当参考视频，并指到"出片 / 收留档"', () => {
    const gate = applyGateOf(tpl({ trials: [trial()] }), 'video')
    expect(gate.ok).toBe(false)
    expect(gate.reason).toContain('收留档')
  })

  it('没有抽过白模帧 → 不许当参考白模，并指到"抽 3 帧"', () => {
    const gate = applyGateOf(tpl({ trials: [trial({ video: 'a.mp4' })] }), 'white')
    expect(gate.ok).toBe(false)
    expect(gate.reason).toContain('抽 3 帧')
  })

  it('产物齐了就能用', () => {
    const t = tpl({ trials: [trial({ video: 'a.mp4' }), trial({ id: 'tr2', frames: ['x.png'] })] })
    expect(applyGateOf(t, 'video').ok).toBe(true)
    expect(applyGateOf(t, 'white').ok).toBe(true)
  })

  it('试次全判 fail：宁可不给，也不让人把翻车的机位抄进来', () => {
    const t = tpl({ trials: [trial({ video: 'a.mp4', verdict: 'fail' })] })
    const gate = applyGateOf(t, 'video')
    expect(gate.ok).toBe(false)
    expect(gate.reason).toContain('fail')
  })
})

describe('挑试次：优先结论好的，其次没判过的，最后才是空', () => {
  it('pass / usable 压过 unknown，同档取最新的那条', () => {
    const t = tpl({
      trials: [
        trial({ id: 'a', video: 'a.mp4', verdict: 'fail' }),
        trial({ id: 'b', video: 'b.mp4', verdict: 'unknown' }),
        trial({ id: 'c', video: 'c.mp4', verdict: 'usable' }),
        trial({ id: 'd', video: 'd.mp4', verdict: 'pass' })
      ]
    })
    expect(trialOfApply(t, 'video')?.id).toBe('d')
  })

  it('好的被删了也要跳过 fail，只认 unknown', () => {
    const t = tpl({
      trials: [
        trial({ id: 'bad', video: 'bad.mp4', verdict: 'fail' }),
        trial({ id: 'meh', video: 'meh.mp4', verdict: 'unknown' }),
        trial({ id: 'worse', video: 'worse.mp4', verdict: 'fail' })
      ]
    })
    expect(trialOfApply(t, 'video')?.id).toBe('meh')
  })

  it('提示词方式没有试次这一说', () => {
    expect(trialOfApply(tpl({ trials: [trial({ video: 'a.mp4' })] }), 'prompt')).toBeNull()
  })
})

describe('白模参考图要同时点名，否则图进了槽等于白给', () => {
  it('三张按首 / 中 / 尾写进正文，编号取自真实槽位', () => {
    const caption = whiteRefCaption({ name: '环绕推近' }, [
      { pictureN: 12, frame: 0 },
      { pictureN: 13, frame: 1 },
      { pictureN: 14, frame: 2 }
    ], 'zh')
    expect(caption).toContain('<Picture 12>（首帧）')
    expect(caption).toContain('<Picture 14>（尾帧）')
    expect(caption).toContain('「环绕推近」')
    expect(caption).toContain('不沿用灰模外观')
  })

  it('英文只换措辞，标签不动', () => {
    const caption = whiteRefCaption({ name: 'Orbit push-in' }, [
      { pictureN: 7, frame: 0 },
      { pictureN: 8, frame: 2 }
    ], 'en')
    expect(caption).toContain('<Picture 7> (first frame)')
    expect(caption).toContain('<Picture 8> (last frame)')
    expect(caption).toContain('not the grey model look')
  })

  it('一张也给首帧标签，不会写成"第 1 帧"这种废话', () => {
    expect(whiteRefCaption({ name: 'x' }, [{ pictureN: 3, frame: 0 }], 'zh')).toContain('（首帧）')
  })

  it('没有图就不写句子，不留下半截"参考图"', () => {
    expect(whiteRefCaption({ name: 'x' }, [], 'zh')).toBe('')
  })

  it('第 4 张往后按序号兜底', () => {
    expect(whiteFrameLabel(3)).toBe('第 4 帧')
  })
})

describe('参考视频的说明点出灰棚这件事', () => {
  it('中文提醒场景仍需写实，别把灰棚抄进片子', () => {
    const note = videoRefNote({ name: '跟拍' }, 'zh')
    expect(note).toContain('灰棚')
    expect(note).toContain('不占时间轴')
  })
})

describe('重取一次不该留下两套编号', () => {
  it('剥掉上一次落的整行参考句', () => {
    const text =
      '苏禾居中，陆行右侧一步。\n参考图 <Picture 5>（首帧）、<Picture 6>（尾帧）取自模板「围坐」的白模预演：只借机位与人物站位，不沿用灰模外观。'
    expect(stripWhiteCaption(text)).toBe('苏禾居中，陆行右侧一步。')
    expect(stripWhiteCaption(stripWhiteCaption(text))).toBe('苏禾居中，陆行右侧一步。')
  })

  it('用户自己写的、只是碰巧带 <Picture N> 的句子不动', () => {
    const user = '参考图 <Picture 9> 里是场记板，别画进来。'
    expect(stripWhiteCaption(user)).toBe(user)
  })

  it('英文那句也认得出', () => {
    const en =
      'She stands still.\nReference pictures <Picture 7> (first frame) are the white-model previs of template "Orbit": borrow only the camera and the blocking, not the grey model look.'
    expect(stripWhiteCaption(en)).toBe('She stands still.')
  })

  it('空正文不炸', () => {
    expect(stripWhiteCaption('')).toBe('')
  })

  it('素材标签能按模板名认回旧的', () => {
    expect(whiteLabelOf('围坐', 1)).toBe('模板白模·中帧·围坐')
    expect(videoLabelOf('跟拍')).toBe('模板参考·跟拍')
  })
})

describe('白模也能出参考视频：借的是整镜预演，不是三张静帧', () => {
  const white = (patch: Partial<ShotTemplate> = {}) =>
    tpl({ kind: 'white', name: '围坐 · 降镜', line: '', ...patch })

  it('有预演录像就能当参考视频，落的是录像不是成片', () => {
    const t = white({ trials: [trial({ whiteClip: 'http://x/white_previs_1.mp4' })] })
    expect(applyGateOf(t, 'video').ok).toBe(true)
    expect(clipOfApply(trialOfApply(t, 'video'))).toEqual({
      ref: 'http://x/white_previs_1.mp4',
      previs: true
    })
  })

  it('录像与成片都在时优先录像：那才是这条模板自己的画面', () => {
    const t = white({
      trials: [
        trial({ id: 'shoot', video: 'a.mp4' }),
        trial({ id: 'previs', whiteClip: 'http://x/p.mp4' })
      ]
    })
    expect(trialOfApply(t, 'video')?.id).toBe('previs')
  })

  it('没录过预演 → 门禁指到「录一段」，不是让人去收留档', () => {
    const gate = applyGateOf(white(), 'video')
    expect(gate.ok).toBe(false)
    expect(gate.reason).toContain('录一段')
    expect(gate.reason).not.toContain('收留档')
  })

  it('录过的都判 fail 也一样拒绝', () => {
    const gate = applyGateOf(
      white({ trials: [trial({ whiteClip: 'http://x/p.mp4', verdict: 'fail' })] }),
      'video'
    )
    expect(gate.ok).toBe(false)
    expect(gate.reason).toContain('fail')
  })

  it('只落了成片的白模模板也能用：成片同样是这条模板的影像', () => {
    const t = white({ trials: [trial({ video: 'a.mp4' })] })
    expect(clipOfApply(trialOfApply(t, 'video'))).toEqual({ ref: 'a.mp4', previs: false })
  })

  it('提示词模板不会把一条来历不明的录像当成自己的产物', () => {
    const t = tpl({ trials: [trial({ whiteClip: 'http://x/p.mp4' })] })
    expect(trialOfApply(t, 'video')).toBeNull()
    expect(applyGateOf(t, 'video').ok).toBe(false)
  })

  it('预演的说明点明灰模与灰底，别让它被当成"这一镜大概长这样"', () => {
    const note = videoRefNote({ name: '围坐' }, 'zh', true)
    expect(note).toContain('白模预演')
    expect(note).toContain('灰模')
    expect(note).toContain('不占时间轴')
    // 成片那句讲的是灰棚；预演根本没有棚，混用会让用户以为这是 AI 跑的
    expect(note).not.toContain('灰棚')
  })

  it('两种参考视频的素材标签不一样，重取时不会互相摘错', () => {
    expect(whiteClipLabelOf('围坐')).toBe('模板白模录像·围坐')
    expect(whiteClipLabelOf('围坐')).not.toBe(videoLabelOf('围坐'))
  })
})

describe('溯源：只记 id 与版本，模板改过版要标出来', () => {
  it('ver 变了就是过期，没变就不过期', () => {
    const use = useOf({ id: 'tpl_1', ver: 2 }, 'video', 'tr9')
    expect(use).toMatchObject({ id: 'tpl_1', mode: 'video', ver: 2, trialId: 'tr9' })
    expect(useStaleOf({ ver: 2 }, use)).toBe(false)
    expect(useStaleOf({ ver: 3 }, use)).toBe(true)
    expect(useStaleOf(undefined, use)).toBe(false)
  })
})

describe('统计只数现在能点的', () => {
  it('有产物的条数，不是全库条数', () => {
    const list = [
      tpl({ id: 'a', line: 'x' }),
      tpl({ id: 'b', line: 'x', trials: [trial({ video: 'b.mp4' })] }),
      tpl({ id: 'c', line: 'x', trials: [trial({ frames: ['f.png'] })] })
    ]
    expect(usableCountOf(list, 'prompt')).toBe(3)
    expect(usableCountOf(list, 'video')).toBe(1)
    expect(usableCountOf(list, 'white')).toBe(1)
  })
})

/* ------------------- 白模正文落到具体这一拍 ------------------- */

function beat(patch: Partial<Beat> = {}): Beat {
  return {
    id: 'b1',
    projectId: 'p',
    order: 0,
    kind: 'action',
    title: 't',
    entities: [],
    manualFrames: false,
    locked: false,
    enriched: true,
    createdAt: 1,
    updatedAt: 1,
    ...patch
  }
}

function entity(id: string, patch: Partial<Entity> = {}): Entity {
  return {
    id,
    projectId: 'p',
    name: id,
    type: 'character',
    kind: 'non_speaking',
    subjectN: null,
    sx: null,
    pictureN: null,
    voiceDesc: null,
    textDesc: null,
    createdAt: 1,
    updatedAt: 1,
    ...patch
  }
}

function whiteTwo(): ShotTemplate {
  const t = emptyTemplate('white', 2)
  t.name = '双人对峙'
  return t
}

describe('白模正文落到具体这一拍：槽位对主体、机位分栏', () => {
  it('槽位依次换成名字；不写会随切段重排的 <Subject N>', () => {
    const { stage } = whiteTextForBeat(whiteTwo(), ['苏禾', '陆行'])
    expect(stage).toContain('苏禾 站在画面左侧中景')
    expect(stage).toContain('陆行 站在画面右侧中景')
    expect(stage).not.toContain('<Subject ')
  })

  it('本拍人少：多出来的槽位整行删掉，不留指向空气的站位', () => {
    const { stage } = whiteTextForBeat(whiteTwo(), ['苏禾'])
    expect(stage.split('\n').filter((l) => l.includes('画面右侧'))).toHaveLength(0)
    expect(stage).not.toContain('<Subject 2>')
  })

  it('本拍没人：没有站位，机位照样能写', () => {
    const { stage, camera } = whiteTextForBeat(whiteTwo(), [])
    expect(stage).toBe('')
    expect(camera).toContain('摄影机：')
  })

  it('机位单独成段落镜头描述，连续性与站位留在画面描述', () => {
    const { stage, camera } = whiteTextForBeat(whiteTwo(), ['苏禾', '陆行'])
    expect(camera.startsWith('摄影机：')).toBe(true)
    expect(stage).not.toContain('摄影机：')
    expect(stage).toContain('面朝方向与站位在整镜内保持连续')
  })
})

describe('本拍哪些主体能顶替模板的槽位', () => {
  const byId = new Map<string, Entity>([
    ['s', entity('s', { name: '苏禾', kind: 'speaking', subjectN: 1 })],
    ['f', entity('f', { name: '陆行', subjectN: 2 })],
    ['v', entity('v', { name: '旁白', kind: 'speaking', voiceOnly: true })],
    ['sc', entity('sc', { name: '仓库', type: 'scene' })]
  ])

  it('说话人排第一，聚焦主体次之，重复绑定与旁白、场景都不算', () => {
    const b = beat({
      kind: 'dialogue',
      speakerId: 's',
      focusEntityId: 'f',
      entities: ['f', 's', 'v'],
      sceneId: 'sc'
    })
    expect(beatSubjectsForTemplate(b, byId, 'zh')).toEqual(['苏禾', '陆行'])
  })

  it('英文工程取英文名', () => {
    const en = new Map<string, Entity>([['e', entity('e', { name: '苏禾', nameEn: 'Su He' })]])
    expect(beatSubjectsForTemplate(beat({ entities: ['e'] }), en, 'en')).toEqual(['Su He'])
  })
})
