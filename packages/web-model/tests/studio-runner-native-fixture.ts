import { createHash } from 'node:crypto';
import { encodeTree, type Tags } from '../src/approval-b3d-assembly-codec.js';
import type { Group, Leaf, Reference, RunnerAssemblyInput } from '../src/approval-b3d-runner-types.js';
import { nativeValue, type NativeNode } from '../src/native-artifact.js';
import type { Frame, Vec3 } from '../src/spec.js';

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const rotation: Frame['rotation'] = [0, 0, 0, 1];
const sqrt = Math.SQRT1_2;

// Искусственный профиль из одного треугольника, одной полилинии и одной окружности.
export function sampleFixture(change?: (nodes: Leaf[], tri: Buffer, edges: Buffer) => void) {
  const tags: Tags = new WeakMap(), nodes: Leaf[] = [], groups: Group[] = [], entries: NativeNode[] = [];
  function node(name: string, type: number, value: NativeNode['value'], children: NativeNode[] = []) {
    const n = { name, value, children };
    tags.set(n, type);
    return n;
  }
  const group = (name: string, children: NativeNode[]) => node(name, 0, undefined, children);
  const number = (name: string, x: number) => node(name, 5, x);
  const doubles = (values: Record<string, number>) => Object.entries(values).map(([k, x]) => number(k, x));
  const trans = ([X, Y, Z]: Vec3, [Rx, Ry, Rz, Rw]: Frame['rotation']) =>
    group('Trans', doubles({ X, Y, Z, Rx, Ry, Rz, Rw }));
  const common = (id: number, type: number, name: string) =>
    [node('Type', 4, type), node('Name', 6, name), node('ID', 4, id)];
  const tri = Buffer.alloc(253), edges = Buffer.alloc(84), circle = Buffer.alloc(29);
  tri.writeUInt32LE(1);
  tri.writeUInt32LE(1, 137);
  [0, 0, 0, 3, 0, 0, 0, 3, 1, ...Array(4).fill([0, 0, 1]).flat()].forEach((v, i) => tri.writeFloatLE(v, 141 + i * 4));
  edges.writeUInt32LE(1);
  edges.writeUInt32LE(4, 4);
  edges.writeUInt32LE(3, 8);
  edges.writeDoubleLE(3, 36);
  edges.writeDoubleLE(3, 68);
  edges.writeDoubleLE(1, 76);
  circle.writeUInt32LE(1);
  circle[4] = 0x11;
  circle.writeDoubleLE(2, 21);
  for (const [j, side] of (['left', 'right'] as const).entries()) {
    const x = j * 340;
    for (const [i, role] of ['fixedRail', 'damper', 'middleRail', 'drawerRail', 'damperHook',
      'insert', 'adjuster', 'rearHook', 'clip', 'aux1', 'aux2'].entries()) {
      const origin: Vec3 = role === 'rearHook' ? [x + (j ? -37 : 37) - 1.5, 23.5, -276.5] :
        [x + (j ? -9 : 6), i, -200 + 15 * i];
      const id = 520 + nodes.length;
      if (i > 8) nodes.push({ id, role, side, stage: 'fixed', type: 8100, origin, rotation, circles: 1, contourSha256: sha(circle) });
      else nodes.push({ id, role, side, stage: i < 2 ? 'fixed' : i === 2 ? 'middle' : 'drawer', type: 10000,
        origin, rotation, triangles: 1, triSha256: '', geometrySha256: '', edgesSha256: '',
        bounds: { min: origin, max: [origin[0] + 3, origin[1] + 3, origin[2] + 1] } });
    }
    for (const [i, role] of ['supportNear', 'supportFar', 'rearAxis'].entries()) {
      const rear = i === 2;
      const origin: Vec3 = rear ? [x + (j ? -37 : 37), 25, -280] : [x, 20, -45 - i * 120];
      const fastId = 800 + j * 2 + Number(rear);
      nodes.push({ id: 520 + nodes.length, role, side, stage: rear ? 'drawer' : 'fixed', type: 3001, origin,
        rotation: rear ? [1, 0, 0, 0] : [0, j ? -sqrt : sqrt, 0, sqrt], entry: origin,
        end: rear ? [origin[0], 25, -275] : [x + (j ? 5 : -5), 20, origin[2]],
        diameter: 4, depth: 5, drillMode: 2, fastId, target: rear ? 'rear' : j ? 'rightSupport' : 'leftSupport' });
      if (i === 1) continue;
      entries.push(group('F' + fastId, [
        node('Name', 6, 'Mount'), node('FastID', 4, fastId), node('DatumMode', 3, 1), node('ParamType', 3, 6),
        number('ParamOffset', 16), node('Color', 3, 0), ...doubles({ MinX: -2, MinY: -2, MinZ: -5, MaxX: 2, MaxY: 2, MaxZ: 0 }),
        group('Holes', [group('Hole', [
          ...doubles({ X: 0, Y: 0, Z: 0, DirX: 0, DirY: 0, DirZ: -1, Radius: 2, Depth: 5 }), node('DrillMode', 3, 2),
        ])]), node('RotHoleIndex', 4, -1), node('RotEdgeIndex', 4, -1),
      ]));
    }
  }
  change?.(nodes, tri, edges);
  function leaf(l: Leaf) {
    const props = common(l.id, l.type, l.side + ' ' + l.role);
    if (l.type !== 10000) props.push(node('Color', 3, 0));
    props.push(trans(l.origin, l.rotation), group('Params', []));
    if (l.type === 10000) {
      l.triSha256 = sha(tri);
      l.geometrySha256 = sha(tri.subarray(8));
      l.edgesSha256 = sha(edges);
      props.push(node('Mat', 6, 'Metal'), node('TriData', 7, tri), node('Edges', 7, edges));
    } else if (l.type === 8100) props.push(node('Contour', 7, circle));
    else props.push(node('FastID', 4, l.fastId), node('SalonType', 3, 0));
    return group('Obj', props);
  }
  function stage(id: number, role: Group['role'], parent: number | null, children: NativeNode[], step?: number) {
    const type = role === 'fixed' ? 4001 : 1005;
    children.push(...nodes.filter(n => n.stage === role).map(leaf));
    groups.push({ id, role, parent, type, children: children.map(c => Number(nativeValue(c, 'ID'))) });
    const props = [...common(id, type, role), trans([0, 0, 0], rotation), group('Params', [])];
    if (step) props.push(group('Anim', [node('AnimType', 3, 2),
      group('AxisStart', doubles({ x: 0, y: 0, z: 0 })), group('AxisEnd', doubles({ x: 0, y: 0, z: step }))]));
    if (type === 1005) props.push(number('JointLength', 0));
    return group('Obj', [...props, group('Objs', children)]);
  }
  const root = stage(500, 'root', null, [stage(501, 'fixed', 500, []),
    stage(502, 'middle', 500, [stage(503, 'drawer', 502, [], 115)], 125)]);
  const sample = encodeTree({ tags, header: group('Header', [node('Version', 3, 15)]),
    document: group('Document', [node('VersionMajor', 3, 23), node('VersionMinor', 3, 15),
      group('FurnList', entries), group('Model', [root])]) });
  const ref: Reference = { nominalMm: 300, boxDepthMm: 280, middleMm: 125, innerMm: 115, travelMm: 240,
    bytes: sample.length, sha256: sha(sample), nodes, triangles: 18, minWidthExclusiveMm: 18,
    physicalDepthMm: 310, objects: 32, entries: 4 };
  const ids = (...roles: string[]) => nodes.filter(n => roles.includes(n.role)).map(n => n.id);
  const manifest: RunnerAssemblyInput['manifest'] = { profile: '23.15', references: [ref], groups,
    frame: { referenceWidthMm: 340, baseOffsetYMm: 15 },
    application: { gapMm: 10, wallMm: 14, riseMm: 10, bottomMm: 12, facadeOffsetZMm: 4,
      facadeThicknessMm: 18, supportThicknessMm: [16, 18], clipAdjustmentZMm: 4, adjustOnlyIds: ids('clip', 'rearAxis') },
    mapping: { leftSupport: ids('supportNear', 'supportFar').slice(0, 2), rightSupport: ids('supportNear', 'supportFar').slice(2),
      rear: ids('rearAxis'), clips: ids('clip'), rearHooks: ids('rearHook'), contoursNotHoles: ids('aux1', 'aux2') } };
  return { manifest, ref, sample };
}
