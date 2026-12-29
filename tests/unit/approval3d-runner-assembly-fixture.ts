import { createHash } from 'node:crypto';
import { encodeTree } from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import type { NativeNode } from '../../packages/web-model/src/native-artifact.js';

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const roles = {
  fixed: ['fixedRail', 'damper', 'aux1', 'aux2', 'supportNear', 'supportFar'],
  middle: ['middleRail'],
  drawer: ['drawerRail', 'damperHook', 'insert', 'adjuster', 'rearHook', 'clip', 'rearAxis'],
};
const leaves = Object.entries(roles).flatMap(([stage, fields]) =>
  ['left', 'right'].flatMap(side => fields.map(role => ({ side, stage, role })))).map((row, i) => ({
    ...row, id: i + 21, origin: [0, 0, 0], rotation: [0, 0, 0, 1],
  }));
const ids = (...roles: string[]) => leaves.filter(n => roles.includes(n.role)).map(n => n.id);
const groups = ['root', 'fixed', 'middle', 'drawer'].map((role, i) => ({
  id: i + 1, type: i === 1 ? 4001 : 1005, role, parent: [null, 1, 1, 3][i],
  children: [...leaves.filter(n => n.stage === role).map(n => n.id), ...[[2, 3], [], [4], []][i]],
}));

// Учебное дерево с условными двоичными полями, без материалов или геометрии поставщика.
function sample(nominalMm: number, extra?: string) {
  const boxDepthMm = nominalMm - 20;
  const middleMm = nominalMm / 2, innerMm = middleMm - 50;
  const tags = new WeakMap<NativeNode, number>();
  function node(name: string, value?: NativeNode['value'], children: NativeNode[] = []) {
    const field = { name, value, children };
    tags.set(field, value === undefined ? 0 : Buffer.isBuffer(value) ? 7 : 4);
    return field;
  }
  const group = (name: string, children: NativeNode[]) => node(name, undefined, children);
  const objects = new Map<number, NativeNode>();
  const entries = new Map<number, NativeNode>();
  const bboxMm = { min: [0, -14, -nominalMm - 2], max: [540, 40, 0] };
  const nodes = leaves.map(row => {
    const { id, role, side } = row;
    const left = side === 'left';
    const data = Buffer.from('data' + nominalMm + '-' + id);
    function save(type: number, ...fields: NativeNode[]) {
      objects.set(id, group('Obj', [node('ID', id), node('Type', type), group('Params', []), ...fields]));
    }
    if (role.startsWith('aux')) {
      save(8100, node('Contour', data));
      return { ...row, type: 8100, circles: 4, contourSha256: hash(data) };
    }
    if (role.startsWith('support') || role === 'rearAxis') {
      const rear = role === 'rearAxis';
      const fastId = (rear ? 81 : 71) + Number(left);
      entries.set(fastId, group('F' + fastId, [node('FastID', fastId)]));
      save(3001, node('FastID', fastId));
      const x = rear ? (left ? 31 : 509) : left ? 0 : 540;
      const z = rear ? -boxDepthMm : role === 'supportNear' ? -32 : -225;
      return { ...row, type: 3001, fastId, entry: [x, 20, z], end: [rear ? x : x + (left ? -3 : 3), 20, rear ? z + 3 : z],
        diameter: 3, depth: 3, drillMode: 2, target: rear ? 'rear' : side + 'Support' };
    }
    save(10000, node('TriData', data), node('Edges', data));
    return { ...row, type: 10000, triangles: 2, triSha256: hash(data), geometrySha256: hash(data), edgesSha256: hash(data),
      bounds: { min: [left ? 0 : 435, -14, -nominalMm - 2], max: [left ? 105 : 540, 40, 0] } };
  });
  for (const { id, type, children, role } of groups.slice().reverse()) {
    const fields = [node('ID', id), node('Type', type), group('Params', []), group('Objs', children.map(i => objects.get(i)!))];
    if (role === 'middle' || role === 'drawer') fields.push(group('Anim', [node('AnimType', 2),
      group('AxisEnd', [node('z', role === 'middle' ? middleMm : innerMm)])]));
    objects.set(id, group('Obj', fields));
  }
  if (extra) objects.get(1)!.children.push(node(extra, Buffer.from('unused')));
  const header = group('Header', [node('Version', 15)]);
  const document = group('Document', [node('VersionMajor', 23), node('VersionMinor', 15),
    group('FurnList', [...entries.values()]), group('Model', [objects.get(1)!])]);
  const data = encodeTree({ header, document, tags });
  return { data, record: { nominalMm, file: 'runner-' + nominalMm + '.b3d', bytes: data.length, sha256: hash(data),
    boxDepthMm, travelMm: middleMm + innerMm, middleMm, innerMm, objects: 32, entries: 4, nodes, triangles: 36, bboxMm,
    oneSideReachMm: 105, otherSideReachMm: 105, minWidthExclusiveMm: 210, physicalDepthMm: nominalMm + 14 } };
}

const samples = [380, 460].map(n => sample(n));
const manifest = {
  version: 1, kind: 'paired-concealed-runner-check', profile: '23.15', units: 'mm',
  releaseAllowed: false, physicalDrillingVerified: false, nativePlaybackVerified: false,
  frame: { x: 'leftSupportInner', y: 'wallBottom', z: 'supportFront', origin: [0, 0, 0], rotation: [0, 0, 0, 1],
    positiveZ: 'out', referenceWidthMm: 540, widthAdjustment: 'rightLeavesOnly', baseOffsetYMm: 19,
    rightTranslationMm: 'openingMinus540' },
  application: { bottom: 'insetRear', gapMm: 9, wallMm: 14, bottomMm: 13, riseMm: 10, supportThicknessMm: [16, 18],
    facadeThicknessMm: 18, travelAxis: [0, 0, 1], facadeOffsetZMm: 2, clipAdjustmentHypothesis: true, clipAdjustmentZMm: 2,
    adjustOnlyIds: ids('clip', 'rearAxis'), unmodifiedSourceOffsetMm: 0, preservePanels: true, preserveHandle: true,
    preserveExistingFasteners: true, allDrawersOrNone: true },
  bounds: { meshMinY: -14, meshMaxY: 40, meshHeightMm: 54, meshMaxAboveFrameBaseMm: 59,
    minimumWallForVerticalEnvelopeMm: 40, minimumIntegerWallMm: 40, minimumIntegerWorkingOpeningMm: 60,
    minimumIntegerFacadeMm: 89, reservedAboveWallMm: 1, testNumericEpsilonMm: 1e-5 },
  groups, mapping: { leftSupport: ids('supportNear', 'supportFar').slice(0, 2),
    rightSupport: ids('supportNear', 'supportFar').slice(2), rear: ids('rearAxis'), clips: ids('clip'),
    rearHooks: ids('rearHook'), contoursNotHoles: ids('aux1', 'aux2'), meshCount: 18, mountAxes: 6,
    controlPoses: ['closed', 'open'], independentSteps: true },
  limitations: ['geometry-check-only', 'fixed-staged-pose-preferred', 'no-native-single-command-sync',
    'unverified-clip-depth-adjustment', 'rear-hook-stock-intersection', 'damper-hook-intersection',
    'no-clip-screw-pattern', 'support-mesh-float32-residue', 'cabinet-16-and-18-keep-source-param-offset',
    'no-manufacturer-tolerances'],
  references: samples.map(s => s.record),
};
const items = samples.map(({ record: { nominalMm } }) => ({ nominalMm, maker: 'Пример', article: 'Demo/' + nominalMm }));
export { hash, sample, samples, manifest, items };
