import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { fileView, requireAssembly as ensure, type Tags } from './approval-b3d-assembly-codec.js';
import { field, fields, transformKeys } from './approval-b3d-assembly-layout.js';
import type { Leaf, RunnerAssemblyInput } from './approval-b3d-runner-types.js';
import { readB3dMeshGeometry } from './b3d-triangle-mesh.js';
import { framePoint, identity } from './frames.js';
import { nativeContour, nativeFrame, nativeValue as value, readNativeApprovalModel, type NativeNode } from './native-artifact.js';
import type { Frame, Vec3 } from './spec.js';

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
export const near = (a: number, b: number) => Math.abs(a - b) <= 1e-8;
export const matches = (a: number[], b: number[]) => a.length === b.length && a.every((v, k) => near(v, b[k]));
export function numberOf(node: NativeNode, key: string) {
  const v = value(node, key);
  ensure(typeof v === 'number' && Number.isFinite(v));
  return v;
}

export function readMount(frame: Frame, entry: NativeNode) {
  const hole = field(entry, 'Holes').children[0];
  const depth = numberOf(hole, 'Depth'), diameter = 2 * numberOf(hole, 'Radius');
  const start = ['X', 'Y', 'Z'].map(k => numberOf(hole, k)) as Vec3;
  const end = ['DirX', 'DirY', 'DirZ'].map((k, i) => start[i] + depth * numberOf(hole, k)) as Vec3;
  return { start: framePoint(frame, start), end: framePoint(frame, end), depth, diameter };
}

function blob(node: NativeNode, key: string, hash: string) {
  const data = value(node, key);
  ensure(Buffer.isBuffer(data) && sha(data) === hash);
  return data;
}

function checkMesh(node: NativeNode, leaf: Extract<Leaf, { type: 10000 }>) {
  const data = blob(node, 'TriData', leaf.triSha256);
  blob(node, 'Edges', leaf.edgesSha256);
  // Встроенные сетки обеих версий считают пути, включая полилинии, целиком.
  const budget = { triangles: leaf.triangles, bytes: 16 * 1024 * 1024, edgeSegments: 100_000 };
  const { boundsMm, primitives } = readB3dMeshGeometry(node, nativeFrame(node), budget);
  ensure(!budget.triangles && matches(boundsMm.min, leaf.bounds.min) && matches(boundsMm.max, leaf.bounds.max));
  // Второй отпечаток в паспорте исключает названия материалов, сохраняя матрицы и флаги.
  const digest = createHash('sha256');
  let at = 4;
  for (let i = 0; i < data.readUInt32LE(); i++) {
    at += 4 + 2 * data.readUInt32LE(at);
    const end = at + 133 + 112 * data.readUInt32LE(at + 129);
    digest.update(data.subarray(at, end));
    at = end;
  }
  ensure(at === data.length && digest.digest('hex') === leaf.geometrySha256 &&
    primitives.every(p => /^[a-z0-9 ]{0,64}$/iu.test(p.name)));
}

const roles = {
  fixed: ['fixedRail', 'damper', 'aux1', 'aux2', 'supportNear', 'supportFar'],
  drawer: ['drawerRail', 'damperHook', 'insert', 'adjuster', 'rearHook', 'clip', 'rearAxis'],
  middle: ['middleRail'],
};
const parentRole = { fixed: 'root', middle: 'root', drawer: 'middle', root: undefined };

// Допустимый тег определяется назначением поля. Пустое значение скаляра
// нельзя интерпретировать как контейнер или заменять нулём из nativeFrame.
function expectedTag(name: string) {
  if (['FurnList', 'Model', 'Obj', 'Objs', 'Trans', 'Params', 'Anim', 'AxisStart', 'AxisEnd', 'Holes', 'Hole'].includes(name)) return 0;
  if (['Version', 'VersionMajor', 'VersionMinor', 'Color', 'AnimType', 'DrillMode',
    'SalonType', 'ParamType', 'DatumMode'].includes(name)) return 3;
  if (['ID', 'Type', 'FastID', 'RotHoleIndex', 'RotEdgeIndex'].includes(name)) return 4;
  if (['Name', 'Mat'].includes(name)) return 6;
  if (['Contour', 'Edges', 'TriData'].includes(name)) return 7;
  return 5;
}

export function readRunnerSample({ sample, manifest, ref }: Pick<RunnerAssemblyInput, 'sample' | 'manifest' | 'ref'>) {
  const data = fileView(sample);
  ensure(data.length === ref.bytes && data.length <= 2 * 1024 * 1024 && sha(data) === ref.sha256 &&
    manifest.references.some(r => same(r, ref)) && ref.nodes.length === 28 && ref.objects === 32 &&
    ref.entries === 4 && ref.middleMm > 0 && ref.innerMm > 0 && ref.travelMm === ref.middleMm + ref.innerMm);
  const tags: Tags = new WeakMap(), sections: NativeNode[] = [];
  const { model, profile, furnitureList } = readNativeApprovalModel(data, s => sections.push(s), true, tags);
  ensure(profile === '23.15' && profile === manifest.profile && furnitureList && furnitureList.children.length === ref.entries);
  function shape(node: NativeNode, names: string[]) {
    fields(node, names);
    ensure(tags.get(node) === 0);
    for (const c of node.children) {
      const tag = expectedTag(c.name);
      ensure(tags.get(c) === tag);
      if (tag === 0) {
        ensure(c.value === undefined);
        continue;
      }
      ensure(!c.children.length);
      if (tag === 6) ensure(typeof c.value === 'string' && /^[a-z0-9 ]{1,64}$/iu.test(c.value));
      else if (tag === 7) ensure(Buffer.isBuffer(c.value));
      else ensure(Number.isFinite(c.value));
    }
  }
  shape(sections[0], ['Version']);
  shape(sections[1], ['VersionMajor', 'VersionMinor', 'FurnList', 'Model']);
  shape(model, ['Obj']);
  const entries = new Map<number, NativeNode>();
  for (const entry of furnitureList.children) {
    const key = numberOf(entry, 'FastID');
    ensure(entry.name === 'F' + key && !entries.has(key));
    entries.set(key, entry);
    shape(entry, ['Name', 'FastID', 'DatumMode', 'ParamType', 'ParamOffset', 'Color',
      'MinX', 'MinY', 'MinZ', 'MaxX', 'MaxY', 'MaxZ', 'Holes', 'RotHoleIndex', 'RotEdgeIndex']);
    ensure(value(entry, 'DatumMode') === 1 && value(entry, 'ParamType') === 6 && value(entry, 'ParamOffset') === 16 &&
      value(entry, 'RotHoleIndex') === -1 && value(entry, 'RotEdgeIndex') === -1);
    const holes = field(entry, 'Holes');
    shape(holes, ['Hole']);
    const hole = holes.children[0];
    shape(hole, ['X', 'Y', 'Z', 'DirX', 'DirY', 'DirZ', 'Radius', 'Depth', 'DrillMode']);
    ensure(same(hole.children.slice(0, 6).map(c => c.value), [0, 0, 0, 0, 0, -1]) && value(hole, 'DrillMode') === 2);
    const r = numberOf(hole, 'Radius'), d = numberOf(hole, 'Depth');
    ensure(r > 0 && d > 0 && matches(entry.children.slice(6, 12).map(c => Number(c.value)), [-r, -r, -d, r, r, 0]));
  }
  const { groups, mapping, application } = manifest;
  const ids = (...roles: string[]) => ref.nodes.filter(n => roles.includes(n.role)).map(n => n.id);
  ensure(groups.length === 4 && new Set(groups.map(g => g.role)).size === 4 &&
    same(ids('clip', 'rearAxis'), application.adjustOnlyIds) && same(ids('rearAxis'), mapping.rear) &&
    same(ids('clip'), mapping.clips) && same(ids('rearHook'), mapping.rearHooks) &&
    same(ids('aux1', 'aux2'), mapping.contoursNotHoles));
  for (const side of ['left', 'right'] as const) {
    const keys = ref.nodes.filter(n => n.type === 3001 && n.stage === 'fixed' && n.side === side).map(n => n.id);
    ensure(same(keys, side === 'left' ? mapping.leftSupport : mapping.rightSupport));
  }
  const seen = new Set<number>(), kinds = new Set<string>(), owners = new Map<number, string>();
  let triangles = 0;
  function visit(node: NativeNode, parent?: typeof groups[number]) {
    const id = numberOf(node, 'ID'), type = numberOf(node, 'Type');
    ensure(node.name === 'Obj' && id > 0 && !seen.has(id));
    seen.add(id);
    shape(field(node, 'Trans'), transformKeys);
    const frame = nativeFrame(node);
    shape(field(node, 'Params'), []);
    const common = ['Type', 'Name', 'ID', ...([8100, 3001].includes(type) ? ['Color'] : []), 'Trans', 'Params'];
    const group = groups.find(g => g.id === id);
    if (group) {
      const { role } = group;
      ensure(group.type === type && group.parent === (parent?.id ?? null) && parentRole[role] === parent?.role &&
        type === (role === 'fixed' ? 4001 : 1005) && matches(frame.origin, [0, 0, 0]) && matches(frame.rotation, identity));
      if (role === 'drawer' || role === 'middle') {
        common.push('Anim');
        const anim = field(node, 'Anim');
        shape(anim, ['AnimType', 'AxisStart', 'AxisEnd']);
        ensure(value(anim, 'AnimType') === 2);
        for (const key of ['AxisStart', 'AxisEnd']) {
          const axis = field(anim, key);
          shape(axis, ['x', 'y', 'z']);
          const step = role === 'middle' ? ref.middleMm : ref.innerMm;
          ensure(matches(axis.children.map(c => Number(c.value)), [0, 0, key === 'AxisEnd' ? step : 0]));
        }
      }
      if (type === 1005) {
        common.push('JointLength');
        ensure(value(node, 'JointLength') === 0);
      }
      shape(node, [...common, 'Objs']);
      const list = field(node, 'Objs');
      ensure(list.value === undefined && same(group.children, list.children.map(c => value(c, 'ID'))));
      list.children.forEach(c => visit(c, group));
      return;
    }
    const leaf = ref.nodes.find(n => n.id === id);
    ensure(leaf && leaf.type === type && parent?.role === leaf.stage && roles[leaf.stage].includes(leaf.role) &&
      matches(frame.origin, leaf.origin) && matches(frame.rotation, leaf.rotation));
    kinds.add(leaf.side + ':' + leaf.role);
    const contour = ['aux1', 'aux2'].includes(leaf.role);
    const mount = ['supportNear', 'supportFar', 'rearAxis'].includes(leaf.role);
    ensure(type === (contour ? 8100 : mount ? 3001 : 10000));
    if (leaf.type === 10000) {
      shape(node, [...common, 'Mat', 'TriData', 'Edges']);
      checkMesh(node, leaf);
      triangles += leaf.triangles;
    } else if (leaf.type === 8100) {
      shape(node, [...common, 'Contour']);
      const data = blob(node, 'Contour', leaf.contourSha256);
      ensure(data.length === 4 + leaf.circles * 25 && nativeContour(node, 'Contour', leaf.circles)
        .every(s => s.type === 'circle' && s.radius > 0));
    } else {
      shape(node, [...common, 'FastID', 'SalonType']);
      const entry = entries.get(leaf.fastId), key = leaf.side + leaf.target;
      ensure(entry && value(node, 'FastID') === leaf.fastId && leaf.drillMode === 2 &&
        (!owners.has(leaf.fastId) || owners.get(leaf.fastId) === key));
      owners.set(leaf.fastId, key);
      const axis = readMount(frame, entry);
      ensure(axis.depth === leaf.depth && axis.diameter === leaf.diameter &&
        matches(axis.start, leaf.entry) && matches(axis.end, leaf.end));
      ensure(leaf.target === (leaf.role === 'rearAxis' ? 'rear' : leaf.side + 'Support'));
    }
  }
  visit(model.children[0]);
  ensure(seen.size === ref.objects && kinds.size === ref.nodes.length && owners.size === ref.entries && triangles === ref.triangles);
  return { tags, root: model.children[0], entries };
}
