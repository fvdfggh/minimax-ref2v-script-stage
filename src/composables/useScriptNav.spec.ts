import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearScriptNav,
  isScriptRoute,
  lastScriptPath,
  rememberScriptRoute,
  rememberSeriesPane,
  rememberWorkbenchTab,
  seriesPaneOf,
  workbenchTabOf
} from './useScriptNav'

/**
 * 单测跑在 node 环境，没有 sessionStorage —— 走的是内存分支。
 * 这恰好也是隐私模式下的行为：记忆在本次会话内有效，刷新后回项目列表。
 */
describe('剧本台导航记忆', () => {
  beforeEach(() => clearScriptNav())

  it('剧本台侧三条路由算剧本台，运行台和登录页不算', () => {
    expect(isScriptRoute('library')).toBe(true)
    expect(isScriptRoute('series')).toBe(true)
    expect(isScriptRoute('workbench')).toBe(true)
    expect(isScriptRoute('studio')).toBe(false)
    expect(isScriptRoute('login')).toBe(false)
    expect(isScriptRoute(undefined)).toBe(false)
  })

  it('只记剧本台地址，在运行台切列表不会把记忆冲掉', () => {
    expect(lastScriptPath.value).toBe('/')
    rememberScriptRoute({ name: 'workbench', fullPath: '/p/ep-3' })
    expect(lastScriptPath.value).toBe('/p/ep-3')

    rememberScriptRoute({ name: 'studio', fullPath: '/studio?view=hub' })
    expect(lastScriptPath.value).toBe('/p/ep-3')

    rememberScriptRoute({ name: 'series', fullPath: '/s/series-1' })
    expect(lastScriptPath.value).toBe('/s/series-1')

    // 空地址不该把已有的记忆抹成空串（router-link 会跳到当前页）
    rememberScriptRoute({ name: 'library', fullPath: '' })
    expect(lastScriptPath.value).toBe('/s/series-1')
  })

  it('阶段 tab 按集分别记，含不进 project.stage 的三页', () => {
    expect(workbenchTabOf('ep-3')).toBeNull()
    rememberWorkbenchTab('ep-3', 'deliver')
    rememberWorkbenchTab('ep-3', 'previs')
    rememberWorkbenchTab('ep-4', 'subjects')

    expect(workbenchTabOf('ep-3')).toBe('previs')
    expect(workbenchTabOf('ep-4')).toBe('subjects')
    expect(workbenchTabOf('ep-5')).toBeNull()

    // 空 id 不写，免得留一条 '' 键
    rememberWorkbenchTab('', 'sync')
    expect(workbenchTabOf('')).toBeNull()
  })

  it('项目页子视图默认各集，按项目分别记', () => {
    expect(seriesPaneOf('s-1')).toBe('episodes')
    rememberSeriesPane('s-1', 'subjects')
    expect(seriesPaneOf('s-1')).toBe('subjects')
    expect(seriesPaneOf('s-2')).toBe('episodes')
  })

  it('登出清空：地址、阶段 tab、子视图都不留给下一个账号', () => {
    rememberScriptRoute({ name: 'workbench', fullPath: '/p/ep-3' })
    rememberWorkbenchTab('ep-3', 'deliver')
    rememberSeriesPane('s-1', 'subjects')

    clearScriptNav()

    expect(lastScriptPath.value).toBe('/')
    expect(workbenchTabOf('ep-3')).toBeNull()
    expect(seriesPaneOf('s-1')).toBe('episodes')
  })
})
