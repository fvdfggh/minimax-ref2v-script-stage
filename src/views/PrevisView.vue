<script setup lang="ts">
/**
 * 角色预演台（一级工作面）。
 *
 * 与「镜头模板」里那些白模模板分开：这里摆的是**这个项目里真实的人**，
 * 而且台上**只有角色，没有场景** —— 不加载环境、不加载道具。
 *
 * 为什么单独一页：
 *   1. 剧本台的白模预演（StagePrevis）必须带环境，因为那一关问的是「这一拍
 *      在什么空间里发生」。但出「参考白模」时，画面里多一面墙、一个货架，
 *      模型就会照着画一间屋子 —— 参考图要的只有人的站位与机位。
 *   2. 模板台的白模舞台摆的是模板班子（固定的几个替身），换不到本段的真人。
 *      要把模板机位套到本段主体上，得有一个「谁都能上台」的地方。
 *
 * 结构：左（项目角色池）+ 中（3D 舞台与抽帧）+ 右（站位 / 机位 / 抽帧设置）。
 * 站位与机位存 `previsStage:<项目id>`，不进项目库、不碰分镜 —— 它只是看片台。
 */
import { computed, defineAsyncComponent, onActivated, onMounted, ref, watch } from 'vue'
import {
  NButton,
  NCheckbox,
  NInputNumber,
  NSelect,
  NSlider,
  NSwitch,
  useMessage
} from 'naive-ui'
import TopTabs from '@/components/TopTabs.vue'
import { backendKv } from '@/core/backend'
import { useProjectStore } from '@/stores/project'
import { useRegistryStore } from '@/stores/registry'
import { aspectOf } from '@/previs/buildProject'
import {
  STAGE_DEFAULT_SECONDS,
  STAGE_FOV,
  STAGE_MAX_ACTORS,
  type CharacterStageRecord,
  type StageActorPlacement,
  type StageCameraInput,
  characterStageProject,
  defaultCamera,
  defaultPlacements,
  freeSlotOf,
  initialPlacements,
  recordOf,
  restorePlacements,
  stageCastOf
} from '@/previs/characterStage'
import { MOTION_CHOICES } from '@/domain/shotTemplate'
import { SHOT_SCALE_LABEL, type ShotScale, type Tilt } from '@/domain/plate'
import { actorIdentityColor } from '@/previs/core/identityPalette'
import type { Entity, ID } from '@/domain/types'

/** three.js 600KB：只在这一页要，主包不背 */
const CharacterStage = defineAsyncComponent(() => import('@/components/previs/CharacterStage.vue'))

const projectStore = useProjectStore()
const registry = useRegistryStore()
const message = useMessage()

const pid = ref<string>('')
const placements = ref<StageActorPlacement[]>([])
const camera = ref<StageCameraInput>(defaultCamera())
const duration = ref(STAGE_DEFAULT_SECONDS)
const selectedId = ref<ID | null>(null)
const loading = ref(false)
/**
 * 站位有没有被手动摆过。
 *
 * 没摆过时加人 = 全员按人数重新均分（左右对称，最耐看）；摆过之后就只给
 * 新人找空位，绝不挪动用户已经调好的人。读回上次记录时视为"摆过"。
 */
const manualLayout = ref(false)

const stage = ref<InstanceType<typeof CharacterStage> | null>(null)
const frames = ref<string[]>([])
const transparent = ref(false)
/** 台面上显示机位白模：默认关，台上只留人 */
const showCamera = ref(false)
const exporting = ref(false)

const projectOptions = computed(() =>
  projectStore.projects.map((project) => ({ label: project.name, value: project.id }))
)
const cast = computed(() => stageCastOf(registry.entities))
const aspect = computed(() => aspectOf(projectStore.settings))

/** 台上的人（按上台顺序给身份色，和 3D 里的颜色同一套） */
const onStage = computed(() =>
  placements.value.map((placement, index) => ({
    placement,
    color: actorIdentityColor(index)
  }))
)

const selected = computed(
  () => placements.value.find((placement) => placement.entity.id === selectedId.value) ?? null
)

const stageProject = computed(() =>
  characterStageProject({
    projectId: pid.value || 'stage',
    name: '角色预演',
    placements: placements.value,
    camera: camera.value,
    aspect: aspect.value,
    durationSec: duration.value
  })
)

const scaleOptions = (Object.keys(SHOT_SCALE_LABEL) as ShotScale[]).map((scale) => ({
  label: SHOT_SCALE_LABEL[scale],
  value: scale
}))
const tiltOptions: Array<{ label: string; value: Tilt }> = [
  { label: '平视', value: 'eye' },
  { label: '略俯视', value: 'high' },
  { label: '微仰角', value: 'low' }
]
const motionOptions = MOTION_CHOICES.map((choice) => ({ label: choice.label, value: choice.id }))

/* ── 读：项目 → 角色 → 站位 ─────────────────────────────────────── */

function recordKey(projectId: string): string {
  return `previsStage:${projectId}`
}

async function loadProject(projectId: string): Promise<void> {
  if (!projectId) return
  loading.value = true
  try {
    await registry.load(projectId)
    let saved: CharacterStageRecord | undefined
    try {
      saved = await backendKv.get<CharacterStageRecord>(recordKey(projectId))
    } catch {
      // 记录读不到不影响摆人：没存过就是默认站位
      saved = undefined
    }
    const restored = restorePlacements(registry.entities, saved?.actors)
    placements.value = restored ?? initialPlacements(registry.entities)
    manualLayout.value = !!restored
    camera.value = saved?.camera ? { ...defaultCamera(), ...saved.camera } : defaultCamera()
    selectedId.value = placements.value[0]?.entity.id ?? null
    frames.value = []
  } finally {
    loading.value = false
  }
}

/* ── 写：站位与机位存本地 ─────────────────────────────────────────── */

let saveTimer: ReturnType<typeof setTimeout> | null = null
function scheduleSave(): void {
  if (saveTimer) clearTimeout(saveTimer)
  const projectId = pid.value
  if (!projectId) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    if (!projectId) return
    void backendKv
      .set(recordKey(projectId), recordOf(placements.value, camera.value))
      .catch(() => undefined)
  }, 700)
}

watch([placements, camera], scheduleSave, { deep: true })

/* ── 角色上下台 ─────────────────────────────────────────────────── */

function isOn(entityId: ID): boolean {
  return placements.value.some((placement) => placement.entity.id === entityId)
}

function colorOf(entityId: ID): string {
  const index = placements.value.findIndex((placement) => placement.entity.id === entityId)
  return index >= 0 ? actorIdentityColor(index) : 'var(--panel-3)'
}

function addActor(entity: Entity): void {
  if (isOn(entity.id)) {
    removeActor(entity.id)
    return
  }
  if (placements.value.length >= STAGE_MAX_ACTORS) {
    message.warning(`台上最多 ${STAGE_MAX_ACTORS} 个人`, { duration: 2600 })
    return
  }
  /*
   * 没手动摆过就整排重分（对称），摆过就只给新人找空位 ——
   * 一律给 x=0 的话，中间往往已经有人，两个人完全重叠，台上看起来
   * "少了一个人"，抽帧才发现有人被挡住。
   */
  const slot = freeSlotOf(placements.value)
  const next: StageActorPlacement[] = [
    ...placements.value,
    { entity, x: slot.x, z: slot.z, faceDeg: 0, motion: 'stand' }
  ]
  placements.value = manualLayout.value ? next : respace(next)
  selectedId.value = entity.id
}

function removeActor(entityId: ID): void {
  placements.value = placements.value.filter((placement) => placement.entity.id !== entityId)
  if (selectedId.value === entityId) selectedId.value = placements.value[0]?.entity.id ?? null
}

/** 保留每个人已有的 z / 朝向 / 动作，只把 x 按人数重新分一遍 */
function respace(list: StageActorPlacement[]): StageActorPlacement[] {
  const slots = defaultPlacements(list.map((placement) => placement.entity))
  return list.map((placement, index) => ({
    ...placement,
    x: slots[index]?.x ?? placement.x
  }))
}

function resetPlacements(): void {
  placements.value = respace(placements.value)
  manualLayout.value = false
  message.success('已按人数重新分开站位', { duration: 2200 })
}

function clearStage(): void {
  placements.value = []
  selectedId.value = null
  frames.value = []
  manualLayout.value = false
}

/* ── 台上拖动与选中 ─────────────────────────────────────────────── */

function onMove(entityId: string, position: { x: number; z: number }): void {
  // 元素 id 是 `el-char-<实体id>`，拖动回来的是元素 id
  const id = entityId.startsWith('el-char-') ? entityId.slice('el-char-'.length) : entityId
  manualLayout.value = true
  placements.value = placements.value.map((placement) =>
    placement.entity.id === id
      ? { ...placement, x: Number(position.x.toFixed(2)), z: Number(position.z.toFixed(2)) }
      : placement
  )
}

function onPick(elementId: string | null): void {
  if (!elementId) return
  selectedId.value = elementId.startsWith('el-char-')
    ? elementId.slice('el-char-'.length)
    : elementId
}

/* ── 站位 / 机位编辑 ────────────────────────────────────────────── */

function patchSelected(patch: Partial<StageActorPlacement>): void {
  const id = selectedId.value
  if (!id) return
  if ('x' in patch || 'z' in patch) manualLayout.value = true
  placements.value = placements.value.map((placement) =>
    placement.entity.id === id ? { ...placement, ...patch } : placement
  )
}

function patchCamera(patch: Partial<StageCameraInput>): void {
  camera.value = { ...camera.value, ...patch }
}

/* ── 抽帧 ───────────────────────────────────────────────────────── */

function exportFrames(): void {
  if (!stage.value || !placements.value.length) return
  exporting.value = true
  try {
    const d = duration.value
    frames.value = stage.value.captureAt([0, d / 2, d], 960, transparent.value)
    if (!frames.value.length) message.warning('没抽到画面：等一下舞台初始化', { duration: 2600 })
  } finally {
    exporting.value = false
  }
}

function download(url: string, index: number): void {
  const a = document.createElement('a')
  a.href = url
  a.download = `角色白模_${index + 1}.png`
  a.click()
}

function downloadAll(): void {
  frames.value.forEach((url, index) => download(url, index))
}

function downloadTopView(): void {
  const url = stage.value?.captureTop(960)
  if (!url) return
  const a = document.createElement('a')
  a.href = url
  a.download = '角色白模_俯视.png'
  a.click()
}

/* ── 生命周期 ───────────────────────────────────────────────────── */

async function boot(): Promise<void> {
  await projectStore.loadAll()
  pid.value = projectStore.currentId ?? projectStore.projects[0]?.id ?? ''
  if (pid.value) await loadProject(pid.value)
  else message.warning('还没有项目：先在剧本台建一个', { duration: 3000 })
}

watch(pid, async (next, prev) => {
  if (!next || next === prev) return
  if (saveTimer) clearTimeout(saveTimer)
  await projectStore.select(next)
  await loadProject(next)
})

onMounted(() => {
  void boot()
})

onActivated(() => {
  // 从别的页面回来：角色可能被改名 / 删了，重新对一遍（站位记录仍在）
  if (pid.value && !loading.value) void loadProject(pid.value)
})
</script>

<template>
  <div class="pv">
    <header class="pv-head">
      <TopTabs />
      <n-select
        v-model:value="pid"
        class="pv-proj"
        size="small"
        :options="projectOptions"
        placeholder="选择项目"
        :consistent-menu-width="false"
      />
      <span class="pv-note">只有角色 · 无场景</span>
      <span class="pv-count">{{ placements.length }} / {{ STAGE_MAX_ACTORS }} 人</span>
      <n-button size="small" :disabled="!placements.length" @click="resetPlacements">重摆</n-button>
      <n-button size="small" :disabled="!placements.length" @click="clearStage">清空</n-button>
    </header>

    <div class="pv-body">
      <!-- 左：这个项目的角色。点一下上台，再点一下收回来 -->
      <aside class="pv-left">
        <div class="pv-sec">
          项目角色
          <span class="pv-sec-n">{{ cast.length }}</span>
        </div>
        <div class="pv-cast">
          <button
            v-for="entity in cast"
            :key="entity.id"
            class="pv-actor"
            :class="{ on: isOn(entity.id), sel: selectedId === entity.id }"
            :title="isOn(entity.id) ? '点一下收回台下' : '点一下放到台上'"
            @click="addActor(entity)"
          >
            <span class="pv-dot" :style="{ background: colorOf(entity.id) }" />
            <span class="pv-nm">{{ entity.name }}</span>
            <span class="pv-tag">{{ isOn(entity.id) ? '在台' : '上台' }}</span>
          </button>
          <p v-if="!cast.length" class="pv-empty">
            这个项目还没有角色。<br />
            先在剧本台建好主体，回来就能摆。
          </p>
        </div>

        <div class="pv-sec pv-sec-2">
          台上
          <span class="pv-sec-n">{{ onStage.length }}</span>
        </div>
        <div class="pv-cast">
          <button
            v-for="row in onStage"
            :key="row.placement.entity.id"
            class="pv-actor stage"
            :class="{ sel: selectedId === row.placement.entity.id }"
            @click="selectedId = row.placement.entity.id"
          >
            <span class="pv-dot" :style="{ background: row.color }" />
            <span class="pv-nm">{{ row.placement.entity.name }}</span>
            <span
              class="pv-x"
              title="收回台下"
              @click.stop="removeActor(row.placement.entity.id)"
            >×</span>
          </button>
        </div>
      </aside>

      <!-- 中：舞台。只有角色，没有环境 -->
      <main class="pv-main">
        <div class="pv-stage-wrap">
          <CharacterStage
            ref="stage"
            :project="stageProject"
            :duration-sec="duration"
            :show-camera="showCamera"
            @move="onMove"
            @pick="onPick"
          />
        </div>

        <div v-if="frames.length" class="pv-frames">
          <div v-for="(url, index) in frames" :key="index" class="pv-frame">
            <img :src="url" :alt="`白模第 ${index + 1} 帧`" />
            <div class="pv-frame-bar">
              <span>{{ ['首帧', '中帧', '尾帧'][index] ?? `第 ${index + 1} 帧` }}</span>
              <button class="pv-link" @click="download(url, index)">下载</button>
            </div>
          </div>
        </div>
        <div v-else class="pv-frames-empty">
          抽 3 帧后在这里预览：首 / 中 / 尾 各一张，画面里只有人和机位。
        </div>
      </main>

      <!-- 右：站位 / 机位 / 抽帧 -->
      <aside class="pv-right">
        <section class="pv-card">
          <div class="pv-card-h">
            站位
            <span v-if="selected" class="pv-card-n">{{ selected.entity.name }}</span>
          </div>
          <template v-if="selected">
            <label class="pv-row">
              <span>横向</span>
              <n-slider
                :value="selected.x"
                :min="-3"
                :max="3"
                :step="0.05"
                @update:value="(v: number) => patchSelected({ x: v })"
              />
              <em>{{ selected.x.toFixed(2) }}m</em>
            </label>
            <label class="pv-row">
              <span>纵深</span>
              <n-slider
                :value="selected.z"
                :min="-3"
                :max="3"
                :step="0.05"
                @update:value="(v: number) => patchSelected({ z: v })"
              />
              <em>{{ selected.z.toFixed(2) }}m</em>
            </label>
            <label class="pv-row">
              <span>朝向</span>
              <n-slider
                :value="selected.faceDeg"
                :min="-180"
                :max="180"
                :step="5"
                @update:value="(v: number) => patchSelected({ faceDeg: v })"
              />
              <em>{{ selected.faceDeg }}°</em>
            </label>
            <label class="pv-row">
              <span>动作</span>
              <n-select
                :value="selected.motion"
                size="small"
                :options="motionOptions"
                :consistent-menu-width="false"
                @update:value="(v: string) => patchSelected({ motion: v as StageActorPlacement['motion'] })"
              />
            </label>
            <p class="pv-tip">在台上直接拖人也可以；拖完这边会跟着变。</p>
          </template>
          <p v-else class="pv-empty">点台上的人，或点左侧「台上」里的名字。</p>
        </section>

        <section class="pv-card">
          <div class="pv-card-h">机位</div>
          <label class="pv-row">
            <span>景别</span>
            <n-select
              :value="camera.scale"
              size="small"
              :options="scaleOptions"
              :consistent-menu-width="false"
              @update:value="(v: ShotScale) => patchCamera({ scale: v })"
            />
          </label>
          <label class="pv-row">
            <span>俯仰</span>
            <n-select
              :value="camera.tilt"
              size="small"
              :options="tiltOptions"
              :consistent-menu-width="false"
              @update:value="(v: Tilt) => patchCamera({ tilt: v })"
            />
          </label>
          <label class="pv-row">
            <span>方位</span>
            <n-slider
              :value="camera.azimuthDeg"
              :min="-180"
              :max="180"
              :step="5"
              @update:value="(v: number) => patchCamera({ azimuthDeg: v })"
            />
            <em>{{ camera.azimuthDeg }}°</em>
          </label>
          <label class="pv-row">
            <span>高度</span>
            <n-checkbox
              :checked="camera.heightM === null"
              @update:checked="(on: boolean) => patchCamera({ heightM: on ? null : 1.6 })"
            >
              自动
            </n-checkbox>
            <n-input-number
              v-if="camera.heightM !== null"
              :value="camera.heightM"
              size="small"
              :min="0.2"
              :max="6"
              :step="0.1"
              class="pv-num"
              @update:value="(v: number | null) => patchCamera({ heightM: v })"
            />
            <em v-else>{{ STAGE_FOV }}° 视角</em>
          </label>
          <label class="pv-row">
            <span>台面</span>
            <n-switch v-model:value="showCamera" size="small" />
            <em>显示机位白模</em>
          </label>
          <p class="pv-tip">方位 0° = 正面，90° = 右侧，180° = 背面。</p>
        </section>

        <section class="pv-card">
          <div class="pv-card-h">
            抽帧
            <span class="pv-card-n">首 / 中 / 尾</span>
          </div>
          <label class="pv-row">
            <span>时长</span>
            <n-slider
              :value="duration"
              :min="1"
              :max="8"
              :step="0.5"
              @update:value="(v: number) => (duration = v)"
            />
            <em>{{ duration.toFixed(1) }}s</em>
          </label>
          <label class="pv-row">
            <span>透明底</span>
            <n-checkbox v-model:checked="transparent">去掉灰底与地面</n-checkbox>
          </label>
          <div class="pv-actions">
            <n-button
              size="small"
              type="primary"
              :disabled="!placements.length || exporting"
              :loading="exporting"
              @click="exportFrames"
            >
              抽 3 帧
            </n-button>
            <n-button size="small" @click="downloadTopView">俯视图</n-button>
            <n-button v-if="frames.length" size="small" quaternary @click="downloadAll">
              全部下载
            </n-button>
          </div>
          <p class="pv-tip">
            抽出来的是参考图素材，画面里只有人和机位；要带环境的走剧本台「白模预演」。
          </p>
        </section>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.pv {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding: 0 14px 12px;
  box-sizing: border-box;
}
.pv-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 10px;
  height: 40px;
  border-bottom: 1px solid var(--line);
}
.pv-proj {
  width: 200px;
  flex: 0 0 auto;
}
.pv-note {
  font-size: 11px;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--panel-3);
  color: var(--muted);
  white-space: nowrap;
}
.pv-count {
  font-size: 11px;
  color: var(--muted-3);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.pv-body {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: 190px minmax(0, 1fr) 300px;
  gap: 12px;
  padding-top: 12px;
}
.pv-left,
.pv-right {
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.pv-sec {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-size: 11.5px;
  color: var(--muted);
  padding: 0 2px 4px;
  border-bottom: 1px solid var(--line);
}
.pv-sec-2 {
  margin-top: 4px;
}
.pv-sec-n {
  margin-left: auto;
  font-size: 10.5px;
  color: var(--muted-3);
  font-variant-numeric: tabular-nums;
}
.pv-cast {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.pv-actor {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 5px 7px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: var(--panel);
  color: var(--text);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  font-family: inherit;
}
.pv-actor:hover {
  background: var(--hover);
}
.pv-actor.on {
  border-color: var(--line);
  background: var(--panel-2);
}
.pv-actor.sel {
  border-color: var(--accent);
}
.pv-actor.stage {
  background: var(--panel-2);
}
.pv-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: 0 0 auto;
}
.pv-nm {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pv-tag {
  flex: 0 0 auto;
  font-size: 10px;
  color: var(--muted-3);
}
.pv-actor.on .pv-tag {
  color: var(--accent-ink);
}
.pv-x {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  line-height: 14px;
  text-align: center;
  border-radius: 4px;
  color: var(--muted-3);
  font-size: 13px;
}
.pv-x:hover {
  background: var(--hover);
  color: var(--text);
}
.pv-empty {
  margin: 6px 2px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--muted-3);
}
.pv-main {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow-y: auto;
}
.pv-stage-wrap {
  flex: 0 0 auto;
}
.pv-frames {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
.pv-frame {
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
  background: var(--panel);
}
.pv-frame img {
  display: block;
  width: 100%;
  height: 172px;
  object-fit: contain;
  background: #0f1114;
}
.pv-frame-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 3px 7px;
  font-size: 10.5px;
  color: var(--muted);
}
.pv-frames-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 74px;
  border: 1px dashed var(--line);
  border-radius: 9px;
  font-size: 11.5px;
  color: var(--muted-3);
  text-align: center;
  padding: 10px;
}
.pv-link {
  border: none;
  background: none;
  color: var(--accent-ink);
  font-size: 10.5px;
  cursor: pointer;
  padding: 0;
  font-family: inherit;
}
.pv-right {
  gap: 10px;
}
.pv-card {
  border: 1px solid var(--line);
  border-radius: 9px;
  padding: 9px 10px 10px;
  background: var(--panel);
  flex: 0 0 auto;
}
.pv-card-h {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text);
  margin-bottom: 8px;
}
.pv-card-n {
  margin-left: auto;
  font-size: 10.5px;
  font-weight: 400;
  color: var(--muted-3);
  max-width: 55%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pv-row {
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  min-height: 28px;
  font-size: 11.5px;
  color: var(--muted);
}
.pv-row em {
  font-style: normal;
  font-size: 10.5px;
  color: var(--muted-3);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.pv-num {
  width: 74px;
}
.pv-tip {
  margin: 7px 0 0;
  font-size: 10.5px;
  line-height: 1.55;
  color: var(--muted-3);
}
.pv-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 8px;
}

@media (max-width: 1180px) {
  .pv-body {
    grid-template-columns: 160px minmax(0, 1fr) 264px;
  }
}
</style>
