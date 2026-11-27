import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { compileCompoundAssembly, compoundAssemblySchema, verifyCompoundAssemblyGeometry, type CompoundAssembly } from './compound-geometry.js';
import { compoundAnchorAxis } from './compound-photo-perception.js';
import { checkCompoundPhotoEnvelope } from './compound-photo-envelope.js';
import type { calibrateCompoundPhoto } from './compound-photo-optics.js';
import type { DimensionGroup, DimensionReviewDraft, DimensionValue } from './dimension-review-types.js';
import { outline, segmentLength } from './contours.js';
import { glbParts, readGlbArtifact } from './glb-artifact.js';
import { nativeContour, readNativeArtifact } from './native-artifact.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { modelError, type Scene, type Vec2, type Vec3 } from './spec.js';
import type { CameraMatrix } from './verify-photo-projection.js';

type Calibrated = NonNullable<Awaited<ReturnType<typeof calibrateCompoundPhoto>>>;
type Node = CompoundAssembly['nodes'][number];
export type CompoundPhotoPlan = Omit<Calibrated, 'input'> & {
  input: CompoundAssembly;
  sourceHash: string;
  scope?: 'casework' | 'desk';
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
  return { ...plan, scope: selected, input: { ...plan.input, name: nodes.length === 1 ? nodes[0].name : plan.input.name, nodes, relations, anchor },
    evidence: { ...plan.evidence, regions: plan.evidence.regions.filter(region => ids.has(region.nodeId)) } };
}

type Axis = 'length' | 'width' | 'height' | 'depth' | 'thickness';
const labels: Record<Axis, string> = { length: 'Длина', width: 'Ширина', height: 'Высота', depth: 'Глубина', thickness: 'Толщина' };
const rowId = (node: Node, axis: Axis) => node.id + '-' + axis;
const round = (value: number) => Math.round(value * 10) / 10;

function runsAlongU(node: Extract<Node, { kind: 'panel' }>, anchor?: CompoundAssembly['anchor']) {
  if (anchor?.nodeId !== node.id) return node.panel.uSize >= node.panel.vSize;
  const edge = outline({ ...node.panel, id: node.id, name: node.name })[0][anchor.segmentIndex];
  return edge && edge.type !== 'circle' && Math.abs(edge.end[0] - edge.start[0]) >= Math.abs(edge.end[1] - edge.start[1]);
}

export function compoundDimensions(plan: CompoundPhotoPlan): DimensionGroup[] {
  const { input, evidence } = plan;
  const measured = input.anchor;
  return input.nodes.flatMap(node => {
    const alongU = node.kind === 'panel' && runsAlongU(node, measured);
    const entries: [Axis, number][] = node.kind === 'casework'
      ? [['width', node.block.width], ['height', node.block.height], ['depth', node.block.depth]]
      : node.kind === 'panel' && node.panel.role === 'countertop'
        ? [['length', measured?.nodeId === node.id ? measured.lengthMm : alongU ? node.panel.uSize : node.panel.vSize],
          ['depth', alongU ? node.panel.vSize : node.panel.uSize], ['thickness', node.panel.thickness]]
        : [];
    if (!entries.length) return [];
    const rows = entries.map(([axis, mm]): DimensionValue => {
      const stated = axis === 'length' && measured?.nodeId === node.id || evidence.anchors.some(anchor =>
        anchor.nodeId === node.id && compoundAnchorAxis(anchor) === axis && Math.abs(anchor.lengthMm - mm) < .05);
      return { id: rowId(node, axis), label: labels[axis], valueMm: stated ? mm : round(mm),
        source: stated ? 'user' : axis === 'thickness' ? 'assumed' : 'estimated',
        basis: stated ? 'Размер указан в сообщении и относится к ребру детали.'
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
      const lateral = width / b.width, vertical = (height - (b.plinth || 0)) / (b.height - (b.plinth || 0));
      if (lateral !== 1 || vertical !== 1) {
        for (const bay of b.bays) {
          bay.width *= lateral;
          for (const zone of bay.zones) {
            zone.height *= vertical;
            if (Array.isArray(zone.shelves)) zone.shelves = zone.shelves.map(value => value * vertical);
            if (zone.front?.drawerHeights) zone.front.drawerHeights = zone.front.drawerHeights.map(value => value * vertical);
          }
        }
      }
      b.depth = pick(node, 'depth', b.depth);
      b.width = width;
      b.height = height;
    }
    if (node.kind === 'panel' && node.panel.role === 'countertop') {
      const p = node.panel;
      const anchor = plan.input.anchor?.nodeId === node.id ? plan.input.anchor : undefined;
      const alongU = runsAlongU(node, anchor);
      const priorLength = alongU ? p.uSize : p.vSize, priorDepth = alongU ? p.vSize : p.uSize;
      const length = pick(node, 'length', anchor?.lengthMm ?? priorLength);
      const editedLength = anchor ? priorLength * length / anchor.lengthMm : length;
      const depth = pick(node, 'depth', priorDepth);
      resizePhotoPanel(node, alongU ? editedLength : depth, alongU ? depth : editedLength);
      p.thickness = pick(node, 'thickness', p.thickness);
      if (anchor) anchor.lengthMm = length;
    }
  }
  if (adjustments.size) plan.dimensionChanges = [...adjustments];
  return plan;
}

function partName(node: Node, measuredLength?: number) {
  return node.name + (measuredLength === undefined ? '' : ' · ' + round(measuredLength) + ' мм');
}

export async function checkCompoundPhotoDraft(draft: DimensionReviewDraft, source: Buffer) {
  const plan = confirmedCompoundPlan(draft);
  const built = compileCompoundAssembly(plan.input);
  await checkCompoundPhotoEnvelope(plan, built.scene, built.glb, source);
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

/** Read the files written by the ordinary exporter before publishing a compound result. */
export function verifyCompoundFiles(plan: CompoundPhotoPlan, files: CompoundArtifacts, source: Buffer) {
  const hash = createHash('sha256').update(source).digest('hex');
  if (hash !== plan.sourceHash) throw modelError('MODEL_INVALID', 'Исходное фото составного изделия изменилось.');
  const proof = verifyCompoundAssemblyGeometry(plan.input, files.scene, files.glb);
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
    if (!plan.dimensionChanges?.some(id => id === rowId(panel, 'length')) && plan.evidence.anchor?.nodeId === panel.id) {
      const { from, to } = plan.evidence.anchor;
      const a = project(plan.evidence.camera, proof.anchor.start), b = project(plan.evidence.camera, proof.anchor.end);
      const limit = Math.max(2, distance(from, to) * .01);
      const error = a && b ? Math.min(Math.max(distance(a, from), distance(b, to)), Math.max(distance(a, to), distance(b, from))) : Infinity;
      if (error > limit)
        throw modelError('MODEL_INVALID', 'Положение измеренного ребра «' + panel.name + '» расходится с исходным фото.');
    }
  }
  return { method: 'engineering-observations' as const, image: plan.evidence.image, features: plan.input.nodes.length };
}
