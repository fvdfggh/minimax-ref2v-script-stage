<script setup lang="ts">
import { NInput } from 'naive-ui'
import InfoTip from '@/components/common/InfoTip.vue'
import {
  STORY_REQUIREMENT_PRESETS,
  useStoryRequirement
} from '@/composables/useStoryRequirement'

/**
 * 「故事原文」下面的要求模块。
 *
 * 原文只说「发生了什么」，说不了「想要怎么被拆、怎么被改写」。这一段是给 AI 的
 * 补充指令，和原文一起走完三条原文驱动的链路（读素材写稿 / 模型认主体 / 拆解分镜），
 * 自动落库、拆解页与主体登记页共用同一份。它不替用户点保存，也不改原文一个字。
 */
const {
  requirement,
  dirty,
  text,
  setRequirement,
  saveRequirement,
  addPreset,
  clear
} = useStoryRequirement()
</script>

<template>
  <section class="sr-panel">
    <div class="sr-head">
      <svg class="sr-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M8 6h12M8 12h12M8 18h12" />
        <path d="m3 6 1.2 1.2L6.4 5M3 12l1.2 1.2L6.4 11M3 18l1.2 1.2L6.4 17" />
      </svg>
      <span class="sr-title">要求</span>
      <InfoTip
        :width="340"
        text="原文写「发生了什么」，这里写「希望 AI 怎么处理」：拆解粗细、节奏、保留或省略、风格取向等。它会和故事原文一起交给模型，不会改写原文，也不覆盖各步骤自己的硬性规则。"
      />
      <span class="sr-sp" />
      <span v-if="text" class="sr-len">{{ text.length }} 字</span>
      <span class="sr-state" :class="{ pending: dirty }">
        {{ dirty ? '保存中…' : text ? '已生效' : '未填写' }}
      </span>
      <button v-if="requirement" type="button" class="sr-clear" title="清空这段要求" @click="clear">清空</button>
    </div>

    <div class="sr-body">
      <n-input
        :value="requirement"
        type="textarea"
        size="small"
        placeholder="例：按动作拆细一点，台词单独成拍；保留全部对白，不要改写；多给反应镜头，别臆造原文没有的情节。"
        :autosize="{ minRows: 2, maxRows: 5 }"
        @update:value="setRequirement"
        @blur="saveRequirement"
      />
      <div class="sr-presets">
        <span class="sr-preset-lb">常用</span>
        <button
          v-for="p in STORY_REQUIREMENT_PRESETS"
          :key="p"
          type="button"
          class="sr-chip"
          :class="{ on: text.includes(p) }"
          :title="`追加：${p}`"
          @click="addPreset(p)"
        >
          {{ p }}
        </button>
      </div>
      <div class="sr-note">
        原文 + 这段要求一起交给：AI 读素材写原文 · 模型认主体 · 拆解分镜。留空就只按原文。
      </div>
    </div>
  </section>
</template>

<style scoped>
.sr-panel {
  flex: 0 0 auto;
  border-top: 1px solid var(--line);
  background: var(--panel);
}
.sr-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 10px 5px;
}
.sr-ico {
  width: 14px;
  height: 14px;
  flex: 0 0 14px;
  opacity: 0.72;
}
.sr-title {
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
}
.sr-sp {
  flex: 1;
}
.sr-len,
.sr-state {
  font-size: var(--fs-base);
  opacity: 0.62;
  white-space: nowrap;
}
.sr-state.pending {
  color: var(--warn-ink, #d08700);
  opacity: 1;
}
.sr-clear {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--label);
  font-size: var(--fs-base);
  font-weight: 500;
  opacity: 0.85;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.sr-clear:hover {
  opacity: 1;
  color: #d03050;
}
.sr-body {
  padding: 0 10px 10px;
}
.sr-presets {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  margin-top: 7px;
}
.sr-preset-lb {
  flex: 0 0 auto;
  font-size: var(--fs-base);
  opacity: 0.55;
}
.sr-chip {
  padding: 2px 8px;
  border: 1px solid var(--click-line);
  border-radius: 4px;
  background: var(--click-bg);
  color: var(--click-ink);
  font-size: var(--fs-base);
  font-weight: 500;
  line-height: 1.5;
  cursor: pointer;
}
.sr-chip:hover {
  border-color: var(--accent, #4c8bf5);
  color: var(--accent-ink, var(--click-ink));
}
.sr-chip.on {
  border-color: var(--accent, #4c8bf5);
  background: var(--accent-soft, var(--click-bg));
  color: var(--accent, #4c8bf5);
  font-weight: 600;
}
.sr-note {
  margin-top: 7px;
  font-size: var(--fs-base);
  line-height: 1.6;
  opacity: 0.6;
}
</style>
