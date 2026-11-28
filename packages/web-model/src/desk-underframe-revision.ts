import { buildCompoundDeskUnderframe, type DeskUnderframeSource } from './compound-desk-underframe.js';
import { compileCompoundAssembly, compoundAssemblySchema, type CompoundAssembly } from './compound-geometry.js';
import type { CompoundPhotoPlan } from './compound-design.js';
import type { Vec2, Vec3 } from './spec.js';
import type { CameraMatrix } from './verify-photo-projection.js';

function backProject(camera: CameraMatrix, point: Vec2, fixed: 0 | 1 | 2, distance: number): Vec3 | undefined {
  const [u, v] = point;
  const first = camera[0].map((value, i) => value - u * camera[2][i]);
  const second = camera[1].map((value, i) => value - v * camera[2][i]);
  const [a, b] = [0, 1, 2].filter(axis => axis !== fixed);
  const delta = first[a] * second[b] - first[b] * second[a];
  if (Math.abs(delta) < 1e-10) return;
  const p = -first[3] - first[fixed] * distance, q = -second[3] - second[fixed] * distance;
  const world: Vec3 = [0, 0, 0];
  world[fixed] = distance;
  world[a] = (p * second[b] - first[b] * q) / delta;
  world[b] = (first[a] * q - p * second[a]) / delta;
  return world.every(Number.isFinite) ? world : undefined;
}

function sourceFromSavedPlan(plan: CompoundPhotoPlan): DeskUnderframeSource | undefined {
  const topId = plan.input.anchor?.nodeId;
  if (!topId) return;
  const stock = compileCompoundAssembly(plan.input);
  if (!stock.anchor) return;
  const { start, end } = stock.anchor;
  const along = Math.abs(start[0] - end[0]) >= Math.abs(start[2] - end[2]) ? 0 : 2;
  const depth = along === 0 ? 2 : 0;
  const topBounds = stock.nodes[topId]?.bounds;
  if (!topBounds) return;
  const middle = (topBounds.max[depth] + topBounds.min[depth]) / 2;
  const contacts = plan.input.relations.filter(link => link.kind === 'contact');
  const underTop = new Set(contacts.filter(link => link.upperId === topId && link.axis === 'y').map(link => link.lowerId));
  const ribs = plan.evidence.regions.filter(region => region.kind === 'screen' && underTop.has(region.nodeId));
  const supports = plan.evidence.regions.filter(region => region.kind === 'support' && underTop.has(region.nodeId) && region.groundPoints?.length === 2);
  if (ribs.length !== 1 || supports.length !== 1) return;
  const [rib] = ribs, [support] = supports;
  type Case = Extract<CompoundAssembly['nodes'][number], { kind: 'casework' }>;
  const candidates: { node: Case; bearing?: string }[] = [];
  for (const node of plan.input.nodes) {
    if (node.kind !== 'casework') continue;
    const bearing = contacts.find(link => link.lowerId === node.id && link.axis === 'y' && underTop.has(link.upperId))?.upperId;
    if (bearing || underTop.has(node.id)) candidates.push({ node, bearing });
  }
  if (candidates.length !== 1) return;
  const [{ node: cabinet, bearing }] = candidates;
  const caseBounds = stock.nodes[cabinet.id]?.bounds;
  const face = rib.loops.find(loop => loop.length === 4);
  if (!caseBounds || !face) return;
  const first = backProject(plan.evidence.camera, face[2], depth, middle);
  const second = backProject(plan.evidence.camera, face[3], depth, middle);
  const [footA, footB] = support.groundPoints!.map(point => backProject(plan.evidence.camera, point, 1, 0));
  if (!first || !second || !footA || !footB || Math.abs(first[1] - second[1]) > 20) return;
  const removeIds = new Set([rib.nodeId, support.nodeId, ...bearing ? [bearing] : []]);
  for (const link of contacts) {
    const other = link.lowerId === rib.nodeId ? link.upperId : link.upperId === rib.nodeId ? link.lowerId : '';
    if (plan.input.nodes.some(node => node.id === other && node.kind === 'solid' && node.solid.role === 'brace')) removeIds.add(other);
  }
  return {
    worktopId: topId, caseworkId: cabinet.id, ribSourceId: rib.nodeId, supportSourceId: support.nodeId,
    removeIds: [...removeIds], along, topBounds, caseBounds, floorCenters: [footA, footB],
    ribBottomMm: (first[1] + second[1]) / 2, ribSampleSpan: [Math.min(first[along], second[along]), Math.max(first[along], second[along])],
  };
}

export function repairStoredDeskUnderframe(plan: CompoundPhotoPlan, image: number): CompoundPhotoPlan | undefined {
  if (plan.evidence.underframe) return { ...plan, evidence: { ...plan.evidence, image } };
  const source = sourceFromSavedPlan(plan);
  if (!source) return;
  const repaired = buildCompoundDeskUnderframe(plan.input, source);
  if (!repaired) return;
  const input = compoundAssemblySchema.parse(repaired.input);
  return { ...plan, input, evidence: { ...plan.evidence, image, underframe: repaired.proof,
    assumptions: input.assumptions } };
}
