import { Box3, Vector3 } from 'three';
import { unresolvedFastenersNote } from './b3d-fastener-coverage.js';
import { axes, rectangle, segmentLength } from './contours.js';
import { glbParts, glbTriangles, partMotion, readGlbArtifact } from './glb-artifact.js';
import { validateMilling, validatePath } from './milling.js';
import { diagnoseMotions } from './motion.js';
import { createProductionPairEvaluator } from './production-overlap.js';
import type { ProductionChecks, ProductionCheckStatus, ProductionFinding } from './production-checks-types.js';
import type { Motion, Scene, ScenePanel } from './spec.js';

const contactToleranceMm = 1;
const maxGeometryBytes = 32 * 1024 * 1024;
const maxGeometryTriangles = 80_000;
const maxParts = 1_000;
const maxFasteners = 64;
const maxHingePairs = 128;
const maxExactPoses = 16;
const maxEdgeSegments = 2_000;
const maxEdgeFindings = 128;
const savedFractions = [0, .25, .5, .75, 1];

type MeshBounds = { boxes: Map<string, Box3>; anonymous: boolean };
type FindingList = ProductionFinding[];

function readBounds(glb: Buffer, lineIds: ReadonlySet<string>): MeshBounds | undefined {
  if (glb.length < 20 || glb.length > maxGeometryBytes || glb.readUInt32LE(12) > 8 * 1024 * 1024) return;
  const boxes = new Map<string, Box3>();
  const point = new Vector3();
  let triangles = 0, anonymous = false;
  try {
    const asset = readGlbArtifact(glb);
    for (const part of glbParts(asset)) {
      const { id } = part;
      if (id && lineIds.has(id)) continue;
      for (const triangle of glbTriangles(asset, part)) {
        if (++triangles > maxGeometryTriangles) return;
        if (!id) { anonymous = true; continue; }
        let box = boxes.get(id);
        if (!box) {
          if (boxes.size >= maxParts) return;
          boxes.set(id, box = new Box3());
        }
        for (const vertex of triangle) {
          if (!vertex.every(Number.isFinite)) return;
          box.expandByPoint(point.fromArray(vertex));
        }
      }
    }
  } catch { return; }
  return boxes.size ? { boxes, anonymous } : undefined;
}

const otherFittings = new Set(['hardware', 'hardware_proxy', 'handle', 'hinge', 'runner']);

function checkFasteners(scene: Scene, mesh: MeshBounds | undefined, findings: FindingList): ProductionCheckStatus {
  const kind = 'fastener';
  const { unresolvedB3dFasteners } = scene;
  const fastenerNote = unresolvedB3dFasteners ? unresolvedFastenersNote(unresolvedB3dFasteners) : '';
  const metadata = unresolvedB3dFasteners ? { unresolvedB3dFasteners } : {};
  const solids = scene.solids ?? [];
  const fasteners = solids.filter(part => part.role === 'fastener');
  const fittings = solids.filter(part => part.role && otherFittings.has(part.role));
  for (const fitting of fittings.slice(0, maxFasteners)) findings.push({ kind, severity: 'info', partIds: [fitting.id],
    message: fitting.role === 'hardware_proxy' ? 'Показана условная модель фурнитуры. Опорная связь не подтверждена.'
      : 'Опорная связь фурнитуры не подтверждена данными модели.',
  });
  const unavailable = (note: string): ProductionCheckStatus => ({
    kind, coverage: 'unavailable', examined: 0, note: fastenerNote ? `${note} ${fastenerNote}` : note, ...metadata,
  });
  if (!fasteners.length) return unresolvedB3dFasteners
    ? { kind, coverage: 'partial', examined: 0, note: fastenerNote, unresolvedB3dFasteners }
    : unavailable('Не подтверждены детали с явной ролью крепежа.');
  const surfaces = scene.previewParts?.filter(part => part.primitive !== 'lines') ?? [];
  const surroundings = [...scene.panels, ...solids.filter(part => part.role !== 'fastener' && !otherFittings.has(part.role ?? '')),
    ...surfaces];
  if (!surroundings.length) return unavailable('В модели не представлены возможные опорные детали крепежа.');
  const represented = [...scene.panels, ...solids, ...surfaces];
  if (!mesh || mesh.anonymous || mesh.boxes.size !== represented.length || represented.some(part => !mesh.boxes.has(part.id)))
    return unavailable('Не подтверждён полный набор сеток для проверки отделения крепежа.');

  const exact = fasteners.slice(0, maxFasteners);
  const incomplete = Boolean(scene.importWarnings?.length || unresolvedB3dFasteners || scene.unresolvedB3dSectionFill || scene.unresolvedB3dSweepBodies);
  const others = [...mesh.boxes];
  const size = new Vector3();
  let examined = 0;
  let partial = Boolean(unresolvedB3dFasteners) || fittings.length > 0 || exact.length < fasteners.length;
  for (const part of exact) {
    const saved = mesh.boxes.get(part.id)!;
    saved.getSize(size);
    if (size.x <= 0 || size.y <= 0 || size.z <= 0) {
      partial = true;
      findings.push({ kind, partIds: [part.id], severity: 'info', message: 'Не подтверждена объёмная сетка крепежа.' });
      continue;
    }
    const box = saved.clone().expandByScalar(contactToleranceMm);
    examined++;
    const mayTouch = incomplete || others.some(([otherId, other]) => part.id !== otherId && box.intersectsBox(other));
    partial ||= mayTouch;
    findings.push({ kind, partIds: [part.id], severity: mayTouch ? 'info' : 'warning',
      message: mayTouch ? 'Контакт и опорная связь крепежа не подтверждены.'
        : 'Крепёж отделён от всех остальных деталей сетки в сохранённой позе.',
    });
  }
  return { kind, coverage: partial ? 'partial' : 'checked', examined, ...metadata,
    note: 'Проверено геометрическое отделение с допуском 1 мм в сохранённой позе. Конкретная опора крепежа не определялась.' +
      (scene.importWarnings?.length ? ' Часть исходной геометрии не подтверждена.' : '') +
      (fastenerNote ? ' ' + fastenerNote : '') +
      (exact.length < fasteners.length || fittings.length > maxFasteners ? ' Достигнут предел проверки крепежа.' : ''),
  };
}

const hintKey = (motion: string, part: string, shelf: string) => JSON.stringify([motion, part, shelf]);

function hingeMotionPlan(scene: Scene, hinges: readonly Motion[], shelves: readonly ScenePanel[]) {
  const motions = scene.motions ?? [];
  const byId = new Map(motions.map(motion => [motion.id, motion]));
  const byPart = new Map<string, Motion>();
  let bindings = 0;
  if (motions.length > 100 || byId.size !== motions.length || motions.some(motion => motion.base !== 0 && motion.base !== 1)) return;
  for (const motion of motions) for (const track of motion.tracks) for (const partId of track.partIds) {
    if (++bindings > maxParts || byPart.has(partId)) return;
    byPart.set(partId, motion);
  }
  const movingIds = new Set(hinges.flatMap(motion => motion.tracks.filter(track => track.type === 'hinge').flatMap(track => track.partIds)));
  const targetIds = new Set([...movingIds, ...shelves.map(shelf => shelf.id)]);
  let hints: Map<string, number>;
  try {
    // Для больших сцен оставляем только фиксированные позы. Функция также проверяет зависимости.
    const hintBudget = bindings * targetIds.size <= 64;
    const diagnostics = diagnoseMotions({ ...scene, panels: hintBudget ? scene.panels.filter(part => targetIds.has(part.id)) : [],
      solids: hintBudget ? scene.solids?.filter(part => targetIds.has(part.id)) : [] });
    hints = new Map(diagnostics.map(({ motionId, partId, againstId, at }) => [hintKey(motionId, partId, againstId), at]));
  } catch { return; }

  const transitive = new Map<string, Set<string>>();
  function prerequisites(id: string): ReadonlySet<string> {
    const existing = transitive.get(id);
    if (existing) return existing;
    const parents = new Set<string>();
    for (const dependency of byId.get(id)!.requiresOpen ?? []) {
      parents.add(dependency);
      for (const ancestor of prerequisites(dependency)) parents.add(ancestor);
    }
    transitive.set(id, parents);
    return parents;
  }
  function positionsFor(hinge: Motion) {
    const fractions = new Map<string, number>();
    for (const id of prerequisites(hinge.id)) fractions.set(id, 1);
    for (const id of byId.keys()) if (prerequisites(id).has(hinge.id)) fractions.set(id, 0);
    return fractions;
  }
  return { byPart, hints, positionsFor };
}

function volumeBoundsOverlap(a: Box3, b: Box3) {
  return Math.min(a.max.x, b.max.x) - Math.max(a.min.x, b.min.x) > .00001 &&
    Math.min(a.max.y, b.max.y) - Math.max(a.min.y, b.min.y) > .00001 &&
    Math.min(a.max.z, b.max.z) - Math.max(a.min.z, b.min.z) > .00001;
}

function checkHinges(scene: Scene, glb: Buffer, mesh: MeshBounds | undefined, findings: FindingList): ProductionCheckStatus {
  const kind = 'hinge-shelf';
  const unavailable = (note: string): ProductionCheckStatus => ({ kind, coverage: 'unavailable', examined: 0, note });
  const estimated = new Set(scene.estimatedMotionIds);
  const motions = scene.motions ?? [];
  const estimatedBase = new Map(motions.filter(motion => estimated.has(motion.id)).map(motion => [motion.id, motion.base]));
  const hinges = motions.filter(motion => !estimated.has(motion.id) && motion.tracks.some(track => track.type === 'hinge'));
  const shelves = scene.panels.filter(part => part.role === 'shelf' && part.moduleId !== 'room-context');
  if (!hinges.length || !shelves.length) return unavailable('Не подтверждены одновременно траектория петли и роль полки.');
  if (!mesh) return unavailable('Сохранённые сетки недоступны для проверки поз петли.');
  const plan = hingeMotionPlan(scene, hinges, shelves);
  if (!plan) return unavailable('Зависимости и участники траекторий не подтверждены или превышен предел проверки.');

  const measure = createProductionPairEvaluator(scene, glb);
  const eligible = new Set([...scene.panels, ...(scene.solids ?? [])].filter(part => part.moduleId !== 'room-context').map(part => part.id));
  const unverified = new Set((scene.importWarnings ?? []).map(warning => warning.partId));
  let pairs = 0, examined = 0, attempts = 0;
  let partial = false;
  hingesToCheck:
  for (const motion of hinges) {
    const dependencies = plan.positionsFor(motion);
    if ([...dependencies].some(([id, pose]) => estimatedBase.has(id) && pose !== estimatedBase.get(id))) {
      partial = true;
      continue;
    }
    const poseCache = new Map<number, { fractions: Map<string, number>; transforms: ReturnType<typeof partMotion> }>();
    for (const track of motion.tracks) {
      if (track.type !== 'hinge') continue;
      const axisLength = Math.hypot(...track.axis);
      if (!Number.isFinite(track.angleDegrees) || !track.angleDegrees || !track.pivot.every(Number.isFinite) ||
          !Number.isFinite(axisLength) || axisLength < .999 || axisLength > 1.001) {
        partial = true;
        continue;
      }
      for (const partId of track.partIds) for (const shelf of shelves) {
        if (plan.byPart.get(shelf.id)?.id === motion.id) continue;
        if (++pairs > maxHingePairs) { partial = true; break hingesToCheck; }
        const leafBox = mesh.boxes.get(partId), shelfBox = mesh.boxes.get(shelf.id);
        if (!eligible.has(partId) || !leafBox || !shelfBox || unverified.has(partId) || unverified.has(shelf.id)) {
          partial = true;
          continue;
        }

        const hint = plan.hints.get(hintKey(motion.id, partId, shelf.id));
        const fractions = hint === undefined ? savedFractions : [...new Set([...savedFractions, hint])].sort((a, b) => a - b);
        let checked = true;
        for (const fraction of motion.base ? fractions.slice().reverse() : fractions) {
          let pose = poseCache.get(fraction);
          if (!pose) {
            const fractions = new Map(dependencies).set(motion.id, fraction);
            try { pose = { fractions, transforms: partMotion(scene, fractions) }; }
            catch { partial = true; break hingesToCheck; }
            poseCache.set(fraction, pose);
          }
          const firstTransform = pose.transforms.get(partId), secondTransform = pose.transforms.get(shelf.id);
          const first = firstTransform ? leafBox.clone().applyMatrix4(firstTransform) : leafBox;
          const second = secondTransform ? shelfBox.clone().applyMatrix4(secondTransform) : shelfBox;
          if (!volumeBoundsOverlap(first, second)) continue;
          if (++attempts > maxExactPoses) { partial = true; break hingesToCheck; }
          const proof = measure(partId, shelf.id, pose.fractions);
          if (!proof) { checked = false; partial = true; continue; }
          if (!proof.intersectionMm3) continue;
          const angleDegrees = Math.round(Math.abs(track.angleDegrees) * fraction * 100) / 100;
          findings.push({ kind, severity: 'warning', partIds: [partId, shelf.id], angleDegrees,
            volumeMm3: proof.intersectionMm3, message: 'Деталь с заданной петлёй пересекает полку в проверенной позе.',
          });
          checked = true;
          break;
        }
        if (checked) examined++;
      }
    }
  }
  if (!pairs) return unavailable(partial ? 'Параметры движения петли не подтверждены.' :
    'Нет полки вне движущейся группы, которую можно сравнить с деталью на петле.');
  return { kind, coverage: partial ? 'partial' : 'checked', examined,
    note: 'Сравнивались отдельные положения на заданной траектории. Между проверенными позами пересечения не оценивались.' +
      (partial ? ' Часть геометрии недоступна или превышен предел проверок.' : ''),
  };
}

function edgeModel(panel: ScenePanel) {
  const [u, v, t] = axes[panel.plane];
  const width = panel.frame?.width ?? panel.max[u] - panel.min[u];
  const height = panel.frame?.height ?? panel.max[v] - panel.min[v];
  const thickness = panel.frame?.thickness ?? panel.bend?.thickness ?? panel.max[t] - panel.min[t];
  if (![width, height, thickness].every(value => Number.isFinite(value) && value > 0) || panel.bend && !panel.contours) return;
  return { contours: panel.contours ?? [rectangle(width, height)], thickness };
}

function checkEdges(scene: Scene, findings: FindingList): ProductionCheckStatus {
  const kind = 'edge';
  const materials = new Set(scene.materials.filter(material => material.kind === 'board' || material.kind === 'front').map(material => material.id));
  const uncertain = new Set((scene.importWarnings ?? []).map(warning => warning.partId));
  const panels = scene.panels.filter(panel => panel.moduleId !== 'room-context' && materials.has(panel.materialId));
  let examined = 0, budget = 0, count = 0;
  let partial = false;
  edges:
  for (const panel of panels) {
    const geometry = edgeModel(panel);
    if (!geometry?.contours[0]?.length || uncertain.has(panel.id) || !Array.isArray(panel.edges)) { partial = true; continue; }
    const { contours, thickness } = geometry;
    budget += contours.reduce((sum, loop) => sum + loop.length, 0);
    if (budget > maxEdgeSegments) { partial = true; break; }
    const recorded = new Set<number>();
    const sourceEdges = new Set<string>();
    let open = new Set<number>();
    try {
      for (const loop of contours) validatePath(loop, panel.name, true);
      if (panel.milling?.some(operation => operation.boundary === 'edge-open'))
        open = validateMilling(panel.milling, contours, thickness, panel.holes ?? [], panel.name);
      for (const edge of panel.edges) {
        const loop = edge.contourIndex ?? 0;
        const target = contours[loop]?.[edge.segmentIndex];
        const key = `${loop}/${edge.segmentIndex}`;
        if (!target || !Number.isFinite(segmentLength(target)) || sourceEdges.has(key))
          throw Error('Запись кромки не привязана к отдельному участку контура.');
        sourceEdges.add(key);
        if (!loop) recorded.add(edge.segmentIndex);
      }
    } catch { partial = true; continue; }
    for (const [segmentIndex, segment] of contours[0].entries()) {
      if (open.has(segmentIndex)) continue;
      if (!Number.isFinite(segmentLength(segment))) { partial = true; continue; }
      if (!recorded.has(segmentIndex)) {
        if (++count > maxEdgeFindings) { partial = true; break edges; }
        findings.push({ kind, severity: 'info', partIds: [panel.id], contourIndex: 0, segmentIndex, message: 'Не указана кромка' });
      }
      examined++;
    }
  }
  return { kind, coverage: !panels.length ? 'unavailable' : partial ? 'partial' : 'checked', examined,
    note: !panels.length ? 'Нет панелей с подтверждёнными внешними контурами и материалами корпуса или фасада.'
      : 'Проверено наличие записей на внешнем контуре за пределами подтверждённых торцевых выборок.' +
        (partial ? ' Для части кромок исходных данных недостаточно или превышен предел проверки.' : ''),
  };
}

export function checkProductionJoints(scene: Scene, glb: Buffer): ProductionChecks {
  const findings: FindingList = [];
  const needsMesh = scene.solids?.some(part => part.role === 'fastener') ||
    (scene.panels.some(part => part.role === 'shelf') && scene.motions?.some(motion => motion.tracks.some(track => track.type === 'hinge')));
  const mesh = needsMesh ? readBounds(glb, new Set(scene.previewParts?.filter(part => part.primitive === 'lines').map(part => part.id))) : undefined;
  const checks = [checkFasteners(scene, mesh, findings), checkHinges(scene, glb, mesh, findings), checkEdges(scene, findings)];
  return { findings, checks };
}
