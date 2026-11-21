<script setup lang="ts">
/**
 * 主体模块 —— 镜头模板的**测试班子**。
 *
 * 这里定义的不是某一集的角色，而是「用来测模板的那几个人」：
 *   外观 / 服装 / 音色 / 身高 / 参考图。提示词模板里的 subject_definitions
 *   与 <Picture N> 全部由这里投影出去，换人就等于换了测试条件。
 *
 * 三条约束写在界面上，因为它们都是踩过的坑：
 *   ① 一个模板的多次试次，班子和测试棚必须一致 —— 否则结论不可比；
 *   ② 参考图不是"随便配张图"，它锁的是长相与服装，编号按入画顺序从 1 开始；
 *   ③ 人群（p5）不单独出片，它只给多人档当背景。
 */
import { computed, onActivated, ref } from 'vue'
import { NButton, NInput, NInputNumber, NPopconfirm, NPopover, useMessage } from 'naive-ui'
import { useTemplateCastStore, MAX_REFS_PER_MEMBER } from '@/stores/templateCast'
import { useShotTemplateStore } from '@/stores/shotTemplates'
import { useImageStore } from '@/stores/images'
import { useRegistryStore } from '@/stores/registry'
import { useProjectStore } from '@/stores/project'
import { useProviderStore } from '@/stores/provider'
import { cleanSingle } from '@/stores/pipeline'
import { buildEntityWriteMessages, type EntityWriteField } from '@/core/llm/assist'
import { CROWD_ID, type TemplateCastMember } from '@/domain/templateCast'
import AiWrite from '@/components/common/AiWrite.vue'

const cast = useTemplateCastStore()
const templates = useShotTemplateStore()
const images = useImageStore()
const registry = useRegistryStore()
const project = useProjectStore()
const provider = useProviderStore()
const message = useMessage()

const CROWD = CROWD_ID

onActivated(() => {
  void cast.load()
  // 这一抽屉没有模型设置的其它入口：不自己读一次，AI 写会一直显示没配置
  if (!provider.providers.length) void provider.load().catch(() => undefined)
  /*
   * 「从本集导入」列的是本集主体，而 registry 是**按集**读的。这个抽屉从模板页
   * 打开时，没有任何别的地方保证那一集已经读过 —— 不读一次，列表永远是空的。
   */
  const pid = project.currentId
  if (pid && registry.loadedProjectId !== pid) void registry.load(pid).catch(() => undefined)
})

/* ── 使用面：谁在哪些模板里出场 ─────────────────────────────────── */

const usage = computed(() => {
  const map = new Map<string, string[]>()
  for (const tpl of templates.items) {
    for (const slot of tpl.stage.slots) {
      const list = map.get(slot.profileId) ?? []
      if (!list.includes(tpl.id)) list.push(tpl.id)
      map.set(slot.profileId, list)
    }
  }
  return map
})

function usageOf(member: TemplateCastMember): number {
  return usage.value.get(member.id)?.length ?? 0
}

function usageNames(member: TemplateCastMember): string {
  const ids = usage.value.get(member.id) ?? []
  return ids
    .slice(0, 6)
    .map((id) => templates.get(id)?.name ?? id)
    .join(' / ')
}

/* ── 编辑 ─────────────────────────────────────────────────────────── */

let saveTimer: ReturnType<typeof setTimeout> | null = null

type ZhField = 'name' | 'look' | 'wear' | 'voice'
/** 中文原名 ↔ 英文词条：中文一改，那条英文就不再是同一件事 */
const EN_OF: Record<ZhField, keyof TemplateCastMember> = {
  name: 'nameEn',
  look: 'lookEn',
  wear: 'wearEn',
  voice: 'voiceEn'
}

/**
 * 每段连改只落一次库，但**要记住改的是哪几栏**。
 *
 * 以前这里直接把 `member.name` 改掉再整份 persist：主体英文（`nameEn` 等）
 * 是跨模板复用的，中文改了它却还留着，提交时就会拿旧英文去跑 —— 界面上
 * 明明改了，出片还是老样子。`patch()` 里那条「中文改了就清英文」的规则，
 * 因为对象已经被改过、比较不出变化，一直没被触发。
 */
const pending = new Map<string, { member: TemplateCastMember; fields: Set<ZhField> }>()

function commit(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    void flushEdits()
  }, 320)
}

function editZh(member: TemplateCastMember, field: ZhField, value: string): void {
  member[field] = value
  const entry = pending.get(member.id) ?? { member, fields: new Set<ZhField>() }
  entry.fields.add(field)
  pending.set(member.id, entry)
  commit()
}

/** 班子变了 → 落库，并让模板库里没手改过的提示词重拼一遍 */
async function flushEdits(): Promise<void> {
  const changes = [...pending.values()]
  pending.clear()
  if (!changes.length) return
  try {
    for (const { member, fields } of changes) {
      const next: Partial<TemplateCastMember> = {}
      const clearEn: Array<keyof TemplateCastMember> = []
      for (const field of fields) {
        next[field] = member[field]
        clearEn.push(EN_OF[field])
      }
      // 显式作废旧英文：中文已经不是同一件事了，留着它只会让提交悄悄用旧描述
      await cast.patch(member.id, next, { clearEn })
    }
    templates.recomposeAll()
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e), { duration: 8000 })
  }
}

function patch(member: TemplateCastMember, key: keyof TemplateCastMember, value: string | number): void {
  void cast
    .patch(member.id, { [key]: value } as Partial<TemplateCastMember>)
    .then(() => {
      templates.recomposeAll()
    })
    .catch((e) => message.error(e instanceof Error ? e.message : String(e), { duration: 8000 }))
}

function setName(member: TemplateCastMember, value: string): void {
  editZh(member, 'name', value)
}

function setLook(member: TemplateCastMember, value: string): void {
  editZh(member, 'look', value)
}

function setWear(member: TemplateCastMember, value: string): void {
  editZh(member, 'wear', value)
}

function setVoice(member: TemplateCastMember, value: string): void {
  editZh(member, 'voice', value)
}

/* ── AI 写外观 / 服装 / 音色 ────────────────────────────────────────── */

/*
 * 和剧本台「主体」那一套完全同源：同一份提示词、同一条中文底稿规则。
 * 班子测的是**模板**，人是谁不重要 —— 所以这里没有原文、没有项目里的
 * 其他主体，只给同班子的人名避免互相写串。
 *
 * 写回来的仍是中文：英文词条由 editZh 一并作废，提交时统一重译。
 */
const AI_FIELD_LABEL: Record<EntityWriteField, string> = {
  textDesc: '外观',
  costumeDesc: '服装与身形',
  voiceDesc: '音色'
}

const AI_FIELD_ZH: Record<EntityWriteField, ZhField> = {
  textDesc: 'look',
  costumeDesc: 'wear',
  voiceDesc: 'voice'
}

const AI_PRESETS: Record<EntityWriteField, string[]> = {
  textDesc: ['更具体：脸型 / 五官 / 发型', '加一个标志性细节', '别写穿着'],
  costumeDesc: ['写全套：款式 / 颜色 / 材质 / 鞋', '换一套更旧的', '不写只属于某一拍的状态'],
  voiceDesc: ['声音再低一点', '加一点沙哑', '语速慢，尾音压着']
}

/** `成员:字段` —— 一个页面里可能好几颗同时在跑，不能让它们共用一个忙状态 */
const aiBusy = ref('')

function aiBusyOf(member: TemplateCastMember, field: EntityWriteField): boolean {
  return aiBusy.value === `${member.id}:${field}`
}

function aiDisabled(member: TemplateCastMember, field: EntityWriteField): boolean {
  return !provider.ready || (!!aiBusy.value && !aiBusyOf(member, field))
}

function aiDisabledReason(member: TemplateCastMember, field: EntityWriteField): string {
  if (!provider.ready) return '还没配置文本模型'
  return `${AI_FIELD_LABEL[field]}正在生成`
}

async function aiWrite(member: TemplateCastMember, field: EntityWriteField, brief: string): Promise<void> {
  if (aiBusy.value) return
  if (!provider.ready) {
    message.warning('AI 写班子要先在「设置 → 模型」里配一个供应商')
    return
  }
  aiBusy.value = `${member.id}:${field}`
  try {
    const [system, user] = buildEntityWriteMessages({
      field,
      entity: {
        name: member.name,
        // 班子统一按「会说话的真人」写：外观 / 服装 / 音色三栏都对得上
        type: 'character',
        kind: 'speaking',
        textDesc: member.look,
        costumeDesc: member.wear,
        voiceDesc: member.voice
      },
      peers: cast.people.filter((m) => m.id !== member.id).map((m) => m.name),
      requirement: brief.trim() || undefined,
      // 和剧本台一致：先落中文底稿，英文在提交那一刻统一译
      language: 'zh'
    })
    const text = cleanSingle(await provider.callText([system, user], {
      temperature: 0.55,
      label: `写班子${AI_FIELD_LABEL[field]} · ${member.name}`
    }))
    if (!text) throw new Error('模型没写出内容，换一句要求再试一次')
    editZh(member, AI_FIELD_ZH[field], text)
    message.success(`${AI_FIELD_LABEL[field]}已写入；改过中文，旧英文词条作废，提交时会重译`)
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e), { duration: 9000 })
  } finally {
    aiBusy.value = ''
  }
}

async function add(): Promise<void> {
  await cast.add()
  message.success('已加一位新成员，先把外观和服装写清，再挂参考图')
}

async function remove(member: TemplateCastMember): Promise<void> {
  if (cast.people.length <= 1) {
    message.warning('至少要留一位具名成员；人群固定保留')
    return
  }
  // 先把用到他的槽位挪给还在的第一个人：不然槽位指着一个不存在的人，
  // 提示词会静默落到「班子里第一个」身上，用户根本不知道自己改了哪条模板
  const fallback = cast.people.find((m) => m.id !== member.id)?.id ?? ''
  let touched = 0
  for (const tpl of templates.items) {
    let hit = false
    for (const slot of tpl.stage.slots) {
      if (slot.profileId === member.id) {
        slot.profileId = fallback
        hit = true
      }
    }
    if (hit) {
      templates.save(tpl)
      touched += 1
    }
  }
  const ok = await cast.remove(member.id)
  if (!ok) return
  message.success(`已删除 ${member.name}${touched ? `，${touched} 条模板改由 ${cast.people[0]?.name ?? '—'} 上场` : ''}`)
}

/* ── 参考图 ───────────────────────────────────────────────────────── */

const fileInput = ref<HTMLInputElement | null>(null)
/** 正在给谁传图（一次只允许一条） */
const uploadTarget = ref<string>('')
const uploading = ref(false)
/** 正在给谁出定妆照 */
const generating = ref('')

function pickFile(member: TemplateCastMember): void {
  if (member.refs.length >= MAX_REFS_PER_MEMBER) {
    message.warning(`最多 ${MAX_REFS_PER_MEMBER} 张：正脸 / 侧面 / 全身`)
    return
  }
  uploadTarget.value = member.id
  fileInput.value?.click()
}

async function onFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  const memberId = uploadTarget.value
  if (!file || !memberId) return
  if (!/^image\//.test(file.type)) {
    message.error('参考图只收图片')
    return
  }
  uploading.value = true
  try {
    await cast.uploadRef(memberId, file)
    templates.recomposeAll()
    message.success('参考图已挂上：提示词里的 <Picture N> 会跟着改')
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e))
  } finally {
    uploading.value = false
    uploadTarget.value = ''
  }
}

/**
 * 按文字描述出一张定妆照。
 *
 * 为什么要有这条路：不是每个人手头都有现成的定妆照，而「有没有一张固定的脸」
 * 直接决定多次试次能不能比。这张图走的是普通出图通道，出来就落模板资产目录，
 * 与上传的图同等对待（不占 <Picture N> 以外的任何东西）。
 */
async function generateRef(member: TemplateCastMember): Promise<void> {
  generating.value = member.id
  try {
    const prompt = [
      `角色定妆照：${member.name}`,
      member.look,
      member.wear,
      '正面全身站姿，浅灰无背景，柔和顶光，写实摄影风格',
      '画面里只有这一个人，不出现文字、分格与道具'
    ]
      .filter(Boolean)
      .join('；')
    const blob = await images.generate({ prompt, task: { label: `定妆照 · ${member.name}` } })
    await cast.addBlobRef(member.id, blob, '定妆照')
    templates.recomposeAll()
    message.success(`${member.name} 的定妆照已挂上`)
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e), { duration: 9000 })
  } finally {
    generating.value = ''
  }
}

async function removeRef(member: TemplateCastMember, refId: string): Promise<void> {
  await cast.removeRef(member.id, refId)
  templates.recomposeAll()
  message.success('已移除这张参考图')
}

/* ── 从本集导入 ───────────────────────────────────────────────────── */

const projectEntities = computed(() =>
  registry.entities.filter((e) => {
    if (e.kind !== 'speaking' && e.kind !== 'non_speaking') return false
    return !!registry.subjectImageFor(e.id)
  })
)

const hasProject = computed(() => !!project.currentId)

/**
 * 把本集的一个主体复制成班子里的人。
 *
 * 复制而不是引用：那一集被删掉，模板班子不能跟着瞎。文本照抄，
 * 参考图取主体当前那张（<Picture N> 指向的那张），借过来的文件落模板资产目录。
 */
async function importEntity(entityId: string): Promise<void> {
  const entity = registry.entities.find((x) => x.id === entityId)
  if (!entity) return
  const member = await cast.add()
  try {
    await cast.patch(member.id, {
      name: entity.name,
      look: entity.textDesc || entity.textDescEn || '',
      wear: entity.costumeDesc || entity.costumeDescEn || '',
      voice: entity.voiceDesc || '',
      ...(entity.previs?.heightM ? { heightM: entity.previs.heightM } : {})
    })
  } catch (e) {
    message.error(`成员建好了，但资料没存下来：${e instanceof Error ? e.message : String(e)}`, {
      duration: 8000
    })
    return
  }
  const asset = registry.subjectImageFor(entity.id)
  if (asset) {
    const url = registry.assetUrl(asset)
    if (url) {
      try {
        await cast.borrowRef(member.id, url, entity.name, project.current?.name ?? '本集主体')
      } catch (e) {
        message.warning(`成员已建，但参考图没借过来：${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }
  templates.recomposeAll()
  message.success(`已从本集导入 ${entity.name}`)
}

/* ── 预览 ─────────────────────────────────────────────────────────── */

const preview = ref<{ url: string; label: string } | null>(null)

function openPreview(member: TemplateCastMember, refId: string): void {
  const ref1 = member.refs.find((r) => r.id === refId)
  if (!ref1) return
  preview.value = { url: cast.refUrl(ref1), label: `${member.name} · ${ref1.label}` }
}
</script>

<template>
  <div class="cast">
    <header class="cast-head">
      <div class="cast-title">
        <h3>测试班子</h3>
        <span class="cast-count">{{ cast.people.length }} 人<span v-if="cast.crowd"> + 人群</span></span>
        <span v-if="cast.missingRefCount" class="cast-warn">
          {{ cast.missingRefCount }} 人还没挂参考图 —— 出片时只会按文字描述长，跨试次难保是同一张脸
        </span>
        <span v-else class="cast-ok">全员都有参考图</span>
      </div>
      <div class="cast-actions">
        <n-popover v-if="hasProject" trigger="click" placement="bottom-end" :show-arrow="false">
          <template #trigger>
            <n-button size="small" :disabled="!projectEntities.length">从本集导入</n-button>
          </template>
          <div class="import">
            <div class="import-label">
              复制姓名、外观、服装、音色和参考图 —— 复制完与本集脱钩，删集不影响班子
            </div>
            <button
              v-for="entity in projectEntities"
              :key="entity.id"
              class="import-row"
              @click="importEntity(entity.id)"
            >
              <img v-if="registry.subjectImageFor(entity.id)" class="import-thumb" :src="registry.assetUrl(registry.subjectImageFor(entity.id)!) ?? ''" alt="" />
              <span class="import-name">{{ entity.name }}</span>
              <span class="import-kind">{{ entity.kind === 'speaking' ? '会说话' : '不出声' }}</span>
            </button>
            <div v-if="!projectEntities.length" class="import-empty">本集还没有带参考图的主体</div>
          </div>
        </n-popover>
        <n-button size="small" type="primary" @click="add">新增成员</n-button>
      </div>
    </header>

    <div class="cast-hint">
      班子成员决定提示词里的 <code>subject_definitions</code> 与 <code>&lt;Picture N&gt;</code>；改了班子，所有
      <b>没手改过</b>的模板提示词会跟着重拼。人群固定保留，只给多人档当背景。
    </div>

    <div class="cast-body">
      <article
        v-for="member in cast.people"
        :key="member.id"
        class="member"
        :class="{ 'is-dim': !member.refs.length }"
      >
        <div class="member-top">
          <span class="member-dot" :style="{ background: member.color }" />
          <input
            class="member-name"
            :value="member.name"
            spellcheck="false"
            placeholder="名字"
            @input="setName(member, ($event.target as HTMLInputElement).value)"
          />
          <span class="member-use" :title="usageNames(member) || '还没有模板用这个人'">
            {{ usageOf(member) }} 条模板
          </span>
          <n-popconfirm @positive-click="remove(member)">
            <template #trigger>
              <button class="member-del" title="删除成员">×</button>
            </template>
            删掉 {{ member.name }}？用到他的模板会退回第一个成员。
          </n-popconfirm>
        </div>

        <!-- 参考图：三格，满了就禁用 -->
        <div class="refs">
          <div
            v-for="ref1 in member.refs"
            :key="ref1.id"
            class="ref"
            :title="`${ref1.label} · 点击查看`"
            @click="openPreview(member, ref1.id)"
          >
            <img :src="cast.refUrl(ref1)" :alt="ref1.label" />
            <button class="ref-del" title="移除这张" @click.stop="removeRef(member, ref1.id)">×</button>
            <span v-if="ref1.from === 'project'" class="ref-src">本集</span>
          </div>
          <button
            v-for="i in Math.max(0, MAX_REFS_PER_MEMBER - member.refs.length)"
            :key="`slot-${i}`"
            class="ref ref-add"
            :disabled="uploading"
            title="上传参考图（正脸 / 侧面 / 全身）"
            @click="pickFile(member)"
          >
            <span class="ref-plus">+</span>
          </button>
          <button
            v-if="member.refs.length < MAX_REFS_PER_MEMBER"
            class="ref-ai"
            :disabled="!!generating"
            :title="`按外观与服装出一张定妆照：${member.name}`"
            @click="generateRef(member)"
          >
            {{ generating === member.id ? '出图中' : 'AI 定妆照' }}
          </button>
          <div class="refs-note">
            {{ member.refs.length }}/{{ MAX_REFS_PER_MEMBER }}
            <template v-if="member.refs.length">
              · 提示词里写 <code>&lt;Picture N&gt;</code>
            </template>
            <template v-else> · 没图就只靠文字</template>
          </div>
        </div>

        <div class="field">
          <div class="field-head">
            <span>外观</span>
            <AiWrite
              title="写外观"
              hint="只写长相，不写穿着；跨模板复用，别写只属于某一集的设定。"
              :presets="AI_PRESETS.textDesc"
              :busy="aiBusyOf(member, 'textDesc')"
              :disabled="aiDisabled(member, 'textDesc')"
              :disabled-reason="aiDisabledReason(member, 'textDesc')"
              variant="chip"
              label="AI"
              @run="(brief: string) => aiWrite(member, 'textDesc', brief)"
            />
          </div>
          <n-input
            type="textarea"
            size="tiny"
            :value="member.look"
            :autosize="{ minRows: 2, maxRows: 4 }"
            placeholder="年龄、脸型、发型、肤色…"
            @update:value="(v: string) => setLook(member, v)"
          />
        </div>
        <div class="field">
          <div class="field-head">
            <span>服装与身形</span>
            <AiWrite
              title="写服装与身形"
              hint="写这一套造型与体型；不重复长相，不写只属于某一拍的状态。"
              :presets="AI_PRESETS.costumeDesc"
              :busy="aiBusyOf(member, 'costumeDesc')"
              :disabled="aiDisabled(member, 'costumeDesc')"
              :disabled-reason="aiDisabledReason(member, 'costumeDesc')"
              variant="chip"
              label="AI"
              @run="(brief: string) => aiWrite(member, 'costumeDesc', brief)"
            />
          </div>
          <n-input
            type="textarea"
            size="tiny"
            :value="member.wear"
            :autosize="{ minRows: 2, maxRows: 4 }"
            placeholder="上衣、下装、鞋、体态…"
            @update:value="(v: string) => setWear(member, v)"
          />
        </div>
        <div class="member-row">
          <div class="field inline">
            <div class="field-head">
              <span>音色</span>
              <AiWrite
                title="写音色"
                hint="一句给音色模型的描述；不是台词，也不是性格分析。"
                :presets="AI_PRESETS.voiceDesc"
                :busy="aiBusyOf(member, 'voiceDesc')"
                :disabled="aiDisabled(member, 'voiceDesc')"
                :disabled-reason="aiDisabledReason(member, 'voiceDesc')"
                variant="chip"
                label="AI"
                @run="(brief: string) => aiWrite(member, 'voiceDesc', brief)"
              />
            </div>
            <n-input
              size="tiny"
              :value="member.voice"
              placeholder="这一镜说话时才写进提示词"
              @update:value="(v: string) => setVoice(member, v)"
            />
          </div>
          <label class="field tight">
            <span>身高</span>
            <n-input-number
              size="tiny"
              :value="member.heightM"
              :min="1"
              :max="2.2"
              :step="0.01"
              :show-button="false"
              @update:value="(v: number | null) => patch(member, 'heightM', Number(v) || 1.68)"
            />
          </label>
          <label class="field tight">
            <span>白模色</span>
            <input
              class="color"
              type="color"
              :value="member.color"
              @input="patch(member, 'color', ($event.target as HTMLInputElement).value)"
            />
          </label>
        </div>
      </article>

      <!-- 人群：固定保留，不进正片 -->
      <article v-if="cast.crowd" class="member is-crowd">
        <div class="member-top">
          <span class="member-dot" :style="{ background: cast.crowd.color }" />
          <span class="member-name static">{{ cast.crowd.name }}</span>
          <span class="member-use">只给多人档当背景</span>
        </div>
        <p class="crowd-note">
          人数与散布是**模板**的参数（试拍台右栏「群组 N 人 / 散布」），不是班子的属性：
          同一条人群镜头，8 人和 12 人跑出来的结论不一样，得分开记。
        </p>
        <p class="crowd-note">{{ cast.crowd.look }}，{{ cast.crowd.wear }}。</p>
      </article>
    </div>

    <input ref="fileInput" type="file" accept="image/*" class="hidden-file" @change="onFile" />

    <div v-if="preview" class="lightbox" @click="preview = null">
      <img :src="preview.url" :alt="preview.label" />
      <span class="lightbox-label">{{ preview.label }}</span>
    </div>
  </div>
</template>

<style scoped>
.cast {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  height: 100%;
}
.cast-head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 0 0 auto;
}
.cast-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}
.cast-title h3 {
  margin: 0;
  font-size: var(--fs-xl);
  font-weight: 600;
  color: var(--text);
}
.cast-count {
  font-size: var(--fs-md);
  font-weight: 500;
  color: var(--label);
  font-variant-numeric: tabular-nums;
}
.cast-warn {
  font-size: var(--fs-sm);
  font-weight: 500;
  color: var(--warn-ink);
}
.cast-ok {
  font-size: var(--fs-sm);
  font-weight: 500;
  color: var(--ok-ink);
}
.cast-actions {
  margin-left: auto;
  display: flex;
  gap: 8px;
}
.cast-hint {
  flex: 0 0 auto;
  padding: 8px 11px;
  border-radius: 8px;
  background: var(--panel-2);
  border: 1px solid var(--line);
  font-size: var(--fs-sm);
  line-height: 1.65;
  color: var(--text-2);
}
.cast-hint code {
  font-family: var(--mono);
  font-size: var(--fs-xs);
  color: var(--accent-ink);
}
.cast-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 12px;
  align-content: start;
  padding: 2px 2px 20px;
}
.member {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
}
.member.is-dim {
  border-color: var(--warn-line, var(--line-strong));
}
.member.is-crowd {
  background: var(--panel-2);
  border-style: dashed;
}
.member-top {
  display: flex;
  align-items: center;
  gap: 7px;
}
.member-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex: 0 0 auto;
}
.member-name {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--fs-lg);
  font-weight: 600;
  color: var(--text);
  background: transparent;
  border: 1px solid transparent;
  border-radius: 6px;
  padding: 2px 5px;
  outline: none;
}
.member-name.static {
  padding: 2px 5px;
}
.member-name:hover,
.member-name:focus {
  border-color: var(--click-line);
  background: var(--panel-inset);
}
.member-use {
  font-size: var(--fs-xs);
  font-weight: 500;
  color: var(--label);
  white-space: nowrap;
}
.member-del {
  border: 1px solid transparent;
  background: transparent;
  color: var(--label);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  padding: 0 4px;
  border-radius: 5px;
}
.member-del:hover {
  color: var(--err-ink);
  background: var(--err-soft);
  border-color: var(--err-line);
}
.refs {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ref {
  position: relative;
  width: 56px;
  height: 56px;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--click-line);
  background: var(--panel-inset);
  cursor: pointer;
  flex: 0 0 auto;
  transition: border-color 0.12s, background 0.12s;
}
.ref:hover {
  border-color: var(--accent);
  background: var(--click-bg);
}
.ref img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.ref-del {
  position: absolute;
  right: 1px;
  top: 1px;
  width: 17px;
  height: 17px;
  border: none;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.6);
  color: #fff;
  font-size: var(--fs-base);
  line-height: 17px;
  padding: 0;
  cursor: pointer;
  opacity: 0.55;
  transition: opacity 0.12s, background 0.12s;
}
.ref:hover .ref-del,
.ref-del:focus-visible {
  opacity: 1;
}
.ref-del:hover {
  background: var(--err);
}
.ref-src {
  position: absolute;
  left: 2px;
  bottom: 2px;
  padding: 0 4px;
  border-radius: 999px;
  font-size: var(--fs-sm);
  font-weight: 600;
  line-height: 14px;
  background: rgba(0, 0, 0, 0.55);
  color: #fff;
}
.ref-add {
  border: 1px dashed var(--click-line);
  color: var(--click-ink);
  background: var(--click-bg);
  display: flex;
  align-items: center;
  justify-content: center;
}
.ref-add:hover {
  border-color: var(--accent);
  color: var(--accent-ink);
  background: var(--click-bg-hover);
}
.ref-plus {
  font-size: 19px;
  font-weight: 600;
  line-height: 1;
}
.ref-ai {
  border: 1px solid var(--accent-line);
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-size: var(--fs-sm);
  font-weight: 600;
  padding: 3px 9px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
}
.ref-ai:hover {
  border-color: var(--accent);
  background: var(--click-bg-hover);
}
.ref-ai:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.refs-note {
  font-size: var(--fs-xs);
  color: var(--muted-2);
  margin-left: 2px;
}
.refs-note code {
  font-family: var(--mono);
}
.field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: var(--fs-sm);
  font-weight: 500;
  color: var(--label);
}
.field-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 22px;
}
.field-head > span {
  flex: 1 1 auto;
}
.field.inline {
  flex: 1 1 auto;
  min-width: 0;
}
.field.tight {
  flex: 0 0 88px;
}
.member-row {
  display: flex;
  align-items: flex-end;
  gap: 8px;
}
.color {
  width: 100%;
  height: 24px;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: transparent;
  cursor: pointer;
}
.crowd-note {
  margin: 0;
  font-size: var(--fs-sm);
  line-height: 1.65;
  color: var(--text-2);
}
.import {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 260px;
  max-height: 320px;
  overflow-y: auto;
}
.import-label {
  font-size: var(--fs-xs);
  line-height: 1.55;
  color: var(--muted-2);
  padding-bottom: 4px;
  border-bottom: 1px solid var(--line);
  margin-bottom: 3px;
}
.import-row {
  display: flex;
  align-items: center;
  gap: 8px;
  border: 1px solid transparent;
  background: transparent;
  padding: 5px 6px;
  border-radius: 6px;
  cursor: pointer;
  text-align: left;
  font-size: var(--fs-base);
  font-weight: 500;
  color: var(--text);
  font-family: inherit;
}
.import-row:hover {
  background: var(--click-bg);
  border-color: var(--click-line);
  color: var(--click-ink);
}
.import-thumb {
  width: 28px;
  height: 28px;
  border-radius: 6px;
  object-fit: cover;
  flex: 0 0 auto;
}
.import-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.import-kind {
  font-size: var(--fs-xs);
  color: var(--muted-2);
}
.import-empty {
  font-size: var(--fs-sm);
  color: var(--muted-2);
  padding: 6px 2px;
}
.hidden-file {
  display: none;
}
.lightbox {
  position: fixed;
  inset: 0;
  z-index: 3000;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: rgba(0, 0, 0, 0.62);
  cursor: zoom-out;
}
.lightbox img {
  max-width: min(760px, 78vw);
  max-height: 74vh;
  border-radius: 8px;
  background: #111;
}
.lightbox-label {
  font-size: var(--fs-lg);
  font-weight: 500;
  color: rgba(255, 255, 255, 0.92);
}
</style>
