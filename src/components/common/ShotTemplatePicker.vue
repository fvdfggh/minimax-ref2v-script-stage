<script setup lang="ts">
/**
 * 镜头模板库弹窗 —— 剧本台唯一的模板入口。
 *
 * 以前剧本台有两个弹窗：`CameraTemplatePicker`（150 条运镜，填镜头描述）和
 * `ActionTemplatePicker`（134 条动作，填画面描述）。两份数据、两套搜索、两张
 * 同义词表，而模板台里早就把它们导进同一个库了 —— 同一句话存两处，改一处
 * 另一处不知道。现在只剩这一个组件，数据只认 `useShotTemplateStore`。
 *
 * 三条规矩：
 *   ① **一个库，两条线**：顶部切「镜头 / 动作」，只是筛选，不是两套数据；
 *   ② **落哪一栏由模板自己决定**，不由打开它的那颗图标决定（`laneFieldOf`）。
 *      从摄像机进来点了一条动作指令，也只会写进画面描述，不会把「一方前压
 *      试距」塞进镜头栏 —— 入口只决定默认停在哪条线；
 *   ③ **搜索不重写**：两条线各自沿用调好的模糊引擎（见 domain/shotTemplatePicker）。
 *
 * 选用前要定**作用方式**（`domain/templateApply`），它不是"同一次写入的三个
 * 选项"，而是三处不同的落点：写一句话 / 借试拍成片当参考视频 / 借白模帧当
 * 参考图。所以顶栏那三颗 chip 是全局的（先定怎么用，再挑哪条），卡片按钮
 * 只负责"这条能不能这么用" —— 没有成片、没抽过帧的条会被禁用，并给出
 * 「卡在哪一步」，而不是灰着不说原因。
 *
 * 白模模板（`kind = 'white'`）也在库里：它的正文是按槽位现拼的通用站位与机位，
 * 所以三种方式都能用 —— 「提示词」把站位写进画面描述、机位写进镜头描述（`<Subject N>`
 * 按本拍绑定的主体换成名字）；「参考白模」借三张静帧；「参考视频」借整镜预演录像
 * （灰模在台上真走一遍的那段）。于是「提示词 / 参考视频」两列都是**两类混排**的。
 */
import { computed, ref, watch } from 'vue'
import { NButton, NCheckbox, NEmpty, NInput, NModal } from 'naive-ui'
import {
  CAST_LABEL,
  LANE_FIELD,
  LANE_LABEL,
  STATUS_LABEL,
  catLabel,
  composeBrief,
  laneOf,
  type ShotTemplate,
  type TemplateKind,
  type TemplateLane
} from '@/domain/shotTemplate'
import {
  laneCategories,
  searchLaneTemplates,
  templatesOfLane
} from '@/domain/shotTemplatePicker'
import {
  APPLY_ACTION,
  APPLY_HINT,
  APPLY_LABEL,
  APPLY_MODES,
  applyGateOf,
  clipOfApply,
  trialOfApply,
  usableCountOf
} from '@/domain/templateApply'
import type { ApplyMode } from '@/domain/types'
import { useShotTemplateStore } from '@/stores/shotTemplates'

const props = withDefaults(
  defineProps<{
    show: boolean
    /** 弹窗标题：不同入口可以写「挑一句运镜」/「挑一拍招式」 */
    title?: string
    /** 打开时停在哪条线（只是默认值，用户可以切） */
    initialLane?: TemplateLane
  }>(),
  { title: '镜头模板库', initialLane: 'camera' }
)

const emit = defineEmits<{
  'update:show': [boolean]
  /** 选了哪条、以及**怎么用**（三种方式落三处，见 domain/templateApply） */
  pick: [ShotTemplate, ApplyMode]
}>()

const store = useShotTemplateStore()

const query = ref('')
const lane = ref<TemplateLane>(props.initialLane)
const category = ref('全部')
/** 作用方式：默认写一句话，另外两种要挑有产物的条 */
const mode = ref<ApplyMode>('prompt')
/** 选参考类方式时默认只看能用的：240 条里可能只有几条有试拍 */
const onlyUsable = ref(false)
/** 一张卡有三种复制（正文 / 别人原文 / 改造指令），用 key 区分，避免按钮互相抢状态 */
const copied = ref<string | null>(null)

/** 卡片是纯文本，284 条一次铺完也不重；留余量，以后继续扩库不必先改这里 */
const PAGE = 240

watch(
  () => props.show,
  (on) => {
    if (!on) return
    void store.load()
    query.value = ''
    category.value = '全部'
    copied.value = null
    mode.value = 'prompt'
    onlyUsable.value = false
    // 每次打开都回到入口想给的那条线：上次切到动作，不代表这次也要从动作开始
    if (lane.value !== props.initialLane) lane.value = props.initialLane
  },
  { immediate: true }
)

/** 换方式时把"只看能用的"跟上：挑参考类却铺一屏灰的，找不出哪条能用 */
watch(mode, (m) => {
  onlyUsable.value = m !== 'prompt'
  // 方式换了，列表换了另一类模板，上一个分类 key 未必还对应得上
  category.value = '全部'
})

/**
 * 每种方式能列哪几类模板。
 *
 *   prompt —— 两类都在：提示词模板落一句正文；白模模板的站位 + 机位是现拼的，
 *             同样写得进这一拍（门禁见 domain/templateApply）。
 *   white  —— 只有白模模板：抽帧那一步（模板台的「抽 3 帧」）只对白模开放。
 *   video  —— **两类都在**：参考视频要的是"这镜怎么走"，提示词模板有试拍成片，
 *             白模模板有整镜预演录像。以前这里只列提示词模板，等于把白模那条
 *             唯一能说清节奏的路堵死了（三张静帧看不出"先推后摇"）。
 */
const kinds = computed<TemplateKind[]>(() => {
  if (mode.value === 'white') return ['white']
  if (mode.value === 'video') return ['white', 'prompt']
  return ['white', 'prompt']
})
/** 一列里混着两类时才标类型：只有一类时那是废话，还占地方 */
const mixedKinds = computed(() => kinds.value.length > 1)

/** 每条线有多少条 —— 胶囊上的数字，用全库口径，不受当前搜索影响 */
const counts = computed(() => ({
  camera: templatesOfLane(store.items, 'camera', kinds.value).length,
  action: templatesOfLane(store.items, 'action', kinds.value).length
}))

const categories = computed(() => laneCategories(store.items, lane.value, kinds.value))
const laneItems = computed(() => templatesOfLane(store.items, lane.value, kinds.value))
const usable = computed(() => usableCountOf(laneItems.value, mode.value))

const filtered = computed(() =>
  searchLaneTemplates(store.items, lane.value, query.value, category.value, kinds.value)
)

const listed = computed(() => {
  if (!onlyUsable.value || mode.value === 'prompt') return filtered.value
  return filtered.value.filter((t) => applyGateOf(t, mode.value).ok)
})
const shown = computed(() => listed.value.slice(0, PAGE))

/** 卡片的门禁：决定按钮能不能点、不能点时说什么 */
function gateOf(t: ShotTemplate) {
  return applyGateOf(t, mode.value)
}

/**
 * 卡片上摊开的那段文字。
 *
 * 提示词模板只有一句话，`line` 就是本体；白模模板的 `line` 永远是空的，
 * 该看的是它按槽位拼出来的通用站位与机位 —— 那是"选它会发生什么"。
 */
function previewOf(t: ShotTemplate): string {
  if (t.kind === 'white') return composeBrief(t)
  return t.line
}

/** 这张卡用当前的产物是什么（参考类方式才有），给按钮的 title 补一句 */
function trialNoteOf(t: ShotTemplate): string {
  const tr = trialOfApply(t, mode.value)
  if (!tr) return ''
  return tr.verdict === 'pass' || tr.verdict === 'usable'
    ? '用的是已判可用的那条试次'
    : '用的是还没判过的那条试次（产物在，结论没写）'
}

/** 按钮上的悬停说明：能用就说落到哪、用哪条产物；不能用就说卡在哪一步 */
function useTip(t: ShotTemplate): string {
  const gate = applyGateOf(t, mode.value)
  if (!gate.ok) return gate.reason
  if (mode.value === 'prompt') {
    if (t.kind === 'white') {
      return `把「${t.name}」的站位写进画面描述、机位写进镜头描述；<Subject N> 会换成本拍绑定的主体名字，选区后面可以直接改`
    }
    const where = LANE_FIELD[laneOf(t)] === 'visualDesc' ? '画面描述' : '镜头描述'
    return `把「${t.name}」这句写进${where}，选区后面可以直接改`
  }
  if (mode.value === 'video') {
    // 同一个方式，白模落的是预演录像、提示词落的是成片：按钮文字一样，产物不一样
    const clip = clipOfApply(trialOfApply(t, 'video'))
    const what = clip?.previs ? '白模预演录像（灰模整镜）' : '试拍成片'
    return `${APPLY_ACTION.video}（${what}）：${trialNoteOf(t) || '产物在，可落地'}`
  }
  return `${APPLY_ACTION[mode.value]}：${trialNoteOf(t) || '产物在，可落地'}`
}

/** 「只看能用的」筛空了：这里的说法必须指到下一步动作，不能只说"没有结果" */
const emptyUsable = computed(() =>
  mode.value === 'video'
    ? '这条线暂时没有能当参考视频的模板：提示词模板要先「收留档」拿到成片，白模模板要先「录一段」预演；关掉「只看能用的」，或者直接关掉这个弹窗手写'
    : '这条线暂时没有抽过白模帧的模板：去「镜头模板」台点「抽 3 帧」（本地画布，秒出），关掉「只看能用的」，或者直接关掉这个弹窗手写'
)

/** 空列表的三种原因，各给一条能走的路 */
const emptyText = computed(() => {
  if (mode.value === 'white' && lane.value === 'action') {
    return '白模预演只做站位与机位，归在镜头线：切到「镜头」那栏再挑'
  }
  if (filtered.value.length) return emptyUsable.value
  return lane.value === 'action'
    ? '没有匹配的招式：换个词，或把分类切回「全部」'
    : '没有匹配的镜头：换个词，或把分类切回「全部」'
})

/** 切线、切分类、改查询都要把复制状态清掉：那是上一批卡片的 */
watch([lane, query, category], () => {
  copied.value = null
})

function close() {
  emit('update:show', false)
}

/**
 * 换线要连带把分类复位。
 *
 * 两条线的分类 key 是两套（`push` 在动作线不存在），留着上一条线的分类去筛
 * 另一条线，结果永远是空列表 —— 看起来像「这个库没有动作模板」。
 */
function switchLane(next: TemplateLane) {
  if (lane.value === next) return
  lane.value = next
  category.value = '全部'
}

/** 选这条、按当前方式作用。门禁不过的按钮本来就点不到，这里再兜一次 */
function pick(t: ShotTemplate) {
  if (!applyGateOf(t, mode.value).ok) return
  emit('pick', t, mode.value)
  close()
}

/** 这条模板自己的结论：有试次才谈得上「实测」。
 *  区分「没判过」与「判了不过」—— 把 unknown 写成"仍不过"会让一条有产物、
 *  只是还没写结论的模板看起来像失败品，进而不敢拿它当参考。 */
function trialNote(t: ShotTemplate): string {
  const n = t.trials.length
  if (!n) return ''
  const ok = t.trials.filter((x) => x.verdict === 'pass' || x.verdict === 'usable').length
  if (ok) return `实测 ${ok}/${n} 可用`
  const bad = t.trials.filter((x) => x.verdict === 'fail').length
  if (bad === n) return `试过 ${n} 次仍不过`
  return `试过 ${n} 次 · 未判`
}

function trialClass(t: ShotTemplate): string {
  const ok = t.trials.some((x) => x.verdict === 'pass' || x.verdict === 'usable')
  if (ok) return 'ct-ok'
  const allBad = t.trials.length > 0 && t.trials.every((x) => x.verdict === 'fail')
  return allBad ? 'ct-bad' : ''
}

async function copyText(text: string, key: string) {
  const done = () => {
    copied.value = key
    setTimeout(() => {
      if (copied.value === key) copied.value = null
    }, 1400)
  }
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text)
    else throw new Error('no clipboard api')
    done()
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    try {
      document.execCommand('copy')
      done()
    } finally {
      document.body.removeChild(ta)
    }
  }
}

function copyBody(t: ShotTemplate, i: number) {
  return copyText(previewOf(t), `${i}:p`)
}

function copyQuote(t: ShotTemplate, i: number) {
  return copyText(t.evidence?.quote ?? '', `${i}:q`)
}

/**
 * 给 AI 的改造指令：只让 AI 替换特效外观，动作闭环、双方互动、中性指代锁死。
 * 附带这条的实践结论，让 AI 知道别人实测踩过什么坑，别把翻车过的写法加回来。
 * 这条指令不写进任何字段，只是复制到剪贴板。
 */
function rewriteInstruction(t: ShotTemplate): string {
  const ev = t.evidence
  return [
    '请把下面这句战斗画面描述改造成符合当前段落主体与风格的画面描述，只替换特效外观，不动动作闭环：',
    t.line,
    ev?.swap ? `可替换槽：${ev.swap}（按当前段落的主体设计挑一个，同一段内保持一致）` : '',
    ev?.result ? `这条的实践依据（改造时别把已知的坑加回来）：${ev.result}` : '',
    '要求：保持中性指代（一方 / 另一方 / 双方），只写画面里可见的动作与特效，不写具体人物、场景、镜头运镜、音效、时间戳；输出一句完整中文。'
  ]
    .filter(Boolean)
    .join('\n')
}

function copyRewrite(t: ShotTemplate, i: number) {
  return copyText(rewriteInstruction(t), `${i}:ai`)
}

/** 搜索框里回车直接选第一条**当前方式能用**的：关键词打准了就不用再挪鼠标。
 *  走 input-props 而不是组件上的 @keydown —— naive-ui 会把它透到内部 input，
 *  弹窗里 autofocus 之后按键才落得准。 */
function onSearchKey(e: KeyboardEvent) {
  if (e.key !== 'Enter') return
  e.preventDefault()
  const first = shown.value.find((t) => applyGateOf(t, mode.value).ok)
  if (first) pick(first)
}

const placeholder = computed(() => {
  if (mode.value === 'white') return '搜白模模板：围坐、跟拍、摇臂、降镜、全景、穿行'
  if (mode.value === 'video')
    return '搜能当参考视频的模板：跟拍、环绕、围坐、推近（白模模板按名字与标签搜）'
  return lane.value === 'action'
    ? '搜招式 / 攻防 / 特效 / 证据等级，如：直拳、鞭腿、摔投、冲击波、残影、vfx、实测高风险'
    : '搜运镜 / 景别 / 机位 / 打斗，如：环绕、orbit、推近、dolly、固定、POV、抖动、落点（白模模板按名字与标签搜）'
})
</script>

<template>
  <n-modal
    :show="props.show"
    preset="card"
    :bordered="false"
    :style="{ width: 'min(96vw, 1040px)' }"
    @update:show="(v: boolean) => emit('update:show', v)"
  >
    <template #header>
      <div class="ct-head">
        <span class="ct-title">{{ props.title }}</span>
        <span class="muted ct-sub">
          <template v-if="!store.loaded">
            {{ store.loading ? '模板库载入中…' : `模板库没载入：${store.error || '未知原因'}` }}
          </template>
          <template v-else>
            当前方式 {{ counts.camera + counts.action }} 条 · 与「镜头模板」台同一个库
            · 模板是可选的：不挑也能直接在输入框里写
          </template>
        </span>
        <n-button v-if="!store.loaded && !store.loading" size="tiny" @click="store.load(true)">
          重试
        </n-button>
      </div>
    </template>

    <div class="ct-toolbar">
      <!-- 作用方式：三颗 chip 决定"这条模板要往哪儿落"，不是同一次写入的选项 -->
      <div class="ct-apply">
        <span class="ct-apply-k">怎么用</span>
        <button
          v-for="m in APPLY_MODES"
          :key="m"
          type="button"
          class="ct-mode"
          :class="{ on: mode === m }"
          :title="APPLY_HINT[m]"
          @click="mode = m"
        >
          {{ APPLY_LABEL[m] }}
        </button>
        <span class="ct-apply-n muted">
          能用的 {{ usable }} / {{ laneItems.length }}
        </span>
        <n-checkbox
          v-if="mode !== 'prompt'"
          v-model:checked="onlyUsable"
          size="small"
          class="ct-only"
        >
          只看能用的
        </n-checkbox>
      </div>
      <div class="ct-apply-hint muted">{{ APPLY_HINT[mode] }}</div>
      <div class="ct-lanes">
        <button
          v-for="k in (['camera', 'action'] as TemplateLane[])"
          :key="k"
          type="button"
          class="ct-lane"
          :class="{ on: lane === k }"
          @click="switchLane(k)"
        >
          {{ LANE_LABEL[k] }} <span class="ct-n">{{ counts[k] }}</span>
        </button>
        <n-input
          v-model:value="query"
          size="small"
          clearable
          autofocus
          class="ct-search"
          :placeholder="placeholder"
          :input-props="{ onKeydown: onSearchKey }"
        />
      </div>
      <div class="ct-chips">
        <button
          type="button"
          class="ct-chip"
          :class="{ on: category === '全部' }"
          @click="category = '全部'"
        >
          全部 <span class="ct-n">{{ counts[lane] }}</span>
        </button>
        <button
          v-for="c in categories"
          :key="c.key"
          type="button"
          class="ct-chip"
          :class="{ on: category === c.key }"
          :title="c.key"
          @click="category = c.key"
        >
          {{ c.label }} <span class="ct-n">{{ c.count }}</span>
        </button>
      </div>
    </div>

    <div class="ct-body">
      <n-empty
        v-if="!store.items.length"
        description="模板库还没载入：去「镜头模板」台看一眼，回来就有了"
        style="padding: 40px 0"
      />

      <n-empty
        v-else-if="!listed.length"
        :description="emptyText"
        style="padding: 40px 0"
      />

      <div v-else class="ct-list">
        <div v-for="(t, i) in shown" :key="`${t.id}-${i}`" class="ct-card">
          <div class="ct-card-head">
            <span class="ct-name">{{ t.name }}</span>
            <!-- 提示词 / 参考视频两列都是两类混排：不标一下，白模模板看起来像"没有正文的坏数据" -->
            <span v-if="mixedKinds" class="ct-tag ct-tag-2">
              {{ t.kind === 'white' ? '白模' : '提示词' }}
            </span>
            <span class="ct-tag">{{ CAST_LABEL[String(t.cast)] }}</span>
            <span v-if="t.trials.length" class="ct-tag ct-tag-2" :class="trialClass(t)">
              {{ trialNote(t) }}
            </span>
            <span v-else-if="t.status !== 'draft'" class="ct-tag ct-tag-2">
              {{ STATUS_LABEL[t.status] }}
            </span>
          </div>
          <div class="ct-text">
            {{ previewOf(t) || '（还没写指令）' }}
          </div>
          <div v-if="t.evidence?.quote || t.evidence?.result" class="ct-ev">
            <div v-if="t.evidence?.quote" class="ct-ev-row">
              <span class="ct-ev-k">别人用过的原文</span>
              <span class="ct-ev-q">{{ t.evidence.quote }}</span>
            </div>
            <div v-if="t.evidence?.result" class="ct-ev-row">
              <span class="ct-ev-k">实践结果</span>{{ t.evidence.result }}
            </div>
          </div>
          <div v-if="t.evidence?.swap" class="ct-swap" title="可替换槽：按当前段落的主体与风格替换锚点">
            <span class="ct-swap-k">可改造</span>{{ t.evidence.swap }}
          </div>
          <div class="ct-acts">
            <span class="ct-src">
              {{ t.tags.slice(0, 2).join(' · ') || catLabel(t.cat) }}
              <template v-if="t.evidence?.src"> · {{ t.evidence.src }}</template>
            </span>
            <button type="button" class="ct-link" @click="copyBody(t, i)">
              {{ copied === `${i}:p` ? '已复制 ✓' : '复制' }}
            </button>
            <button
              v-if="t.evidence?.quote"
              type="button"
              class="ct-link"
              title="复制别人实际用过的 prompt 原文，便于回查出处"
              @click="copyQuote(t, i)"
            >
              {{ copied === `${i}:q` ? '已复制 ✓' : '复制原文' }}
            </button>
            <button
              v-if="t.evidence?.swap"
              type="button"
              class="ct-link ct-link-ai"
              @click="copyRewrite(t, i)"
            >
              {{ copied === `${i}:ai` ? '已复制 ✓' : '复制改造指令' }}
            </button>
            <span class="ct-use-wrap" :title="useTip(t)">
              <n-button
                size="tiny"
                type="primary"
                class="ct-use"
                :disabled="!gateOf(t).ok"
                @click="pick(t)"
              >
                {{ APPLY_ACTION[mode] }}
              </n-button>
            </span>
          </div>
        </div>

        <div v-if="listed.length > shown.length" class="ct-more muted">
          还有 {{ listed.length - shown.length }} 条没铺出来，再输几个词缩窄范围；回车可直接选第一条。
        </div>
      </div>
    </div>

    <template #footer>
      <div class="ct-foot">
        <span class="muted ct-foot-note">
          当前显示 {{ shown.length }} / {{ listed.length }} 条
          · 当前方式：{{ APPLY_LABEL[mode] }}（{{ APPLY_ACTION[mode] }}）
          · 白模模板可用「提示词」（站位 + 机位）、「参考视频」（整段预演）或「参考白模」（三张静帧）
          · 不选模板不影响这一拍的生成
        </span>
        <n-button size="small" @click="close">取消</n-button>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.ct-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
}
.ct-title {
  font-size: var(--fs-xl);
  font-weight: 600;
}
.ct-sub {
  font-size: var(--fs-sm);
}
.ct-toolbar {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--line);
}
/* 作用方式：先定"往哪儿落"，再挑哪条 */
.ct-apply {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ct-apply-k {
  flex: none;
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--label);
}
.ct-mode {
  font-family: inherit;
  flex: none;
  border: 1px solid var(--click-line);
  background: var(--panel);
  color: var(--click-ink);
  border-radius: 7px;
  padding: 4px 12px;
  font-size: var(--fs-md);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s, border-color 0.12s, color 0.12s;
}
.ct-mode:hover {
  color: var(--accent-ink);
  border-color: var(--accent);
  background: var(--click-bg);
}
.ct-mode.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-weight: 600;
}
.ct-apply-n {
  font-size: var(--fs-sm);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--label);
}
.ct-only {
  margin-left: auto;
}
.ct-apply-hint {
  font-size: var(--fs-sm);
  line-height: 1.55;
  color: var(--text-2);
}
.ct-lanes {
  display: flex;
  align-items: center;
  gap: 6px;
}
.ct-lane {
  font-family: inherit;
  flex: none;
  border: 1px solid transparent;
  background: var(--panel-3);
  color: var(--label);
  border-radius: 7px;
  padding: 5px 12px;
  font-size: var(--fs-base);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s, color 0.12s, border-color 0.12s;
}
.ct-lane:hover {
  color: var(--click-ink);
  background: var(--click-bg);
}
.ct-lane.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-weight: 600;
}
.ct-search {
  flex: 1;
  min-width: 0;
}
.ct-chips {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
  max-height: 68px;
  overflow-y: auto;
}
.ct-chip {
  font-family: inherit;
  border: 1px solid transparent;
  background: var(--panel-3);
  color: var(--label);
  border-radius: 6px;
  padding: 3px 10px;
  font-size: var(--fs-md);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s, color 0.12s, border-color 0.12s;
}
.ct-chip:hover {
  color: var(--click-ink);
  background: var(--click-bg);
}
.ct-chip.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-weight: 600;
}
.ct-n {
  margin-left: 3px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  opacity: 0.8;
}
.ct-body {
  max-height: 58vh;
  overflow-y: auto;
  padding-top: 10px;
}
.ct-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 10px;
}
.ct-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
  padding: 11px 12px 9px;
}
.ct-card:hover {
  border-color: var(--accent-line);
  box-shadow: 0 4px 14px rgba(16, 24, 40, 0.09);
}
.ct-card-head {
  display: flex;
  align-items: baseline;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 7px;
}
.ct-name {
  font-size: var(--fs-lg);
  font-weight: 600;
  line-height: 1.4;
  flex: 1 1 120px;
  min-width: 0;
}
.ct-tag {
  flex: none;
  font-size: var(--fs-xs);
  padding: 1px 7px;
  border-radius: 5px;
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-weight: 600;
}
.ct-tag-2 {
  background: var(--panel-3);
  color: var(--label);
  font-weight: 500;
}
.ct-ok {
  background: rgba(29, 158, 117, 0.14);
  color: #0f6e56;
}
.ct-bad {
  background: rgba(194, 96, 63, 0.14);
  color: #c2603f;
}
.ct-text {
  background: var(--panel-2);
  border-radius: 7px;
  padding: 9px 10px;
  font-size: var(--fs-base);
  line-height: 1.7;
  color: var(--text-2);
  flex: 1;
  /* 白模正文是「站位 / 连续性 / 机位」三行：塌成一段就看不出哪句管画面、哪句管镜头 */
  white-space: pre-line;
}
.ct-ev {
  margin-top: 8px;
  padding: 8px 9px;
  border-radius: 7px;
  background: var(--panel-2);
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: var(--fs-sm);
  line-height: 1.65;
  color: var(--text-2);
}
.ct-ev-row {
  display: flex;
  gap: 6px;
  align-items: baseline;
}
.ct-ev-k {
  flex: none;
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--label);
}
.ct-ev-q {
  color: var(--text-2);
  font-style: italic;
}
.ct-swap {
  margin-top: 7px;
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: var(--text-2);
}
.ct-swap-k {
  margin-right: 6px;
  padding: 0 6px;
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-size: var(--fs-xs);
  font-weight: 600;
}
.ct-acts {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 8px;
}
.ct-src {
  font-size: var(--fs-xs);
  color: var(--muted-2);
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ct-link {
  font-family: inherit;
  flex: none;
  border: 0;
  background: none;
  padding: 0;
  font-size: var(--fs-md);
  font-weight: 600;
  color: var(--accent);
  cursor: pointer;
}
.ct-link:hover {
  color: var(--accent-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.ct-link-ai {
  color: var(--accent);
}
.ct-use-wrap {
  margin-left: auto;
  display: inline-flex;
}
.ct-use {
  margin-left: 0;
}
.ct-more {
  grid-column: 1 / -1;
  padding: 10px 2px;
  font-size: var(--fs-sm);
}
.ct-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  justify-content: space-between;
}
.ct-foot-note {
  font-size: var(--fs-sm);
}
</style>
