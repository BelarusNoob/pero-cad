import { framePoint } from './frames.js';
import { importedMotionId, importedMotionTarget, maxImportedMotions } from './imported-motion.js';
import type { Frame, Group, Motion, MotionTrack, Scene, ScenePanel, Solid, Vec3 } from './spec.js';

type SourceObject = { id: string; parentId?: string; properties: ReadonlyMap<string, string> };
type Scope = { moduleAlias: string; byAlias: Map<string, SourceObject | null> };
type PlanarPanel = ScenePanel & { frame: NonNullable<ScenePanel['frame']> };
const depthAxis: Vec3 = [0, 0, 1];
const assemblyTolerance = 5;

function projection(vector: Vec3, axis: Vec3) {
  return vector[0] * axis[0] + vector[1] * axis[1] + vector[2] * axis[2];
}

function direction(frame: Frame, vector: Vec3): Vec3 {
  return framePoint({ ...frame, origin: [0, 0, 0] }, vector);
}

function planar(part: ScenePanel | undefined): part is PlanarPanel {
  return !!part?.frame && !part.bend;
}

function extent({ frame }: PlanarPanel, axis: Vec3): [number, number] {
  const steps = ([[frame.width, 0, 0], [0, frame.height, 0], [0, 0, frame.thickness]] as Vec3[])
    .map(step => projection(direction(frame, step), axis));
  const start = projection(frame.origin, axis);
  return [start + steps.reduce((sum, step) => sum + Math.min(0, step), 0),
    start + steps.reduce((sum, step) => sum + Math.max(0, step), 0)];
}

function runnerParts(scope: Scope, alias: string, group: Group, solids: ReadonlyMap<string, Solid>,
  axis: Vec3, innerFace: number, travel: number) {
  const runnerAlias = alias + '-runners';
  if (!scope.byAlias.has(runnerAlias)) return { moving: [], intermediate: [] };
  const runner = scope.byAlias.get(runnerAlias);
  if (!runner || runner.parentId !== group.parentId || runner.properties.get('BAZIS_AUTO_REPRESENTATION') !== 'parametric_proxy') return;
  const classified: Record<'fixed' | 'intermediate' | 'moving', string[]> = { fixed: [], intermediate: [], moving: [] };
  for (const kind of ['fixed', 'intermediate', 'moving'] as const) for (const side of [0, 1]) {
    const source = scope.byAlias.get(`${runnerAlias}/${kind}-${side}`);
    const solid = source && solids.get(source.id);
    if (!solid || solid.groupId !== runner.id || solid.geometry.kind !== 'extrusion') return;
    const alignment = projection(direction(solid.frame, depthAxis), axis);
    const length = solid.geometry.height;
    const start = projection(solid.frame.origin, axis) + Math.min(0, alignment * length);
    if (Math.abs(alignment) < .99999 || Math.abs(start - innerFace) > assemblyTolerance ||
        Math.abs(length - travel) > assemblyTolerance) return;
    classified[kind].push(solid.id);
  }
  return classified;
}

function inferDrawer(scene: Scene, group: Group, alias: string, scope: Scope, panels: ReadonlyMap<string, ScenePanel>,
  solids: ReadonlyMap<string, Solid>): Motion | undefined {
  function panel(alias: string) {
    const source = scope.byAlias.get(alias);
    return source ? panels.get(source.id) : undefined;
  }
  const drawer = importedMotionTarget(scene, group.id);
  const front = panel(alias + '-front'), left = panel(alias + '-left'), right = panel(alias + '-right');
  const back = panel(scope.moduleAlias + '/back');
  const bodyLeft = panel(scope.moduleAlias + '/side-l'), bodyRight = panel(scope.moduleAlias + '/side-r');
  if (!drawer || !planar(front) || !planar(left) || !planar(right) || !planar(back) || !planar(bodyLeft) || !planar(bodyRight)) return;
  const members = new Set(drawer.partIds);
  const verified = new Set<string>();
  const runnerPrefix = alias + '-runners/';
  for (const [partAlias, source] of scope.byAlias) {
    if (!source || !partAlias.startsWith(alias + '-') || partAlias.startsWith(runnerPrefix)) continue;
    if (panels.has(source.id) || solids.has(source.id)) verified.add(source.id);
  }
  if (verified.size !== members.size || drawer.partIds.some(id => !verified.has(id))) return;

  const normal = direction(front.frame, depthAxis);
  const behind = projection(back.frame.origin, normal) - projection(front.frame.origin, normal);
  if (Math.abs(behind) <= assemblyTolerance || Math.abs(projection(direction(back.frame, depthAxis), normal)) < .99999) return;
  const axis = normal.map(value => value * Math.sign(behind)) as Vec3;
  const [, innerFace] = extent(front, axis);
  const [leftNear, leftFar] = extent(left, axis), [rightNear, rightFar] = extent(right, axis);
  const travel = Math.min(leftFar - leftNear, rightFar - rightNear);
  if (travel < 1 || travel > 12_000 || Math.abs(leftFar - rightFar) > assemblyTolerance ||
      Math.max(leftFar, rightFar) > extent(back, axis)[1] + assemblyTolerance ||
      [left, right, bodyLeft, bodyRight].some(part =>
        Math.abs(extent(part, axis)[0] - innerFace) > assemblyTolerance || Math.abs(projection(direction(part.frame, depthAxis), axis)) > 1e-5)) return;

  const runners = runnerParts(scope, alias, group, solids, axis, innerFace, travel);
  if (!runners || [...runners.moving, ...runners.intermediate].some(id => members.has(id))) return;
  const slide = (partIds: string[], ratio: number): MotionTrack => ({
    type: 'slide', partIds, offset: axis.map(value => Math.round(-value * travel * ratio * 1e8) / 1e8 || 0) as Vec3,
  });
  const tracks = [slide([...drawer.partIds, ...runners.moving], 1)];
  if (runners.intermediate.length) tracks.push(slide(runners.intermediate, .5));
  return { id: importedMotionId(group.id), label: group.name, kind: 'drawer', base: 0, tracks };
}

/** Восстанавливает показ хода только для распознанных сборок, сохранённых в закрытой позе. */
export function inferB3dDrawerMotions(scene: Scene, objects: readonly SourceObject[]): Motion[] {
  const groups = new Map((scene.groups ?? []).map(group => [group.id, group]));
  const scopes = new Map<string, Scope>();
  const candidates: { object: SourceObject; group: Group; alias: string; scope: Scope }[] = [];
  for (const object of objects) {
    const group = groups.get(object.id);
    const moduleAlias = group && object.properties.get('PERO_MODULE_ID');
    const scope = moduleAlias ? { moduleAlias, byAlias: new Map<string, SourceObject | null>() }
      : object.parentId && scopes.get(object.parentId);
    if (!scope) continue;
    scopes.set(object.id, scope);
    const alias = group?.properties?.PERO_ORIGIN_GROUP_ID ?? object.properties.get('PERO_ORIGIN_PART_ID') ??
      object.properties.get('PERO_GROUP_ID') ?? object.properties.get('PERO_PANEL_ID') ?? object.properties.get('PERO_SOLID_ID');
    if (!alias?.startsWith(scope.moduleAlias + '/')) continue;
    scope.byAlias.set(alias, scope.byAlias.has(alias) ? null : object);
    if (group && object.properties.get('BAZIS_AUTO_ROLE') === 'drawer' && /^drawer-\d+$/u.test(alias.slice(scope.moduleAlias.length + 1)))
      candidates.push({ object, group, alias, scope });
  }

  const panels = new Map(scene.panels.map(part => [part.id, part])), solids = new Map((scene.solids ?? []).map(part => [part.id, part]));
  const motions: Motion[] = [];
  const assigned = new Set<string>();
  for (const { object, group, alias, scope } of candidates) {
    if (motions.length === maxImportedMotions) break;
    if (scope.byAlias.get(alias) !== object) continue;
    const motion = inferDrawer(scene, group, alias, scope, panels, solids);
    if (!motion) continue;
    const ids = motion.tracks.flatMap(track => track.partIds);
    if (ids.some(id => assigned.has(id))) continue;
    ids.forEach(id => assigned.add(id));
    motions.push(motion);
  }
  return motions;
}
