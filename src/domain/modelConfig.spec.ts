import { describe, expect, it } from 'vitest'
import {
  firstLoraName,
  missingServiceAssets,
  nativeModelKeys,
  nativeModelRows,
  nativeTeBackend,
  patchNativeModelKnob,
  patchTeBackend
} from './modelConfig'
import { defaultRunConfig } from './run'

describe('nativeModelKeys', () => {
  it('一采写顶层，二采写 second_*', () => {
    expect(nativeModelKeys('model')).toEqual({
      unet: 'model',
      loras: 'loras',
      accel: 'attention_backend'
    })
    expect(nativeModelKeys('model_b')).toEqual({
      unet: 'second_model',
      loras: 'second_loras',
      accel: 'second_attention_backend'
    })
  })
})

describe('firstLoraName', () => {
  it('接受字符串项与 {name} 项，取第一个非空', () => {
    expect(firstLoraName(['', { name: 'a.safetensors' }, 'b.safetensors'])).toBe('a.safetensors')
    expect(firstLoraName(['b.safetensors'])).toBe('b.safetensors')
    expect(firstLoraName([])).toBe('')
    expect(firstLoraName(null)).toBe('')
  })
})

describe('nativeModelRows', () => {
  it('从 extras 合成两行，值一一对应', () => {
    const rows = nativeModelRows({
      model: 'MiniMax_H3_Ref2VA_pruned_int8_convrot.safetensors',
      loras: [{ name: 'pika.safetensors', strength: 0.75 }],
      attention_backend: 'sol_sm75_all_int8',
      second_model: 'MiniMax_H3_FL2VA_pruned_int8_convrot.safetensors',
      second_loras: [],
      second_attention_backend: 'existing'
    })
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      port: 'model',
      unet: 'MiniMax_H3_Ref2VA_pruned_int8_convrot.safetensors',
      lora: 'pika.safetensors',
      loraExplicitEmpty: false,
      accel: 'sol_sm75_all_int8',
      native: true,
      present: true
    })
    expect(rows[1]).toMatchObject({
      port: 'model_b',
      unet: 'MiniMax_H3_FL2VA_pruned_int8_convrot.safetensors',
      lora: '',
      loraExplicitEmpty: true,
      accel: 'existing',
      native: true
    })
  })

  it('extras 里没有 loras 字段 = 未设置（服务默认），不是「不加」', () => {
    const rows = nativeModelRows({ model: 'a.safetensors' })
    expect(rows.every((r) => r.lora === '' && r.loraExplicitEmpty === false)).toBe(true)
  })

  it('空 extras 也给两行可编辑，值为空串', () => {
    const rows = nativeModelRows(undefined)
    expect(rows.map((r) => r.port)).toEqual(['model', 'model_b'])
    expect(rows.every((r) => r.unet === '' && r.lora === '' && r.accel === '')).toBe(true)
  })
})

describe('patchNativeModelKnob', () => {
  it('unet 写入/删除顶层 model', () => {
    expect(patchNativeModelKnob({}, 'model', 'unet', 'a.safetensors')).toMatchObject({
      model: 'a.safetensors'
    })
    expect(patchNativeModelKnob({ model: 'a.safetensors' }, 'model', 'unet', '')).not.toHaveProperty(
      'model'
    )
  })

  it('二采 unet 写 second_model', () => {
    expect(patchNativeModelKnob({}, 'model_b', 'unet', 'b.safetensors')).toMatchObject({
      second_model: 'b.safetensors'
    })
  })

  it('accel 写入 attention_backend', () => {
    expect(patchNativeModelKnob({}, 'model', 'accel', 'sol_sm75_all_int8')).toMatchObject({
      attention_backend: 'sol_sm75_all_int8'
    })
  })

  it('lora 保留同名项强度', () => {
    const next = patchNativeModelKnob(
      { loras: [{ name: 'pika.safetensors', strength: 0.75 }] },
      'model',
      'lora',
      'pika.safetensors'
    )
    expect(next.loras).toEqual([{ name: 'pika.safetensors', strength: 0.75 }])
  })

  it('清空 LoRA 两路都写空列表 —— 显式不加，不是走服务默认', () => {
    expect(patchNativeModelKnob({ loras: ['a'] }, 'model', 'lora', '')).toEqual({ loras: [] })
    expect(patchNativeModelKnob({ second_loras: ['a'] }, 'model_b', 'lora', '')).toEqual({
      second_loras: []
    })
  })

  it('空列表回读成 loraExplicitEmpty，能再选回具体 LoRA', () => {
    const cleared = patchNativeModelKnob({ loras: ['a'] }, 'model', 'lora', '')
    const row = nativeModelRows(cleared).find((r) => r.port === 'model')!
    expect(row.lora).toBe('')
    expect(row.loraExplicitEmpty).toBe(true)
    const back = patchNativeModelKnob(cleared, 'model', 'lora', 'b.safetensors')
    expect(back.loras).toEqual([{ name: 'b.safetensors', strength: 1 }])
  })

  it('返回新的 extras，不改原对象', () => {
    const src = { model: 'a.safetensors' }
    const out = patchNativeModelKnob(src, 'model', 'unet', 'b.safetensors')
    expect(src.model).toBe('a.safetensors')
    expect(out.model).toBe('b.safetensors')
  })
})

describe('te_backend（整 job 级文本编码器）', () => {
  it('读：extras 里的 te_backend，没有就是空', () => {
    expect(nativeTeBackend({ te_backend: 'pk' })).toBe('pk')
    expect(nativeTeBackend({})).toBe('')
    expect(nativeTeBackend(null)).toBe('')
  })

  it('写：设置 / 空串删字段，且不改原对象', () => {
    const src = { model: 'ref2va' }
    const set = patchTeBackend(src, 'pk')
    expect(src).toEqual({ model: 'ref2va' })
    expect(set.te_backend).toBe('pk')
    const cleared = patchTeBackend(set, '')
    expect('te_backend' in cleared).toBe(false)
  })

  it('校验：点名 pk 但目标服务只报 native → 报出来', () => {
    const cfg = { ...defaultRunConfig(), extras: { te_backend: 'pk' } }
    const out = missingServiceAssets(
      cfg,
      { modelFiles: [], loras: [], backends: [], teBackends: ['native'] },
      false
    )
    expect(out.some((s) => s.includes('文本编码器') && s.includes('pk'))).toBe(true)
  })

  it('校验：目标服务报了 pk → 放行', () => {
    const cfg = { ...defaultRunConfig(), extras: { te_backend: 'pk' } }
    const out = missingServiceAssets(
      cfg,
      { modelFiles: [], loras: [], backends: [], teBackends: ['native', 'pk'] },
      false
    )
    expect(out).toEqual([])
  })
})

describe('missingServiceAssets', () => {
  const base = (extras: Record<string, unknown>) => ({ ...defaultRunConfig(), extras })
  const inv = (over: Record<string, unknown> = {}) => ({
    modelFiles: [] as string[],
    loras: [] as string[],
    backends: [] as string[],
    ...over
  })

  it('清单为 null 时一律放行', () => {
    expect(missingServiceAssets(base({ model: 'b.safetensors' }), null, true)).toEqual([])
  })

  it('哪类都没报就全放行（老服务不封死）', () => {
    const cfg = base({ model: 'b.safetensors', loras: [{ name: 'x' }], attention_backend: 'y' })
    expect(missingServiceAssets(cfg, inv(), true)).toEqual([])
  })

  it('文件名在服务的 model_files 里 → 放行', () => {
    const cfg = base({ model: 'MiniMax_H3_FL2VA_pruned_int8_convrot.safetensors' })
    const out = missingServiceAssets(
      cfg,
      inv({ modelFiles: ['MiniMax_H3_FL2VA_pruned_int8_convrot.safetensors'] }),
      false
    )
    expect(out).toEqual([])
  })

  it('点名的文件名目标服务没有就报出来（附可选文件名，不列种类）', () => {
    const cfg = base({ model: 'MiniMax_H3_FL2VA_pruned_int8_convrot.safetensors' })
    const out = missingServiceAssets(
      cfg,
      inv({ modelFiles: ['MiniMax_H3_Ref2VA_pruned_int8_convrot.safetensors'] }),
      false
    )
    expect(out).toHaveLength(1)
    expect(out[0]).toContain('FL2VA')
    expect(out[0]).toContain('Ref2VA')
  })

  it('老配置存的是种类值就不按文件名核对（交给服务端认）', () => {
    const cfg = base({ model: 'fl2va' })
    expect(
      missingServiceAssets(cfg, inv({ modelFiles: ['MiniMax_H3_Ref2VA_x.safetensors'] }), false)
    ).toEqual([])
  })

  it('二采关着时不管 second_* 的缺失', () => {
    const cfg = base({ second_model: 'MiniMax_H3_FL2VA_x.safetensors' })
    const i = inv({ modelFiles: ['MiniMax_H3_Ref2VA_x.safetensors'] })
    expect(missingServiceAssets(cfg, i, false)).toEqual([])
    expect(missingServiceAssets(cfg, i, true)[0]).toContain('二采')
  })

  it('LoRA 与加速也逐项核对', () => {
    const cfg = base({
      loras: [{ name: 'gone.safetensors' }],
      attention_backend: 'weird'
    })
    const out = missingServiceAssets(
      cfg,
      inv({ loras: ['ok.safetensors'], backends: ['existing'] }),
      false
    )
    expect(out.some((s) => s.includes('gone.safetensors'))).toBe(true)
    expect(out.some((s) => s.includes('weird'))).toBe(true)
  })
})
