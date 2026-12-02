import type { Lang, ProjectSettings } from './types'

/* ------------------------------------------------------------------ *
 * 全片场景总述 —— 全片只有一条，环境没有变化时写 NA
 *
 * 它在「② 细节填充」每张卡片上都有一页（涉及到的角色各一页 + 场景一页），
 * 但不管在哪张卡片里改，写的都是这一份：存 settings，不随卡片变。
 *
 * 去向：拼进 subject_definitions 里场景实体的那条定义行（每段一条），
 * 提示词仍是六段式；NA / 空就不拼。
 * ------------------------------------------------------------------ */

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 「全片环境没有变化」的写法。空串也算 NA —— 没写就是没有要求。
 * 除了 NA，也认中文的「无 / 无变化 / 不变」，免得用户被一个英文词卡住。
 */
export function isScenePerfNA(text: string | null | undefined): boolean {
  const v = (text ?? '').trim()
  if (!v) return true
  return /^(n\/?a|n\.?a\.?|no\s+change|无|没有|无变化|不变)$/i.test(v)
}

/**
 * 场景总述拼进提示词的那一句。NA / 空 = 不拼（返回空串）。
 * 英文侧缺译文时回退中文 —— 与实体词条一致，漏译由门禁报出来。
 */
export function scenePerfText(
  settings: Pick<ProjectSettings, 'scenePerf' | 'scenePerfEn'> | null | undefined,
  lang: Lang
): string {
  const zh = asText(settings?.scenePerf)
  const en = asText(settings?.scenePerfEn)
  const value = lang === 'en' ? en || zh : zh
  if (isScenePerfNA(value)) return ''
  const label = lang === 'zh' ? '全片场景' : 'global scene'
  const body = value.replace(/[。.；;，,、\s]+$/, '')
  return `${label}${lang === 'zh' ? '：' : ': '}${body}`
}
