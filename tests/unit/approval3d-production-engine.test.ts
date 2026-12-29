import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { it } from 'vitest';
import { importApprovalRecipe } from '../../apps/api/src/web/approval3d-ai.js';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { assemblySample, makeAssemblyFixture } from '../../scripts/acceptance/fixtures/approval-assembly.mjs';
import { envelopeSample, makeEnvelopeFixture, manualEnvelope } from '../../packages/web-model/tests/approval-b3d-assembly-envelope-fixture.js';
import { b3dExport } from '../../apps/api/src/web/export.js';
import { readJointModel } from '../../packages/web-model/src/approval-b3d-joint-model.js';
import { nativeChild, nativeValue } from '../../packages/web-model/src/native-artifact.js';
import { actualMeasurements } from '../../apps/api/src/web/approval3d-requirements.js';
import { isProductionConfirmation, isProductionReport, prepareProduction, type ProductionContext, type ProductionReport } from '../../apps/api/src/web/approval3d-production.js';
import type { ProductionKit } from '../../apps/api/src/web/approval3d-production-catalog.js';

const executable = process.env.BAZIS_B3D_EXPORTER || fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url,
));
const native = existsSync(executable) ? it : it.skip;
const rust = b3dExport(executable);
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function revision(thickness = 18, doorHandle = 'none'): ProductionContext {
  const spec = { name: 'Пробный проект', size: [720, 1280, 450], cabinets: [
    { id: 'cab', thickness, handle: 'bar', sections: [
      { rows: [{ kind: 'drawer', count: 7 }] }, { rows: [{ kind: 'door', hinge: 'pair', handle: doorHandle }] },
    ] },
  ] };
  return { owner: 'employee:test', projectId: randomUUID(), revisionId: randomUUID(), number: 9,
    revision: { spec, scene: compile(spec) }, decision: null };
}

function fixture(thicknessMm: 16 | 18 = 18): ProductionKit {
  const mesh = thicknessMm === 16;
  const reference = mesh ? makeAssemblyFixture({ thickness: thicknessMm }) : makeEnvelopeFixture(thicknessMm);
  return { id: 'trial', label: 'Пробный узел', thicknessMm, reference, referenceSha256: hash(reference),
    indexSha256: 'a'.repeat(64), sample: mesh ? assemblySample : envelopeSample,
    offsets: { startMm: 55, endMm: 45 }, ...(!mesh && { envelope: manualEnvelope }) };
}

const provider = (kit: ProductionKit) => ({
  allowed: (owner: string) => owner === 'employee:test',
  async read(owner: string, thickness: number) {
    assert.equal(owner, 'employee:test');
    assert.equal(thickness, kit.thicknessMm);
    return kit;
  },
});

it('не назначает механизм свободно движущимся деталям по имени, направлению или виду движения', async () => {
  for (const motion of [
    { kind: 'slide', delta: [0, 80, 0] }, { kind: 'slide', delta: [0, 0, 80] },
    { kind: 'hinge', pivot: [0, 20, 200], angle: 0.3 },
  ]) {
    const spec = { name: 'Пробный импорт', size: [400, 40, 200],
      motions: [{ id: 'm', name: 'Ящик', ...motion }],
      parts: [{ id: 'shelf', name: 'Створка', material: 'oak', size: [400, 40, 200], min: [0, 0, 0], motion: 'm' }] };
    const { report } = await prepareProduction({ ...revision(), revision: { spec, scene: compile(spec) } }, undefined, rust);
    assert.equal(report.status, 'blocked');
    assert.ok(isProductionReport(report));
    assert.equal(report.drawers, 0);
    assert.equal(report.doors, 0);
    assert.equal(report.drawerDirection, undefined);
    assert.deepEqual(report.unclassified, { slides: Number(motion.kind === 'slide'), hinges: Number(motion.kind === 'hinge') });
    assert.match(report.outstanding.join(' '), /назначени/iu);
    assert.doesNotMatch(report.outstanding.join(' '), /ящик|направляющ|петл|створок/iu);
  }
});

it('проверяет заданное число ящиков, створок и направление после отделения свободных движений', async () => {
  const slide = { kind: 'slide', delta: [0, 0, 80] };
  const hinge = { kind: 'hinge', pivot: [200, 300, 240], angle: 0.1 };
  for (const [motion, requirements, issue] of [
    [slide, { drawers: 1 }, /ящик.*1.*0/iu],
    [slide, { drawerDirection: 'front' }, /выдвижени.*вперёд.*нет ящиков/iu],
    [hinge, { doors: 1 }, /створок.*1.*0/iu],
  ] as const) {
    const spec = { name: 'Пробный шкаф', size: [720, 1280, 450],
      cabinets: [{ id: 'cab', thickness: 18, size: [720, 1280, 450], origin: [0, 0, 0],
        sections: [{ rows: [{ kind: 'open' }] }] }],
      motions: [{ id: 'm', name: 'Полка', ...motion }],
      parts: [{ id: 'shelf', name: 'Полка', material: 'oak', size: [100, 18, 200], min: [200, 300, 40], motion: 'm' }] };
    const context = { ...revision(), revision: { spec, scene: compile(spec), requirements } };
    let reads = 0;
    const kit = { allowed: () => true, async read() { reads++; return undefined; } };
    const result = await prepareProduction(context, kit, rust);
    assert.match(blocked(result), issue);
    assert.equal(result.report.drawers + result.report.doors, 0);
    assert.equal(reads, 0);
  }
});

it('требует изменить подтверждённое решение, если в нём подвижная полка учтена как ящик', async () => {
  const context = revision();
  const spec = { name: 'Шкаф с полкой', size: [720, 1280, 450],
    cabinets: [{ id: 'cab', thickness: 18, sections: [{ rows: [{ kind: 'open' }] }] }],
    motions: [{ id: 'm', name: 'Полка', kind: 'slide', delta: [0, 0, 80] }],
    parts: [{ id: 'shelf', name: 'Полка', material: 'oak', size: [100, 18, 200], min: [200, 300, 40], motion: 'm' }] };
  const scene = compile(spec);
  const measurements = actualMeasurements(scene);
  assert.equal(measurements.drawers, 1);
  const revisionId = context.revisionId, decisionId = randomUUID();
  context.revision = { spec, scene, revisionId, decisionId, requestHash: 'a'.repeat(64),
    requirements: { width: 720, height: 1280, depth: 450, carcassThicknessMm: 18 } };
  context.decision = { id: decisionId, revisionId, number: 1, confirmed: true, mode: 'parameters',
    order: 'Пробный шкаф', measurements, questions: [],
    details: { panels: 'Плиты', hardware: 'Крепёж', connections: 'Стыки', drilling: 'По образцу' } };
  let reads = 0;
  const kit = { allowed: () => true, async read() { reads++; return undefined; } };
  const result = await prepareProduction(context, kit, rust);
  const reason = blocked(result);
  assert.match(reason, /измените.*решени/iu);
  assert.doesNotMatch(reason, /параметр/iu);
  assert.equal(result.report.drawers, 0);
  assert.equal(result.report.unclassified?.slides, 1);
  assert.equal(reads, 0);
});

it('различает свободное движение импорта и созданные компилятором фасады в одной сцене', async () => {
  const context = revision();
  const spec = { ...context.revision.spec as object, size: [1080, 1280, 450],
    cabinets: [{ id: 'cab', thickness: 18, size: [1080, 1280, 450], origin: [0, 0, 0], sections: [
      { rows: [{ kind: 'drawer', count: 7 }] }, { rows: [{ kind: 'door', hinge: 'pair' }] },
      { rows: [{ kind: 'open' }] },
    ] }],
    motions: [{ id: 'm', name: 'Ящик', kind: 'slide', delta: [0, 80, 0] }],
    parts: [{ id: 'shelf', name: 'Полка', material: 'oak', size: [100, 18, 200], min: [780, 300, 40], motion: 'm' }] };
  const { report } = await prepareProduction({ ...context, revision: { spec, scene: compile(spec) } }, undefined, rust);
  assert.equal(report.drawers, 7);
  assert.equal(report.drawerDirection, 'front');
  assert.equal(report.doors, 2);
  assert.deepEqual(report.unclassified, { slides: 1, hinges: 0 });
  assert.match(report.outstanding.join(' '), /7 пар направляющих/iu);
  const requirements = { drawers: 7, doors: 2, drawerDirection: 'front' };
  const mixed = { ...context, revision: { spec, scene: compile(spec), requirements } };
  let reads = 0;
  const kit = { allowed: () => true, async read() { reads++; return undefined; } };
  assert.match(blocked(await prepareProduction(mixed, kit, rust)), /нет образца/iu);
  assert.equal(reads, 1);
  assert.deepEqual(mixed.revision.requirements, requirements);
});

native('готовит быстрый эскиз с ручками и механизмами без решения и сохраняет все четыре стыка', async () => {
  const context = revision();
  const original = structuredClone(context);
  const { report, bytes } = await prepareProduction(context, provider(fixture()), rust);
  assert.equal(report.status, 'review', JSON.stringify(report.blocking));
  assert.equal(bytes, undefined);
  assert.deepEqual(context, original);
  assert.equal(report.decisionId, null);
  assert.equal(report.revisionNumber, 9);
  assert.deepEqual(report.dimensions, { width: 720, height: 1280, depth: 480 });
  assert.equal(report.drawers, 7);
  assert.equal(report.doors, 2);
  assert.equal(report.parts, context.revision.scene.parts.length);
  const color = context.revision.scene.materials.oak.color;
  assert.deepEqual(report.materials, { face: [color], edge: [color] });
  assert.equal(report.counts.pairs, 4);
  assert.equal(report.counts.mounts, 8);
  assert.equal(report.counts.holes, 16);
  assert.equal(report.releaseAllowed, false);
  assert.equal(report.physicalDrillingVerified, false);
  assert.equal(report.connectionsVerified, false);
  assert.match(report.outstanding.join(' '), /7 пар направляющих/iu);
  assert.match(report.outstanding.join(' '), /петл/iu);
  assert.doesNotMatch(JSON.stringify(report), /employee|Пробный проект|ownerUid|cab\./u);
});

function consent(report: ProductionReport) {
  assert.equal(report.status, 'review', report.blocking.join(' '));
  const { candidateSha256, planSha256, kit } = report;
  return { version: 1, kitId: kit.id, candidateSha256, planSha256, confirmed: true, materialConfirmed: true } as const;
}

function blocked(result: Awaited<ReturnType<typeof prepareProduction>>) {
  const { report } = result;
  assert.equal(report.status, 'blocked');
  assert.equal(result.bytes, undefined);
  assert.ok(isProductionReport(report));
  assert.deepEqual(report.counts, { pairs: 0, mounts: 0, holes: 0 });
  assert.ok(!('candidateSha256' in report) && !('planSha256' in report));
  return report.blocking.join(' ');
}

function openCabinet(thickness = 18, count = 1, horizontal = false): ProductionContext {
  const spec = { name: 'Пробный корпус', size: [horizontal ? 720 * count : 720, horizontal ? 820 : 800 * count + 20, 450], cabinets:
    Array.from({ length: count }, (_, n) => ({ id: 'cab' + n, thickness, size: [710, 800, 450],
      origin: [horizontal ? 720 * n + 5 : 5, horizontal ? 0 : 800 * n, 0], sections: [{ rows: [{ kind: 'open' }] }] })),
    parts: Array.from({ length: horizontal ? count : 1 }, (_, n) => ({ id: 'top' + n, name: 'Верх', material: 'oak',
      size: [720, 20, 450], min: [horizontal ? 720 * n : 0, horizontal ? 800 : 800 * count, 0] })) };
  return { ...revision(), revision: { spec, scene: compile(spec) } };
}

native('выдаёт повторно проверенные определения отверстий на каждом креплении с сеткой и без неё', async () => {
  for (const thickness of [16, 18] as const) {
    const context = thickness === 16 ? openCabinet(thickness, 2) : revision();
    const kit = provider(fixture(thickness));
    let exports = 0;
    const { report } = await prepareProduction(context, kit, async scene => { exports++; return rust(scene); });
    const confirmation = consent(report);
    assert.ok(isProductionReport(JSON.parse(JSON.stringify(report))));
    assert.equal(exports, 1);
    assert.equal(report.dimensionsProposed, true);
    assert.equal(report.carcassThicknessMm, thickness);
    assert.equal(report.kit?.hasMesh, thickness === 16);
    assert.equal(report.kit?.secondaryStart, 'edge');
    assert.equal(report.counts.pairs, thickness === 16 ? 8 : 4);
    const copy = await prepareProduction(context, kit, rust, confirmation);
    assert.deepEqual(copy.report, report);
    assert.ok(copy.bytes);
    assert.equal(hash(copy.bytes), confirmation.candidateSha256);
    const model = readJointModel(copy.bytes, report.counts.mounts);
    assert.equal(model.links.size, report.counts.mounts);
    assert.equal(model.projection.axes.length, report.counts.holes);
    assert.equal(model.meshes.size, thickness === 16 ? 1 : 0);
    const animations = [...model.members.values()].flatMap(({ node }) => {
      const animation = nativeChild(node, 'Anim');
      return animation ? [nativeValue(animation, 'AnimType')] : [];
    });
    assert.deepEqual(animations.sort(), thickness === 16 ? [] : [1, 1, 2, 2, 2, 2, 2, 2, 2]);
    assert.doesNotMatch(report.outstanding.join(' '), /нет .*анимации/iu);
  }
});

native('сверяет неизменность индекса, условий и выбранной редакции даже при одинаковом файле', async () => {
  const context = openCabinet();
  const kit = fixture();
  const first = await prepareProduction(context, provider(kit), rust);
  const proof = consent(first.report);
  for (const changed of [
    { ...context, projectId: randomUUID() }, { ...context, revisionId: randomUUID() }, { ...context, number: 10 },
    { ...context, revision: { ...context.revision, requirements: { width: 720 } } },
  ]) blocked(await prepareProduction(changed, provider(kit), rust, proof));
  for (const updated of [
    { ...kit, indexSha256: 'b'.repeat(64) }, { ...kit, envelope: { ...manualEnvelope, diameterMm: 10.51 } },
    { ...kit, offsets: { ...kit.offsets, endMm: 50 } },
  ]) blocked(await prepareProduction(context, provider(updated), rust, proof));
  for (const patch of [{ kitId: 'other' }, { planSha256: 'd'.repeat(64) }, { candidateSha256: 'a'.repeat(64) }])
    blocked(await prepareProduction(context, provider(kit), rust, { ...proof, ...patch }));
});

native('не смешивает номера решения и редакции и проверяет условия подтверждённого решения', async () => {
  const context = openCabinet();
  const measurements = actualMeasurements(context.revision.scene);
  const decision = { id: randomUUID(), revisionId: context.revisionId, number: 3, confirmed: true, questions: [],
    mode: 'reference' as const, order: 'Проба', referenceSha256: 'e'.repeat(64), measurements };
  context.decision = decision;
  context.revision = { ...context.revision, revisionId: context.revisionId, decisionId: decision.id, requestHash: 'a'.repeat(64),
    requirements: { ...measurements, width: 720.000000001, carcassThicknessMm: 18 } };
  const kit = provider(fixture());
  const { report } = await prepareProduction(context, kit, rust);
  const proof = consent(report);
  assert.equal(report.decisionId, decision.id);
  assert.equal(report.revisionNumber, 9);
  assert.equal(report.dimensionsProposed, false);
  assert.equal(report.dimensions.width, 720);
  assert.doesNotMatch(JSON.stringify(report), /Проба|requestHash|measurements/iu);
  assert.ok((await prepareProduction(context, kit, rust, proof)).bytes);
  for (const patch of [{ comment: 'Сверить' }, { number: 4 }, { referenceSha256: 'c'.repeat(64) }])
    blocked(await prepareProduction({ ...context, decision: { ...decision, ...patch } }, kit, rust, proof));
});

it('до экспорта и чтения библиотеки отклоняет расхождения, явную замену и снятое согласие', async () => {
  let called = false;
  const kit = { allowed: () => true, async read() { called = true; return undefined; } };
  const reject = async (c: ProductionContext) => blocked(await prepareProduction(c, kit, async () => { called = true; return Buffer.alloc(0); }));
  const c = openCabinet();
  const values = { width: 720, height: 820, depth: 450, carcassThicknessMm: 18 };
  const decision = { id: randomUUID(), revisionId: c.revisionId, number: 2, confirmed: true, questions: [],
    mode: 'reference' as const, order: 'Проба', referenceSha256: 'a'.repeat(64), measurements: actualMeasurements(c.revision.scene) };
  c.revision.requirements = values;
  for (const patch of [{ confirmed: false }, { material: { uid: 3, expected: 'Проба' } },
    { revisionId: randomUUID() }, { questions: ['Вопрос'] }, { order: '' }])
    await reject({ ...c, decision: { ...decision, ...patch } });
  for (const patch of [{ width: 720.00001 }, { depth: 449 }, { drawers: 1 }, { doors: 1 }, { drawerDirection: 'left' },
    { deskSupport: { kind: 'legs', side: 'left' } }, { carcassThicknessMm: 16 }])
    await reject({ ...c, revision: { ...c.revision, requirements: { ...values, ...patch } } });
  assert.match(await reject(revision(18, 'bar')), /открыван|пересеч/iu);
  assert.equal(called, false);
});

native('сохраняет запрет на всю группу при выступе головки, неполной схеме или отказе одного стыка', async () => {
  const context = openCabinet();
  const kit = fixture();
  for (const patch of [{ envelope: { ...manualEnvelope, projectionMm: 6 } }, { envelope: undefined },
    { offsets: { ...kit.offsets, startMm: 610 } }, { sample: { ...kit.sample, faceUid: 2 } }])
    blocked(await prepareProduction(context, provider({ ...kit, ...patch }), rust));
  assert.match(blocked(await prepareProduction(openCabinet(16, 2, true), provider(fixture(16)), rust)), /помех/iu);
  assert.match(blocked(await prepareProduction(revision(16), provider(fixture(16)), rust)), /габарит/iu);
});

native('принимает только точный отчёт и явное подтверждение обоих условий', async () => {
  const { report } = await prepareProduction(openCabinet(), provider(fixture()), rust);
  const proof = consent(report);
  assert.ok(isProductionConfirmation(proof));
  for (const key of Object.keys(proof)) assert.ok(!isProductionConfirmation(Object.fromEntries(
    Object.entries(proof).filter(([field]) => field !== key))));
  for (const patch of [{ approved: true }, { materialConfirmed: false }, { confirmed: 1 }, { version: '1' },
    { kitId: '../test' }, { candidateSha256: 'f'.repeat(63) }])
    assert.ok(!isProductionConfirmation({ ...proof, ...patch }));
  assert.ok(isProductionReport(report));
  for (const patch of [{ releaseAllowed: true }, { physicalDrillingVerified: true }, { connectionsVerified: true },
    { counts: { ...report.counts, holes: 1 } }, { counts: { pairs: 1, mounts: 2, holes: 4 } }, { status: 'blocked' },
    { kit: { ...report.kit, hasMesh: true } }, { kit: { ...report.kit, reference: 'данные' } },
    { materials: { face: ['секрет'], edge: ['#ffffff'] } }, { dimensionsProposed: undefined }, { owner: 'данные' }, { outstanding: [] }])
    assert.ok(!isProductionReport({ ...report, ...patch }));
});

native('извлекает корпус из сохранённого быстрого рецепта и оставляет неподтверждённое опирание заблокированным', async () => {
  function fromRecipe(recipe: object): ProductionContext {
    const { spec, scene } = importApprovalRecipe(recipe);
    return { ...revision(), revision: JSON.parse(JSON.stringify({ spec, scene, recipe })) };
  }
  const quick = fromRecipe({ kind: 'case', name: 'Шкаф', size: [1200, 1100, 500], top: 'overhang',
    bands: [{ columns: [{ type: 'drawers', count: 7, handle: 'bar' }, { type: 'pair' }] }] });
  const selected = provider(fixture());
  const { report } = await prepareProduction(quick, selected, rust);
  assert.equal(report.status, 'review', report.blocking.join(' '));
  assert.equal(report.drawers, 7);
  assert.equal(report.doors, 2);
  assert.equal(report.carcassThicknessMm, 18);
  const desk = fromRecipe({ kind: 'desk', name: 'Стол', size: [1300, 760, 680], top: 'overhang',
    desk: { pedestal: 'left', support: 'legs' }, bands: [{ columns: [{ type: 'drawers', count: 2 }] }] });
  for (const deskSupport of [undefined, { kind: 'legs' }, { kind: 'legs', side: 'left' }]) {
    const revision = { ...desk.revision, requirements: deskSupport && { deskSupport } };
    assert.match(blocked(await prepareProduction({ ...desk, revision }, selected, rust)), /опирание/iu);
  }
});

native('изолирует срез на время экспорта и не подменяет карточку или решение', async () => {
  const c = openCabinet();
  const kit = fixture();
  const initial = await prepareProduction(c, provider(kit), rust);
  const proof = consent(initial.report);
  const copy = await prepareProduction(c, provider(kit), async scene => {
    kit.offsets.endMm = 111;
    c.revision.scene.parts[0].center[0]++;
    return rust(scene);
  });
  assert.deepEqual(copy.report, initial.report);
  assert.equal(copy.bytes, undefined);
  blocked(await prepareProduction(openCabinet(), provider(kit), rust, proof));
});

it('при закрытом доступе или ошибке библиотеки не запускает экспорт и скрывает сведения о сбое', async () => {
  const c = openCabinet();
  let called = false;
  const unexpected = async () => { called = true; return Buffer.alloc(0); };
  for (const kit of [
    undefined,
    { allowed: () => false, async read() { called = true; return fixture(); } },
    { allowed: () => true, async read() { throw new Error('закрытые сведения'); } },
    { allowed: () => true, async read() { return undefined; } },
    { allowed: () => true, async read() { return { ...fixture(), referenceSha256: '0'.repeat(64) }; } },
  ]) {
    const result = await prepareProduction(c, kit, unexpected);
    assert.doesNotMatch(blocked(result), /закрытые сведения/iu);
    assert.equal(result.report.kit, undefined);
  }
  assert.equal(called, false);
});
