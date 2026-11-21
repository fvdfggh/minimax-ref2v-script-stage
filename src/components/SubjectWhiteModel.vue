<script setup lang="ts">
/**
 * 主体详情里的白模预览。
 *
 * 几何和预演引擎共用（人体 / 动物素模、默认环境体块），尺寸口径走
 * `previs/whiteModel`，所以这里看到的就是台上会摆出来的那个。
 *
 * 只做「看」：鼠标拖动绕主体转一圈，没有操纵杆 / 拾取 / 相机白模。
 * 按需渲染（重建、缩放、拖动时才画一帧），抽屉打开着也不会一直占 GPU。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import * as THREE from 'three'
import type { Entity } from '@/domain/types'
import { buildAnimal, buildMannequin } from '@/previs/core/mannequin'
import { whiteModelOf, type WhiteModelSpec } from '@/previs/whiteModel'
import type { LayoutPart } from '@/previs/sceneModel'

const props = defineProps<{ entity: Entity }>()

const host = ref<HTMLDivElement | null>(null)
const failed = ref(false)
const caption = computed(() => whiteModelOf(props.entity).caption)
const signature = computed(() =>
  JSON.stringify([
    props.entity.id,
    props.entity.type,
    props.entity.name,
    props.entity.textDesc ?? '',
    props.entity.previs ?? null
  ])
)

let renderer: THREE.WebGLRenderer | null = null
let scene: THREE.Scene | null = null
let camera: THREE.PerspectiveCamera | null = null
let root: THREE.Object3D | null = null
let observer: ResizeObserver | null = null

const target = new THREE.Vector3(0, 1, 0)
let distance = 3
let yaw = 0.42
let pitch = 0.2
let dragging = false
let lastX = 0
let lastY = 0
let lastKind: WhiteModelSpec['kind'] | null = null
let currentSpec: WhiteModelSpec | null = null

/** 人物取景至少按成人身高算，切到儿童 / 矮个才看得出真实身高差 */
const MANNEQUIN_FRAME_HEIGHT = 1.72

/** engine 里各原语的基础尺寸：这里用同样的大小，比例才对得上 */
const BASE: Record<LayoutPart['kind'], { w: number; h: number; d: number }> = {
  box: { w: 1, h: 1, d: 1 },
  sphere: { w: 1, h: 1, d: 1 },
  cylinder: { w: 0.8, h: 1, d: 0.8 },
  wall: { w: 3, h: 2.4, d: 0.12 }
}

function draw(): void {
  if (renderer && scene && camera) renderer.render(scene, camera)
}

function placeCamera(): void {
  if (!camera) return
  camera.position.set(
    target.x + distance * Math.cos(pitch) * Math.sin(yaw),
    target.y + distance * Math.sin(pitch),
    target.z + distance * Math.cos(pitch) * Math.cos(yaw)
  )
  camera.lookAt(target)
  draw()
}

function frameContent(obj: THREE.Object3D): void {
  if (!camera) return
  const box = new THREE.Box3().setFromObject(obj)
  const size = box.getSize(new THREE.Vector3())
  const center = box.getCenter(new THREE.Vector3())
  target.copy(center)
  // 按竖直 / 水平两个方向分别算需要的距离，取大的那个：
  // 只拿最长边当半径会把又宽又矮的房间推得很远（墙只剩几十像素）。
  const tanV = Math.tan((camera.fov * Math.PI) / 360)
  const tanH = tanV * camera.aspect
  const radiusXZ = Math.hypot(size.x, size.z) / 2
  let fitV = (size.y / 2 + 0.02) / tanV
  if (currentSpec?.kind === 'mannequin') {
    fitV = Math.max(fitV, MANNEQUIN_FRAME_HEIGHT / 2 / tanV)
  }
  const fitH = (radiusXZ + 0.02) / tanH
  distance = Math.max(fitV, fitH, 0.5) * 1.32
  placeCamera()
}

function primitive(part: LayoutPart): THREE.Mesh {
  const base = BASE[part.kind]
  const geometry =
    part.kind === 'sphere'
      ? new THREE.SphereGeometry(0.5, 20, 16)
      : part.kind === 'cylinder'
        ? new THREE.CylinderGeometry(0.4, 0.4, 1, 20)
        : new THREE.BoxGeometry(base.w, base.h, base.d)
  const mesh = new THREE.Mesh(
    geometry,
    new THREE.MeshStandardMaterial({ color: part.color, roughness: 0.85 })
  )
  mesh.scale.set(part.size.w / base.w, part.size.h / base.h, part.size.d / base.d)
  mesh.position.set(part.position.x, part.position.y, part.position.z)
  mesh.rotation.y = (part.rotationY * Math.PI) / 180
  return mesh
}

function buildContent(spec: WhiteModelSpec): THREE.Object3D {
  if (spec.kind === 'mannequin') {
    const body =
      spec.bodyType === 'animal'
        ? buildAnimal(spec.heightM, spec.color, spec.animalSpecies, spec.girth)
        : buildMannequin(spec.heightM, spec.color, spec.girth)
    return body
  }
  if (spec.kind === 'prop') {
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ color: spec.color, roughness: 0.8 })
    )
    mesh.scale.set(spec.size.w, spec.size.h, spec.size.d)
    mesh.position.y = spec.size.h / 2
    return mesh
  }
  const group = new THREE.Group()
  for (const part of spec.layout.parts) group.add(primitive(part))
  return group
}

function disposeTree(obj: THREE.Object3D): void {
  obj.traverse((node) => {
    const mesh = node as THREE.Mesh
    mesh.geometry?.dispose()
    const material = mesh.material
    if (Array.isArray(material)) material.forEach((item) => item.dispose())
    else material?.dispose()
  })
}

function rebuild(): void {
  if (!scene) return
  if (root) {
    scene.remove(root)
    // 人体 / 动物素模的材质挂在 userData 上，统一走 traverse 释放
    disposeTree(root)
    root = null
  }
  const spec = whiteModelOf(props.entity)
  currentSpec = spec
  // 场景要俯一点才看得到地面和格局；人偶和道具保持接近平视
  if (spec.kind !== lastKind) {
    pitch = spec.kind === 'scene' ? 0.55 : spec.kind === 'prop' ? 0.36 : 0.2
    lastKind = spec.kind
  }
  root = buildContent(spec)
  scene.add(root)
  frameContent(root)
  draw()
}

function init(): void {
  const el = host.value
  if (!el) return
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.outputColorSpace = THREE.SRGBColorSpace
    el.appendChild(renderer.domElement)
  } catch {
    failed.value = true
    return
  }

  scene = new THREE.Scene()
  scene.background = new THREE.Color(0x16181c)
  // 环境体块本身就是深灰，光不够会糊成一片黑
  scene.add(new THREE.AmbientLight(0xffffff, 0.95))
  scene.add(new THREE.HemisphereLight(0xdfe8f4, 0x3a4048, 0.55))
  const sun = new THREE.DirectionalLight(0xffffff, 1.25)
  sun.position.set(6, 10, 4)
  scene.add(sun)
  const fill = new THREE.DirectionalLight(0x9fb4cc, 0.5)
  fill.position.set(-5, 4, -4)
  scene.add(fill)

  camera = new THREE.PerspectiveCamera(38, 1, 0.05, 400)
  // 首帧就把画布比例带上：否则用 1:1 取景，宽画布上的模型会被横向拉爆
  const firstW = el.clientWidth || 260
  const firstH = el.clientHeight || 200
  renderer.setSize(firstW, firstH)
  camera.aspect = firstW / firstH
  camera.updateProjectionMatrix()

  const canvas = renderer.domElement
  canvas.style.cursor = 'grab'
  canvas.style.touchAction = 'none'
  canvas.addEventListener('pointerdown', (event) => {
    dragging = true
    lastX = event.clientX
    lastY = event.clientY
    canvas.setPointerCapture(event.pointerId)
    canvas.style.cursor = 'grabbing'
  })
  canvas.addEventListener('pointermove', (event) => {
    if (!dragging) return
    yaw -= (event.clientX - lastX) * 0.008
    pitch = Math.max(-0.1, Math.min(1.2, pitch + (event.clientY - lastY) * 0.006))
    lastX = event.clientX
    lastY = event.clientY
    placeCamera()
  })
  const endDrag = (event: PointerEvent) => {
    if (!dragging) return
    dragging = false
    canvas.style.cursor = 'grab'
    if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId)
  }
  canvas.addEventListener('pointerup', endDrag)
  canvas.addEventListener('pointercancel', endDrag)

  observer = new ResizeObserver(() => {
    if (!renderer || !camera) return
    const w = el.clientWidth
    const h = el.clientHeight
    if (!w || !h) return
    renderer.setSize(w, h)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
    // 抽屉拉宽 / 缩窄后按新比例重新取景，否则模型会偏出画面
    if (root) frameContent(root)
    draw()
  })
  observer.observe(el)

  rebuild()
}

watch(signature, () => rebuild())

onMounted(init)

onBeforeUnmount(() => {
  observer?.disconnect()
  observer = null
  if (root) {
    disposeTree(root)
    root = null
  }
  renderer?.dispose()
  renderer?.domElement.remove()
  renderer = null
  scene = null
  camera = null
})
</script>

<template>
  <div ref="host" class="swm">
    <div v-if="failed" class="swm-fail">这台设备显示不了 3D 预览</div>
    <template v-else>
      <span class="swm-cap">{{ caption }}</span>
      <span class="swm-hint">拖动旋转</span>
    </template>
  </div>
</template>

<style scoped>
.swm {
  position: relative;
  width: 100%;
  height: 100%;
  background: #16181c;
  overflow: hidden;
}
.swm :deep(canvas) {
  display: block;
  width: 100% !important;
  height: 100% !important;
}
.swm-cap,
.swm-hint {
  position: absolute;
  bottom: 6px;
  padding: 1px 6px;
  border-radius: var(--r-pill, 999px);
  background: rgba(18, 20, 24, 0.72);
  color: #c9d1da;
  font-size: var(--fs-xs, 11px);
  line-height: 1.6;
  pointer-events: none;
}
.swm-cap {
  left: 6px;
}
.swm-hint {
  right: 6px;
  opacity: 0.62;
}
.swm-fail {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  color: var(--muted, #8b93a1);
  font-size: var(--fs-base);
}
</style>
