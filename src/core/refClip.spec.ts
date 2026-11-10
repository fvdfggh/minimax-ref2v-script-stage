import { describe, expect, it } from 'vitest'
import { clipCanvasSize, pickRecorderMime, refClipFileName } from './refClip'

describe('录制格式选择（纯函数部分）', () => {
  it('优先 mp4，其次退到 webm', () => {
    expect(pickRecorderMime(() => true)).toEqual({
      mime: 'video/mp4;codecs=avc1.42E01E',
      ext: 'mp4'
    })
    expect(pickRecorderMime((m) => m.includes('webm'))).toEqual({
      mime: 'video/webm;codecs=vp9',
      ext: 'webm'
    })
  })

  it('一个都不支持时返回 null，让上层给出明确报错', () => {
    expect(pickRecorderMime(() => false)).toBeNull()
  })
})

describe('切片画布与文件名', () => {
  it('等比缩小且宽高都是偶数', () => {
    expect(clipCanvasSize(1920, 1080, 512)).toEqual([512, 288])
    expect(clipCanvasSize(320, 240, 512)).toEqual([320, 240])
    const [w, h] = clipCanvasSize(1281, 721, 500)
    expect(w % 2).toBe(0)
    expect(h % 2).toBe(0)
    expect(Math.max(w, h)).toBeLessThanOrEqual(502)
  })

  it('切片文件名带序号与扩展名，互不重名', () => {
    const a = refClipFileName('webm', 0)
    const b = refClipFileName('webm', 0)
    expect(a).toMatch(/^refclip_1_.*\.webm$/)
    expect(b).toMatch(/^refclip_1_.*\.webm$/)
    expect(a).not.toBe(b)
    expect(refClipFileName('mp4', 7)).toMatch(/^refclip_8_.*\.mp4$/)
  })
})
