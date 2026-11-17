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
import { CROWD_ID, type TemplateCastMember } from '@/domain/templateCast'

const cast = useTemplateCastStore()
const templates = useShotTemplateStore()
const images = useImageStore()
const registry = useRegistryStore()
const project = useProjectStore()
const message = useMessage()

const CROWD = CROWD_ID

onActivated(() => {
  void cast.load()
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

function commit(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    void recast()
  }, 320)
}

/** 班子变了 → 模板库里没手改过的提示词重拼一遍 */
async function recast(): Promise<void> {
  try {
    await cast.persist()
    templates.recomposeAll()
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e))
  }
}

function patch(member: TemplateCastMember, key: keyof TemplateCastMember, value: string | number): void {
  void cast.patch(member.id, { [key]: value } as Partial<TemplateCastMember>).then(() => {
    templates.recomposeAll()
  })
}

function setName(member: TemplateCastMember, value: string): void {
  member.name = value
  commit()
}

function setLook(member: TemplateCastMember, value: string): void {
  member.look = value
  commit()
}

function setWear(member: TemplateCastMember, value: string): void {
  member.wear = value
  commit()
}

function setVoice(member: TemplateCastMember, value: string): void {
  member.voice = value
  commit()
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
  await cast.patch(member.id, {
    name: entity.name,
    look: entity.textDesc || entity.textDescEn || '',
    wear: entity.costumeDesc || entity.costumeDescEn || '',
    voice: entity.voiceDesc || '',
    ...(entity.previs?.heightM ? { heightM: entity.previs.heightM } : {})
  })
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

        <label class="field">
          <span>外观</span>
          <n-input
            type="textarea"
            size="tiny"
            :value="member.look"
            :autosize="{ minRows: 2, maxRows: 4 }"
            placeholder="年龄、脸型、发型、肤色…"
            @update:value="(v: string) => setLook(member, v)"
          />
        </label>
        <label class="field">
          <span>服装与身形</span>
          <n-input
            type="textarea"
            size="tiny"
            :value="member.wear"
            :autosize="{ minRows: 2, maxRows: 4 }"
            placeholder="上衣、下装、鞋、体态…"
            @update:value="(v: string) => setWear(member, v)"
          />
        </label>
        <div class="member-row">
          <label class="field inline">
            <span>音色</span>
            <n-input
              size="tiny"
              :value="member.voice"
              placeholder="这一镜说话时才写进提示词"
              @update:value="(v: string) => setVoice(member, v)"
            />
          </label>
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
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
}
.cast-count {
  font-size: 11px;
  color: var(--muted-2);
  font-variant-numeric: tabular-nums;
}
.cast-warn {
  font-size: 11px;
  color: var(--warn-ink);
}
.cast-ok {
  font-size: 11px;
  color: var(--ok-ink);
}
.cast-actions {
  margin-left: auto;
  display: flex;
  gap: 8px;
}
.cast-hint {
  flex: 0 0 auto;
  padding: 7px 10px;
  border-radius: 8px;
  background: var(--panel-2);
  border: 1px solid var(--line);
  font-size: 11px;
  line-height: 1.65;
  color: var(--muted);
}
.cast-hint code {
  font-family: var(--mono);
  font-size: 10.5px;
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
  font-size: 13px;
  font-weight: 500;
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
  border-color: var(--line);
  background: var(--panel-inset);
}
.member-use {
  font-size: 10.5px;
  color: var(--muted-3);
  white-space: nowrap;
}
.member-del {
  border: none;
  background: transparent;
  color: var(--muted-3);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
  padding: 0 3px;
  border-radius: 4px;
}
.member-del:hover {
  color: var(--err);
  background: var(--hover);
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
  border: 1px solid var(--line);
  background: var(--panel-inset);
  cursor: pointer;
  flex: 0 0 auto;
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
  width: 15px;
  height: 15px;
  border: none;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.55);
  color: #fff;
  font-size: 11px;
  line-height: 15px;
  padding: 0;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.12s;
}
.ref:hover .ref-del {
  opacity: 1;
}
.ref-src {
  position: absolute;
  left: 2px;
  bottom: 2px;
  padding: 0 4px;
  border-radius: 999px;
  font-size: 9.5px;
  line-height: 13px;
  background: rgba(0, 0, 0, 0.5);
  color: #fff;
}
.ref-add {
  border-style: dashed;
  color: var(--muted-2);
  display: flex;
  align-items: center;
  justify-content: center;
}
.ref-add:hover {
  border-color: var(--accent-line);
  color: var(--accent-ink);
  background: var(--accent-soft);
}
.ref-plus {
  font-size: 17px;
  line-height: 1;
}
.ref-ai {
  border: 1px dashed var(--accent-line);
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-size: 10.5px;
  padding: 2px 7px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
}
.ref-ai:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.refs-note {
  font-size: 10.5px;
  color: var(--muted-3);
  margin-left: 2px;
}
.refs-note code {
  font-family: var(--mono);
}
.field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 10.5px;
  color: var(--muted-2);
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
  font-size: 11px;
  line-height: 1.65;
  color: var(--muted-2);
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
  font-size: 10.5px;
  line-height: 1.55;
  color: var(--muted-3);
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
  padding: 4px 5px;
  border-radius: 6px;
  cursor: pointer;
  text-align: left;
  font-size: 12px;
  color: var(--text);
  font-family: inherit;
}
.import-row:hover {
  background: var(--hover);
  border-color: var(--line);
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
  font-size: 10.5px;
  color: var(--muted-3);
}
.import-empty {
  font-size: 11px;
  color: var(--muted-3);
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
  font-size: 12px;
  color: rgba(255, 255, 255, 0.86);
}
</style>
