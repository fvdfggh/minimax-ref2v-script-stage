import { computed, ref } from 'vue'
import { defineStore } from 'pinia'

/**
 * 全局「正在忙」登记处。
 *
 * 只收一类东西：**状态长在组件里、外面看不见**的耗时操作 —— 批量出图、批量配音、
 * AI 写摘要、交付页首次加载。这些原本只是某个 composable 里的一个局部 ref，
 * 别处（顶栏、别的 tab）根本不知道有人在跑模型，于是能在等结果的时候再点一次，
 * 两份结果前后脚回来，把先那份覆盖掉。
 *
 * run.jobs / images.busy / pipeline.running / outputs.exporting 本来就在 store 里，
 * 由 GlobalBusy 直接读，不在这里重复登记 —— 两处各存一份迟早对不上。
 *
 * 登记的是「标签」而不是布尔：遮罩上要写清楚在等什么，光转圈没人敢信。
 */
export const useBusyStore = defineStore('busy', () => {
  /** key -> 这一类任务此刻的标签。同一个 key 再 begin 只是换文案，不会叠两层 */
  const tasks = ref<Record<string, string>>({})

  function begin(key: string, label: string) {
    tasks.value[key] = label
  }

  function end(key: string) {
    delete tasks.value[key]
  }

  /** 包一层：无论函数从哪条 return / throw 出来，登记都会退掉 */
  async function runExclusive<T>(key: string, label: string, fn: () => Promise<T>): Promise<T> {
    begin(key, label)
    try {
      return await fn()
    } finally {
      end(key)
    }
  }

  const list = computed(() => Object.values(tasks.value))
  const blocked = computed(() => list.value.length > 0)

  return { tasks, begin, end, runExclusive, list, blocked }
})
