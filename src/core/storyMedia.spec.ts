import { describe, expect, it } from 'vitest'
import {
  assetKindOf,
  extOfName,
  fitSize,
  framePlan,
  safeStoryFileName,
  validateStoryFile,
  videoFrameBudget,
  MAX_ASSET_COUNT,
  MAX_TOTAL_FRAMES,
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
  VIDEO_FRAME_COUNT
} from './storyMedia'

/** 只测纯函数：canvas / <video> 那部分只在真实浏览器里跑，vitest 环境没有 DOM */
const f = (name: string, type = '', size = 1024) =>
  ({ name, type, size }) as Pick<File, 'name' | 'type' | 'size'>

describe('素材扩展名与类型判定', () => {
  it('取小写扩展名，没点就返回空', () => {
    expect(extOfName('片段.MP4')).toBe('mp4')
    expect(extOfName('a.b.c.png')).toBe('png')
    expect(extOfName('没有扩展名')).toBe('')
  })

  it('中文名 / 空 mime 也能按扩展名认出来', () => {
    expect(assetKindOf(f('巷战参考.mp4'))).toBe('video')
    expect(assetKindOf(f('分镜.webm'))).toBe('video')
    expect(assetKindOf(f('海报.JPEG'))).toBe('image')
    expect(assetKindOf(f('无后缀', 'video/mp4'))).toBe('video')
    expect(assetKindOf(f('无后缀', 'image/png'))).toBe('image')
    expect(assetKindOf(f('脚本.txt'))).toBeNull()
  })

  it('生成的文件名只含 ASCII 安全字符，且两次不重名', () => {
    const a = safeStoryFileName(f('中文 名字 & 空格.mp4'))
    const b = safeStoryFileName(f('中文 名字 & 空格.mp4'))
    expect(a).toMatch(/^story_[0-9a-z]+\.mp4$/)
    expect(b).toMatch(/^story_[0-9a-z]+\.mp4$/) // 同扩展名
    expect(a).not.toBe(b)
    expect(safeStoryFileName(f('x.exe'))).toMatch(/\.bin$/)
    // 后端 SAFE_FILE_RE 的口径
    expect(/^[A-Za-z0-9._-]{1,128}$/.test(a)).toBe(true)
  })
})

describe('上传校验', () => {
  it('正常图片 / 视频放行', () => {
    expect(validateStoryFile(f('a.png', 'image/png'), 0)).toBeNull()
    expect(validateStoryFile(f('b.mp4', 'video/mp4'), 1)).toBeNull()
  })

  it('不支持的类型、超大小、超数量都给中文原因', () => {
    expect(validateStoryFile(f('a.txt'), 0)).toContain('不支持')
    expect(validateStoryFile(f('a.png', 'image/png', MAX_IMAGE_BYTES + 1), 0)).toContain('MB')
    expect(validateStoryFile(f('a.mp4', 'video/mp4', MAX_VIDEO_BYTES + 1), 0)).toContain('MB')
    expect(validateStoryFile(f('a.png', 'image/png'), MAX_ASSET_COUNT)).toContain('最多')
  })
})

describe('缩图尺寸', () => {
  it('等比缩小、不放大，最长边贴合上限', () => {
    expect(fitSize(1600, 900, 768)).toEqual([768, 432])
    expect(fitSize(900, 1600, 768)).toEqual([432, 768])
    expect(fitSize(320, 180, 768)).toEqual([320, 180])
  })

  it('0 宽高不会产出非法 canvas 尺寸', () => {
    expect(fitSize(0, 0, 768)).toEqual([1, 1])
  })
})

describe('视频抽帧时间点', () => {
  it(`默认 ${VIDEO_FRAME_COUNT} 帧，严格递增，首尾各留 5% 余量`, () => {
    const times = framePlan(10, VIDEO_FRAME_COUNT)
    expect(times).toHaveLength(VIDEO_FRAME_COUNT)
    expect(times[0]).toBeCloseTo(0.5)
    expect(times.at(-1)).toBeCloseTo(9.5)
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1])
  })

  it('单帧取中间；短片 / 非有限时长只取第 0 帧', () => {
    expect(framePlan(10, 1)).toEqual([5])
    expect(framePlan(0.1, 6)).toEqual([0])
    expect(framePlan(Infinity, 6)).toEqual([0])
    expect(framePlan(Number.NaN, 6)).toEqual([0])
  })

  it('帧数收敛到 1~12，不会把 0 帧数当成合法输入', () => {
    expect(framePlan(10, 0)).toHaveLength(1)
    expect(framePlan(10, 99)).toHaveLength(12)
  })
})

describe('多素材帧数预算', () => {
  it(`总画面数不超过 ${MAX_TOTAL_FRAMES} 张`, () => {
    for (const videos of [1, 2, 3, 4, 5, 6, 8]) {
      for (const images of [0, 2, 5]) {
        const per = videoFrameBudget(videos, images)
        expect(videos * per + images, `v=${videos} i=${images}`).toBeLessThanOrEqual(MAX_TOTAL_FRAMES)
      }
    }
  })

  it('单条视频仍用满 6 帧；素材多时压到 4 / 3 / 2 帧', () => {
    expect(videoFrameBudget(1, 0)).toBe(VIDEO_FRAME_COUNT)
    expect(videoFrameBudget(4, 0)).toBe(6)
    expect(videoFrameBudget(5, 0)).toBe(4)
    expect(videoFrameBudget(8, 0)).toBe(3)
    expect(videoFrameBudget(8, 8)).toBe(2)
  })

  it('再挤也保 2 帧；没有视频时不改变图片', () => {
    expect(videoFrameBudget(20, 0)).toBe(2)
    expect(videoFrameBudget(0, 3)).toBe(VIDEO_FRAME_COUNT)
  })
})
