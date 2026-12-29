import { z } from 'zod';
import { drawerBoxSchema } from '../../../../scripts/approval3d/drawer-box.mjs';
import type { RunnerTemplate } from './approval3d-runner-types.js';

export function verify(valid: unknown): asserts valid {
  if (!valid) throw new Error('Не удалось проверить образцы направляющих.');
}

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const uid = z.number().int().positive().max(0x7fff_ffff);
const count = uid.max(100_000);
const length = z.number().int().min(100).max(2000);
const mm = z.number().finite().min(0.1).max(2000);
const panel = mm.min(2).max(50);
const coordinate = z.number().finite().min(-4000).max(4000);
const vector = z.tuple([coordinate, coordinate, coordinate]);
const rotation = z.tuple([coordinate, coordinate, coordinate, coordinate])
  .refine(q => Math.abs(Math.hypot(...q) - 1) < 1e-8);
const bbox = z.object({ min: vector, max: vector }).strict()
  .refine(({ min, max }) => min.every((v, i) => v <= max[i]));
const ids = (n: number) => z.array(uid).length(n);
export const runnerItem = z.object({
  maker: z.string().min(1).max(48).regex(/^[a-zа-яё0-9]+(?:[ -][a-zа-яё0-9]+)*$/iu),
  article: z.string().min(1).max(48).regex(/^[a-zа-яё0-9]+(?:[./_-][a-zа-яё0-9]+)*$/iu),
  nominalMm: length,
}).strict();
const index = z.object({
  version: z.literal(1), kind: z.literal('drawer-runner-templates'), releaseAllowed: z.literal(false),
  manifestSha256: digest, items: z.array(runnerItem).length(2),
}).strict();

const base = {
  id: uid, stage: z.enum(['fixed', 'middle', 'drawer']), side: z.enum(['left', 'right']), origin: vector, rotation,
};
const leaf = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal(10000), role: z.enum(['fixedRail', 'damper', 'middleRail', 'drawerRail',
    'damperHook', 'insert', 'adjuster', 'rearHook', 'clip']), triangles: count, triSha256: digest,
    geometrySha256: digest, edgesSha256: digest, bounds: bbox }).strict(),
  z.object({ ...base, type: z.literal(8100), role: z.enum(['aux1', 'aux2']), circles: count, contourSha256: digest }).strict(),
  z.object({ ...base, type: z.literal(3001), role: z.enum(['supportNear', 'supportFar', 'rearAxis']),
    fastId: uid, entry: vector, end: vector, diameter: mm.max(30), depth: mm.max(50), drillMode: z.literal(2),
    target: z.enum(['leftSupport', 'rightSupport', 'rear']) }).strict(),
]);
const ref = z.object({
  nominalMm: length, file: z.string().regex(/^runner-\d{3,4}\.b3d$/u), bytes: uid.max(2 * 1024 * 1024),
  sha256: digest, boxDepthMm: length, travelMm: mm, middleMm: mm, innerMm: mm,
  objects: z.literal(32), entries: z.literal(4), nodes: z.array(leaf).length(28), triangles: count,
  bboxMm: bbox, oneSideReachMm: mm, otherSideReachMm: mm, minWidthExclusiveMm: mm, physicalDepthMm: mm,
}).strict();
const group = z.object({
  id: uid, type: z.union([z.literal(1005), z.literal(4001)]), parent: uid.nullable(),
  role: z.enum(['root', 'fixed', 'middle', 'drawer']), children: z.array(uid).min(1).max(14),
}).strict();
const limitations = [
  'geometry-check-only', 'fixed-staged-pose-preferred', 'no-native-single-command-sync',
  'unverified-clip-depth-adjustment', 'rear-hook-stock-intersection', 'damper-hook-intersection',
  'no-clip-screw-pattern', 'support-mesh-float32-residue', 'cabinet-16-and-18-keep-source-param-offset',
  'no-manufacturer-tolerances',
];
const manifest = z.object({
  version: z.literal(1), kind: z.literal('paired-concealed-runner-check'), profile: z.literal('23.15'),
  units: z.literal('mm'), releaseAllowed: z.literal(false), physicalDrillingVerified: z.literal(false),
  nativePlaybackVerified: z.literal(false),
  frame: z.object({
    x: z.literal('leftSupportInner'), y: z.literal('wallBottom'), z: z.literal('supportFront'),
    origin: vector.refine(v => v.every(n => n === 0)), rotation: rotation.refine(q => q[3] === 1 && q.slice(0, 3).every(n => n === 0)),
    positiveZ: z.literal('out'), referenceWidthMm: length, widthAdjustment: z.literal('rightLeavesOnly'),
    baseOffsetYMm: panel, rightTranslationMm: z.string().regex(/^openingMinus\d+$/u),
  }).strict(),
  application: z.object({
    bottom: z.literal('insetRear'), gapMm: panel, wallMm: panel, bottomMm: panel, riseMm: panel,
    supportThicknessMm: z.tuple([z.literal(16), z.literal(18)]), facadeThicknessMm: panel,
    travelAxis: z.tuple([z.literal(0), z.literal(0), z.literal(1)]), facadeOffsetZMm: mm.max(10),
    clipAdjustmentHypothesis: z.literal(true), clipAdjustmentZMm: mm.max(10), adjustOnlyIds: ids(4),
    unmodifiedSourceOffsetMm: z.literal(0), preservePanels: z.literal(true), preserveHandle: z.literal(true),
    preserveExistingFasteners: z.literal(true), allDrawersOrNone: z.literal(true),
  }).strict(),
  bounds: z.object({
    meshMinY: coordinate.min(-100).negative(), meshMaxY: mm.max(200), meshHeightMm: mm,
    meshMaxAboveFrameBaseMm: mm, minimumWallForVerticalEnvelopeMm: mm, minimumIntegerWallMm: count,
    minimumIntegerWorkingOpeningMm: count, minimumIntegerFacadeMm: count, reservedAboveWallMm: mm.max(10),
    testNumericEpsilonMm: z.literal(1e-5),
  }).strict(),
  groups: z.array(group).length(4),
  mapping: z.object({
    leftSupport: ids(2), rightSupport: ids(2), rear: ids(2), clips: ids(2), rearHooks: ids(2), contoursNotHoles: ids(4),
    meshCount: z.literal(18), mountAxes: z.literal(6), controlPoses: z.tuple([z.literal('closed'), z.literal('open')]),
    independentSteps: z.literal(true),
  }).strict(),
  limitations: z.array(z.string()).length(limitations.length).refine(rows => limitations.every(v => rows.includes(v))),
  references: z.array(ref).length(2),
}).strict();
export type RunnerManifest = z.infer<typeof manifest>;
export type RunnerReference = z.infer<typeof ref>;

// Числа могут быть записаны экспонентой. Сверяем все значащие цифры до принятия округлённого Number.
function decimal(token: string) {
  const [digits, power = '0'] = token.toLowerCase().split('e');
  const [whole, fraction = ''] = digits.split('.');
  const significant = (whole + fraction).replace(/^-?0*/u, '');
  if (!significant) return '0';
  return significant.replace(/0+$/u, '') + 'e' + (Number(power) + significant.length - fraction.length);
}

function parse(bytes: Buffer) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const input: unknown = JSON.parse(text, (key, value: unknown, ctx?: { source?: string }) => {
    if (typeof value === 'number') {
      const token = ctx?.source;
      verify(token && token.length <= 48 && Number.isFinite(value) && decimal(token) === decimal(String(value)));
      if (key === 'version') verify(token === '1');
    }
    return value;
  });
  // В разрешённом алфавите полей нет двоеточий. Каждый повтор ключа добавляет разделитель.
  verify(text.split(':').length === JSON.stringify(input).split(':').length);
  return input;
}

export function runnerIndex(data: Buffer) {
  const result = index.parse(parse(data));
  const [a, b] = result.items;
  verify(a.nominalMm !== b.nominalMm && a.article.toUpperCase() !== b.article.toUpperCase());
  return result;
}

export function runnerManifest(data: Buffer) {
  const result = manifest.parse(parse(data));
  const { application: a, bounds: b, frame: f, references: [first, second] } = result;
  verify(f.rightTranslationMm === 'openingMinus' + f.referenceWidthMm && a.facadeOffsetZMm === a.clipAdjustmentZMm);
  verify(first.nominalMm !== second.nominalMm && first.sha256 !== second.sha256);
  const top = b.meshMaxY + f.baseOffsetYMm;
  verify(f.baseOffsetYMm + b.meshMinY >= 0 && b.meshHeightMm === b.meshMaxY - b.meshMinY &&
    b.meshMaxAboveFrameBaseMm === top && b.minimumWallForVerticalEnvelopeMm === b.meshMaxY &&
    b.minimumIntegerWallMm === Math.ceil(b.meshMaxY) &&
    b.minimumIntegerWorkingOpeningMm === Math.ceil(top + b.reservedAboveWallMm) &&
    b.minimumIntegerFacadeMm === b.minimumIntegerWorkingOpeningMm + 29);
  return result;
}

export function runnerTemplate(index: ReturnType<typeof runnerIndex>, manifest: RunnerManifest,
  ref: RunnerReference): RunnerTemplate {
  const { nominalMm, physicalDepthMm, minWidthExclusiveMm, boxDepthMm: depthMm, travelMm } = ref;
  const row = index.items.find(item => item.nominalMm === nominalMm);
  verify(row && ref.file === 'runner-' + nominalMm + '.b3d');
  verify(travelMm === ref.middleMm + ref.innerMm && travelMm <= depthMm && depthMm < nominalMm &&
    nominalMm <= -ref.bboxMm.min[2] && -ref.bboxMm.min[2] < physicalDepthMm &&
    minWidthExclusiveMm === ref.oneSideReachMm + ref.otherSideReachMm && minWidthExclusiveMm < manifest.frame.referenceWidthMm);
  const { bottom, wallMm, bottomMm, riseMm, gapMm, supportThicknessMm, facadeThicknessMm, facadeOffsetZMm,
    clipAdjustmentZMm } = manifest.application;
  const { meshMinY, meshMaxY, reservedAboveWallMm } = manifest.bounds;
  return { ...row, physicalDepthMm, minWidthExclusiveMm, baseOffsetYMm: manifest.frame.baseOffsetYMm,
    supportThicknessMm, facadeThicknessMm, facadeOffsetZMm, clipAdjustmentZMm, meshMinY, meshMaxY,
    meshMinZ: ref.bboxMm.min[2], reservedAboveWallMm,
    box: drawerBoxSchema.parse({ bottom, wallMm, bottomMm, riseMm, gapMm, depthMm, travelMm }) };
}
