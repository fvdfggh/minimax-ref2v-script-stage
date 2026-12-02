import { describe, expect, it } from 'vitest'
import {
  applyTemplateToApi,
  buildUpscaleMode,
  disableDirectorLivePreview,
  estimateUpscaleSize,
  groupNodesByBranch,
  modelBranchesOf,
  modelExtrasOf,
  modelKnobsOf,
  modelPortOfChoice,
  nodeKeysById,
  passModelKnobsOf,
  parseApiWorkflow,
  upgradeUint8CreateVideo,
  upscaleValuesFromApi,
  valuesFromApi
} from './workflow'
import type { ApiWorkflow } from './workflow'

/**
 * 测试用工作流：刻意复刻真实工作流的两个坑
 *   1. 导演节点 width/height 是基座尺寸，不该出现在参数卡片里
 *   2. 放大节点的 mode 是 COMFY_DYNAMICCOMBO_V3 —— 主键放字符串，
 *      子参数平铺成 mode.*（写成嵌套 dict 会让 ComfyUI 收不到 mode）
 */
const api: ApiWorkflow = {
  '39': {
    class_type: 'ComfyMiniMaxH3DirectorOpt',
    inputs: { width: 864, height: 480, timeline_data: '{}', steps: 3 }
  },
  '41': {
    class_type: 'MiniMaxH3LatentUpscaleModelOpt',
    inputs: {
      model_name: 'minimax_h3_latent_upscaler_3d_fp16.safetensors',
      mode: 'megapixels',
      'mode.megapixels': 1,
      align: 32,
      enable_temporal_chunking: true,
      force_unload: true,
      device: 'cuda',
      precision: 'fp16'
    }
  },
  '2': {
    class_type: 'CLIPLoader',
    inputs: { clip_name: 'qwen3vl.safetensors', type: 'minimax', device: 'default' }
  },
  '4': {
    class_type: 'LoraLoaderModelOnly',
    inputs: { model: ['1', 0], lora_name: 'turbo.safetensors', strength_model: 0.75 }
  }
}

describe('parseApiWorkflow', () => {
  it('跳过渡演节点与连线，只留可配参数', () => {
    const nodes = parseApiWorkflow(api)
    const types = nodes.map((n) => n.type)
    expect(types).not.toContain('ComfyMiniMaxH3DirectorOpt')

    const lora = nodes.find((n) => n.type === 'LoraLoaderModelOnly')
    expect(lora).toBeTruthy()
    // model 是连线（数组），不该出现在参数里
    expect(lora!.params.map((p) => p.key)).toEqual(['lora_name', 'strength_model'])
  })

  it('放大节点被标记为专用面板', () => {
    const up = parseApiWorkflow(api).find((n) => n.type === 'MiniMaxH3LatentUpscaleModelOpt')
    expect(up?.panel).toBe('upscale')
  })

  it('空工作流返回空列表', () => {
    expect(parseApiWorkflow(null)).toEqual([])
  })
})

describe('valuesFromApi', () => {
  it('不收集数组（连线）与对象（复合输入）', () => {
    const values = valuesFromApi(api)
    expect(values['LoraLoaderModelOnly#0.lora_name']).toBe('turbo.safetensors')
    expect(values['CLIPLoader#0.device']).toBe('default')
    // 导演节点整条被排除
    expect(Object.keys(values).some((k) => k.startsWith('ComfyMiniMaxH3DirectorOpt'))).toBe(false)
  })
})

describe('upscaleValuesFromApi', () => {
  it('从 mode.* 平铺键里取出子参数', () => {
    const v = upscaleValuesFromApi(api)
    expect(v?.mode).toBe('megapixels')
    expect(v?.megapixels).toBe(1)
    expect(v?.align).toBe(32)
    expect(v?.precision).toBe('fp16')
  })

  it('子参数取的是真实值，不是默认值兜底', () => {
    const flat: ApiWorkflow = {
      '41': {
        class_type: 'MiniMaxH3LatentUpscaleModelOpt',
        inputs: { mode: 'megapixels', 'mode.megapixels': 1.5, align: 64 }
      }
    }
    const v = upscaleValuesFromApi(flat)
    expect(v?.megapixels).toBe(1.5)
    expect(v?.align).toBe(64)
  })

  it('没有放大节点时返回 null', () => {
    expect(upscaleValuesFromApi({})).toBeNull()
  })
})

describe('buildUpscaleMode', () => {
  it('倍率模式只带 scale', () => {
    expect(buildUpscaleMode({ mode: 'scale by multiplier', scale: 2.5, megapixels: 4 })).toEqual({
      mode: 'scale by multiplier',
      scale: 2.5
    })
  })

  it('目标尺寸模式带 width/height', () => {
    expect(buildUpscaleMode({ mode: 'target dimensions', width: 1280, height: 704 })).toEqual({
      mode: 'target dimensions',
      width: 1280,
      height: 704
    })
  })

  it('像素量模式带 megapixels', () => {
    expect(buildUpscaleMode({ mode: 'megapixels', megapixels: 2 })).toEqual({
      mode: 'megapixels',
      megapixels: 2
    })
  })
})

describe('applyTemplateToApi', () => {
  it('放大模式按 DYNAMICCOMBO 的写法落：mode 是字符串，子值平铺成 mode.*', () => {
    const { api: next } = applyTemplateToApi(api, {
      'MiniMaxH3LatentUpscaleModelOpt#0.mode': 'target dimensions',
      'MiniMaxH3LatentUpscaleModelOpt#0.width': 1728,
      'MiniMaxH3LatentUpscaleModelOpt#0.height': 960,
      'MiniMaxH3LatentUpscaleModelOpt#0.precision': 'bf16',
      'LoraLoaderModelOnly#0.strength_model': 0.5
    })

    const up = next['41'].inputs as Record<string, unknown>
    // ★ mode 必须是字符串。写成 dict 时 ComfyUI 认不出来，会把 mode 当成没传，
    //   二采节点报 execute() missing 1 required positional argument: 'mode'。
    expect(up.mode).toBe('target dimensions')
    expect(up['mode.width']).toBe(1728)
    expect(up['mode.height']).toBe(960)
    expect(up.precision).toBe('bf16')
    expect((next['4'].inputs as Record<string, unknown>).strength_model).toBe(0.5)
  })

  it('切模式时清掉上一次的 mode.* 残留', () => {
    // 基线是 megapixels；这里换成倍率模式，mode.megapixels 不该留着
    const { api: next } = applyTemplateToApi(api, {
      'MiniMaxH3LatentUpscaleModelOpt#0.mode': 'scale by multiplier',
      'MiniMaxH3LatentUpscaleModelOpt#0.scale': 2
    })
    const up = next['41'].inputs as Record<string, unknown>
    expect(up.mode).toBe('scale by multiplier')
    expect(up['mode.scale']).toBe(2)
    expect(up['mode.megapixels']).toBeUndefined()
  })

  it('像素量模式回落 mode.megapixels', () => {
    const { api: next } = applyTemplateToApi(api, {
      'MiniMaxH3LatentUpscaleModelOpt#0.mode': 'megapixels',
      'MiniMaxH3LatentUpscaleModelOpt#0.megapixels': 1.5
    })
    const up = next['41'].inputs as Record<string, unknown>
    expect(up.mode).toBe('megapixels')
    expect(up['mode.megapixels']).toBe(1.5)
  })

  it('不改原对象', () => {
    applyTemplateToApi(api, { 'LoraLoaderModelOnly#0.strength_model': 0.1 })
    expect((api['4'].inputs as Record<string, unknown>).strength_model).toBe(0.75)
  })

  it('找不到落点的参数进入 skipped，不静默丢弃', () => {
    const { skipped } = applyTemplateToApi(api, {
      'TESpeedMiniMaxH3#0.speed': 0.4,
      'LoraLoaderModelOnly#0.not_a_param': 1
    })
    expect(skipped).toContain('TESpeedMiniMaxH3#0.speed')
    expect(skipped).toContain('LoraLoaderModelOnly#0.not_a_param')
  })

  it('换工作流后节点 id 变了也能对上（按类型+序号定位）', () => {
    const reordered: ApiWorkflow = {
      '77': { class_type: 'LoraLoaderModelOnly', inputs: { lora_name: 'x', strength_model: 1 } }
    }
    const { api: next } = applyTemplateToApi(reordered, {
      'LoraLoaderModelOnly#0.strength_model': 0.3
    })
    expect((next['77'].inputs as Record<string, unknown>).strength_model).toBe(0.3)
  })

  it('同类型多节点的序号按 id 数值排序，不随 JSON 插入顺序漂移', () => {
    // 故意把 id 大的写在前面：如果按插入顺序编号，#0 会落到 22 号节点上
    const multi: ApiWorkflow = {
      '22': { class_type: 'VAELoader', inputs: { vae_name: 'audio_vae.safetensors' } },
      '5': { class_type: 'VAELoader', inputs: { vae_name: 'video_vae.safetensors' } }
    }
    const values = valuesFromApi(multi)
    expect(values['VAELoader#0.vae_name']).toBe('video_vae.safetensors')
    expect(values['VAELoader#1.vae_name']).toBe('audio_vae.safetensors')

    const { api: next } = applyTemplateToApi(multi, {
      'VAELoader#1.vae_name': 'replaced.safetensors'
    })
    expect((next['22'].inputs as Record<string, unknown>).vae_name).toBe('replaced.safetensors')
    expect((next['5'].inputs as Record<string, unknown>).vae_name).toBe('video_vae.safetensors')
  })
})

describe('estimateUpscaleSize', () => {
  it('倍率模式按倍数放大并对齐', () => {
    const r = estimateUpscaleSize(864, 480, { mode: 'scale by multiplier', scale: 2, align: 32 })
    expect(r).toEqual({ width: 1728, height: 960, megapixels: 1.66 })
  })

  it('目标尺寸模式直接采用并向上对齐到 align', () => {
    const r = estimateUpscaleSize(864, 480, { mode: 'target dimensions', width: 1281, height: 705, align: 32 })
    expect(r.width % 32).toBe(0)
    expect(r.height % 32).toBe(0)
    expect(r.width).toBe(1280)
    expect(r.height).toBe(704)
  })

  it('像素量模式按原比例反算（二采自己的 1.0 = 1024²，864×480 → 1376×768）', () => {
    const r = estimateUpscaleSize(864, 480, { mode: 'megapixels', megapixels: 1, align: 32 })
    expect(r.width).toBe(1376)
    expect(r.height).toBe(768)
  })
})

/**
 * 负片回归：导演节点的 IMAGE 出口是 uint8 [0,255]，原生 CreateVideo 会做
 * `(frame * 255).byte()` ⇒ 整数回绕成 `256 - x`，整片正好反色，而段片段正常。
 * 提交前必须换成 H3 包自带的 U8 版建视频节点。
 */
describe('upgradeUint8CreateVideo', () => {
  const director: ApiWorkflow = {
    '39': { class_type: 'ComfyMiniMaxH3DirectorOpt', inputs: { timeline_data: '{}' } },
    '10': {
      class_type: 'CreateVideo',
      inputs: { images: ['39', 0], fps: ['39', 2], bit_depth: 8, color_space: 'sRGB', codec: 'none' }
    },
    '14': { class_type: 'SaveVideo', inputs: { video: ['10', 0], filename_prefix: 'video/x' } }
  }

  it('把 CreateVideo 换掉，并把 bit_depth 改成字符串枚举', () => {
    const r = upgradeUint8CreateVideo(director)
    expect(r.upgraded).toBe(1)
    expect(r.api['10'].class_type).toBe('MiniMaxH3CreateVideoU8Opt')
    // U8 节点的 combo 是 "8"/"10"，传数字会被 ComfyUI 校验拒掉
    expect(r.api['10'].inputs?.bit_depth).toBe('8')
    // 其余参数与连线原样保留
    expect(r.api['10'].inputs?.images).toEqual(['39', 0])
    expect(r.api['10'].inputs?.color_space).toBe('sRGB')
    expect(r.api['14'].class_type).toBe('SaveVideo')
  })

  it('10bit 模板保留 10', () => {
    const api10: ApiWorkflow = JSON.parse(JSON.stringify(director))
    api10['10'].inputs!.bit_depth = 10
    expect(upgradeUint8CreateVideo(api10).api['10'].inputs?.bit_depth).toBe('10')
  })

  it('不改入参（幂等、可重复调用）', () => {
    const before = JSON.stringify(director)
    const once = upgradeUint8CreateVideo(director)
    upgradeUint8CreateVideo(once.api)
    expect(JSON.stringify(director)).toBe(before)
  })

  it('没有导演节点时不动 —— 别的图里的 CreateVideo 拿的是 float32', () => {
    const plain: ApiWorkflow = {
      '1': { class_type: 'LoadImage', inputs: { image: 'a.png' } },
      '10': { class_type: 'CreateVideo', inputs: { images: ['1', 0], fps: 24, bit_depth: 8 } }
    }
    const r = upgradeUint8CreateVideo(plain)
    expect(r.upgraded).toBe(0)
    expect(r.api['10'].class_type).toBe('CreateVideo')
  })
})

/**
 * 采样实时预览只有 ComfyUI 原生界面在看，剧本台从不消费它；每步一次 TAE
 * 解码白占采样时间。这里钉住"提交时一定关掉"，以及"关的时候别把时间线改糊"。
 */
describe('disableDirectorLivePreview', () => {
  const tl = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({ version: 3, segments: [{ i: 0 }], ...extra })

  const withDirector = (timelineData: unknown): ApiWorkflow => ({
    '39': { class_type: 'ComfyMiniMaxH3DirectorOpt', inputs: { timeline_data: timelineData } },
    '14': { class_type: 'SaveVideo', inputs: { video: ['39', 0] } }
  })

  it('把开着的预览关掉，其余字段一个不少', () => {
    const api = withDirector(tl({ liveTaePreview: true }))
    expect(disableDirectorLivePreview(api)).toBe(1)
    const back = JSON.parse(String(api['39'].inputs?.timeline_data))
    expect(back.liveTaePreview).toBe(false)
    // 时间线本身必须原样 —— 少一个字段就等于换了内容，段缓存会整片失效
    expect(back.version).toBe(3)
    expect(back.segments).toEqual([{ i: 0 }])
  })

  it('字段缺失时补上 false —— 节点默认是"开"，不写就是没关', () => {
    const api = withDirector(tl())
    expect(disableDirectorLivePreview(api)).toBe(1)
    expect(JSON.parse(String(api['39'].inputs?.timeline_data)).liveTaePreview).toBe(false)
  })

  it('已经关了就不再写一遍（幂等）', () => {
    const api = withDirector(tl({ liveTaePreview: false }))
    expect(disableDirectorLivePreview(api)).toBe(0)
  })

  it('timeline_data 是对象时也能关，且不就地改写传入的那个对象', () => {
    const original = { version: 3, liveTaePreview: true }
    const api = withDirector(original)
    expect(disableDirectorLivePreview(api)).toBe(1)
    expect((api['39'].inputs?.timeline_data as Record<string, unknown>).liveTaePreview).toBe(false)
    expect(original.liveTaePreview).toBe(true)
  })

  it('timeline_data 不是 JSON 时不炸、不猜，原样留着', () => {
    const api = withDirector('不是 json')
    expect(disableDirectorLivePreview(api)).toBe(0)
    expect(api['39'].inputs?.timeline_data).toBe('不是 json')
  })

  it('没有导演节点时返回 0', () => {
    const plain: ApiWorkflow = { '1': { class_type: 'LoadImage', inputs: {} } }
    expect(disableDirectorLivePreview(plain)).toBe(0)
  })

  it('改的是传进来的那份 API —— 提交用的就是它，不需要再取返回值', () => {
    const api = withDirector(tl({ liveTaePreview: true }))
    disableDirectorLivePreview(api)
    expect(JSON.parse(String(api['39'].inputs?.timeline_data)).liveTaePreview).toBe(false)
  })
})

/**
 * 三条模型支路：节点 id 顺序是实测导出图的真实排布 ——
 * 主 loader=1、模型 C loader=18、模型 B loader=22，
 * 按序号猜（0/1/2）会把 B 和 C 改串位。
 */
const branches: ApiWorkflow = {
  '1': { class_type: 'MiniMaxH3FP16LoaderStar7', inputs: { unet_name: 'main.safetensors' } },
  '4': {
    class_type: 'LoraLoaderModelOnly',
    inputs: { model: ['1', 0], lora_name: 'main_lora.safetensors', strength_model: 0.75 }
  },
  '3': {
    class_type: 'MiniMaxH3ActivationChunkStar7',
    inputs: { model: ['4', 0], attention_backend: 'sol_sm75_all_int8' }
  },
  '22': { class_type: 'MiniMaxH3FP16LoaderStar7', inputs: { unet_name: 'b.safetensors' } },
  '51': {
    class_type: 'LoraLoaderModelOnly',
    inputs: { model: ['22', 0], lora_name: 'b_lora.safetensors' }
  },
  '16': {
    class_type: 'MiniMaxH3ActivationChunkStar7',
    inputs: { model: ['51', 0], attention_backend: 'sol_sm75_all_int8_local' }
  },
  '18': { class_type: 'MiniMaxH3FP16LoaderStar7', inputs: { unet_name: 'c.safetensors' } },
  '49': {
    class_type: 'LoraLoaderModelOnly',
    inputs: { model: ['18', 0], lora_name: 'c_lora.safetensors' }
  },
  '19': {
    class_type: 'MiniMaxH3ActivationChunkStar7',
    inputs: { model: ['49', 0], attention_backend: 'sol_sm75_all_int8' }
  },
  '39': {
    class_type: 'ComfyMiniMaxH3DirectorOpt',
    inputs: { model: ['3', 0], model_b: ['16', 0], model_c: ['19', 0] }
  }
}

describe('modelBranchesOf', () => {
  it('按导演节点连线认支路，不按节点序号', () => {
    const [main, b, c] = modelBranchesOf(branches)
    expect(main).toMatchObject({
      port: 'model',
      label: '主模型',
      loaderKey: 'MiniMaxH3FP16LoaderStar7#0',
      loraKey: 'LoraLoaderModelOnly#0',
      chunkKey: 'MiniMaxH3ActivationChunkStar7#0'
    })
    // B 的 loader / LoRA 是序号 #2，C 是 #1 —— 和主/B/C 的顺序正好错开
    expect(b.loaderKey).toBe('MiniMaxH3FP16LoaderStar7#2')
    expect(b.loraKey).toBe('LoraLoaderModelOnly#2')
    expect(b.chunkKey).toBe('MiniMaxH3ActivationChunkStar7#1')
    expect(c.loaderKey).toBe('MiniMaxH3FP16LoaderStar7#1')
    expect(c.loraKey).toBe('LoraLoaderModelOnly#1')
    expect(c.chunkKey).toBe('MiniMaxH3ActivationChunkStar7#2')
  })

  it('中间夹着别的补丁节点（TE-Speed 之类）也能穿过去', () => {
    const withPatch: ApiWorkflow = JSON.parse(JSON.stringify(branches))
    withPatch['7'] = { class_type: 'TESpeedMiniMaxH3', inputs: { model: ['4', 0], mode: '4-step LoRA' } }
    withPatch['3'].inputs!.model = ['7', 0]
    const main = modelBranchesOf(withPatch)[0]
    expect(main.loraKey).toBe('LoraLoaderModelOnly#0')
    expect(main.loaderKey).toBe('MiniMaxH3FP16LoaderStar7#0')
  })

  it('没有导演节点或某一路没接线时返回 null，不抛', () => {
    expect(modelBranchesOf({}).map((b) => b.loaderKey)).toEqual([null, null, null])
    const noB = JSON.parse(JSON.stringify(branches)) as ApiWorkflow
    delete noB['39'].inputs!.model_b
    expect(modelBranchesOf(noB)[1].loaderKey).toBeNull()
  })

  it('nodeKeysById 与 parseApiWorkflow 的序号口径一致', () => {
    const keys = nodeKeysById(branches)
    expect(keys.get('22')).toBe('MiniMaxH3FP16LoaderStar7#2')
    expect(keys.get('39')).toBe('ComfyMiniMaxH3DirectorOpt#0')
    const parsed = parseApiWorkflow(branches).map((n) => n.key)
    expect(parsed).toContain('MiniMaxH3FP16LoaderStar7#2')
    expect(parsed).toContain('LoraLoaderModelOnly#1')
  })
})

describe('modelPortOfChoice', () => {
  it('认括号里的那截口名，认不出来就当主模型', () => {
    expect(modelPortOfChoice('主模型 (model)')).toBe('model')
    expect(modelPortOfChoice('备用模型 1 (model_b)')).toBe('model_b')
    expect(modelPortOfChoice('备用模型 2 (model_c)')).toBe('model_c')
    expect(modelPortOfChoice('')).toBe('model')
  })
})

describe('modelKnobsOf', () => {
  it('模板覆盖优先：LoRA 名/强度与 Star7 加速都按 values 走', () => {
    const knobs = modelKnobsOf(
      branches,
      {
        'LoraLoaderModelOnly#0.lora_name': 'pika_h3_flex_turbo_4step_ref2va.safetensors',
        'LoraLoaderModelOnly#0.strength_model': 0.6,
        'MiniMaxH3ActivationChunkStar7#0.attention_backend': 'sol_sm75_all_int8'
      },
      '主模型 (model)'
    )
    expect(knobs).toEqual({
      model: 'main.safetensors',
      loras: [{ name: 'pika_h3_flex_turbo_4step_ref2va.safetensors', strength: 0.6 }],
      attention_backend: 'sol_sm75_all_int8'
    })
  })

  it('没覆盖过就回落到 API 图上的 widget —— 并且跟着模型口换支路', () => {
    expect(modelKnobsOf(branches, {}, '主模型 (model)')).toEqual({
      model: 'main.safetensors',
      loras: [{ name: 'main_lora.safetensors', strength: 0.75 }],
      attention_backend: 'sol_sm75_all_int8'
    })
    expect(modelKnobsOf(branches, {}, '备用模型 1 (model_b)')).toEqual({
      model: 'b.safetensors',
      loras: [{ name: 'b_lora.safetensors', strength: 1 }],
      attention_backend: 'sol_sm75_all_int8_local'
    })
  })

  it('模型值就是文件本身，不做种类折算', () => {
    const knobs = modelKnobsOf(
      branches,
      { 'MiniMaxH3FP16LoaderStar7#2.unet_name': 'MiniMax_H3_FL2VA_pruned_int8_convrot.safetensors' },
      '备用模型 1 (model_b)'
    )
    expect(knobs.model).toBe('MiniMax_H3_FL2VA_pruned_int8_convrot.safetensors')
  })

  it('没有 API 图 / 该口没接线时给空对象，不抛', () => {
    expect(modelKnobsOf(null, { 'x.y': 1 }, '主模型 (model)')).toEqual({})
    const noB = JSON.parse(JSON.stringify(branches)) as ApiWorkflow
    delete noB['39'].inputs!.model_b
    expect(modelKnobsOf(noB, {}, '备用模型 1 (model_b)')).toEqual({})
  })

  it('LoRA 节点在但没选文件名 → 发空列表（显式不加）', () => {
    const knobs = modelKnobsOf(branches, { 'LoraLoaderModelOnly#0.lora_name': '' }, '主模型 (model)')
    expect(knobs.loras).toEqual([])
  })
})

describe('passModelKnobsOf / modelExtrasOf', () => {
  it('一采读 model 口、二采读 model_b 口，两套配置各自独立', () => {
    const both = passModelKnobsOf(branches, {
      'MiniMaxH3FP16LoaderStar7#2.unet_name': 'minimax_h3_fl2va_int8.safetensors'
    })
    expect(both.first.model).toBe('main.safetensors')
    expect(both.first.loras).toEqual([{ name: 'main_lora.safetensors', strength: 0.75 }])
    expect(both.second.model).toBe('minimax_h3_fl2va_int8.safetensors')
    expect(both.second.loras).toEqual([{ name: 'b_lora.safetensors', strength: 1 }])
    expect(both.second.attention_backend).toBe('sol_sm75_all_int8_local')
  })

  it('model_b 没接线时二采返回空对象 —— 提交时不发 second_*，二采跟随一采', () => {
    const noB = JSON.parse(JSON.stringify(branches)) as ApiWorkflow
    delete noB['39'].inputs!.model_b
    const knobs = passModelKnobsOf(noB, {})
    expect(knobs.second).toEqual({})
    const extras = modelExtrasOf(knobs)
    expect(extras).toEqual({
      model: 'main.safetensors',
      loras: [{ name: 'main_lora.safetensors', strength: 0.75 }],
      attention_backend: 'sol_sm75_all_int8'
    })
    expect(Object.keys(extras).some((k) => k.startsWith('second_'))).toBe(false)
  })

  it('两套都齐全时拆成 first / second 两组 extras 键', () => {
    const extras = modelExtrasOf(passModelKnobsOf(branches, {}))
    expect(extras).toEqual({
      model: 'main.safetensors',
      loras: [{ name: 'main_lora.safetensors', strength: 0.75 }],
      attention_backend: 'sol_sm75_all_int8',
      second_model: 'b.safetensors',
      second_loras: [{ name: 'b_lora.safetensors', strength: 1 }],
      second_attention_backend: 'sol_sm75_all_int8_local'
    })
  })

  it('模板空 LoRA 落成 extras 里的 []，不是缺字段（缺字段在 h3svc 是套默认生产 LoRA）', () => {
    const extras = modelExtrasOf(
      passModelKnobsOf(branches, { 'LoraLoaderModelOnly#0.lora_name': '' })
    )
    expect(extras.loras).toEqual([])
  })
})

describe('groupNodesByBranch', () => {
  it('按三个模型口分模块，链上顺序由近到远，不按节点序号', () => {
    const layout = groupNodesByBranch(branches, parseApiWorkflow(branches))
    expect(layout).not.toBeNull()
    const [main, b, c] = layout!.sections
    expect(main.port).toBe('model')
    expect(main.nodes.map((n) => n.key)).toEqual([
      'MiniMaxH3ActivationChunkStar7#0',
      'LoraLoaderModelOnly#0',
      'MiniMaxH3FP16LoaderStar7#0'
    ])
    // B 的 loader / LoRA 序号是 #2，C 是 #1 —— 和主/B/C 的顺序正好错开
    expect(b.nodes.map((n) => n.key)).toEqual([
      'MiniMaxH3ActivationChunkStar7#1',
      'LoraLoaderModelOnly#2',
      'MiniMaxH3FP16LoaderStar7#2'
    ])
    expect(c.nodes.map((n) => n.key)).toEqual([
      'MiniMaxH3ActivationChunkStar7#2',
      'LoraLoaderModelOnly#1',
      'MiniMaxH3FP16LoaderStar7#1'
    ])
    expect(layout!.shared).toEqual([])
  })

  it('不接在模型口上的节点归到通用，且不丢节点', () => {
    const withOthers: ApiWorkflow = {
      ...branches,
      '60': { class_type: 'VAELoader', inputs: { vae_name: 'vae.safetensors' } },
      '61': { class_type: 'SaveVideo', inputs: { filename_prefix: 'out' } }
    }
    const nodes = parseApiWorkflow(withOthers)
    const layout = groupNodesByBranch(withOthers, nodes)!
    expect(layout.shared.map((n) => n.type).sort()).toEqual(['SaveVideo', 'VAELoader'])
    expect(layout.sections.flatMap((s) => s.nodes).length + layout.shared.length).toBe(
      nodes.length
    )
  })

  it('没导入 / 没有导演节点 / 三个口都没接线时返回 null（退回功能分组）', () => {
    expect(groupNodesByBranch(null, parseApiWorkflow(branches))).toBeNull()
    expect(
      groupNodesByBranch({ '1': { class_type: 'VAELoader', inputs: {} } }, parseApiWorkflow(branches))
    ).toBeNull()
    const noPorts = JSON.parse(JSON.stringify(branches)) as ApiWorkflow
    delete noPorts['39'].inputs!.model
    delete noPorts['39'].inputs!.model_b
    delete noPorts['39'].inputs!.model_c
    expect(groupNodesByBranch(noPorts, parseApiWorkflow(noPorts))).toBeNull()
  })

  it('两条支路共用一个 loader 时只进通用，同一张卡片不出现两次', () => {
    const shared = JSON.parse(JSON.stringify(branches)) as ApiWorkflow
    shared['39'].inputs!.model_b = ['3', 0] // B 直接接主模型那一路
    const layout = groupNodesByBranch(shared, parseApiWorkflow(shared))!
    const keys = layout.sections.flatMap((s) => s.nodes.map((n) => n.key))
    expect(new Set(keys).size).toBe(keys.length)
    expect(layout.shared.map((n) => n.key)).toEqual(
      expect.arrayContaining([
        'MiniMaxH3ActivationChunkStar7#0',
        'LoraLoaderModelOnly#0',
        'MiniMaxH3FP16LoaderStar7#0'
      ])
    )
    expect(layout.sections[1].nodes).toHaveLength(0)
  })
})
