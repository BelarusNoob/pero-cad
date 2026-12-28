import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import { checkApproval } from '../../apps/api/src/web/approval3d-ai.js';
import {
  checkAssemblyInput, parseAssemblyInput, planAssembly, type AssemblyQuery,
} from '../../apps/api/src/web/approval3d-assembly-plan.js';
import { exportApprovalSketch } from '../../apps/api/src/web/approval3d-sketch.js';
import { b3dExport } from '../../apps/api/src/web/export.js';
import { WebError } from '../../apps/api/src/web/types.js';
import { framePoint } from '../../packages/web-model/src/frames.js';
import { nativeChild } from '../../packages/web-model/src/native-artifact.js';
import { assemblySample as sample, makeAssemblyFixture } from '../../scripts/acceptance/fixtures/approval-assembly.mjs';
import { makeWorkshopB3dFixture } from '../../scripts/acceptance/fixtures/workshop-b3d.mjs';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { recipeSpec } from '../../scripts/approval3d/recipe.mjs';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const left = { cabinetId: 'oak', faceId: 'oak.left', edgeId: 'oak.base' };
const right = { cabinetId: 'oak', faceId: 'oak.right', edgeId: 'oak.top' };
const offsets = { startMm: 37.125, endMm: 54.625 };
const query = { version: 1 as const, referenceSha256: 'a'.repeat(64), sketchSha256: 'b'.repeat(64),
  sample, offsets, targets: [left, right] };
const confirmation = { ...query, confirmed: true, materialConfirmed: true, planSha256: 'c'.repeat(64) };
const invalid = (e: unknown) => e instanceof WebError && e.statusCode === 422;

describe('Задание проверочной сборки', () => {
  it('различает первый запрос, выбор и явное подтверждение обоих решений', () => {
    const first = { version: 1, referenceSha256: query.referenceSha256 };
    assert.deepEqual(checkAssemblyInput(first, 'preview'), first);
    assert.deepEqual(parseAssemblyInput(JSON.stringify(query), 'preview'), query);
    assert.deepEqual(parseAssemblyInput(JSON.stringify(confirmation), 'build'), confirmation);
    assert.throws(() => checkAssemblyInput(confirmation, 'preview'), invalid);
    assert.throws(() => checkAssemblyInput(query, 'build'), invalid);
    for (const key of Object.keys(confirmation)) {
      const row = { ...confirmation } as Record<string, unknown>;
      delete row[key];
      assert.throws(() => checkAssemblyInput(row, 'build'), invalid);
    }
    const revisionId = 'c783aa99-35ea-48a4-85e9-bbb53d0c786b';
    assert.throws(() => checkAssemblyInput({ ...query, revisionId }, 'preview'), invalid);
    const bound = { ...query, revisionId, decisionId: 'f6c75606-8225-45eb-8983-f34f8ab60502' };
    assert.deepEqual(checkAssemblyInput(bound, 'preview'), bound);
    for (const patch of [
      { materialConfirmed: false }, { confirmed: 1 }, { planSha256: 'a'.repeat(63) }, { offsets: { startMm: 0 } },
      { offsets: { ...offsets, endMm: Infinity } }, { offsets: { ...offsets, endMm: -1 } },
      { sample: { ...sample, faceUid: sample.edgeUid } }, { sample: { ...sample, ownerUid: 2 ** 31 } },
      { offsets: { ...offsets, step: 50 } }, { targets: [] }, { targets: [left, { ...left }] },
      { targets: [{ ...left, uid: 3 }] }, { targets: [{ ...left, cabinetId: '../private' }] },
      { targets: Array.from({ length: 257 }, (_, i) => ({ ...left, cabinetId: 'x' + i })) },
    ]) assert.throws(() => checkAssemblyInput({ ...confirmation, ...patch }, 'build'), invalid);
  });

  it('отвергает дубли ключей, потерю точности, разреженные массивы, прокси и вычисляемые свойства', () => {
    const text = JSON.stringify(query);
    for (const altered of [
      text.replace('"version":', '"vers\\u0069on":1,"version":'),
      text.replace('"faceId":', '"faceId":"x","faceId":'),
      text.replace('37.125', '37.125000000000000001'),
      text.replace('37.125', '37.125' + '0'.repeat(4096)),
      text.replace(String(sample.ownerUid), String(sample.ownerUid) + '.00000000000000001'),
      ' '.repeat(256 * 1024) + text,
    ]) assert.throws(() => parseAssemblyInput(altered, 'preview'), invalid);
    let read = false;
    const get = () => { read = true; return left; };
    for (const targets of [new Array(2), new Proxy([left], { get }), Object.defineProperty([left], 0, { get })])
      assert.throws(() => checkAssemblyInput({ ...query, targets }, 'preview'), invalid);
    assert.equal(read, false);
  });
});

const executable = process.env.BAZIS_B3D_EXPORTER ?? fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url,
));
async function sketch() {
  const model = checkApproval({
    name: 'Учебная тумба', size: [640, 740, 410],
    cabinets: [{ id: 'oak', origin: [20, 0, 0], size: [600, 740, 410], back: 6,
      sections: [{ rows: [{ kind: 'open', shelves: 1 }] }] }],
  });
  return exportApprovalSketch({ ...model, requirements: { carcassThicknessMm: 18 } }, b3dExport(executable));
}

function close(a: number[], b: number[]) {
  assert.ok(Math.hypot(...a.map((v, i) => v - b[i])) < 1e-8, JSON.stringify({ a, b }));
}

describe.skipIf(!existsSync(executable))('План стыков по эскизу из Rust', () => {
  it('отказывает по заголовку чужого профиля до чтения повреждённого документа', async () => {
    const source = await sketch(), ref = makeWorkshopB3dFixture().subarray(0, -10);
    assert.throws(() => planAssembly(source, ref, { version: 1, referenceSha256: hash(ref) }),
      { statusCode: 422, message: /заголов.*10\.13/iu });
  });

  it('показывает фактические имена обеих плит эскиза с цветом и технические названия в образце', async () => {
    const source = await sketch();
    const ref = makeAssemblyFixture({ edit(model) {
      nativeChild(model.children[0], 'Mat')!.value = 'ЛДСП 18 мм';
      nativeChild(model.children[1], 'Mat')!.value = 'МДФ 18';
    } });
    const plan = planAssembly(source, ref, { version: 1, referenceSha256: hash(ref) });
    assert.equal(plan.samples[0].faceMaterial, 'ЛДСП 18 мм');
    assert.equal(plan.samples[0].edgeMaterial, 'МДФ 18');
    for (const pair of plan.pairs) {
      assert.equal(pair.faceMaterial, 'Эскиз oak #c59b6d');
      assert.equal(pair.edgeMaterial, 'Эскиз oak #c59b6d');
    }
  });

  it('не выводит контактные данные и произвольный текст из названий материалов образца', async () => {
    const source = await sketch();
    for (const name of ['Заказ Тестов +000 00 000 00 00', 'ЛДСП Тестов Тест Тестович', 'Эскиз Тестов #abcdef',
      'МДФ 0000000000', 'Тестов Тест Тестович', 'test@example.org']) {
      const ref = makeAssemblyFixture({ edit(model) {
        nativeChild(model.children[0], 'Mat')!.value = name;
        nativeChild(model.children[1], 'Mat')!.value = name;
      } });
      const plan = planAssembly(source, ref, { version: 1, referenceSha256: hash(ref) });
      assert.equal(plan.samples[0].faceMaterial, 'Сверьте в БАЗИСе');
      assert.equal(plan.samples[0].edgeMaterial, 'Сверьте в БАЗИСе');
      assert.ok(!JSON.stringify(plan).includes(name));
    }
  });

  it('оставляет выбор за оператором и сверяет оба файла до установки', async () => {
    const source = await sketch(), ref = makeAssemblyFixture();
    const first = { version: 1 as const, referenceSha256: hash(ref) };
    const plan = planAssembly(source, ref, first);
    assert.equal(plan.samples.length, 1);
    assert.equal(plan.samples[0].fastId, 1122);
    close(plan.samples[0].entry, [52, 40, 18]);
    assert.equal(plan.pairs.length, 4);
    assert.ok(plan.pairs.every(p => Math.abs(p.lengthMm - 404) < 1e-8));
    assert.deepEqual(plan.placements, []);
    assert.deepEqual(plan.mounts, []);
    assert.ok(plan.issues.length);
    assert.throws(() => planAssembly(source, ref, { ...first, sketchSha256: hash(ref) }), invalid);
    assert.throws(() => planAssembly(source, ref, { ...first, referenceSha256: hash(source.bytes) }), invalid);
  });

  it('скрывает путь в материале и различает обязательную сетку и доступные измерения', async () => {
    const source = await sketch();
    const ref = makeAssemblyFixture({ mesh: false, edit(model) {
      nativeChild(model.children[0], 'Mat')!.value = 'X:\\hidden\\folder';
      nativeChild(model.children[1], 'Mat')!.value = 'Сосна 18';
    } });
    const plan = planAssembly(source, ref, { version: 1, referenceSha256: hash(ref) });
    assert.equal(plan.samples[0].hasMesh, false);
    assert.equal(plan.samples[0].faceMaterial, 'Сверьте в БАЗИСе');
    assert.equal(plan.samples[0].edgeMaterial, 'Сосна 18');
    assert.ok(!JSON.stringify(plan).includes('hidden'));
  });

  it('сохраняет ненулевое начало THole, оба направления, общий поворот образца и обе вторичные оси', async () => {
    const source = await sketch();
    for (const secondaryStart of ['face', 'edge'] as const) {
      const ref = makeAssemblyFixture({ secondaryStart, originZ: 2, edit(model) {
        // Поворот всего эталона на 180 градусов вокруг Y.
        for (const node of model.children) {
          const t = nativeChild(node, 'Trans')!;
          const [x, y, z, w] = ['Rx', 'Ry', 'Rz', 'Rw'].map(k => Number(nativeChild(t, k)!.value));
          for (const [k, v] of Object.entries({ X: 250 - Number(nativeChild(t, 'X')!.value),
            Z: -Number(nativeChild(t, 'Z')!.value), Rx: z, Ry: w, Rz: -x, Rw: -y })) nativeChild(t, k)!.value = v;
        }
      } });
      const job = { ...query, sketchSha256: hash(source.bytes), referenceSha256: hash(ref) };
      const result = planAssembly(source, ref, job);
      assert.deepEqual(result.issues, []);
      assert.equal(result.samples[0].secondaryStart, secondaryStart);
      assert.equal(result.mounts.length, 4);
      assert.equal(new Set(result.mounts.map(m => m.ownerUid)).size, 4);
      result.placements.forEach(({ entry, ownerUid }, i) => {
        const { frame, ownerUid: uid } = result.mounts[i];
        assert.equal(uid, ownerUid);
        close(entry, [i < 2 ? 20 : 620, i < 2 ? 9 : 731, i % 2 ? 410 - offsets.endMm : 6 + offsets.startMm]);
        close(framePoint(frame, [0, 0, 2]), entry);
        close(framePoint(frame, [0, 0, -16]), [i < 2 ? 38 : 602, entry[1], entry[2]]);
      });
      const one = planAssembly(source, ref, { ...job, offsets: { startMm: 50 } });
      assert.equal(one.placements.length, 2);
    }
  });

  it('отмеряет глубину поперёк стола с учётом стороны и яруса тумбы', async () => {
    const ref = makeAssemblyFixture();
    for (const pedestal of ['left', 'right']) {
      const recipe = { kind: 'desk', name: 'Пробный стол', size: [1710, 770, 1280], top: 'flush',
        desk: { pedestal, pedestalWidth: 470, perpendicular: true, support: 'panel', topDepth: 690 },
        bands: Array.from({ length: 2 }, () => ({ columns: [{ type: 'open' }] })), carcassThicknessMm: 18 };
      const spec = JSON.parse(JSON.stringify(recipeSpec(recipe)));
      const source = await exportApprovalSketch({ spec, recipe, scene: compile(spec) }, b3dExport(executable));
      const cabinetId = pedestal + '.b1';
      const target = { cabinetId, faceId: cabinetId + '.left', edgeId: cabinetId + '.base' };
      const job = { ...query, sketchSha256: hash(source.bytes), referenceSha256: hash(ref), targets: [target] };
      const { placements, mounts, pairs, issues } = planAssembly(source, ref, job);
      assert.deepEqual(issues, []);
      assert.equal(pairs.length, 8);
      assert.equal(placements.length, 2);
      const sign = pedestal === 'left' ? 1 : -1;
      for (const [i, { entry }] of placements.entries()) {
        const depth = i ? 470 - offsets.endMm : 4 + offsets.startMm;
        const x = sign > 0 ? depth : 1710 - depth, z = sign > 0 ? 1280 : 0;
        close(entry, [x, entry[1], z]);
        close(framePoint(mounts[i].frame, [0, 0, -18]), [x, entry[1], z - sign * 18]);
      }
      const mixed = { ...target, edgeId: pedestal + '.b2.base' };
      assert.deepEqual(planAssembly(source, ref, { ...job, targets: [target, mixed] }).placements, []);
    }
  });

  it('блокирует весь набор при подмене одной пары, образца, толщины, при отсутствии сетки и неверном отступе', async () => {
    const source = await sketch();
    function reject(ref: Buffer, changes: Partial<AssemblyQuery>, reason: RegExp) {
      const result = planAssembly(source, ref, {
        ...query, sketchSha256: hash(source.bytes), referenceSha256: hash(ref), ...changes,
      });
      assert.deepEqual(result.mounts, []);
      assert.deepEqual(result.placements, []);
      assert.match(result.issues.join(' '), reason);
    }
    reject(makeAssemblyFixture({ thickness: 16 }), {}, /толщин/iu);
    reject(makeAssemblyFixture({ mesh: false }), {}, /сетк/iu);
    const ref = makeAssemblyFixture();
    reject(ref, { targets: [left, { ...right, cabinetId: 'other' }] }, /стык/iu);
    reject(ref, { targets: [left, { ...right, edgeId: 'oak.shelf' }] }, /стык/iu);
    reject(ref, { sample: { ...sample, edgeUid: sample.faceUid, faceUid: sample.edgeUid } }, /образ/iu);
    reject(ref, { offsets: { startMm: 500 } }, /отступ/iu);
    reject(ref, { offsets: { startMm: 201, endMm: 203 } }, /отступ/iu);
  });
});
