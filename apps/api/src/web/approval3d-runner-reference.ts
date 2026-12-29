import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { nativeChild, nativeValue, readNativeApprovalModel, type NativeNode }
  from '../../../../packages/web-model/src/native-artifact.js';
import { verify, type RunnerManifest, type RunnerReference } from './approval3d-runner-manifest.js';

const stages = {
  fixed: ['fixedRail', 'damper', 'aux1', 'aux2', 'supportNear', 'supportFar'],
  middle: ['middleRail'],
  drawer: ['drawerRail', 'damperHook', 'insert', 'adjuster', 'rearHook', 'clip', 'rearAxis'],
};

function checkPositions({ mapping, application, frame, bounds }: RunnerManifest, ref: RunnerReference) {
  const { nodes, bboxMm: box } = ref;
  const keys = new Set(nodes.map(n => n.side + ':' + n.role));
  verify(keys.size === nodes.length && nodes.every(n => stages[n.stage].includes(n.role)));
  const ids = (...roles: string[]) => nodes.filter(n => roles.includes(n.role)).map(n => n.id);
  const supports = (side: string) => nodes.filter(n => n.side === side && n.type === 3001 && n.stage === 'fixed').map(n => n.id);
  verify(same(mapping.leftSupport, supports('left')) && same(mapping.rightSupport, supports('right')) &&
    same(mapping.rear, ids('rearAxis')) && same(mapping.clips, ids('clip')) && same(mapping.rearHooks, ids('rearHook')) &&
    same(mapping.contoursNotHoles, ids('aux1', 'aux2')) && same(application.adjustOnlyIds, ids('clip', 'rearAxis')));

  const meshes = nodes.filter(n => n.type === 10000);
  const width = frame.referenceWidthMm;
  const near = (a: number, b: number) => Math.abs(a - b) <= bounds.testNumericEpsilonMm;
  verify(meshes.reduce((sum, mesh) => sum + mesh.triangles, 0) === ref.triangles);
  for (const axis of [0, 1, 2]) {
    verify(Math.min(...meshes.map(n => n.bounds.min[axis])) === box.min[axis] &&
      Math.max(...meshes.map(n => n.bounds.max[axis])) === box.max[axis]);
  }
  verify(near(box.min[0], 0) && near(box.max[0], width) && near(box.max[2], 0) &&
    near(box.min[1], bounds.meshMinY) && near(box.max[1], bounds.meshMaxY) &&
    Math.max(...meshes.filter(n => n.side === 'left').map(n => n.bounds.max[0])) === ref.oneSideReachMm &&
    width - Math.min(...meshes.filter(n => n.side === 'right').map(n => n.bounds.min[0])) === ref.otherSideReachMm);
  for (const n of nodes) {
    if (n.type !== 3001) continue;
    const [x, y, z] = n.entry;
    const left = n.side === 'left';
    const rear = n.role === 'rearAxis';
    verify(near(n.end[1], y) && near(n.end[2], rear ? z + n.depth : z) &&
      near(n.end[0], rear ? x : x + (left ? -n.depth : n.depth)));
    if (rear) verify(n.target === 'rear' && near(z, -ref.boxDepthMm) && x > 0 && x < width);
    else verify(n.target === n.side + 'Support' && near(x, left ? 0 : width) && z < 0 && z > box.min[2]);
  }
}

function blob(node: NativeNode, name: string, hash: string) {
  const bytes = nativeValue(node, name);
  verify(Buffer.isBuffer(bytes) && bytes.length && createHash('sha256').update(bytes).digest('hex') === hash);
}

const fields = new Set([
  'Header', 'Version', 'Document', 'VersionMajor', 'VersionMinor', 'Model', 'FurnList', 'Obj', 'Objs',
  'Name', 'Mat', 'ID', 'Type', 'Trans', 'Rx', 'Ry', 'Rz', 'Rw', 'Params', 'JointLength', 'Anim', 'AnimType',
  'AxisStart', 'AxisEnd', 'x', 'y', 'z', 'FastID', 'Holes', 'Hole', 'X', 'Y', 'Z', 'DirX', 'DirY', 'DirZ',
  'Radius', 'Depth', 'DrillMode', 'Color', 'MinX', 'MinY', 'MinZ', 'MaxX', 'MaxY', 'MaxZ', 'DatumMode',
  'ParamType', 'ParamOffset', 'RotHoleIndex', 'RotEdgeIndex', 'SalonType', 'Contour', 'Edges', 'TriData',
]);

function checkFields({ name, value, children }: NativeNode, parent?: string) {
  verify(fields.has(name) || (parent === 'FurnList' && /^F[1-9]\d*$/u.test(name)));
  if (typeof value === 'string') verify((name === 'Name' || name === 'Mat') && /^[a-z0-9 ]{1,64}$/iu.test(value));
  else if (Buffer.isBuffer(value)) verify(parent === 'Obj' && ['TriData', 'Edges', 'Contour', 'Color'].includes(name));
  else verify(value === undefined || (typeof value === 'number' && Number.isFinite(value)));
  if (value !== undefined) verify(!children.length);
  if (name !== 'Objs') verify(new Set(children.map(c => c.name)).size === children.length);
  for (const child of children) checkFields(child, name);
}

// Проверяем привязку паспорта к дереву, профилю, двум шагам хода и двоичным полям.
// Сетки здесь не распаковываются в треугольники и не считаются проверенными для установки.
export function checkRunnerReference(data: Buffer, manifest: RunnerManifest, ref: RunnerReference) {
  checkPositions(manifest, ref);
  const sections: NativeNode[] = [];
  const { model, profile, furnitureList } = readNativeApprovalModel(data, section => sections.push(section), true);
  verify(profile === manifest.profile && model.children.length === 1 && furnitureList?.children.length === ref.entries);
  for (const section of sections) checkFields(section);
  verify(same(sections[0].children.map(n => n.name), ['Version']) &&
    same(sections[1].children.map(n => n.name), ['VersionMajor', 'VersionMinor', 'FurnList', 'Model']));
  const entries = new Set<number>();
  for (const entry of furnitureList.children) {
    const id = nativeValue(entry, 'FastID');
    verify(typeof id === 'number' && entry.name === 'F' + id && !entries.has(id));
    entries.add(id);
  }
  const parents = { root: null, fixed: 'root', middle: 'root', drawer: 'middle' };
  const roles = new Set<string>();
  const seen = new Set<number>();
  const mounts = new Map<number, string>();
  function visit(node: NativeNode, parent?: RunnerManifest['groups'][number]) {
    const id = nativeValue(node, 'ID');
    verify(node.name === 'Obj' && typeof id === 'number' && !seen.has(id) && nativeChild(node, 'Params')?.children.length === 0);
    seen.add(id);
    const group = manifest.groups.find(row => row.id === id);
    const type = nativeValue(node, 'Type');
    const children = nativeChild(node, 'Objs');
    const anim = nativeChild(node, 'Anim');
    if (group) {
      verify(!roles.has(group.role) && group.parent === (parent?.id ?? null) && parents[group.role] === (parent?.role ?? null));
      roles.add(group.role);
      verify(type === group.type && type === (group.role === 'fixed' ? 4001 : 1005) &&
        children && same(group.children, children.children.map(n => nativeValue(n, 'ID'))));
      if (group.role === 'drawer' || group.role === 'middle') {
        const travel = group.role === 'drawer' ? ref.innerMm : ref.middleMm;
        verify(nativeValue(anim, 'AnimType') === 2 && nativeValue(nativeChild(anim, 'AxisEnd'), 'z') === travel);
      } else verify(!anim);
      for (const child of children.children) visit(child, group);
      return;
    }
    const spec = ref.nodes.find(row => row.id === id);
    verify(spec && !children && !anim && parent?.role === spec.stage && type === spec.type);
    if (spec.type === 10000) {
      blob(node, 'TriData', spec.triSha256);
      blob(node, 'Edges', spec.edgesSha256);
    } else if (spec.type === 8100) {
      blob(node, 'Contour', spec.contourSha256);
    } else {
      const key = spec.target + spec.side;
      verify(entries.has(spec.fastId) && nativeValue(node, 'FastID') === spec.fastId &&
        (!mounts.has(spec.fastId) || mounts.get(spec.fastId) === key));
      mounts.set(spec.fastId, key);
    }
  }
  visit(model.children[0]);
  verify(roles.size === manifest.groups.length && seen.size === ref.objects && mounts.size === entries.size);
}
