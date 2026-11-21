<script setup lang="ts">
/**
 * 主体卡片 · 一屏看全所有主体
 *
 * 原来这一页是「左窄列表 + 右详情」：想看谁长什么样，得先在左栏点一下，
 * 右栏才出来 —— 一屏永远只有一个主体，判断「这套角色够不够」要来回点 N 次。
 *
 * 卡片负责「看得出这是谁、齐不齐」+ 就地删除；深编辑（设定图组、音色包、
 * 下发/推送）还是点开抽屉做 —— 那是要动手的地方，塞进卡片只会把卡片撑成一页。
 *
 * 删除挂在卡上而不是只藏在抽屉底部：抽屉里那颗在右下角灰字，一屏扫下来
 * 看不出「主体能删」，用户直接在集里就找不到入口。
 */
import { computed } from 'vue'
import { NPopconfirm } from 'naive-ui'
import { ENTITY_TYPE_LABEL } from '@/domain/registry'
import { refKindOf } from '@/domain/refSheet'
import type { Entity } from '@/domain/types'

const props = withDefaults(
  defineProps<{
    entity: Entity
    /** 参考图 URL；没有就显首字占位 */
    img?: string | null
    /** 原文里提到几次（只在集层有意义） */
    mentions?: number
    /** 本集多少片段引用了它 */
    refs?: number
    scope?: 'project' | 'episode'
    /** 项目层：被多少集取用 */
    used?: number
    /** 是否显示多选勾选框（只有角色有设定图组，才需要批量出图） */
    selectable?: boolean
    selected?: boolean
  }>(),
  { img: null, mentions: 0, refs: 0, scope: 'episode', used: 0, selectable: false, selected: false }
)

const emit = defineEmits<{ open: []; remove: []; select: [] }>()

const desc = computed(() => {
  const t = (props.entity.textDesc ?? '').replace(/\s+/g, ' ').trim()
  return t || ''
})

/**
 * 卡上要一眼看出"这个人还缺什么"：
 *   缺参考图 / 参考图未拼接 —— 角色出片前必须是一张「组头 + 三视图」拼图（见 domain/gate ③），
 *                              只有一张脸也算不合格，只是以前没在卡上说过；
 *   缺声音描述               —— 到 ② 配音会卡住；
 *   缺图（场景 / 道具）       —— 出片没有参考。
 */
const gaps = computed(() => {
  const out: string[] = []
  // 旁白只有声音：它不需要参考图，只缺声音描述
  if (!props.entity.voiceOnly) {
    if (!props.entity.pictureN) {
      out.push('缺参考图')
    } else if (props.entity.type === 'character' && refKindOf(props.entity) !== 'compose') {
      out.push('参考图未拼接')
    }
  }
  if (props.entity.kind === 'speaking' && !(props.entity.voiceDesc ?? '').trim()) out.push('缺声音描述')
  return out
})

/**
 * 删除前把「删下去会发生什么」讲清楚，两种作用域后果不一样：
 *   集层   —— 在用它的片段不会跟着消失，场景 / 说话人会变成「未绑定」；
 *   项目层 —— 各集已经取走的副本不动，但母版没了，以后取不到。
 */
const removeTip = computed(() => {
  if (props.scope === 'project') {
    return props.used
      ? `已被 ${props.used} 集取用：各集里的副本不受影响，但母版删了以后取不到。`
      : '还没有集取用过，删掉就没有了。'
  }
  return props.refs
    ? `本集 ${props.refs} 段在用：删掉后这些片段的场景 / 说话人会变成未绑定。`
    : '没有片段在用，参考图与设定图组一并删除。'
})
</script>

<template>
  <article
    class="sbc"
    :class="{ 'is-selected': selected }"
    :title="desc || entity.name"
    @click="emit('open')"
  >
    <div class="sbc-img">
      <button
        v-if="selectable"
        type="button"
        class="sbc-check"
        :class="{ on: selected }"
        :aria-pressed="selected"
        :title="selected ? '取消选中' : '选中这个主体'"
        @click.stop="emit('select')"
      >
        {{ selected ? '✓' : '' }}
      </button>
      <img v-if="img" :src="img" alt="" loading="lazy" />
      <span v-else class="sbc-initial">{{ (entity.name || '?').slice(0, 1) }}</span>
      <span class="sbc-type">{{ ENTITY_TYPE_LABEL[entity.type] }}</span>
      <span v-if="entity.subjectN != null" class="sbc-n">S{{ entity.subjectN }}</span>
      <span v-if="entity.pictureN" class="sbc-p">P{{ entity.pictureN }}</span>
    </div>

    <div class="sbc-main">
      <div class="sbc-name">
        {{ entity.name || '未命名' }}
        <span v-if="entity.voiceOnly" class="sbc-talk" title="旁白 / 画外音：不占 <Subject N>，只用于台词配音">旁白</span>
        <span v-else-if="entity.kind === 'speaking'" class="sbc-talk">说话</span>
      </div>
      <div class="sbc-desc" :class="{ empty: !desc }">
        {{
          desc ||
          (entity.voiceOnly
            ? (entity.voiceDesc ? `音色：${entity.voiceDesc}` : '还没写声音描述')
            : entity.type === 'character'
              ? '还没写长相'
              : '还没写描述')
        }}
      </div>
      <div class="sbc-meta">
        <template v-if="scope === 'episode'">
          <span v-if="mentions" class="sbc-tag is-text">原文 ×{{ mentions }}</span>
          <span v-if="refs" class="sbc-tag">{{ refs }} 段在用</span>
          <span v-else class="sbc-tag is-dim">暂无片段引用</span>
        </template>
        <template v-else>
          <span v-if="used" class="sbc-tag">{{ used }} 集取用</span>
          <span v-else class="sbc-tag is-dim">还没有集取用</span>
        </template>
        <span v-for="g in gaps" :key="g" class="sbc-tag is-warn">{{ g }}</span>
        <n-popconfirm @positive-click="emit('remove')">
          <template #trigger>
            <button class="sbc-del" type="button" @click.stop title="删除该主体">删除</button>
          </template>
          <div class="sbc-del-tip">
            <div>删除「{{ entity.name }}」？</div>
            <div class="sbc-del-sub">{{ removeTip }}</div>
          </div>
        </n-popconfirm>
      </div>
    </div>
  </article>
</template>

<style scoped>
.sbc {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-2);
  overflow: hidden;
  cursor: pointer;
  transition: border-color 0.12s, transform 0.12s;
}
.sbc:hover {
  border-color: var(--accent-line);
  box-shadow: 0 4px 14px rgba(16, 24, 40, 0.1);
  transform: translateY(-1px);
}
.sbc.is-selected {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}

/* 多选：勾选框放在图左下角，避开左上角的类型角标 */
.sbc-check {
  position: absolute;
  left: 6px;
  bottom: 6px;
  z-index: 2;
  width: 19px;
  height: 19px;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: var(--fs-base);
  line-height: 1;
  color: #fff;
  background: rgba(0, 0, 0, 0.32);
  border: 1px solid rgba(255, 255, 255, 0.75);
  border-radius: 4px;
  cursor: pointer;
}
.sbc-check.on {
  background: var(--accent);
  border-color: var(--accent);
}

/* 图区固定比例：卡片高度整齐，一眼扫下来是一排排方块，不是参差的砖 */
.sbc-img {
  position: relative;
  aspect-ratio: 16 / 10;
  background: var(--panel-3);
  display: flex;
  align-items: center;
  justify-content: center;
}
.sbc-img img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.sbc-initial {
  font-size: 30px;
  font-weight: 600;
  color: var(--muted-3);
}
.sbc-type,
.sbc-n,
.sbc-p {
  position: absolute;
  padding: 1px 7px;
  border-radius: 6px;
  font-size: var(--fs-xs);
  font-weight: 600;
  line-height: 18px;
  background: rgba(0, 0, 0, 0.58);
  color: #fff;
}
.sbc-type {
  left: 6px;
  top: 6px;
}
.sbc-n {
  right: 6px;
  top: 6px;
}
.sbc-p {
  right: 6px;
  bottom: 6px;
}

.sbc-main {
  padding: 8px 9px 9px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.sbc-name {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: var(--fs-lg);
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sbc-talk {
  flex: none;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-size: var(--fs-xs);
  font-weight: 600;
  line-height: 17px;
}
.sbc-desc {
  font-size: var(--fs-sm);
  line-height: 1.55;
  color: var(--text-2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  min-height: 34px;
}
.sbc-desc.empty {
  color: var(--muted-2);
}
.sbc-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 1px;
}
.sbc-tag {
  padding: 0 6px;
  border-radius: 4px;
  background: var(--panel-3);
  font-size: var(--fs-xs);
  font-weight: 500;
  line-height: 18px;
  color: var(--label);
}
.sbc-tag.is-text {
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.sbc-tag.is-dim {
  color: var(--muted-2);
}
.sbc-tag.is-warn {
  background: var(--warn-soft, var(--panel-3));
  color: var(--warn-ink);
}

/*
 * 就地删除：常驻可见 + 描边成一颗按钮。
 * 藏进 hover、或压成一行灰字，就又回到「这一页没有删除按钮」——
 * 用户整页扫完只看见标签，看不见「可以删」。
 * 点下去先弹确认，误点不会直接删。
 */
.sbc-del {
  margin-left: auto;
  flex: none;
  padding: 1px 9px;
  font-size: var(--fs-sm);
  font-weight: 600;
  line-height: 18px;
  color: var(--click-ink);
  background: var(--click-bg);
  border: 1px solid var(--click-line);
  border-radius: 5px;
  cursor: pointer;
  transition: background 0.12s, border-color 0.12s, color 0.12s;
}
.sbc-del:hover {
  color: var(--warn-ink);
  border-color: var(--warn-ink);
  background: var(--warn-soft, var(--panel-3));
}
.sbc-del-tip {
  max-width: 240px;
  font-size: var(--fs-base);
  line-height: 1.7;
}
.sbc-del-sub {
  margin-top: 3px;
  font-size: var(--fs-base);
  line-height: 1.6;
  color: var(--muted);
}
</style>
