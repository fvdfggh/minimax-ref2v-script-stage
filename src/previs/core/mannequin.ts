/**
 * mannequin — three 原语拼装的可摆姿势人体素模。
 *
 * 骨骼 = Group 嵌套层级（关节即 Group，pivot 在关节点）；
 * 肢体 capsule 沿 -Y 悬挂，mesh 偏移 -len/2。所有比例按身高 H 缩放。
 * girth 是横向宽窄系数：只放大半径、肩宽、髋宽与脚宽，纵向长度仍按身高。
 */
import * as THREE from 'three';
import type { JointName, MannequinElement, Vec3 } from './types';

const D2R = Math.PI / 180;

interface MannequinRefs {
  joints: Record<JointName, THREE.Group>;
  material: THREE.MeshStandardMaterial;
}

function capsule(r: number, len: number, mat: THREE.Material): THREE.Mesh {
  const geo = new THREE.CapsuleGeometry(r, len, 4, 12);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.y = -len / 2;
  return mesh;
}

/** 装配素模；root.userData.mannequin = { joints, material } */
export function buildMannequin(heightM: number, color: string, girth = 1): THREE.Group {
  const H = heightM;
  const G = Math.max(0.4, Math.min(2, Number.isFinite(girth) && girth > 0 ? girth : 1));
  const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.75, metalness: 0.05 });
  const joints = {} as Record<JointName, THREE.Group>;
  const J = (name: JointName, x: number, y: number, z: number, parent: THREE.Object3D): THREE.Group => {
    const g = new THREE.Group();
    g.position.set(x, y, z);
    parent.add(g);
    joints[name] = g;
    return g;
  };

  const root = new THREE.Group();

  // 髋（骨盆）
  const hips = J('hips', 0, 0.53 * H, 0, root);
  const pelvis = new THREE.Mesh(new THREE.SphereGeometry(0.075 * H, 12, 10), mat);
  pelvis.scale.set(1.25 * G, 0.75, 0.9 * G);
  hips.add(pelvis);

  // 脊柱 → 胸腔
  const spine = J('spine', 0, 0.02 * H, 0, hips);
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.085 * H * G, 0.16 * H, 4, 12), mat);
  torso.position.y = 0.13 * H;
  spine.add(torso);

  // 颈 → 头
  const neck = J('neck', 0, 0.245 * H, 0, spine);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.068 * H, 14, 12), mat);
  head.position.y = 0.075 * H;
  neck.add(head);
  // 鼻头小凸起标朝向（+Z 为正面）
  const nose = new THREE.Mesh(new THREE.SphereGeometry(0.015 * H, 6, 6), mat);
  nose.position.set(0, 0.075 * H, 0.065 * H);
  neck.add(nose);

  // 手臂（左 x 负 / 右 x 正；上臂挂肩、前臂挂肘）
  for (const side of ['L', 'R'] as const) {
    const sx = side === 'L' ? -1 : 1;
    const shoulder = J(`shoulder${side}` as JointName, sx * 0.115 * H * G, 0.215 * H, 0, spine);
    shoulder.add(capsule(0.03 * H * G, 0.165 * H, mat));
    const elbow = J(`elbow${side}` as JointName, 0, -0.165 * H, 0, shoulder);
    elbow.add(capsule(0.026 * H * G, 0.15 * H, mat));
    const hand = new THREE.Mesh(new THREE.SphereGeometry(0.03 * H, 8, 8), mat);
    hand.position.y = -0.17 * H;
    elbow.add(hand);
  }

  // 腿
  for (const side of ['L', 'R'] as const) {
    const sx = side === 'L' ? -1 : 1;
    const hip = J(`hip${side}` as JointName, sx * 0.06 * H * G, -0.02 * H, 0, hips);
    hip.add(capsule(0.042 * H * G, 0.245 * H, mat));
    const knee = J(`knee${side}` as JointName, 0, -0.245 * H, 0, hip);
    knee.add(capsule(0.036 * H * G, 0.235 * H, mat));
    const foot = new THREE.Mesh(new THREE.BoxGeometry(0.055 * H * G, 0.03 * H, 0.12 * H), mat);
    foot.position.set(0, -0.25 * H, 0.035 * H);
    knee.add(foot);
  }

  root.userData.mannequin = { joints, material: mat } satisfies MannequinRefs;
  return root;
}

/** 重置所有关节后应用指定角度（度） */
export function applyPose(root: THREE.Group, joints: Partial<Record<JointName, Vec3>>): void {
  const refs = root.userData.mannequin as MannequinRefs | undefined;
  if (!refs) return;
  for (const g of Object.values(refs.joints)) g.rotation.set(0, 0, 0);
  for (const [name, deg] of Object.entries(joints)) {
    const g = refs.joints[name as JointName];
    if (g && deg) g.rotation.set(deg.x * D2R, deg.y * D2R, deg.z * D2R);
  }
}

export function setMannequinColor(root: THREE.Group, color: string): void {
  const refs = root.userData.mannequin as MannequinRefs | undefined;
  refs?.material.color.set(color);
}

/**
 * 四足 / 小动物的素模。
 *
 * 动物没有肩髋概念，girth 只改身体与腿的粗细，体长仍由身高决定。
 * 和人体放在同一处：两套素模都是「主体 → 白模」的几何，界面预览与预演引擎
 * 必须共用，否则详情里看到的和台上摆出来的不是同一个东西。
 */
export function buildAnimal(
  height: number,
  color: string,
  species: MannequinElement['animalSpecies'],
  girth = 1
): THREE.Group {
  const group = new THREE.Group();
  const compact = species === 'small';
  const scale = compact ? height * 0.34 : height * 0.48;
  const G = Math.max(0.4, Math.min(2, Number.isFinite(girth) && girth > 0 ? girth : 1));
  const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.72 });
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(scale * 0.34 * G, scale * 0.75, 5, 10), mat);
  body.rotation.z = Math.PI / 2;
  body.position.y = scale * 0.72;
  const head = new THREE.Mesh(new THREE.SphereGeometry(scale * 0.28, 16, 12), mat);
  head.position.set(scale * 0.62, scale * 0.88, 0);
  group.add(body, head);
  for (const x of [-0.34, 0.34]) for (const z of [-0.2, 0.2]) {
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(scale * 0.07 * G, scale * 0.085 * G, scale * 0.58, 10), mat);
    leg.position.set(scale * x, scale * 0.34, scale * z);
    group.add(leg);
  }
  const tail = new THREE.Mesh(new THREE.CylinderGeometry(scale * 0.035 * G, scale * 0.065 * G, scale * 0.6, 8), mat);
  tail.rotation.z = -Math.PI / 3;
  tail.position.set(-scale * 0.72, scale * 0.78, 0);
  group.add(tail);
  return group;
}
