import { z } from 'zod';
import type { ApprovalScene } from '../../../scripts/approval3d/geometry.mjs';
import { isApprovalAnimation } from './approval-b3d-motion-record.js';
import { badNative, nativeChild, nativeFrame, nativeProperties, nativeValue, type NativeNode } from './native-artifact.js';

function check(value: unknown): asserts value {
  if (!value) badNative('не подтверждены группы и движения эскиза 10.13.');
}

const properties = z.object({
  grain: z.enum(['x', 'y', 'z']), radius: z.number().finite().nonnegative().optional(),
  texture: z.enum(['wood', 'plain', 'metal', 'glass', 'stone']).optional(),
  roughness: z.number().min(0).max(1).optional(), role: z.literal('handle').optional(),
}).strict();

// Имена учитываем за один проход по обеим секциям, пока декодер ещё
// не отбросил заголовок и поля документа, ненужные геометрии просмотра.
export class ApprovalImportTags extends WeakMap<NativeNode, number> {
  animations = 0;
  models = 0;
  override set(node: NativeNode, tag: number) {
    if (node.name === 'Anim') this.animations++;
    if (node.name === 'Model') this.models++;
    return super.set(node, tag);
  }
}

function checkPart(raw: string | undefined, panel: boolean) {
  check(raw && raw.length <= 1024);
  let value: unknown;
  try { value = JSON.parse(raw); } catch { badNative('неверные свойства детали эскиза.'); }
  const parsed = properties.safeParse(value);
  check(parsed.success && JSON.stringify(parsed.data) === raw && !(panel && parsed.data.role));
}

// Здесь совпадение обеих точек оси и свойств уже проверено. Вычитание
// координат может превратить ровно 0,01 мм в ход меньше нижней границы.
export function approvalSlide(node: NativeNode, animations: ReadonlySet<NativeNode>) {
  const anim = nativeChild(node, 'Anim');
  if (!anim || !animations.has(anim)) return;
  const motion: ApprovalScene['motions'][number] = JSON.parse(nativeProperties(node).get('PHOTO_MOTION_JSON')!);
  if (motion.kind === 'slide') return motion.delta;
  if (Math.abs(motion.angle) < .1 * Math.PI / 180)
    badNative('угол движения эскиза меньше 0,1 градуса.');
}

// Внешний файл приходит без исходной редакции. Проверяем всю ветвь модуля,
// включая неподвижные детали. Каждый допуск привязан к конкретному узлу Anim.
export function readApprovalAnimations(model: NativeNode, tags: WeakMap<NativeNode, number>, purpose: 'verify' | 'preview' = 'verify') {
  const root = model.children[0];
  if (nativeValue(root, 'Type') !== 1005 || nativeProperties(root).get('PERO_MODULE_ID') !== 'sketch') return;
  const mounts = model.children.slice(1);
  const animations = new Set<NativeNode>();
  let hingeFormat: 'current' | 'legacy' | undefined;
  const groups = new Set<string>(), parts = new Set<string>(), ids = new Set<number>();
  const common = ['Type', 'Name', 'ID', 'Trans', 'Params'];
  const pose = ['X', 'Y', 'Z', 'Rx', 'Ry', 'Rz', 'Rw'];
  function fields(node: NativeNode | undefined, names: string[]): asserts node is NativeNode {
    check(node && node.value === undefined && tags.get(node) === 0 && node.children.length === names.length &&
      node.children.every((c, i) => c.name === names[i]));
  }
  function scalar(node: NativeNode, tag: number) {
    check(tags.get(node) === tag && !node.children.length && (tag !== 5 || Number.isFinite(node.value)));
  }
  function object(node: NativeNode, group: boolean) {
    const uid = nativeValue(node, 'ID');
    check(node.name === 'Obj' && typeof uid === 'number' && Number.isInteger(uid) && uid > 100 && !ids.has(uid) &&
      typeof nativeValue(node, 'Name') === 'string');
    ids.add(uid);
    const trans = nativeChild(node, 'Trans');
    fields(trans, pose);
    for (const [i, c] of trans.children.entries()) {
      scalar(c, 5);
      if (group) check(c.value === Number(i === 6));
    }
    nativeFrame(node);
    const params = nativeChild(node, 'Params');
    fields(params, ['User']);
    const user = params.children[0];
    check(tags.get(user) === 0);
    for (const row of user.children) {
      check(row.name === 'Var');
      fields(row, ['Name', 'Value']);
      row.children.forEach(c => scalar(c, 6));
    }
    for (const c of node.children) {
      if (c.name === 'Anim') continue; // Все теги движения проверяет isApprovalAnimation.
      if (['Trans', 'Params', 'ClipPlanes', 'Objs'].includes(c.name)) check(tags.get(c) === 0);
      else if (['Name', 'ArtPos', 'Mat'].includes(c.name)) scalar(c, 6);
      else if (c.name === 'Contour' || c.name === 'Trajectory') scalar(c, 7);
      else if (c.name === 'Type') scalar(c, 4);
      else if (c.name === 'ID') scalar(c, uid > 255 ? 4 : 3);
      else scalar(c, 5);
    }
    const props = nativeProperties(node);
    return { uid, props };
  }
  function list(node: NativeNode) {
    const { uid, props } = object(node, true);
    const anim = nativeChild(node, 'Anim');
    fields(node, [...common, ...(anim ? ['Anim'] : []), 'JointLength', 'Objs']);
    const children = nativeChild(node, 'Objs')!;
    check(nativeValue(node, 'Type') === 1005 && nativeValue(node, 'JointLength') === 0 &&
      children.value === undefined && children.children.length);
    return { uid, props, anim, children: children.children };
  }
  check(model.value === undefined && tags.get(model) === 0);
  const module = list(root);
  check(!module.anim && module.props.size === 1);
  const firstGroup = module.uid - module.children.length;
  const panels = new Set<number>();
  for (const [index, node] of module.children.entries()) {
    const { uid, props, anim, children } = list(node);
    const key = props.get('PERO_GROUP_ID');
    check(uid === firstGroup + index && key && !groups.has(key) && props.get('PERO_SKETCH_ONLY') === '1' &&
      props.size === children.length + 3);
    groups.add(key);
    if (key === 'fixed') check(!anim && props.get('PHOTO_FIXED') === 'true');
    else {
      check(anim);
      // Прежний экспорт пропускал Shift у всех дверей. Одиночная потеря
      // поля в новой модели не должна переводить её на прежний формат.
      if (purpose === 'preview' && nativeValue(anim, 'AnimType') === 1)
        hingeFormat ??= nativeChild(anim, 'Shift') ? 'current' : 'legacy';
      check(isApprovalAnimation(node, tags, hingeFormat));
      animations.add(anim);
    }
    let previous = 100;
    for (const part of children) {
      const { uid: id, props: meta } = object(part, false);
      const kind = nativeValue(part, 'Type'), panel = kind === 4002;
      check(id > previous && id < firstGroup && (panel || kind === 2004 || kind === 2001));
      previous = id;
      const shape = panel ? ['Thick', 'Contour'] : kind === 2004 ? ['Thickness', 'Contour', 'ClipPlanes'] : ['Trajectory', 'Contour'];
      fields(part, ['Type', 'Name', ...(panel ? ['ArtPos'] : []), 'ID', 'Trans', 'Params', 'Mat', ...shape]);
      if (panel) {
        check(nativeValue(part, 'ArtPos') === String(id - 100));
        panels.add(id);
      } else if (kind === 2004) fields(nativeChild(part, 'ClipPlanes')!, []);
      const partId = meta.get(panel ? 'PERO_PANEL_ID' : 'PERO_SOLID_ID');
      check(partId && !parts.has(partId) && meta.get('PERO_MATERIAL_ID') && meta.has('PERO_MATERIAL_COLOR') &&
        meta.get('PERO_MATERIAL_APPEARANCE_ESTIMATED') === 'true' &&
        (meta.size === 4 || (meta.size === 5 && meta.get('PERO_ORIGIN_PART_ID') === partId)));
      parts.add(partId);
      checkPart(props.get('PHOTO_PART_' + partId), panel);
    }
  }
  check(firstGroup === 101 + parts.size && [...panels].every(id => id <= 100 + panels.size));
  // Каталог, отверстия и сетку каждой установки проверяют штатные читатели.
  for (const mount of mounts) {
    const uid = nativeValue(mount, 'ID');
    check(nativeValue(mount, 'Type') === 3001 && typeof uid === 'number' && Number.isInteger(uid) &&
      uid > module.uid && !ids.has(uid) && !nativeChild(mount, 'Anim') && !nativeChild(mount, 'Objs'));
    ids.add(uid);
  }
  check(animations.size || mounts.length);
  return { animations, legacyHinges: hingeFormat === 'legacy' };
}
