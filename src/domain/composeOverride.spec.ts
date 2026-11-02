/**
 * 两层出图尺寸模型：逐实体覆盖 → 范围默认。
 *
 * `resolveCompose(e, fallback)` 是解析入口——它决定「出头图 / 三视图 / 拼接」时
 * 到底用哪一套版式：有逐实体覆盖（entity.compose）就用它、没有就回退范围默认
 * （集内 = episode.settings.compose，项目层 = series.settings.compose）。
 *
 * 纯函数单测，不依赖后端。
 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_SHEET_COMPOSE_CONFIG, resolveCompose } from './refSheet'
import type { SheetComposeConfig } from './types'

/** 一个「更大更竖」的覆盖版式，和默认明显不同，方便断言 */
const OVERRIDE: SheetComposeConfig = { megapixels: 2.0, ratio: 9 / 16, headProportion: 0.5 }

describe('resolveCompose —— 两层出图尺寸模型', () => {
  it('缺省回退范围默认 fallback', () => {
    expect(resolveCompose(null, DEFAULT_SHEET_COMPOSE_CONFIG)).toEqual(DEFAULT_SHEET_COMPOSE_CONFIG)
    expect(resolveCompose(undefined, DEFAULT_SHEET_COMPOSE_CONFIG)).toEqual(DEFAULT_SHEET_COMPOSE_CONFIG)
    expect(resolveCompose({ compose: null } as any, DEFAULT_SHEET_COMPOSE_CONFIG)).toEqual(DEFAULT_SHEET_COMPOSE_CONFIG)
  })

  it('逐实体覆盖盖过默认', () => {
    expect(resolveCompose({ compose: OVERRIDE }, DEFAULT_SHEET_COMPOSE_CONFIG)).toEqual(OVERRIDE)
  })

  it('entity.compose 为空对象 / null 时按缺省处理，回退默认', () => {
    expect(resolveCompose({ compose: null }, DEFAULT_SHEET_COMPOSE_CONFIG)).toEqual(DEFAULT_SHEET_COMPOSE_CONFIG)
    expect(resolveCompose({ compose: {} as any }, DEFAULT_SHEET_COMPOSE_CONFIG)).toEqual(DEFAULT_SHEET_COMPOSE_CONFIG)
  })

  it('无效覆盖（零值 / NaN）按缺省处理，回退默认', () => {
    expect(
      resolveCompose({ compose: { ...OVERRIDE, megapixels: 0 } }, DEFAULT_SHEET_COMPOSE_CONFIG)
    ).toEqual(DEFAULT_SHEET_COMPOSE_CONFIG)
    expect(
      resolveCompose({ compose: { ...OVERRIDE, ratio: NaN } }, DEFAULT_SHEET_COMPOSE_CONFIG)
    ).toEqual(DEFAULT_SHEET_COMPOSE_CONFIG)
  })

  it('覆盖三字段齐全时原样返回，不吞任何值', () => {
    const cfg: SheetComposeConfig = { megapixels: 4.0, ratio: 1 / 1, headProportion: 0.3 }
    expect(resolveCompose({ compose: cfg }, DEFAULT_SHEET_COMPOSE_CONFIG)).toEqual(cfg)
  })
})
