/**
 * 台词方式：对白 / 画外音 / 内心话。
 *
 * 句式由引擎拼装，UI、校验、提示词解析都从这里取同一份口径 ——
 * 三处各写一遍正则，迟早会出现「卡片显示画外音、校验却按对白报错」。
 */

import type { Beat, VoiceMode } from './types'

export const VOICE_MODES: VoiceMode[] = ['spoken', 'voiceover', 'inner']

export const VOICE_MODE_LABEL: Record<VoiceMode, string> = {
  spoken: '对白',
  voiceover: '画外音',
  inner: '内心话'
}

export const VOICE_MODE_HINT: Record<VoiceMode, string> = {
  spoken: '说话人在画面里，正常对口型',
  voiceover: '声音是说话人的，但这一拍不是他张嘴说的；人可以不进画面',
  inner: '说话人在画面里，嘴唇不动，声音是内心独白'
}

/** H3 认的字面量：必须是完整短语，别拆成 "voiceover:" 之类的简写 */
export const OFF_SCREEN_VOICEOVER = 'says in an off-screen voiceover:'

/** 只在台词段生效；非法值一律退回 spoken */
export function voiceModeOf(beat: Pick<Beat, 'kind' | 'voiceMode'>): VoiceMode {
  if (beat.kind !== 'dialogue') return 'spoken'
  return beat.voiceMode === 'voiceover' || beat.voiceMode === 'inner'
    ? beat.voiceMode
    : 'spoken'
}

/** 画外音 / 内心话：台词行要走 H3 的 off-screen voiceover 句式 */
export function isOffScreenVoice(beat: Pick<Beat, 'kind' | 'voiceMode'>): boolean {
  return voiceModeOf(beat) !== 'spoken'
}

/**
 * 嘴唇不动的从句。
 *
 * 用名字而不是 his/her：主体没有性别字段，猜一个会让画面里的人被写错；
 * 名字在英文模式下由本地化词条换掉，结构本身不用改。
 */
export function lipsClosedClause(name: string): string {
  return ` while ${name}'s lips remain completely closed.`
}
