import { actorIdentityColor } from './identityPalette';
import { createDefaultElement } from './project';
import { newId } from './ids';
import type { DirectorElement, PrimitiveElement } from './types';

export const ACTOR_PRESETS = [
  { id: 'person', label: '标准人物', description: '成年人白模', kind: 'person' },
  { id: 'tall-person', label: '高个人物', description: '较高体型，用于形成身高差', kind: 'person' },
  { id: 'child', label: '儿童人物', description: '较矮的人物比例', kind: 'person' },
  { id: 'quadruped', label: '四足动物', description: '中型动物走位白模', kind: 'animal' },
  { id: 'small-animal', label: '小型动物', description: '小型动物走位白模', kind: 'animal' },
  { id: 'crowd-3', label: '小型群众', description: '3 x 3 群众阵列', kind: 'crowd' },
  { id: 'crowd-5', label: '大型群众', description: '4 x 5 群众阵列', kind: 'crowd' },
] as const;

export const PROP_PRESETS = [
  { id: 'table', label: '长桌', kind: 'box', scale: { x: 1.8, y: 0.75, z: 0.9 }, y: 0.375 },
  { id: 'round-table', label: '圆桌', kind: 'cylinder', scale: { x: 1.25, y: 0.75, z: 1.25 }, y: 0.375 },
  { id: 'chair', label: '椅子', kind: 'box', scale: { x: 0.55, y: 0.48, z: 0.55 }, y: 0.24 },
  { id: 'sofa', label: '沙发', kind: 'box', scale: { x: 2.1, y: 0.75, z: 0.9 }, y: 0.375 },
  { id: 'door', label: '门', kind: 'wall', scale: { x: 0.85, y: 1, z: 1 }, y: 1.2 },
  { id: 'wall', label: '墙体', kind: 'wall', scale: { x: 2.5, y: 2, z: 0.15 }, y: 1.2 },
  { id: 'column', label: '立柱', kind: 'cylinder', scale: { x: 0.55, y: 2.4, z: 0.55 }, y: 1.2 },
  { id: 'car', label: '车辆', kind: 'box', scale: { x: 2.2, y: 1.3, z: 4 }, y: 0.65 },
  { id: 'screen', label: '屏幕', kind: 'box', scale: { x: 2.2, y: 1.3, z: 0.12 }, y: 1.3 },
  { id: 'crate', label: '箱子', kind: 'box', scale: { x: 0.8, y: 0.8, z: 0.8 }, y: 0.4 },
] as const;

export type ActorPresetId = typeof ACTOR_PRESETS[number]['id'];
export type PropPresetId = typeof PROP_PRESETS[number]['id'];

export function createElementFromPreset(presetId: string, index: number): DirectorElement {
  const actor = ACTOR_PRESETS.find((item) => item.id === presetId);
  if (actor) {
    if (actor.kind === 'crowd') {
      const large = actor.id === 'crowd-5';
      return {
        id: newId('el'), kind: 'crowd', name: `Crowd ${index + 1}`,
        position: { x: 0, y: 0, z: 0 }, rotationDeg: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 },
        color: actorIdentityColor(index), visible: true, groupId: null,
        rows: large ? 4 : 3, cols: large ? 5 : 3, spacing: 0.8, poseId: 'stand',
      };
    }
    const element = createDefaultElement(index);
    if (element.kind !== 'mannequin') return element;
    element.bodyType = actor.kind === 'animal' ? 'animal' : 'person';
    element.animalSpecies = actor.kind === 'animal' ? (actor.id === 'small-animal' ? 'small' : 'quadruped') : undefined;
    element.heightM = actor.id === 'tall-person' ? 1.9 : actor.id === 'child' ? 1.25 : actor.id === 'small-animal' ? 0.55 : actor.id === 'quadruped' ? 1.05 : 1.72;
    element.name = actor.kind === 'animal' ? `Animal ${index + 1}` : `Actor ${index + 1}`;
    element.color = actorIdentityColor(index);
    return element;
  }

  const prop = PROP_PRESETS.find((item) => item.id === presetId);
  if (!prop) throw new Error(`Unknown element preset: ${presetId}`);
  return {
    id: newId('el'), kind: prop.kind as PrimitiveElement['kind'], name: `Prop ${index + 1}`,
    position: { x: 0, y: prop.y, z: 0 }, rotationDeg: { x: 0, y: 0, z: 0 }, scale: { ...prop.scale },
    color: '#b7bcc5', visible: true, groupId: null,
  };
}
