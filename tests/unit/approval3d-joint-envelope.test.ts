import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'vitest';
import { planAssembly } from '../../apps/api/src/web/approval3d-assembly-plan.js';
import { verifyAssemblyGeometry } from '../../apps/api/src/web/approval3d-assembly-verify.js';
import { prepareApprovalSketch } from '../../apps/api/src/web/approval3d-sketch.js';
import { attachApprovalMotions } from '../../packages/web-model/src/approval-b3d-motion.js';
import { writeJointAssembly } from '../../packages/web-model/src/approval-b3d-assembly.js';
import { projectEnvelopeGeometry } from '../../packages/web-model/src/approval-b3d-joint-envelope.js';
import { readJointModel } from '../../packages/web-model/src/approval-b3d-joint-model.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import { envelopeSample, makeEnvelopeFixture, manualEnvelope } from '../../packages/web-model/tests/approval-b3d-assembly-envelope-fixture.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import { assemblySample, makeAssemblyFixture } from '../../scripts/acceptance/fixtures/approval-assembly.mjs';
import { compile } from '../../scripts/approval3d/geometry.mjs';

const rust = async (scene: Scene) => exportB3dBytesForTest(scene);
const requirements = { width: 660, height: 810, depth: 470, carcassThicknessMm: 16 };
const envelope = { ...manualEnvelope, projectionMm: 3.75 };
type Options = { mesh?: boolean; distances?: number[]; sides?: string[]; motion?: Record<string, unknown>; blocked?: boolean };
async function build({ mesh = false, distances = [70], sides = ['left'], motion, blocked }: Options = {}) {
  const spec = { name: 'Test', size: [660, 810, 470],
    cabinets: [{ id: 'cab', thickness: 16, origin: [6, 0, 0], size: [648, 790, 470],
      sections: [{ rows: [{ kind: 'open' }] }] }],
    parts: [{ id: 'lid', name: 'Cover', material: 'oak', size: [660, 20, 470], min: [0, 790, 0] },
      ...(blocked ? [{ id: 'stop', name: 'Stop', material: 'steel', size: [1, 4, 1], min: [0, 6, 79.25] }] : []),
      ...(motion ? [{ id: 'trim', name: 'Trim', material: 'steel', size: [1, 4, 1], min: [2.3, 6, 62.4], motion: 'm' }] : [])],
    ...(motion && { motions: [{ id: 'm', name: 'Motion', ...motion }] }) };
  const scene = compile(spec);
  const { sketch, staticBytes } = await prepareApprovalSketch({ spec, scene, requirements }, rust);
  const reference = mesh ? makeAssemblyFixture({ thickness: 16 }) : makeEnvelopeFixture();
  const sample = mesh ? assemblySample : envelopeSample;
  const selection = { sample, envelope };
  const query = { version: 1 as const, referenceSha256: createHash('sha256').update(reference).digest('hex'),
    sketchSha256: sketch.report.sha256, sample, ...(!mesh && { envelope }),
    offsets: { startMm: distances[0], ...(distances[1] && { endMm: distances[1] }) },
    targets: sides.map(side => ({ cabinetId: 'cab', faceId: 'cab.' + side, edgeId: 'cab.base' })) };
  const { mounts, placements, issues } = planAssembly(sketch, reference, query);
  assert.deepEqual(issues, []);
  const assembled = writeJointAssembly(staticBytes, reference, mounts, mesh ? undefined : selection);
  const candidate = motion ? attachApprovalMotions(assembled, scene, 'assembly') : assembled;
  const manual = { reference, selection, placements };
  const check = (args?: Parameters<typeof verifyAssemblyGeometry>[5]) =>
    verifyAssemblyGeometry(candidate, scene, sketch, requirements, undefined, args);
  return { manual, check, candidate };
}

describe.skipIf(!hasB3dExporter)('Габарит крепежа в готовой сборке', () => {
  it('исключает ручную замену сетки при повторном измерении', async () => {
    const { manual, check } = await build({ mesh: true });
    assert.deepEqual(check().issues, []);
    assert.throws(() => check(manual));
  });

  it('учитывает выступ наружу на обеих боковинах и оставляет весь канал внутри', async () => {
    const { manual, check } = await build({ sides: ['left', 'right'] });
    assert.throws(() => check());
    const { bounds, issues } = check(manual);
    assert.deepEqual(issues, []);
    assert.deepEqual(bounds.localEnvelope, {
      entered: { min: [-3.75, -5.25, -5.25], max: [35.25, 5.25, 5.25] },
      catalog: { min: [0, -3.25, -3.25], max: [40.5, 3.25, 3.25] },
      combined: { min: [-3.75, -5.25, -5.25], max: [40.5, 5.25, 5.25] },
    });
    const [left, right] = bounds.mounts;
    for (const [actual, expected] of [[left.min[0], 2.25], [left.max[0], 46.5],
      [right.min[0], 613.5], [right.max[0], 657.75]]) assert.ok(Math.abs(actual - expected) < 1e-8);
    const over = check({ ...manual, selection: { ...manual.selection, envelope: { ...envelope, projectionMm: 6.01 } } });
    assert.match(over.issues.join(' '), /габарит.*X/u);
  });

  it('блокирует касание соседних увеличенных головок при свободных каналах', async () => {
    // Участок 466 мм. До второго центра 10,5 мм, по отдельности обе проверки проходят.
    const { manual, check } = await build({ distances: [70, 385.5] });
    const { issues } = check(manual);
    assert.equal(issues.length, 2);
    assert.ok(issues.every(issue => /огибающей крепежа/u.test(issue)));
    const smaller = { ...envelope, diameterMm: 10.49 };
    assert.deepEqual(check({ ...manual, selection: { ...manual.selection, envelope: smaller } }).issues, []);
  });

  it('проверяет один снимок назначений без подмены обхода и вычисляемых полей', async () => {
    const { manual, check, candidate } = await build({ distances: [70, 386] });
    const { reference, selection, placements } = manual;
    const source = readJointModel(reference, 1), model = readJointModel(candidate, 2);
    const direct = (rows: typeof placements) => projectEnvelopeGeometry(source, selection, { model, placements: rows });
    assert.equal(direct(placements).issues.length, 2);
    assert.equal(check(manual).issues.length, 2);
    let read = false;
    const getter = { get() { read = true; return undefined; } };
    const [one, two] = placements;
    const altered = [
      Object.defineProperty([...placements], Symbol.iterator, { value: function* () {} }),
      Object.defineProperty([...placements], 'map', getter),
      Object.defineProperty([...placements], 1, getter),
      new Proxy(placements, { get() { read = true; return undefined; } }),
      [one, Object.defineProperty({ ...two }, 'ownerUid', getter)],
      [one, { ...two, sample: Object.defineProperty({ ...two.sample }, 'edgeUid', getter) }],
      [one, { ...two, entry: Object.defineProperty(structuredClone(two.entry), 0, getter) }],
      [one, { ...two, entry: Object.assign(structuredClone(two.entry), { extra: 1 }) }],
      [one, { ...two, entry: new Proxy(two.entry, {}) }],
      [one, { ...two, sample: { ...two.sample, extra: true } }],
    ];
    for (const rows of altered) {
      assert.throws(() => direct(rows));
      assert.throws(() => check({ ...manual, placements: rows }));
    }
    assert.throws(() => projectEnvelopeGeometry(source, selection, Object.defineProperty({ model, placements }, 'placements', getter)));
    assert.throws(() => check(Object.defineProperty({ ...manual }, 'placements', getter)));
    assert.equal(read, false);
  });

  it('учитывает неподвижное препятствие только на пути входа и касание края торца', async () => {
    for (const options of [{ blocked: true }, { distances: [5.25] }]) {
      const { manual, check } = await build(options);
      assert.match(check(manual).issues[0], options.blocked ? /вход/iu : /границ/iu);
      const smaller = { ...envelope, diameterMm: 10.49 };
      assert.deepEqual(check({ ...manual, selection: { ...manual.selection, envelope: smaller } }).issues, []);
    }
  });

  it('перепроверяет все назначения, координаты и выбранную запись по готовым байтам', async () => {
    const { manual, check } = await build({ sides: ['right', 'left'] });
    const [one, two] = manual.placements;
    for (const placements of [[one], [one, one], [one, { ...two, ownerUid: 93 }],
      [one, { ...two, sample: { ...two.sample, ownerUid: two.sample.ownerUid + 1 } }]])
      assert.throws(() => check({ ...manual, placements }));
    assert.ok(check({ ...manual, placements: [one, { ...two, entry: [0, 0, 0] }] }).issues.length);
    const other = { ...envelopeSample, ownerUid: envelopeSample.ownerUid + 1 };
    assert.throws(() => check({ ...manual, selection: { sample: other, envelope },
      placements: manual.placements.map(p => ({ ...p, sample: other })) }));
  });

  it('проверяет выступ по готовой позе в середине дуги и линейного хода', async () => {
    for (const motion of [{ kind: 'hinge', pivot: [-48, 0, 74], angle: -0.43 }, { kind: 'slide', delta: [0, 0, 24] }]) {
      const { manual, check } = await build({ motion });
      const result = check(manual);
      assert.deepEqual(result.issues, []);
      assert.match(result.motionIssues[0], /ход/u);
      const flush = { ...manual.selection, envelope: manualEnvelope };
      assert.deepEqual(check({ ...manual, selection: flush }).motionIssues, []);
    }
  });
});
