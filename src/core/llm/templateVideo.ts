/**
 * 参考视频 → 白模：把一段实拍 / 动画里的走位与运镜，还原成白模参数。
 *
 * 白模引擎只有站位预设、动作词表、运镜词表三组离散参数，**不是逐帧动作捕捉**。
 * 所以这里让视觉模型按时间顺序看抽出来的关键帧，把这一镜「主要怎么演、怎么拍」
 * 折成与「一句改白模」（templateStage）完全相同的补丁结构；落槽位、校验、撤回
 * 全部复用那条链路，不另写一套应用器。
 *
 * 帧在本地抽（storyMedia.videoToFrames），只把 JPEG data URL 发给模型：
 * 原视频不进后端、不上传 —— 白模要的是画面里的关系，不是那份文件本身。
 */
import type { ShotTemplate } from '@/domain/shotTemplate'
import type { TemplateCastMember } from '@/domain/templateCast'
import { stageContext } from './templateStage'
import type { AnyChatMessage, ChatContentPart } from './types'

const SYSTEM = `你是白模预演的还原助手。用户给一段参考视频，视频已按时间顺序抽成若干帧（第 1 帧最早）。你要把这一镜的走位、主要动作、朝向和运镜，折成一份结构化补丁。

这不是逐帧动作捕捉：白模只有三个离散词表（站位预设 / 动作 / 运镜）。你只还原这一镜最主要的安排：
- 画面里有几个主要人物、谁是主位（离镜头最近、动作最多的那个）；
- 每个人大致站在画面哪个方位（只能用站位词表）、面向哪边；
- 每个人这一段最主要的动作（只选动作词表里最接近的**一个**，不要按帧描述）；
- 机位这一段最主要的运动（只选运镜词表里最接近的一个）；
- 时长取视频时长：超过 10 秒按 10 秒，不到 1 秒按 1 秒。

硬性要求：
1. 只输出补丁 JSON，不要输出改好的整份模板，也不要输出提示词正文。
2. 补丁是「部分」的：只写要改的字段，没提到的字段一律不出现。
3. 定位一律用清单里的序号（1 起）与词表里的 id，不要编造坐标、id 或成员。
4. 视频人数与主体清单不一致时：缺的人用 add[]（具名主体最多 4 个），多余的人用 remove[]；
   同一个人不要因为换了站位就删了再加。
5. 看不清的不要编：机位看不清就不动 camera，在 notes 里说明；动作拆得出来但词表没有，
   选最接近的一个并写进 notes。
6. 视频中间有硬切 / 换场时，只还原第一个连续镜头的安排，并在 notes 里说明后面还有镜头。
7. 朝向用度：0 = 面向镜头，正数 = 转向画面右侧，负数 = 画面左侧，范围 -180..180。
8. 输出必须是合法 JSON，不带解释文字、不带 Markdown 代码块。字段如下：
   summary    一句话说明还原成了什么（可选）
   slots[]    改既有主体：index 必填，其余 profileId / position / faceDeg / motion / speak 按需
   add[]      新增主体：profileId / position / faceDeg / motion / speak（都可选）
   remove[]   删除主体：序号数组
   group      背景人群：n（2..12） / spread（横向米数，0.6..3）
   camera     机位：move（运镜 id） / fov（垂直视角）
   durationSec  整镜时长
   notes      还原不了或需要人确认的事（可选）`

export interface VideoStageInput {
  frames: string[]
  /** 视频时长（秒）；非有限值传 0 */
  duration: number
  /** 每帧对应的时间点（秒），用于给模型建立先后感 */
  times?: number[]
}

/** 视频 → 白模的消息：模板描述与词表复用「一句改白模」的那一份 */
export function buildVideoStageMessages(
  tpl: ShotTemplate,
  cast: TemplateCastMember[],
  input: VideoStageInput
): [AnyChatMessage, AnyChatMessage] {
  const n = input.frames.length
  const duration =
    Number.isFinite(input.duration) && input.duration > 0 ? `${input.duration.toFixed(1)} 秒` : '未知（看画面节奏估，保持 1..10 秒）'
  const parts: ChatContentPart[] = [
    {
      type: 'text',
      text: `【参考视频】
时长：${duration}
按时间顺序抽了 ${n} 帧（第 1 帧最早，帧之间是时间推进，不是同一画面的重复）。

${stageContext(tpl, cast)}

【要求】
按这段视频还原白模：站位取画面里人物的相对方位，动作取这一段最主要的一个，机位取最主要的运镜，时长取视频时长。下面的帧按时间顺序给出：`
    }
  ]
  input.frames.forEach((url, i) => {
    const at = input.times?.[i]
    parts.push({
      type: 'text',
      text: `第 ${i + 1} 帧${Number.isFinite(at) ? `（约 ${(at as number).toFixed(1)}s）` : ''}：`
    })
    parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } })
  })
  parts.push({ type: 'text', text: '请只输出补丁 JSON。' })
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: parts }
  ]
}
