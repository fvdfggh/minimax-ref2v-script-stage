import { describe, expect, it } from 'vitest'
import { normalizeObjectInfo, refineParamsWithSchema } from './schema'
import type { NodeSchema } from './schema'
import type { ParamSpec } from './workflow'

/**
 * 控制台的参数表是从 API 工作流反推的，反推拿不到枚举候选 ——
 * 采样器、调度器、任务类型只能变自由输入框。这里钉住两条：
 *   1. `/object_info` 里两种 COMBO 写法都要解析出候选
 *   2. 修正函数要把候选贴回参数规格（这才让控件变成选择器）
 */

const objectInfo = {
  ComfyMiniMaxH3DirectorOpt: {
    display_name: 'MiniMax H3 导演',
    category: 'minimax/director',
    input: {
      required: {
        width: ['INT', { default: 864, min: 32, max: 8192, step: 32 }],
        sampler: [['euler', 'dpmpp_2m'], {}], // 老式 COMBO：第一个元素才是候选数组
        model_name: ['COMBO', { default: 'h3.safetensors', options: ['h3.safetensors', 'h3_b.safetensors'] }],
        mode: ['COMFY_DYNAMICCOMBO_V3', { options: [{ key: 'megapixels', inputs: {} }] }],
        model: ['MODEL', {}] // 连线，不该出现在参数表里
      },
      optional: {
        use_sigmas: ['BOOLEAN', { default: false }]
      }
    }
  }
}

describe('normalizeObjectInfo：COMBO 候选', () => {
  const [node] = normalizeObjectInfo(objectInfo)

  it('老式 COMBO（候选数组）解析成枚举', () => {
    const sampler = node.params.find((p) => p.key === 'sampler')
    expect(sampler?.kind).toBe('enum')
    expect(sampler?.options).toEqual(['euler', 'dpmpp_2m'])
  })

  it('新式 COMBO（候选在 options 里）也要解析成枚举', () => {
    const model = node.params.find((p) => p.key === 'model_name')
    expect(model?.kind).toBe('enum')
    expect(model?.options).toEqual(['h3.safetensors', 'h3_b.safetensors'])
    expect(model?.default).toBe('h3.safetensors')
  })

  it('连线类输入与动态组合不上参数表，但数值上下限要带上', () => {
    expect(node.params.some((p) => p.key === 'model')).toBe(false)
    expect(node.params.some((p) => p.key === 'mode')).toBe(false)
    const width = node.params.find((p) => p.key === 'width')
    expect(width).toMatchObject({ kind: 'int', min: 32, max: 8192, step: 32 })
    expect(node.params.some((p) => p.key === 'use_sigmas' && p.kind === 'bool')).toBe(true)
  })
})

describe('refineParamsWithSchema：把定义贴回参数规格', () => {
  const [node] = normalizeObjectInfo(objectInfo)

  it('反推出来的 text 参数被修正成带候选的枚举', () => {
    const inferred: ParamSpec[] = [
      { key: 'sampler', label: '采样器', kind: 'text', default: 'euler' }
    ]
    const [out] = refineParamsWithSchema(inferred, node)
    expect(out.kind).toBe('enum')
    expect(out.options).toEqual(['euler', 'dpmpp_2m'])
    // 标签是手写的中文，不能被 schema 里的英文键名盖掉
    expect(out.label).toBe('采样器')
  })

  it('数值参数补上下限与步长', () => {
    const inferred: ParamSpec[] = [{ key: 'width', label: '宽度', kind: 'int', default: 864 }]
    const [out] = refineParamsWithSchema(inferred, node)
    expect(out).toMatchObject({ kind: 'int', min: 32, max: 8192, step: 32, default: 864 })
  })

  it('定义里枚举没有候选时，保留手写候选（放大节点的 device/precision）', () => {
    const inferred: ParamSpec[] = [
      { key: 'device', label: '设备', kind: 'enum', default: 'cuda', options: ['cuda', 'cpu'] }
    ]
    const schema: NodeSchema = {
      type: 'X',
      display: 'X',
      category: '',
      group: 'other',
      params: [{ key: 'device', label: 'device', kind: 'enum', default: '' }],
      source: 'object_info'
    }
    const [out] = refineParamsWithSchema(inferred, schema)
    expect(out.options).toEqual(['cuda', 'cpu'])
  })

  it('定义里没有的键原样返回，没有定义时整表不动', () => {
    const inferred: ParamSpec[] = [{ key: 'timeline_data', label: '时间线', kind: 'text', default: '' }]
    const [kept] = refineParamsWithSchema(inferred, node)
    expect(kept).toBe(inferred[0])
    expect(refineParamsWithSchema(inferred, null)).toBe(inferred)
  })
})
