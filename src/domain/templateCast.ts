/**
 * 测试班子 —— 镜头模板的「主体模块」。
 *
 * 为什么模板页需要一套自己的主体：
 *   提示词模板只写「摄影机怎么动 / 人怎么动」，它不绑人物。可真要跑一遍验证
 *   模型听没听懂，就得有人在画面里 —— 而且必须是**每次都同几个人**，否则这次
 *   苏禾、下次陆行，两次结论根本不可比（你的报告里「多人身份漂移」就是这一类）。
 *
 * 所以班子是模板的**测试条件**，不是模板内容：
 *   · 一条模板可以被不同班子跑，但同一批试次必须用同一套班子、同一个测试棚；
 *   · 班子跨项目存在（镜头模板是知识，不属于某一集），存后端 kv + 模板资产目录；
 *   · 成员可以挂参考图 —— 挂了才写进提示词的 <Picture N>，出片才有固定的脸。
 *
 * 与「剧本台 · 主体登记」的分工：
 *   那边是某一集的角色（名字、设定图组、出场片段都跟着这一集）；
 *   这边是**用来测模板的固定班子**，只有外观 / 服装 / 音色 / 身高 / 参考图，
 *   不带任何分镜。要从某一集把人搬过来，走「从本集主体导入」，只借外观。
 */

/** 参考图：文件名落在 `<数据目录>/templates/assets/`，URL 由后端地址现拼 */
export interface CastRefImage {
  id: string
  /** 模板资产目录里的文件名 */
  fileName: string
  label: string
  at: number
  /** 出处：upload = 本地上传，project = 从某一集主体借来的外观 */
  from: 'upload' | 'project'
  /** 借用来源的说明（集名 / 主体名），只用于界面追溯 */
  source?: string
}

export interface TemplateCastMember {
  /** 与旧模板的 slot.profileId 对齐：p1–p4 是人，p5 是背景人群 */
  id: string
  name: string
  /** 外观：脸型、年龄、发型、肤色 */
  look: string
  /** 服装与身形：出片时逐字进 subject_definitions */
  wear: string
  /** 音色：这一镜要说话时才有意义 */
  voice: string
  /**
   * 英文（提交给模型的那一份用）。
   *
   * 主体是**跨模板复用**的测试条件：外观只翻一次，之后每条模板都直接拼英文，
   * 不会再因为「换了模板 / 换了人数档」重新翻一遍。缺了就在界面上标「待译」，
   * 绝不拿中文混进英文 prompt。
   */
  nameEn?: string
  lookEn?: string
  wearEn?: string
  voiceEn?: string
  heightM: number
  /** 白模里的色卡 */
  color: string
  refs: CastRefImage[]
  note?: string
}

/** 内置班子：四条人命 + 一群背景人。ids 固定，老模板不用迁移 */
export const CAST_SEED: TemplateCastMember[] = [
  {
    id: 'p1',
    name: '苏禾',
    look: '二十多岁的女性，鹅蛋脸，齐肩黑发，肤色偏白，眉眼清淡',
    wear: '米色风衣、白色圆领衫、深灰长裤、黑低帮皮鞋，身形瘦长',
    voice: '青年女声，语速偏慢，音色清亮克制',
    nameEn: 'Su He',
    lookEn: 'a woman in her twenties, oval face, shoulder-length black hair, fair skin, light delicate brows',
    wearEn: 'beige trench coat, white crew-neck top, dark grey trousers, black low-profile leather shoes, slim build',
    voiceEn: 'young female voice, unhurried, clear and restrained',
    heightM: 1.66,
    color: '#ff7a66',
    refs: []
  },
  {
    id: 'p2',
    name: '陆行',
    look: '三十岁上下的男性，方脸，短寸黑发，肤色偏深，眉骨明显',
    wear: '深蓝工装夹克、黑色 T 恤、卡其长裤、旧皮靴，肩宽体壮',
    voice: '青年男声，低沉略哑，吐字偏慢',
    nameEn: 'Lu Xing',
    lookEn: 'a man around thirty, square face, short cropped black hair, tanned skin, prominent brow ridge',
    wearEn: 'dark blue work jacket, black T-shirt, khaki trousers, worn leather boots, broad sturdy build',
    voiceEn: 'young male voice, low and slightly hoarse, slow delivery',
    heightM: 1.8,
    color: '#55c2ff',
    refs: []
  },
  {
    id: 'p3',
    name: '周阿婆',
    look: '七十岁上下的女性，圆脸，银发盘起，眼角皱纹明显',
    wear: '灰布衫、藏青围裙、黑布鞋，身形矮小略驼',
    voice: '老年女声，气声偏多，句尾下沉',
    nameEn: 'Grandma Zhou',
    lookEn: 'a woman around seventy, round face, silver hair pinned up, visible crow\u2019s feet',
    wearEn: 'grey cloth shirt, navy apron, black cloth shoes, short and slightly stooped',
    voiceEn: 'elderly female voice, breathy, with falling sentence endings',
    heightM: 1.55,
    color: '#8ad48a',
    refs: []
  },
  {
    id: 'p4',
    name: '陈小满',
    look: '十七八岁的少年，圆脸，短碎发，眉毛浓',
    wear: '灰绿卫衣、深色长裤、白球鞋，身形偏瘦',
    voice: '少年男声，语速偏快',
    nameEn: 'Chen Xiaoman',
    lookEn: 'a teenage boy of seventeen or eighteen, round face, short choppy hair, thick eyebrows',
    wearEn: 'grey-green hoodie, dark trousers, white sneakers, lean build',
    voiceEn: 'teenage male voice, fast-paced',
    heightM: 1.7,
    color: '#d7a3ff',
    refs: []
  },
  {
    id: 'p5',
    name: '人群',
    look: '背景人群，面目不强调',
    wear: '素色便装',
    voice: '',
    nameEn: 'the crowd',
    lookEn: 'background crowd, faces not emphasised',
    wearEn: 'plain everyday clothes',
    heightM: 1.7,
    color: '#9aa3b2',
    refs: [],
    note: '只用于多人档的背景人群，不单独出片'
  }
]

/** 人群不算「上台的人」：界面和出场检查都要跳过它 */
export const CROWD_ID = 'p5'

export function defaultCast(): TemplateCastMember[] {
  return CAST_SEED.map((m) => ({ ...m, refs: [] }))
}

export function castMemberOf(members: TemplateCastMember[], id: string): TemplateCastMember {
  return members.find((m) => m.id === id) ?? members[0] ?? CAST_SEED[0]
}

/** 出场的具名成员（不含人群） */
export function peopleOf(members: TemplateCastMember[]): TemplateCastMember[] {
  return members.filter((m) => m.id !== CROWD_ID)
}

/**
 * 这个人还缺哪些英文词条（返回中文原文）。
 * 空数组 = 出英文时可以直接拼，不需要再调模型。
 */
export function castMissingEn(m: TemplateCastMember): string[] {
  const miss: string[] = []
  if (!m.nameEn?.trim() && m.name.trim()) miss.push(m.name)
  if (!m.lookEn?.trim() && m.look.trim()) miss.push(m.look)
  if (!m.wearEn?.trim() && m.wear.trim()) miss.push(m.wear)
  if (!m.voiceEn?.trim() && m.voice.trim()) miss.push(m.voice)
  return miss
}

/** 有多少人还没挂参考图 —— 主体模块顶部那条提醒用它 */
export function missingRefs(members: TemplateCastMember[]): TemplateCastMember[] {
  return peopleOf(members).filter((m) => !m.refs.length)
}

/**
 * 一个新成员的默认值。
 *
 * id 不复用 p1–p5：那五个是内置班子，老模板的槽位指着它们。新建的人另起
 * `c_xxx`，删掉内置的人也不会让老模板的槽位指到别人身上。
 */
export function newCastMember(index: number): TemplateCastMember {
  const palette = ['#ff9f43', '#4ecdc4', '#c084fc', '#f472b6', '#facc15', '#38bdf8']
  return {
    id: `c_${Date.now().toString(36)}_${index}`,
    name: `新成员 ${index}`,
    look: '',
    wear: '',
    voice: '',
    heightM: 1.68,
    color: palette[index % palette.length],
    refs: []
  }
}
