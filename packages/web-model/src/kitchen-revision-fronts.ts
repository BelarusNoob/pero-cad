import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { z } from 'zod';
import { axes } from './contours.js';
import { framePoint } from './frames.js';
import { id, title } from './geometry-schema.js';
import { frontMilling } from './milling.js';
import { compileScene } from './scene.js';
import { applySceneEdits } from './scene-edits.js';
import { sceneEditTextureSchema, type SceneEdit, type SceneEditTarget } from './scene-edits-schema.js';
import { material, modelError, moduleSchema, webSpecSchema, type Frame, type FreePanel, type Material, type Module, type Scene, type ScenePanel, type Vec3, type WebSpec } from './spec.js';

const selectedModules = z.array(id).min(1).max(40);
const appearance = z.object({ color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(), texture: sceneEditTextureSchema.optional() }).strict();

export const kitchenIslandFaceSchema = z.object({
  moduleIds: selectedModules, side: z.enum(['front', 'back']),
  name: title.optional(), materialId: id.optional(), edgeMaterialId: id.optional(),
  thickness: z.number().finite().positive().max(150).optional(),
  wrapEnds: z.enum(['both', 'start', 'end']).optional(), endMaterialId: id.optional(),
  // Removing front doors exposes the cabinet from the rear by default.
  service: z.enum(['openBack', 'keep']).optional(),
}).strict();

export const kitchenFrontStyleSchema = z.object({
  moduleIds: selectedModules, front: z.enum(['slab', 'frame']).optional(),
  handle: z.union([z.literal('none'), moduleSchema.shape.frontHandle.unwrap()]).optional(),
  frontMaterialId: id.optional(), bodyMaterialId: id.optional(), edgeMaterialId: id.optional(),
  glassMaterialId: id.optional(), frameMaterialId: id.optional(),
  frontAppearance: appearance.optional(), bodyAppearance: appearance.optional(), frameAppearance: appearance.optional(),
  frameInset: z.number().finite().min(8).max(160).optional(),
}).strict();

const epsilon = 0.02;
const zero: Vec3 = [0, 0, 0];
const bodyRoles = new Set(['side-l', 'side-r', 'bottom', 'top', 'shelf', 'partition', 'plinth', 'drawer']);
const coreFront = (p: ScenePanel) => /^(door-\d+|drawer-\d+-front)$/.test(p.id.slice(p.moduleId.length + 1));
const vector = (v: Vec3) => new Vector3(...v);
const glass = (id: string) => id.startsWith('front-glass-');

function invalid(message: string): never {
  throw modelError('MODEL_INVALID', message);
}

function selectModules(spec: WebSpec, ids: readonly string[]) {
  if (new Set(ids).size !== ids.length) invalid('Выберите каждый модуль только один раз.');
  return new Map(ids.map((id) => {
    const found = spec.modules.find((m) => m.id === id);
    if (!found) invalid(`В редакции отсутствует корпус «${id}».`);
    return [id, found];
  }));
}

function checkedMaterial(id: string, kinds: Material['kind'][]) {
  const entry = material(id);
  if (!kinds.includes(entry.kind)) invalid(`Материал «${entry.name}» не подходит для выбранной детали.`);
  return entry;
}

function pointAt(panel: ScenePanel, uvw: Vec3): Vec3 {
  return panel.frame ? framePoint(panel.frame, uvw) : panel.min.map((value, i) => value + uvw[i]) as Vec3;
}

function corners(panel: ScenePanel): Vec3[] {
  if (panel.bend) invalid(`Для «${panel.name}» требуется отдельное правило облицовки гнутой детали.`);
  const size = panel.frame ? [panel.frame.width, panel.frame.height, panel.frame.thickness] : panel.max.map((value, i) => value - panel.min[i]);
  return [0, size[0]].flatMap(x => [0, size[1]].flatMap(y => [0, size[2]].map(z => pointAt(panel, [x, y, z]))));
}

function normal(panel: ScenePanel) {
  if (panel.frame) return vector(framePoint({ ...panel.frame, origin: zero }, [0, 0, 1]));
  const axis = axes[panel.plane][2];
  return new Vector3(Number(axis === 0), Number(axis === 1), Number(axis === 2));
}

function panelCenter(panel: ScenePanel) {
  return vector(panel.max).add(vector(panel.min)).multiplyScalar(0.5);
}

function range(panels: ScenePanel[], direction: Vector3): [number, number] {
  const coords = panels.flatMap(p => corners(p).map(v => direction.dot(vector(v))));
  return [Math.min(...coords), Math.max(...coords)];
}

function cabinetFrame(scene: Scene, module: Module) {
  const prefix = module.id + '/';
  const [left, right, bottom, top] = ['side-l', 'side-r', 'bottom', 'top'].map(s => scene.panels.find(p => p.id === prefix + s));
  if (!left || !right || !bottom || !top) invalid(`У корпуса «${module.name}» отсутствуют опорные панели.`);
  const u = normal(left), v = normal(top);
  if (u.dot(panelCenter(right).sub(panelCenter(left))) < 0) u.negate();
  if (v.dot(panelCenter(top).sub(panelCenter(bottom))) < 0) v.negate();
  if (Math.abs(u.dot(v)) > 1e-7 || Math.abs(normal(right).dot(u)) < 1 - 1e-7)
    invalid(`Опорные панели корпуса «${module.name}» не образуют общий прямоугольный габарит.`);
  const n = u.clone().cross(v).normalize();
  return { u, v, n, left, right, bottom, top, plinth: scene.panels.find(p => p.id === prefix + 'plinth'),
    back: scene.panels.find(p => p.id === prefix + 'back') };
}

function coverPanel(scene: Scene, modules: Module[], options: { side: 'front' | 'back'; thickness: number }) {
  const frames = modules.map(m => cabinetFrame(scene, m));
  const basis = frames[0];
  const { u, v, n } = basis;
  for (const other of frames) {
    if (u.dot(other.u) < 1 - 1e-7 || v.dot(other.v) < 1 - 1e-7)
      invalid('Корпуса для одной облицовки должны иметь одинаковую ориентацию.');
  }
  const sections = frames.map(f => {
    const sides = [f.left, f.right];
    const horizontal = range(sides, u);
    const depth = range(f.back ? [...sides, f.back] : sides, n);
    const face = options.side === 'front' ? depth[0] - options.thickness : depth[1];
    const [topLow, topHigh] = range([f.top], v);
    function wraps(part: ScenePanel) {
      const [low, high] = range([part], n);
      return Math.min(high, face + options.thickness) - Math.max(low, face) > epsilon;
    }
    const lower = f.plinth ? range([f.plinth], v)[wraps(f.plinth) ? 1 : 0] : range(sides, v)[0];
    const upper = wraps(f.top) ? topLow : topHigh;
    return { horizontal, face, lower, upper };
  }).sort((a, b) => a.horizontal[0] - b.horizontal[0]);
  const first = sections[0];
  for (let i = 0; i < sections.length; i++) {
    const current = sections[i];
    if (Math.abs(current.face - first.face) > epsilon || Math.abs(current.lower - first.lower) > epsilon ||
        Math.abs(current.upper - first.upper) > epsilon ||
        (i > 0 && Math.abs(current.horizontal[0] - sections[i - 1].horizontal[1]) > epsilon))
      invalid('Для одной облицовки нужен непрерывный ряд с общей плоскостью и высотой.');
  }
  const origin = u.clone().multiplyScalar(first.horizontal[0]).addScaledVector(v, first.lower).addScaledVector(n, first.face);
  const rotation = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(u, v, n)).normalize().toArray() as Frame['rotation'];
  return { origin: origin.toArray() as Vec3, rotation,
    width: sections.at(-1)!.horizontal[1] - first.horizontal[0], height: first.upper - first.lower };
}

function addOperations(spec: WebSpec, edits: SceneEdit[]) {
  const merged = [...(spec.objectEdits ?? []), ...edits];
  if (merged.length > 1000) invalid('Редакция превышает лимит в 1000 записанных операций.');
  return { ...spec, ...(merged.length ? { objectEdits: merged } : {}) };
}

type Interval = [number, number];
type Volume = [Interval, Interval, Interval];
const intervalOverlap = (a: Interval, b: Interval) => Math.min(a[1], b[1]) - Math.max(a[0], b[0]) > epsilon;
const supportsCheek = new Set(['top', 'bottom', 'back', 'shelf', 'plinth']);

function orientPanel(panel: ScenePanel, direction: Vector3) {
  const axis = (index: number) => new Vector3(Number(index === 0), Number(index === 1), Number(index === 2));
  const coordinate = panel.frame
    ? [0, 1, 2].map(index => axis(index).applyQuaternion(new Quaternion(...panel.frame!.rotation)))
    : axes[panel.plane].map(axis);
  const alignment = coordinate.map(basis => direction.dot(basis));
  const index = alignment.findIndex(value => Math.abs(value) > 1 - 1e-7);
  if (index < 0) invalid(`Нельзя подогнать плоскость детали «${panel.name}» к торцу ряда.`);
  return { key: (['u', 'v', 'thickness'] as const)[index], positive: alignment[index] > 0 };
}

function resizeAlong(panel: ScenePanel, direction: Vector3, extent: Interval): SceneEdit | undefined {
  const original = range([panel], direction);
  const holdLow = Math.abs(original[0] - extent[0]) <= epsilon;
  const holdHigh = Math.abs(original[1] - extent[1]) <= epsilon;
  if (holdLow && holdHigh) return;
  if ((!holdLow && !holdHigh) || extent[1] - extent[0] <= epsilon)
    invalid(`Наружная щека не помещается рядом с деталью «${panel.name}».`);
  const { key, positive } = orientPanel(panel, direction);
  return { action: 'resizePanel', target: { kind: 'part', id: panel.id }, size: { [key]: extent[1] - extent[0] },
    anchor: holdLow === positive ? 'min' : 'max' };
}

function wrapIslandEnds(spec: WebSpec, initial: Scene, modules: Module[], wrap: 'both' | 'start' | 'end', stock: Material,
  cover: { origin: Vec3; side: 'front' | 'back'; thickness: number }, edgeMaterial?: string) {
  const ordered = modules.map(module => ({ module, frame: cabinetFrame(initial, module) }));
  const { u, v, n } = ordered[0].frame;
  ordered.sort((a, b) => range([a.frame.left], u)[0] - range([b.frame.left], u)[0]);
  const directions = [u, v, n] as const;
  const seam = n.dot(vector(cover.origin)) + (cover.side === 'front' ? cover.thickness : 0);
  function boundsAlong(part: Pick<ScenePanel, 'min' | 'max'>) {
    return directions.map(direction => {
      const near = new Vector3(direction.x >= 0 ? part.min[0] : part.max[0],
        direction.y >= 0 ? part.min[1] : part.max[1], direction.z >= 0 ? part.min[2] : part.max[2]);
      const far = vector(part.min).add(vector(part.max)).sub(near);
      return [direction.dot(near), direction.dot(far)];
    }) as Volume;
  }
  const edits: SceneEdit[] = [];
  let scene = initial;
  const apply = (operation?: SceneEdit) => {
    if (!operation) return;
    scene = applySceneEdits(scene, [operation]);
    edits.push(operation);
  };
  const moving = new Set(initial.motions?.flatMap(motion => motion.tracks.flatMap(track => track.partIds)));

  function end(which: 'start' | 'end') {
    const [{ module, frame }] = which === 'start' ? ordered : ordered.slice(-1);
    const start = which === 'start';
    const id = (start ? frame.left : frame.right).id;
    const current = () => scene.panels.find(panel => panel.id === id)!;
    const p = current();
    const original = directions.map(direction => range([p], direction)) as Volume;
    const floor = range([frame.bottom], v)[0] - module.plinth;
    const outer = original[0][start ? 0 : 1];
    const oldInside = original[0][start ? 1 : 0];
    const inside = outer + stock.thickness * (start ? 1 : -1);
    const width: Interval = start ? [outer, inside] : [inside, outer];
    const height: Interval = [floor, original[1][1]];
    const depth: Interval = cover.side === 'front' ? [seam, original[2][1]] : [original[2][0], seam];
    if (moving.has(id) || (Math.abs(inside - oldInside) > epsilon && (p.holes.length || p.milling?.length)))
      invalid(`Нельзя заменить толщину или высоту рабочей детали «${p.name}».`);

    const added: Volume[] = [];
    if (floor < original[1][0] - epsilon) added.push([width, [floor, original[1][0]], depth]);
    if ((inside - oldInside) * (start ? 1 : -1) > epsilon)
      added.push([start ? [oldInside, inside] : [inside, oldInside], original[1], depth]);
    if (depth[0] < original[2][0] - epsilon) added.push([width, height, [depth[0], original[2][0]]]);
    if (depth[1] > original[2][1] + epsilon) added.push([width, height, [original[2][1], depth[1]]]);
    const hitsAdded = (bounds: Volume) => added.some(box => box.every((extent, i) => intervalOverlap(extent, bounds[i])));

    const owners = new Set([module.id, ...(spec.sharedRuns ?? []).filter(run => run.kind === 'plinth' && run.moduleIds.includes(module.id)).map(run => run.id)]);
    for (const adjacent of scene.panels) {
      if (adjacent.id === id) continue;
      const bounds = adjacent.bend ? boundsAlong(adjacent) : directions.map(direction => range([adjacent], direction)) as Volume;
      const eligible = owners.has(adjacent.moduleId) && supportsCheek.has(adjacent.role) && !moving.has(adjacent.id);
      if (!eligible && hitsAdded(bounds)) invalid(`Наружная щека пересекает «${adjacent.name}».`);
      if (!eligible || !intervalOverlap(bounds[1], height) || !intervalOverlap(bounds[2], depth)) continue;
      const entered = hitsAdded(bounds);
      const anchored = Math.abs(bounds[0][start ? 0 : 1] - oldInside) <= epsilon;
      if (!entered && (!anchored || Math.abs(oldInside - inside) <= epsilon)) continue;
      apply(resizeAlong(adjacent, u, start ? [inside, bounds[0][1]] : [bounds[0][0], inside]));
    }
    for (const solid of scene.solids ?? []) {
      if (hitsAdded(boundsAlong(solid))) invalid(`Наружная щека пересекает «${solid.name}».`);
    }

    const target = { kind: 'part' as const, id };
    for (const edge of p.edges) {
      const chosen = edgeMaterial ?? (stock.id.startsWith('worktop-') ? undefined : edge.materialId);
      const edgeWidth = Math.max(edge.width, stock.thickness);
      if (chosen === edge.materialId && edgeWidth === edge.width) continue;
      apply({ action: 'setEdge', target, selector: { kind: 'segment', contourIndex: edge.contourIndex, segmentIndex: edge.segmentIndex },
        edge: chosen ? { materialId: chosen, thickness: chosen === edge.materialId ? edge.thickness : material(chosen).thickness, width: edgeWidth } : null });
    }
    apply(resizeAlong(current(), v, height));
    apply(resizeAlong(current(), u, width));
    apply(resizeAlong(current(), n, depth));
    if (current().materialId !== stock.id) apply({ action: 'setMaterial', target, materialId: stock.id });
  }

  if (wrap !== 'end') end('start');
  if (wrap !== 'start') end('end');
  return addOperations(spec, edits);
}

function rebuildTopology(spec: WebSpec, modules: Module[], options: { removedFronts?: Set<string>; handles?: Set<string> }) {
  const source = { ...spec, modules };
  const base = compileScene({ ...source, objectEdits: undefined, motions: undefined });
  const geometry = [...base.panels, ...(base.solids ?? [])];
  const ids = { part: new Set(geometry.map(p => p.id)), module: new Set(base.modules.map(m => m.id)), group: new Set(base.groups?.map(g => g.id)) };
  const handleParts = geometry.filter(p => [...(options.handles ?? [])].some(front => p.id.startsWith(front + '-handle/')));
  const motions = source.motions?.flatMap(motion => {
    const tracks = motion.tracks.flatMap(track => {
      const parts = track.partIds.filter(id => ids.part.has(id));
      if (parts.length && track.partIds.some(id => options.removedFronts?.has(id)))
        invalid(`Неподвижная облицовка перекроет механизм «${motion.label}». Укажите другую сторону.`);
      for (const front of parts.slice())
        for (const handle of handleParts.filter(p => p.id.startsWith(front + '-handle/')))
          if (!parts.includes(handle.id)) parts.push(handle.id);
      return parts.length ? [{ ...track, partIds: parts }] : [];
    });
    return tracks.length ? [{ ...motion, tracks }] : [];
  });
  function survivingTarget(target: SceneEditTarget): SceneEditTarget | undefined {
    if (ids[target.kind].has(target.id)) return target;
    const part = target.id.slice(0, -'-assembly'.length);
    if (target.kind === 'group' && target.id.endsWith('-assembly') && options.handles?.has(part) && ids.part.has(part))
      return { kind: 'part', id: part };
  }
  const objectEdits = source.objectEdits?.flatMap(edit => {
    const target = survivingTarget(edit.target);
    if (!target) return [];
    if (edit.action === 'align' && 'target' in edit.to) {
      const reference = survivingTarget(edit.to.target);
      if (reference) return [{ ...edit, target, to: { ...edit.to, target: reference } }];
    }
    return [{ ...edit, target } as SceneEdit];
  });
  return webSpecSchema.parse({ ...source, motions, objectEdits });
}

export function fixedIslandPanelId(moduleIds: readonly string[], side: 'front' | 'back') {
  return 'fixed-island-' + createHash('sha256').update(JSON.stringify([side, [...moduleIds].sort()])).digest('hex').slice(0, 18);
}

export function setKitchenIslandFace(input: WebSpec, raw: unknown): WebSpec {
  const request = kitchenIslandFaceSchema.parse(raw);
  const spec = webSpecSchema.parse(input);
  const chosen = selectModules(spec, request.moduleIds);
  const first = chosen.values().next().value!;
  const sourceMaterial = checkedMaterial(request.materialId ?? first.frontMaterial, ['board', 'front']);
  const thickness = request.thickness ?? sourceMaterial.thickness;
  if (!thickness || Math.abs(thickness - sourceMaterial.thickness) > epsilon || glass(sourceMaterial.id))
    invalid('Для глухой облицовки выберите непрозрачный материал каталога указанной толщины.');
  if (request.edgeMaterialId) checkedMaterial(request.edgeMaterialId, ['edge']);
  if (request.endMaterialId && !request.wrapEnds) invalid('Выберите один или оба торца для материала щеки.');
  if (request.side === 'back' && request.service === 'openBack') invalid('Доступ сзади можно оставить при закрытии лицевой стороны.');

  const removedFronts = new Set<string>();
  const modules = spec.modules.map(module => {
    if (!chosen.has(module.id) || request.side !== 'front') return module;
    if (module.drawers) invalid(`На стороне корпуса «${module.name}» стоят выдвижные ящики. Укажите тыльную сторону.`);
    for (let i = 0; i < module.doors; i++) removedFronts.add(`${module.id}/door-${i}`);
    return { ...module, doors: 0, frontClearance: thickness, hingeSides: undefined, frontHandle: undefined, frontMilling: undefined,
      back: request.service === 'keep' ? module.back : false,
      fittingsSchedule: module.fittingsSchedule && { ...module.fittingsSchedule, hinges: false } };
  });
  let candidate = request.side === 'front' ? rebuildTopology(spec, modules, { removedFronts }) : spec;
  if (request.side === 'front' && candidate.fittings) candidate = { ...candidate,
    fittings: candidate.fittings.filter(f => !chosen.has(f.moduleId ?? '') ||
      !(f.sku === chosen.get(f.moduleId!)?.frontHandle?.article || /петл|hinge|ручк|handle/iu.test(f.name))),
  };
  const scene = compileScene(candidate);
  const selected = modules.filter(m => chosen.has(m.id));
  const cover = coverPanel(scene, selected, { side: request.side, thickness });
  if (request.wrapEnds) {
    const stock = checkedMaterial(request.endMaterialId ?? sourceMaterial.id, ['board', 'front']);
    if (stock.thickness <= 0 || glass(stock.id)) invalid('Для торца выберите непрозрачную плиту известной толщины.');
    candidate = wrapIslandEnds(candidate, scene, selected, request.wrapEnds, stock,
      { origin: cover.origin, side: request.side, thickness }, request.edgeMaterialId);
  }
  const sourceId = fixedIslandPanelId([...chosen.keys()], request.side);
  const stable = (value: number) => Math.round(value * 1e9) / 1e9 || 0;
  const [x, y, z] = cover.origin.map(stable);
  const panel: Partial<FreePanel> = { id: sourceId, name: request.name ?? 'Остров · Неподвижная облицовка', role: 'fixed-fascia',
    plane: 'xy', rotation: cover.rotation.map(stable) as Frame['rotation'], x, y, z, uSize: stable(cover.width), vSize: stable(cover.height), thickness,
    materialId: sourceMaterial.id, band: Boolean(request.edgeMaterialId), edgeMaterial: request.edgeMaterialId };
  const output = webSpecSchema.parse({ ...candidate, panels: [...candidate.panels.filter(p => p.id !== sourceId), panel] });
  compileScene(output);
  return output;
}

function panelSize(panel: ScenePanel): Vec3 {
  if (panel.frame) return [panel.frame.width, panel.frame.height, panel.frame.thickness];
  return axes[panel.plane].map(axis => panel.max[axis] - panel.min[axis]) as Vec3;
}

/** Restore the front machining and mounted handles of the named cabinets, using a published revision of this project. */
export function restoreKitchenFrontDetails(current: WebSpec, reference: WebSpec, moduleIds: string[]): WebSpec {
  const previous = selectModules(reference, moduleIds);
  selectModules(current, moduleIds);
  const original = compileScene(reference);
  const originalFronts = new Map(original.panels.filter(p => previous.has(p.moduleId) && coreFront(p)).map(p => [p.id, p]));
  if (!originalFronts.size) invalid('В выбранных корпусах исходной редакции нет сопоставимых фасадов.');
  const modules = current.modules.map(m => {
    const source = previous.get(m.id);
    if (!source) return m;
    if (m.drawers !== source.drawers || m.doors !== source.doors) invalid('Количество фасадов в двух редакциях различается. Укажите отдельный корпус.');
    return {...m, frontMilling: source.frontMilling, frontHandle: source.frontHandle};
  });
  let next = rebuildTopology(current, modules, { handles: new Set(originalFronts.keys()) });
  const mountedHandle = (f: NonNullable<WebSpec['fittings']>[number]) =>
    !!f.moduleId && previous.has(f.moduleId) && f.group === 'hardware' &&
    (/ручк|handle/iu.test(f.name) || !!f.sku && f.sku === previous.get(f.moduleId)?.frontHandle?.article);
  if (current.fittings || reference.fittings) next = {...next, fittings: [
    ...(current.fittings ?? []).filter(f => !mountedHandle(f)), ...(reference.fittings ?? []).filter(mountedHandle),
  ]};
  const edits: SceneEdit[] = [];
  for (const face of compileScene(next).panels) {
    const source = originalFronts.get(face.id);
    if (!source || isDeepStrictEqual(face.milling ?? [], source.milling ?? [])) continue;
    // Parametric belts already adapt to the new dimensions. Copy arbitrary CNC paths only onto an equal blank.
    if (panelSize(face).some((v, i) => Math.abs(v - panelSize(source)[i]) > epsilon))
      invalid('Размер фасада изменился. Перенос произвольной траектории требует уточнения размеров.');
    edits.push({action: 'replaceMilling', target: {kind:'part', id:face.id}, operations: source.milling ?? []});
  }
  const result = webSpecSchema.parse(addOperations(next, edits));
  compileScene(result);
  return result;
}

export function restyleKitchenFronts(input: WebSpec, raw: unknown): WebSpec {
  const style = kitchenFrontStyleSchema.parse(raw);
  const spec = webSpecSchema.parse(input);
  const selected = selectModules(spec, style.moduleIds);
  const frontStock = style.frontMaterialId && checkedMaterial(style.frontMaterialId, ['front']);
  if (frontStock && glass(frontStock.id)) invalid('Стеклянную вставку задайте полем glassMaterialId.');
  const glassStock = style.glassMaterialId && checkedMaterial(style.glassMaterialId, ['front']);
  if (glassStock && !glass(glassStock.id)) invalid('Для витрины укажите каталожное стекло.');
  if (style.bodyMaterialId) checkedMaterial(style.bodyMaterialId, ['board']);
  if (style.frameMaterialId) checkedMaterial(style.frameMaterialId, ['metal']);
  if (style.edgeMaterialId) checkedMaterial(style.edgeMaterialId, ['edge']);
  if (style.frameInset !== undefined && style.front !== 'frame') invalid('Отступ фрезеровки задаётся для рамочного фасада.');

  const original = compileScene(spec);
  const handles = style.handle === undefined ? undefined : new Set(original.panels.filter(p => selected.has(p.moduleId) && coreFront(p)).map(p => p.id));
  const modules = spec.modules.map(module => {
    if (!selected.has(module.id)) return module;
    return {
      ...module,
      ...(style.bodyMaterialId ? { boardMaterial: style.bodyMaterialId } : {}),
      ...(style.frontMaterialId ? { frontMaterial: style.frontMaterialId } : {}),
      ...(style.edgeMaterialId ? { edgeMaterial: style.edgeMaterialId } : {}),
      ...(style.front ? { frontMilling: undefined } : {}),
      ...(style.handle !== undefined ? { frontHandle: style.handle === 'none' ? undefined : style.handle } : {}),
      ...(style.bodyMaterialId && module.drawerBox?.runner && !module.drawerBox.materialId
        ? { drawerBox: { ...module.drawerBox, materialId: module.boardMaterial } } : {}),
    };
  });
  let candidate = handles ? rebuildTopology(spec, modules, { handles }) : webSpecSchema.parse({ ...spec, modules });
  if (style.handle !== undefined && candidate.fittings) candidate = { ...candidate,
    fittings: candidate.fittings.filter(item => {
      if (!selected.has(item.moduleId ?? '') || item.group !== 'hardware') return true;
      const old = selected.get(item.moduleId!)?.frontHandle?.article;
      return item.sku === (style.handle === 'none' ? undefined : style.handle?.article) ||
        !(item.sku === old || /ручк|handle/iu.test(item.name));
    }),
  };
  const scene = compileScene(candidate);
  const edits: SceneEdit[] = [];
  const finish = (partId: string, materialId?: string, tint?: z.infer<typeof appearance>) => {
    const target = { kind: 'part' as const, id: partId };
    if (materialId) edits.push({ action: 'setMaterial', target, materialId });
    if (tint) edits.push({ action: 'setAppearance', target, ...tint });
  };
  const glassGroups = new Set<string>();
  const finalModules = new Map(modules.map(m => [m.id, m]));
  const frontNormals = new Map<string, Vector3>();
  const materials = new Map(scene.materials.map(m => [m.id, m]));
  for (const panel of scene.panels) {
    if (!selected.has(panel.moduleId)) continue;
    const baseMaterial = materials.get(panel.materialId)?.baseMaterialId ?? panel.materialId;
    if (panel.role === 'front' && glass(baseMaterial)) {
      if (panel.groupId) glassGroups.add(panel.groupId);
      if (glassStock && Math.abs(panelSize(panel)[2] - glassStock.thickness) > epsilon)
        invalid(`Стекло «${glassStock.name}» не входит в существующую раму «${panel.name}».`);
      finish(panel.id, style.glassMaterialId && panel.materialId !== style.glassMaterialId ? style.glassMaterialId : undefined);
      continue;
    }
    if (!coreFront(panel)) {
      if (bodyRoles.has(panel.role) || panel.role === 'back') finish(panel.id, undefined, style.bodyAppearance);
      continue;
    }
    finish(panel.id, style.frontMaterialId && panel.materialId !== style.frontMaterialId ? style.frontMaterialId : undefined, style.frontAppearance);
    if (!style.front) continue;
    const operations = (panel.milling ?? []).filter(operation => !/^belt-\d+$/.test(operation.id));
    if (style.front === 'frame') {
      const [width, height, thickness] = panelSize(panel);
      let inward = frontNormals.get(panel.moduleId);
      if (!inward) {
        inward = cabinetFrame(scene, finalModules.get(panel.moduleId)!).n;
        frontNormals.set(panel.moduleId, inward);
      }
      const face = normal(panel).dot(inward) > 0 ? 'min' : 'max';
      const inset = style.frameInset ?? Math.min(42, Math.min(width, height) / 6);
      operations.push(...frontMilling({ count: 1, inset, spacing: 16, cornerRadius: 4, face,
        profile: [[-3, 0], [-2, 2.2], [2, 2.2], [3, 0]] }, width, height, thickness, panel.name));
    }
    if (operations.length || panel.milling?.length)
      edits.push({ action: 'replaceMilling', target: { kind: 'part', id: panel.id }, operations });
  }
  for (const solid of scene.solids ?? []) {
    if (!solid.groupId || !glassGroups.has(solid.groupId) || materials.get(solid.materialId)?.kind !== 'metal') continue;
    finish(solid.id, style.frameMaterialId && solid.materialId !== style.frameMaterialId ? style.frameMaterialId : undefined, style.frameAppearance);
  }
  const output = webSpecSchema.parse(addOperations(candidate, edits));
  compileScene(output);
  return output;
}
