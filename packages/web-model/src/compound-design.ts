import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { compileCompoundAssembly, compoundAssemblySchema, verifyCompoundAssemblyGeometry, type CompoundAssembly } from './compound-geometry.js';
import { compoundAnchorAxis } from './compound-photo-perception.js';
import type { CompoundPhotoCalibration } from './compound-photo-evidence.js';
import type { DimensionGroup, DimensionReviewDraft, DimensionValue } from './dimension-review-types.js';
import { outline, segmentLength } from './contours.js';
import { glbParts, readGlbArtifact } from './glb-artifact.js';
import { nativeContour, readNativeArtifact } from './native-artifact.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { modelError, type Scene, type Vec2, type Vec3 } from './spec.js';
import { verifyDeskUnderframe } from './verify-desk-underframe.js';
import type { CameraMatrix } from './verify-photo-projection.js';

type Calibrated = CompoundPhotoCalibration;
type Node = CompoundAssembly['nodes'][number];
export type CompoundPhotoPlan = Omit<Calibrated, 'input'> & {
  input: CompoundAssembly;
  sourceHash: string;
  dimensionChanges?: string[];
};

const desk = /(?<!\p{L})(?:стол(?:а|ом|ешниц\p{L}*)?|(?:work|desk)?top|desk|table)(?!\p{L})/iu;
const cabinet = /тумб|шкаф|комод|стеллаж|\b(?:pedestal|sideboard|drawer unit|cabinet)\b/iu;
const requestedCabinet = /(?<!\p{L})(?:только|лишь|исключительно)\s+(?:(?:отдельн|прав|лев|нижн|верхн|эту|этот)\p{L}*\s+){0,3}(?:тумб\p{L}*|шкаф\p{L}*|комод\p{L}*|стеллаж\p{L}*)(?!\p{L})/iu;
const requestedDesk = /(?<!\p{L})(?:только|лишь|исключительно)\s+(?:этот\s+)?стол(?!\p{L})|\b(?:only|just)\s+(?:the\s+)?(?:desk|table)\s+itself\b/iu;

export function mentionsCompoundDesk(text: string) {
  return desk.test(text) && cabinet.test(text) &&
    /под\s+столешниц|стол\p{L}*\s+(?:с|со|и)\s+|столешниц\p{L}*[^\n.!?]{0,45}\s+над\s+|\b(?:desk|table)\s+(?:with|and)\b|(?:ножк|стоеч|стал\p{L}*\s+опор|металлическ\p{L}*\s+опор)\p{L}*[^.!?\n]{0,70}\d|размер\p{L}*\s+стола\s+\d/iu.test(text);
}

export function requestsCompoundPhotoLayout(text: string) {
  if (mentionsCompoundDesk(text)) return true;
  return /(?:комплект|ансамбл|композици)\p{L}*/iu.test(text) &&
    /верхн\p{L}*\s+(?:блок|модул|куб|ряд|шкаф|секци)\p{L}*/iu.test(text) &&
    /нижн\p{L}*\s+(?:блок|модул|ряд|тумб|секци|корпус)\p{L}*/iu.test(text);
}

export function requestedCompoundSubset(text: string) {
  if (requestedCabinet.test(text) || /\b(?:only|just)\s+(?:the\s+)?(?:cabinet|pedestal|drawer unit)\b/iu.test(text)) return 'casework';
  if (requestedDesk.test(text)) return 'desk';
}

function inScope(plan: CompoundPhotoPlan, text: string): CompoundPhotoPlan | undefined {
  const selected = requestedCompoundSubset(text);
  if (!selected) return plan;
  const nodes = plan.input.nodes.filter(node => selected === 'casework' ? node.kind === 'casework' : node.kind !== 'casework');
  if (!nodes.length) return;
  // A reference can provide the metric scale even when the measured piece is not ordered.
  const ids = new Set(nodes.map(node => node.id));
  const relations = plan.input.relations.filter(relation => {
    if (relation.kind === 'ground') return ids.has(relation.nodeId);
    if (relation.kind === 'contact') return ids.has(relation.lowerId) && ids.has(relation.upperId);
    return ids.has(relation.firstId) && ids.has(relation.secondId);
  });
  const anchor = plan.input.anchor && ids.has(plan.input.anchor.nodeId) ? plan.input.anchor : undefined;
  return { ...plan, input: { ...plan.input, name: nodes.length === 1 ? nodes[0].name : plan.input.name, nodes, relations, anchor },
    evidence: { ...plan.evidence, regions: plan.evidence.regions.filter(region => ids.has(region.nodeId)) } };
}

type Axis = 'length' | 'width' | 'height' | 'depth' | 'thickness';
const labels: Record<Axis, string> = { length: 'Длина', width: 'Ширина', height: 'Высота', depth: 'Глубина', thickness: 'Толщина' };
const rowId = (node: Node, axis: Axis) => node.id + '-' + axis;
const round = (value: number) => Math.round(value * 10) / 10;

function panelAnchorAxis(plan: CompoundPhotoPlan, node: Node): 'length' | 'depth' | undefined {
  if (plan.input.anchor?.nodeId !== node.id) return;
  return plan.evidence.anchor?.nodeId === node.id && compoundAnchorAxis(plan.evidence.anchor) === 'depth' ? 'depth' : 'length';
}

function runsAlongU(plan: CompoundPhotoPlan, node: Extract<Node, { kind: 'panel' }>) {
  const anchor = plan.input.anchor;
  if (anchor?.nodeId !== node.id) return node.panel.uSize >= node.panel.vSize;
  const edge = outline({ ...node.panel, id: node.id, name: node.name })[0][anchor.segmentIndex];
  if (!edge || edge.type === 'circle') return node.panel.uSize >= node.panel.vSize;
  const edgeAlongU = Math.abs(edge.end[0] - edge.start[0]) >= Math.abs(edge.end[1] - edge.start[1]);
  return panelAnchorAxis(plan, node) === 'depth' ? !edgeAlongU : edgeAlongU;
}

function photoPanelDimensions(plan: CompoundPhotoPlan, node: Extract<Node, { kind: 'panel' }>) {
  const p = node.panel;
  const alongU = runsAlongU(plan, node);
  const anchored = panelAnchorAxis(plan, node);
  return {
    length: anchored === 'length' ? plan.input.anchor!.lengthMm : alongU ? p.uSize : p.vSize,
    depth: anchored === 'depth' ? plan.input.anchor!.lengthMm : alongU ? p.vSize : p.uSize,
    thickness: p.thickness,
  };
}

function verifyStatedPanels(plan: CompoundPhotoPlan) {
  for (const value of plan.evidence.panelDimensions ?? []) {
    const node = plan.input.nodes.find(node => node.id === value.nodeId);
    if (node?.kind !== 'panel' || plan.dimensionChanges?.includes(rowId(node, value.axis))) continue;
    const actual = photoPanelDimensions(plan, node)[value.axis];
    if (Math.abs(actual - value.valueMm) > .1)
      throw modelError('MODEL_INVALID', 'Заданный размер детали «' + node.name + '» отличается от рассчитанной геометрии.');
  }
}

export function compoundDimensions(plan: CompoundPhotoPlan): DimensionGroup[] {
  const { input, evidence } = plan;
  return input.nodes.flatMap(node => {
    const anchorAxis = node.kind === 'panel' ? panelAnchorAxis(plan, node) : undefined;
    const panel = node.kind === 'panel' && node.panel.role === 'countertop' ? photoPanelDimensions(plan, node) : undefined;
    const entries: [Axis, number][] = node.kind === 'casework'
      ? [['width', node.block.width], ['height', node.block.height], ['depth', node.block.depth]]
      : panel ? [['length', panel.length], ['depth', panel.depth], ['thickness', panel.thickness]] : [];
    if (!entries.length) return [];
    const rows = entries.map(([axis, mm]): DimensionValue => {
      const stated = anchorAxis === axis ||
        evidence.panelDimensions?.some(value => value.nodeId === node.id && value.axis === axis && Math.abs(value.valueMm - mm) <= .1) ||
        evidence.caseworkDimensions?.some(value => value.nodeId === node.id && value.axis === axis && Math.abs(value.valueMm - mm) <= .1) ||
        evidence.anchors.some(anchor =>
        anchor.nodeId === node.id && compoundAnchorAxis(anchor) === axis && Math.abs(anchor.lengthMm - mm) < .05);
      const hiddenDepth = axis === 'depth' && evidence.estimatedCabinetDepths?.includes(node.id);
      return { id: rowId(node, axis), label: labels[axis], valueMm: stated ? mm : round(mm),
        source: stated ? 'user' : hiddenDepth || axis === 'thickness' ? 'assumed' : 'estimated',
        basis: stated ? 'Размер указан в сообщении и относится к ребру детали.'
          : hiddenDepth ? 'Глубина принята для эскиза. На фронтальном фото боковины скрыты.'
          : evidence.frontalCasework ? 'Ширина рассчитана по общей высоте шкафов на фото №' + evidence.image + '.'
          : axis === 'thickness' ? 'Толщина для эскиза по видимой кромке. Точный материал уточняется.'
          : 'По пропорциям узла на фото №' + evidence.image + ' с учётом перспективы.' };
    });
    return [{ id: node.id, label: node.name, dimensions: rows }];
  });
}

export function prepareCompoundDraft(calibration: Calibrated, brief: string, sizes: { width: number; height: number }[],
  images: WebTurnInput['images']): DimensionReviewDraft | undefined {
  const source = images[calibration.evidence.image - 1];
  if (!source) return;
  const sourceHash = source.contentHash ?? createHash('sha256').update(source.data, 'base64').digest('hex');
  const plan = inScope({ ...calibration, input: compoundAssemblySchema.parse(calibration.input), sourceHash }, brief);
  if (!plan) return;
  const groups = compoundDimensions(plan);
  if (!groups.length) return;
  return { groups, snapshot: { kind: 'compound', brief, notes: [], imageSizes: sizes, plan },
    sourceHashes: images.map(image => image.contentHash ?? createHash('sha256').update(image.data, 'base64').digest('hex')) };
}

const close = (a: number, b: number) => Math.abs(a - b) <= .05001;

function pointScale(x: number, y: number) {
  return ([u, v]: Vec2): Vec2 => [u * x, v * y];
}

function resizePhotoPanel(node: Extract<Node, { kind: 'panel' }>, u: number, v: number) {
  const p = node.panel;
  if (close(u, p.uSize) && close(v, p.vSize)) return;
  if (p.outline === 'custom' && p.contours) {
    const x = u / p.uSize, y = v / p.vSize;
    const scale = pointScale(x, y);
    p.contours = p.contours.map(loop => loop.map(segment => {
      if (segment.type === 'line') return { ...segment, start: scale(segment.start), end: scale(segment.end) };
      if (Math.abs(x - y) > 1e-6) throw modelError('MODEL_INVALID', 'Укажите новый контур столешницы с дугами или обе стороны в одной пропорции.');
      return segment.type === 'arc' ? { ...segment, start: scale(segment.start), end: scale(segment.end), center: scale(segment.center) }
        : { ...segment, center: scale(segment.center), radius: segment.radius * x };
    }));
  }
  p.uSize = u;
  p.vSize = v;
}

/** Store the accepted dimensions with the assembly and use the same constraints on every export. */
export function confirmedCompoundPlan(draft: DimensionReviewDraft): CompoundPhotoPlan {
  if (draft.snapshot.kind !== 'compound') throw Error('Требуется карточка составного изделия.');
  const plan = structuredClone(draft.snapshot.plan);
  const offered = new Map(compoundDimensions(plan).flatMap(group => group.dimensions).map(row => [row.id, row.valueMm]));
  const accepted = new Map(draft.groups.flatMap(group => group.dimensions).map(row => [row.id, row.valueMm]));
  const adjustments = new Set(plan.dimensionChanges);
  const pick = (node: Node, axis: Axis, current: number) => {
    const id = rowId(node, axis);
    const value = accepted.get(id);
    if (value === undefined || offered.get(id) === value) return current;
    adjustments.add(id);
    return value;
  };
  for (const node of plan.input.nodes) {
    if (node.kind === 'casework') {
      const b = node.block;
      const width = pick(node, 'width', b.width), height = pick(node, 'height', b.height);
      const depth = pick(node, 'depth', b.depth);
      const lateral = width / b.width, vertical = (height - b.plinth) / (b.height - b.plinth);
      if (lateral !== 1 || vertical !== 1) {
        for (const bay of b.bays) {
          bay.width *= lateral;
          for (const zone of bay.zones) {
            zone.height *= vertical;
            if (Array.isArray(zone.shelves)) zone.shelves = zone.shelves.map(value => value * vertical);
            if (zone.front?.drawerHeights) zone.front.drawerHeights = zone.front.drawerHeights.map(value => value * vertical);
          }
        }
        const lining = b.openNiche?.lining;
        if (lining) {
          lining.x *= lateral;
          lining.width *= lateral;
          lining.y = b.plinth + (lining.y - b.plinth) * vertical;
          lining.height *= vertical;
          if (lining.slats) {
            lining.slats.width *= lateral;
            if (lining.slats.spacing !== undefined) lining.slats.spacing *= lateral;
          }
          for (const attachment of [...lining.shelves ?? [], ...lining.mirrors ?? []]) {
            attachment.x *= lateral;
            attachment.width *= lateral;
            attachment.y *= vertical;
            if ('height' in attachment) attachment.height *= vertical;
          }
        }
      }
      if (depth !== b.depth) for (const shelf of b.openNiche?.lining?.shelves ?? [])
        shelf.depth = Math.min(shelf.depth, Math.max(20, depth - 55));
      b.depth = depth;
      b.width = width;
      b.height = height;
    }
    if (node.kind === 'panel' && node.panel.role === 'countertop') {
      const p = node.panel;
      const anchor = plan.input.anchor?.nodeId === node.id ? plan.input.anchor : undefined;
      const alongU = runsAlongU(plan, node);
      const anchorAxis = panelAnchorAxis(plan, node);
      const priorLength = alongU ? p.uSize : p.vSize, priorDepth = alongU ? p.vSize : p.uSize;
      const length = pick(node, 'length', anchorAxis === 'length' ? anchor!.lengthMm : priorLength);
      const depth = pick(node, 'depth', anchorAxis === 'depth' ? anchor!.lengthMm : priorDepth);
      const editedLength = anchorAxis === 'length' ? priorLength * length / anchor!.lengthMm : length;
      const editedDepth = anchorAxis === 'depth' ? priorDepth * depth / anchor!.lengthMm : depth;
      resizePhotoPanel(node, alongU ? editedLength : editedDepth, alongU ? editedDepth : editedLength);
      p.thickness = pick(node, 'thickness', p.thickness);
      if (anchor) anchor.lengthMm = anchorAxis === 'depth' ? depth : length;
    }
  }
  if (plan.evidence.frontalCasework) {
    const cabinets = new Map(plan.input.nodes.flatMap(node => node.kind === 'casework' ? [[node.id, node.block] as const] : []));
    for (const relation of plan.input.relations) {
      if (relation.kind !== 'clearance' || relation.axis !== 'x') continue;
      const first = cabinets.get(relation.firstId), next = cabinets.get(relation.secondId);
      if (first && next) next.x = first.x + first.width + relation.minMm;
    }
  }
  if (adjustments.size) plan.dimensionChanges = [...adjustments];
  verifyStatedPanels(plan);
  return plan;
}

function partName(node: Node, measuredLength?: number) {
  return node.name + (measuredLength === undefined ? '' : ' · ' + round(measuredLength) + ' мм');
}

export function buildCompoundPhoto(draft: DimensionReviewDraft, previous?: Scene): WebTurnResult {
  const plan = confirmedCompoundPlan(draft);
  const built = compileCompoundAssembly(plan.input);
  const parts = [...built.scene.panels, ...built.scene.solids ?? []];
  const old = new Map([...(previous?.panels ?? []), ...(previous?.solids ?? [])].map(part => [part.id, part]));
  const active = built.scene.motions ?? [];
  const drawerCount = active.filter(motion => motion.kind === 'drawer').length;
  const doorCount = active.filter(motion => motion.kind === 'door').length;
  const lines = plan.input.nodes.flatMap(node => {
    const members = new Set(built.nodes[node.id]?.partIds ?? []);
    const actual = parts.filter(part => members.has(part.id));
    if (!actual.length || previous && actual.every(part => isDeepStrictEqual(old.get(part.id), part))) return [];
    const length = node.id === built.anchor?.nodeId ? built.anchor.lengthMm : undefined;
    const previouslyPresent = actual.some(part => old.has(part.id));
    return [(previous ? (previouslyPresent ? 'Обновил узел «' + node.name + '»' : 'Добавил узел «' + node.name + '»') +
      (length === undefined ? '' : ' · ' + round(length) + ' мм') : partName(node, length)) + '.'];
  });
  if (previous && !lines.length && old.size === parts.length &&
      isDeepStrictEqual(previous.motions ?? [], active)) return { kind: 'answer',
    text: 'Сверил состав и размещение узлов с исходным фото. Текущая сборка совпадает с проверенными признаками.' };
  const frontLine = [
    drawerCount ? 'Выдвижных ящиков — ' + drawerCount : '',
    doorCount ? 'Распашных створок — ' + doorCount : '',
  ].filter(Boolean).join('. ');
  const text = [previous ? 'Исправил сборку по исходному фото.' : 'Собрал по согласованным размерам.',
    ...lines.map(line => '• ' + line), frontLine && frontLine + '.'].filter(Boolean).join('\n');
  return { kind: 'propose', spec: built.spec, text, compoundPlan: plan, execution: 'local-parameters' };
}

type CompoundArtifacts = { scene: Scene; glb: Buffer; b3d: Buffer };

function project(camera: CameraMatrix, point: Vec3): Vec2 | undefined {
  const [x, y, z] = point;
  const [u, v, w] = camera.map(row => row[0] * x + row[1] * y + row[2] * z + row[3]);
  return w > 1e-6 ? [u / w, v / w] : undefined;
}

const distance = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]);

function verifyWrittenGeometry(plan: CompoundPhotoPlan, scene: Scene, proof: ReturnType<typeof verifyCompoundAssemblyGeometry>) {
  const { caseworkDimensions = [], assemblyDimensions = [], supportDimensions = [], deskDimensions = [], writtenGroups = [] } = plan.evidence;
  const nodes = new Map(plan.input.nodes.map(node => [node.id, node]));
  const validate = (label: string, axis: string, actual: number, expected: number) => {
    if (!Number.isFinite(actual) || Math.abs(actual - expected) > .10001)
      throw modelError('MODEL_INVALID', 'В готовой модели отличается заданный размер «' + label + ' · ' + axis + '».');
  };
  const bounds = (ids: string[]) => ids.flatMap(id => proof.nodes[id]?.bounds ? [proof.nodes[id].bounds] : []);
  const span = (ids: string[], axis: number) => {
    const parts = bounds(ids);
    return Math.max(...parts.map(part => part.max[axis])) - Math.min(...parts.map(part => part.min[axis]));
  };
  for (const value of [...caseworkDimensions.map(value => ({ ...value, nodeIds: [value.nodeId] })), ...assemblyDimensions]) {
    const node = nodes.get(value.nodeId);
    if (node?.kind !== 'casework' || plan.dimensionChanges?.includes(rowId(node, value.axis))) continue;
    const turned = (node.block.yaw ?? 0) % 180 !== 0;
    const axis = value.axis === 'height' ? 1 : value.axis === 'width' ? turned ? 2 : 0 : turned ? 0 : 2;
    validate(node.name, labels[value.axis], span(value.nodeIds, axis), value.valueMm);
  }
  for (const value of supportDimensions) {
    const node = nodes.get(value.nodeId);
    if (!node) continue;
    for (const axis of value.axis === 'height' ? [1] : [0,2])
      validate(node.name, value.axis === 'height' ? 'Высота' : 'Диаметр', span([node.id], axis), value.valueMm);
  }
  for (const value of deskDimensions.filter(value => value.axis === 'height')) {
    const node = nodes.get(value.nodeId);
    if (node) validate(node.name, 'Высота стола', proof.nodes[node.id].bounds.max[1], value.valueMm);
  }
  for (const row of writtenGroups.filter(group => group.kind === 'row')) {
    const ids = [...row.nodeIds, ...row.spanNodeId ? [row.spanNodeId] : []];
    for (const [axis, label, mm] of [[0, 'Ширина', row.widthMm], [1, 'Высота', row.heightMm], [2, 'Глубина с фасадами', row.closedDepthMm]] as const) {
      if (mm !== undefined) validate(row.label, label, span(ids, axis), mm);
    }
    if (row.bodyDepthMm !== undefined) {
      const carcass = scene.panels.filter(part => row.nodeIds.includes(part.moduleId) &&
        ['side-l', 'side-r', 'bottom', 'back', 'top'].includes(part.role ?? ''));
      for (const nodeId of row.nodeIds) {
        const panels = carcass.filter(part => part.moduleId === nodeId);
        const actual = Math.max(...panels.map(part => part.max[2])) - Math.min(...panels.map(part => part.min[2]));
        validate(row.label, 'Глубина корпуса', actual, row.bodyDepthMm);
      }
    }
  }
}

/** Read the files written by the ordinary exporter before publishing a compound result. */
export function verifyCompoundFiles(plan: CompoundPhotoPlan, files: CompoundArtifacts, source: Buffer) {
  const hash = createHash('sha256').update(source).digest('hex');
  if (hash !== plan.sourceHash) throw modelError('MODEL_INVALID', 'Исходное фото составного изделия изменилось.');
  verifyStatedPanels(plan);
  const proof = verifyCompoundAssemblyGeometry(plan.input, files.scene, files.glb);
  const underframe = plan.evidence.underframe && verifyDeskUnderframe(files.scene, files.glb, plan.evidence.underframe);
  verifyWrittenGeometry(plan, files.scene, proof);
  const glbIds = new Set([...glbParts(readGlbArtifact(files.glb))].map(part => part.id));
  const native = readNativeArtifact(files.b3d);
  const motions = new Map((files.scene.motions ?? []).map(motion => [motion.id, motion.kind]));
  for (const node of plan.input.nodes) {
    const constructed = proof.nodes[node.id];
    if (!constructed?.partIds.length || constructed.partIds.some(id => !native.has(id) || !glbIds.has(id)))
      throw modelError('MODEL_INVALID', 'В выгрузке отсутствует часть узла «' + node.name + '».');
    const seen = plan.evidence.regions.find(region => region.nodeId === node.id)?.facadeKinds;
    if (seen?.length) {
      const active = constructed.motionIds.map(id => motions.get(id));
      if (active.filter(kind => kind === 'drawer').length !== seen.filter(kind => kind === 'drawer').length ||
          active.filter(kind => kind === 'door').length !== seen.filter(kind => kind === 'door' || kind === 'mirror' || kind === 'flap').length)
        throw modelError('MODEL_INVALID', 'Число подвижных фасадов узла «' + node.name + '» расходится с исходным фото.');
    }
  }
  if (proof.anchor) {
    const actual = native.get(proof.anchor.partId)!;
    const panel = plan.input.nodes.find(node => node.id === proof.anchor!.nodeId);
    if (panel?.kind !== 'panel') throw modelError('MODEL_INVALID', 'Размер заказчика требуется привязать к проверяемой панели.');
    const expected = outline({ ...panel.panel, id: panel.id, name: panel.name })[0][proof.anchor.segmentIndex];
    const contour = nativeContour(actual.node, 'Contour');
    if (!expected || !contour.some(segment => segment.type === expected.type && Math.abs(segmentLength(segment) - proof.anchor!.lengthMm) <= .1))
      throw modelError('MODEL_INVALID', 'Фактическая длина ребра в B3D отличается от размера заказчика.');
    const signedAxis = panelAnchorAxis(plan, panel) ?? 'length';
    if (!plan.dimensionChanges?.some(id => id === rowId(panel, signedAxis)) && plan.evidence.anchor?.nodeId === panel.id) {
      const { from, to } = plan.evidence.anchor;
      const a = project(plan.evidence.camera, proof.anchor.start), b = project(plan.evidence.camera, proof.anchor.end);
      const limit = Math.max(2, distance(from, to) * .01);
      const error = a && b ? Math.min(Math.max(distance(a, from), distance(b, to)), Math.max(distance(a, to), distance(b, from))) : Infinity;
      if (error > limit)
        throw modelError('MODEL_INVALID', 'Положение измеренного ребра «' + panel.name + '» расходится с исходным фото.');
    }
  }
  return { method: 'engineering-observations' as const, image: plan.evidence.image, features: plan.input.nodes.length,
    ...(underframe && { underframe }) };
}
