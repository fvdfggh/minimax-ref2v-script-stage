import { computed, effectScope, ref, watch } from 'vue'
import { useProjectStore } from '@/stores/project'

/**
 * 「故事原文 → 要求」的单一状态源。
 *
 * 原来这的一句话藏在「素材与要求」折叠面板里，只服务于「AI 读素材写稿」。
 * 现在它独立成原文下面的一个模块，而且要跟着原文一起进拆解 / 认主体的提示词 ——
 * 「拆解页」和「主体登记页」都挂着原文框，也都挂这个模块，两个输入框必须显示
 * 同一份内容：所以用模块级单例 ref，而不是每个组件各 new 一个 ref 再互相 watch。
 *
 * 落库字段沿用 project.storyRequirement（老项目本来就有，不需要迁移）。
 * 打字防抖 400ms 落库；换项目时整份状态跟着切，顺手清掉未落库的定时器，
 * 免得上一集的要求被写到下一集头上。
 */

/** 常用要求：点一下追加到输入框，不覆盖用户已经写的东西 */
export const STORY_REQUIREMENT_PRESETS = [
  '动作拆细，一句话一拍',
  '台词和动作完全分开',
  '保留原文全部对白，不改写',
  '多给反应镜头和铺垫',
  '不要臆造原文没有的情节',
  '节奏慢一点，别切太碎'
] as const

const requirement = ref('')
/** 上一次成功落库的值，用来显示「已生效 / 未保存」 */
const saved = ref('')
let saveTimer: ReturnType<typeof setTimeout> | undefined
let bound = false
/*
 * watcher 必须挂在一个**不会被卸载**的作用域上。
 *
 * `watch` 如果在组件 setup 里首次创建，就归属那个组件的 effectScope ——
 * 组件一卸载（切页、关面板）watcher 跟着停，而 `bound` 还是 true：
 * 之后再也不会重建监听，切集时输入框停在上一集的内容上。
 * detached scope（true）不属于任何组件，生命周期跟模块一致。
 */
const scope = effectScope(true)

export function useStoryRequirement() {
  const project = useProjectStore()

  // 只绑一次：watch 属于这条全局状态，不属于某个组件实例。
  if (!bound) {
    bound = true
    scope.run(() => {
      const sync = () => {
        if (saveTimer) clearTimeout(saveTimer)
        saveTimer = undefined
        const v = project.current?.storyRequirement ?? ''
        requirement.value = v
        saved.value = v
      }
      sync()
      watch(() => project.currentId, sync)
      // 外部导入 / 别处写回同一字段时同步，但用户正在打字（未落库）就不顶掉
      watch(
        () => project.current?.storyRequirement,
        (v) => {
          if (v !== undefined && requirement.value === saved.value && v !== requirement.value) {
            requirement.value = v
            saved.value = v
          }
        }
      )
    })
  }

  const dirty = computed(() => requirement.value !== saved.value)
  const text = computed(() => requirement.value.trim())

  /**
   * 把一份草稿写回它**当时所属**的项目。
   *
   * 防抖期间用户可能已经切到下一集：拿 `project.current.id` 在回调里现取，
   * 写进去的就是下一集 —— A 集改的要求变成 B 集的要求，而且看不出错。
   */
  async function flush(projectId: string, value: string) {
    if (!projectId) return
    const live = project.projects.find((p) => p.id === projectId)
    if (!live || (live.storyRequirement ?? '') === value) {
      if (project.currentId === projectId) saved.value = value
      return
    }
    await project.patch(projectId, { storyRequirement: value })
    // 只有还停在这个项目上，才更新「已保存」标记，否则会拿 A 集的值
    // 冒充 B 集的已保存状态（B 集于是永远显示"已生效"，实际上从没存过）
    if (project.currentId === projectId && requirement.value === value) saved.value = value
  }

  function setRequirement(v: string) {
    requirement.value = v
    if (saveTimer) clearTimeout(saveTimer)
    const pid = project.current?.id ?? ''
    saveTimer = setTimeout(() => {
      saveTimer = undefined
      void flush(pid, v)
    }, 400)
  }

  /** 立即落库。点「拆解 / 模型认 / 读素材写稿」前调一次，防止防抖还没跑完 */
  async function saveRequirement() {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = undefined
    const cur = project.current
    if (!cur) return
    await flush(cur.id, requirement.value)
  }

  /** 追加一条常用要求；已经有同样的话就不重复加 */
  function addPreset(p: string) {
    const cur = requirement.value.trim()
    if (!p || cur.includes(p)) return
    const sep = !cur || /[；;。\n]$/.test(cur) ? '' : '；'
    setRequirement(`${cur}${sep}${p}`)
  }

  async function clear() {
    setRequirement('')
    await saveRequirement()
  }

  return {
    requirement,
    saved,
    dirty,
    text,
    setRequirement,
    saveRequirement,
    addPreset,
    clear
  }
}
