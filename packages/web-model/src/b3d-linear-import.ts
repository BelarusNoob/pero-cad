import type { ApprovalImportTags } from './b3d-approval-import.js';
import { readEdgeColors } from './b3d-edge-colors.js';
import type { RunnerBranches } from './b3d-runner-import.js';
import { mountMarker } from './b3d-mount-import.js';
import { maxImportedMotions } from './imported-motion.js';
import { badNative, nativeChild, nativeProperties, nativeValue, type NativeNode } from './native-artifact.js';

function check(valid: unknown): asserts valid {
  if (!valid) badNative('не подтверждена структура узла 1005 с движением.');
}

// Повторяем последовательность material_params экспортёра. Зависимые свойства
// допустимы только вместе с основной записью товара, облицовки или текстуры.
function checkPartProperties(node: NativeNode, props: ReadonlyMap<string, string>, panel: boolean) {
  const expected = [panel ? 'PERO_PANEL_ID' : 'PERO_SOLID_ID', 'PERO_MATERIAL_ID', 'PERO_MATERIAL_COLOR'];
  function optional(key: string, ...required: string[]) {
    if (!props.has(key)) return false;
    expected.push(key, ...required);
    return true;
  }
  const sourceId = /^[a-zA-Z0-9._~:/-]{1,200}$/u;
  if (optional('PERO_ORIGIN_PART_ID')) check(sourceId.test(props.get('PERO_ORIGIN_PART_ID')!));
  if (!panel) optional('PERO_CATALOG_SKU');
  if (optional('PERO_MATERIAL_ORIGIN_ID')) check(sourceId.test(props.get('PERO_MATERIAL_ORIGIN_ID')!));
  if (optional('PERO_MATERIAL_MANUFACTURER', 'PERO_MATERIAL_ARTICLE', 'PERO_MATERIAL_DECOR')) {
    optional('PERO_MATERIAL_COLLECTION');
    optional('PERO_MATERIAL_SOURCE');
  }
  for (const key of ['PERO_MATERIAL_APPEARANCE_ESTIMATED', 'PERO_MATERIAL_THICKNESS_ESTIMATED']) {
    if (optional(key)) check(props.get(key) === 'true' || props.get(key) === 'false');
  }
  optional('PERO_MATERIAL_BASE_ID', 'PERO_MATERIAL_BASE_NAME');
  optional('PERO_MATERIAL_PANEL_CORE', 'PERO_MATERIAL_FRONT_FACE', 'PERO_MATERIAL_BACK_FACE');
  if (optional('PERO_TEXTURE_IMAGE')) {
    check(/^[a-z0-9][a-z0-9-]{0,63}$/u.test(props.get('PERO_TEXTURE_IMAGE')!));
    for (const key of ['PERO_TEXTURE_ROTATION_DEG', 'PERO_TEXTURE_SCALE_MM', 'PERO_TEXTURE_SCALE_MM_Y']) {
      if (!optional(key)) continue;
      const raw = props.get(key)!;
      check(/^-?\d+(?:\.\d+)?$/u.test(raw) && Number.isFinite(Number(raw)) &&
        (key === 'PERO_TEXTURE_ROTATION_DEG' || Number(raw) > 0));
    }
  }
  if (panel && optional('PERO_EDGE_COLORS')) check(nativeChild(node, 'Butts') && readEdgeColors(node, props));
  check(props.size === expected.length && [...props.keys()].every((key, index) => key === expected[index]));
}

// 10.13 сохраняет четверть оборота как одинарную точность внутри double.
// Горизонталь и вертикаль заданы в локальной плоскости панели.
export const horizontalTextureAngle = Math.fround(Math.PI / 2);

export function studioGrainFields(node: NativeNode, tags: WeakMap<NativeNode, number>): string[] {
  const dir = nativeChild(node, 'TexDir'), angle = nativeChild(node, 'TexAngle');
  if (!dir && !angle) return [];
  if (dir && tags.get(dir) === 3 && !dir.children.length && !nativeChild(node, 'Bent')) {
    if (dir.value === 2 && !angle) return ['TexDir'];
    if (dir.value === 1 && angle && tags.get(angle) === 5 && !angle.children.length &&
        angle.value === horizontalTextureAngle) return ['TexDir', 'TexAngle'];
  }
  return badNative('не подтверждено направление рисунка панели.');
}

// Экспортёр 10.13 ставит тип 1005 всему модулю с выдвижением или поворотом.
// Признаки проверяем для всего дерева, включая неподвижные ветви. Движение
// задаёт только Anim, служебные поля эскиза здесь недопустимы.
export function readLinearAnimations(model: NativeNode, tags: ApprovalImportTags, runners: RunnerBranches): number {
  const animated = tags.animations && model.children.some(node => nativeValue(node, 'Type') === 1005);
  // У полностью статического изделия нет Anim. Вложенное соединение внутри
  // модуля 4001 требует такой же сверки с экспортёром, как подвижная сборка.
  if (!animated && !model.children.some(node => nativeValue(node, 'Type') === 4001 &&
      nativeChild(node, 'Objs')?.children.some(c => nativeValue(c, 'Type') === 3001 || mountMarker(c)))) return 0;
  check(tags.models === 1 && tags.get(model) === 0);
  const modules = new Set<string>(), groups = new Set<string>(), parts = new Set<string>();
  const ids = new Map<number, 'panel' | 'solid' | 'group' | 'module'>();
  let animations = 0, panels = 0;

  function fields(node: NativeNode | undefined, names: string[]): asserts node is NativeNode {
    check(node && tags.get(node) === 0 && node.children.length === names.length &&
      node.children.every((item, index) => item.name === names[index]));
  }
  function scalar(node: NativeNode | undefined, tag: number) {
    check(node && tags.get(node) === tag && !node.children.length && (tag !== 5 || Number.isFinite(node.value)));
  }
  function position(node: NativeNode, root: boolean, group: boolean) {
    const trans = nativeChild(node, 'Trans');
    fields(trans, ['X', 'Y', 'Z', 'Rx', 'Ry', 'Rz', 'Rw']);
    trans.children.forEach((value, i) => {
      scalar(value, 5);
      if (root || group && i >= 3) check(value.value === Number(i === 6));
    });
  }
  function properties(node: NativeNode) {
    const params = nativeChild(node, 'Params');
    fields(params, ['User']);
    const user = params.children[0];
    check(tags.get(user) === 0);
    for (const row of user.children) {
      check(row.name === 'Var');
      fields(row, ['Name', 'Value']);
      row.children.forEach(value => scalar(value, 6));
    }
    return nativeProperties(node);
  }
  function movement(anim: NativeNode) {
    const rotating = nativeValue(anim, 'AnimType') === 1;
    // В ранних файлах студии Shift отсутствовал. При наличии допускается
    // только явно записанный +0.0 после угла, исключительно для поворота.
    const shift = rotating ? nativeChild(anim, 'Shift') : undefined;
    fields(anim, ['AnimType', 'AxisStart', 'AxisEnd', ...(rotating ? ['Limit'] : []), ...(shift ? ['Shift'] : [])]);
    scalar(anim.children[0], 3);
    if (rotating) {
      scalar(anim.children[3], 5);
      const degrees = Math.abs(Number(anim.children[3].value));
      check(degrees >= .1 && degrees <= 360);
      if (shift) {
        scalar(shift, 5);
        check(Object.is(shift.value, 0));
      }
    } else check(anim.children[0].value === 2);
    for (const axis of anim.children.slice(1, 3)) {
      fields(axis, ['x', 'y', 'z']);
      for (const coordinate of axis.children) {
        scalar(coordinate, 5);
        check(Math.abs(Number(coordinate.value)) <= 1_000_000);
      }
    }
    animations++;
  }
  function visit(node: NativeNode, assembly: boolean, root = false, module = node) {
    const type = nativeValue(node, 'Type'), uid = nativeValue(node, 'ID');
    check(node.name === 'Obj' && typeof uid === 'number' && uid > 100 && !ids.has(uid));
    scalar(nativeChild(node, 'Type'), 4);
    scalar(nativeChild(node, 'ID'), uid > 255 ? 4 : 3);
    scalar(nativeChild(node, 'Name'), 6);
    const props = properties(node);
    if (type === 4002 || type === 2001 || type === 2004) {
      const panel = type === 4002;
      const id = props.get(panel ? 'PERO_PANEL_ID' : 'PERO_SOLID_ID');
      check(!root && id && !parts.has(id) && props.get('PERO_MATERIAL_ID') &&
        /^#[a-f0-9]{6}$/iu.test(props.get('PERO_MATERIAL_COLOR') ?? ''));
      checkPartProperties(node, props, panel);
      parts.add(id);
      ids.set(uid, panel ? 'panel' : 'solid');
      position(node, false, false);
      const bend = !!nativeChild(node, 'Bent');
      const shape = panel ? ['Thick', ...studioGrainFields(node, tags), ...(bend ? ['Bent'] : []), 'Contour',
        ...(bend ? ['BentContour', 'InterlayerThickness'] : []),
        ...['Butts', 'Cuts'].filter(key => nativeChild(node, key))]
        : type === 2001 ? ['Trajectory', 'Contour'] : ['Thickness', 'Contour', 'ClipPlanes'];
      fields(node, ['Type', 'Name', ...(panel ? ['ArtPos'] : []), 'ID', 'Trans', 'Params', 'Mat', ...shape]);
      scalar(nativeChild(node, 'Mat'), 6);
      scalar(nativeChild(node, 'Contour'), 7);
      if (panel) {
        panels++;
        check(nativeValue(node, 'ArtPos') === String(uid - 100));
      }
      return;
    }

    const id = props.get(root ? 'PERO_MODULE_ID' : 'PERO_GROUP_ID');
    const seen = root ? modules : groups;
    check(type === (assembly ? 1005 : 4001) && id && !seen.has(id) && props.size === 1 && !(root && id === 'sketch'));
    seen.add(id);
    ids.set(uid, root ? 'module' : 'group');
    const anim = nativeChild(node, 'Anim');
    const framed = assembly || !!nativeChild(node, 'Trans');
    fields(node, ['Type', 'Name', 'ID', ...(framed ? ['Trans'] : []), 'Params',
      ...(anim ? ['Anim'] : []), ...(assembly ? ['JointLength'] : []), 'Objs']);
    if (framed) position(node, root, true);
    if (assembly) {
      scalar(nativeChild(node, 'JointLength'), 5);
      check(nativeValue(node, 'JointLength') === 0);
    }
    if (anim) {
      check(assembly && !root);
      movement(anim);
    }
    const children = nativeChild(node, 'Objs')!;
    check(tags.get(children) === 0 && children.children.length);
    for (const child of children.children) {
      if (assembly && runners.take(child, node, module)) continue;
      if ((root || anim) && runners.mounts.take(child, node, tags)) continue;
      if ((root || anim) && runners.takeJoint(child, node, tags)) continue;
      visit(child, assembly, false, module);
    }
  }
  for (const root of model.children) {
    const before = animations, assembly = nativeValue(root, 'Type') === 1005;
    visit(root, assembly, true);
    if (assembly) check(animations > before);
  }
  // В файле экспортёра нумерация сквозная, хотя вложенные группы идут в порядке дерева.
  for (let i = 0; i < ids.size; i++) {
    const category = i < panels ? 'panel' : i < parts.size ? 'solid' : i < parts.size + groups.size ? 'group' : 'module';
    check(ids.get(101 + i) === category);
  }
  check(animations + runners.verify(100 + ids.size) === tags.animations &&
    tags.animations - runners.mounts.animations <= maxImportedMotions);
  return animations;
}
