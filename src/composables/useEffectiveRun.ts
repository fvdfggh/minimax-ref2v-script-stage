/**
 * 一集当前真正生效的「模板 + 运行参数」。
 *
 * 单级模型：全局模板是唯一真相；这一集的改动先落本地草稿，不点保存模板
 * 就不会动全局模板。所有读参数 / 改参数的地方都从这里取，保证口径一致。
 */
import { computed } from 'vue'
import { useWorkflowStore } from '@/stores/workflow'
import { useRunStore } from '@/stores/run'
import { materializeRunConfig, type RunConfig } from '@/domain/run'
import type { ParamValue } from '@/domain/workflow'

export function useEffectiveRun(
  episodeId: () => string | null | undefined,
  templateId?: () => string | null | undefined
) {
  const workflow = useWorkflowStore()
  const run = useRunStore()

  const ep = computed(() => episodeId() || null)
  const tplId = computed(() => (templateId ? templateId() : null))

  /** 全局模板 + 这一集的本地草稿 */
  const template = computed(() => workflow.effectiveFor(ep.value, tplId.value))

  /** 补全成一份可提交的 RunConfig：落点取「清单选中的那台 > 模板里的地址」 */
  const config = computed<RunConfig>(() => {
    const t = template.value
    const tplCfg = (t?.config ?? {}) as Record<string, unknown>
    // 只用「明确选中的那台」，不要回落到清单第一台 —— 否则手填地址（已清掉落点）
    // 会被第一台悄悄盖掉
    const baseUrl =
      run.targetServer?.baseUrl ||
      (typeof tplCfg.baseUrl === 'string' ? tplCfg.baseUrl : '')
    return materializeRunConfig(tplCfg, {
      id: t ? `tpl:${t.id}` : 'tpl:none',
      name: t?.name ?? '模板',
      ...(baseUrl ? { baseUrl } : {}),
      serverId: run.targetServerId ?? (tplCfg.serverId as string | undefined)
    })
  })

  /** 改统一运行参数：落到这一集的草稿（无集时写全局模板） */
  function patchConfig(changes: Partial<RunConfig>): void {
    workflow.patchConfig(ep.value, changes as Record<string, unknown>, tplId.value)
  }

  /** 改某个节点参数 */
  function setValue(nodeKey: string, param: string, value: ParamValue): void {
    workflow.setValue(ep.value, nodeKey, param, value)
  }

  function resetNode(nodeKey: string): void {
    workflow.resetNodeOn(ep.value, nodeKey)
  }

  const isDirty = computed(() => (ep.value ? workflow.hasDraft(ep.value) : false))

  /** 把这一集当前生效的参数写回全局模板 */
  function saveTemplate(): boolean {
    return ep.value ? workflow.saveDraftToTemplate(ep.value, tplId.value) : false
  }

  /** 丢弃这一集的本地改动，重新跟随全局模板 */
  function resetDraft(): void {
    if (ep.value) workflow.resetDraft(ep.value)
  }

  return {
    template,
    config,
    patchConfig,
    setValue,
    resetNode,
    isDirty,
    saveTemplate,
    resetDraft
  }
}
