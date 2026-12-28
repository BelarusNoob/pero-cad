import assert from 'node:assert/strict';
import { it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Approval3dAssemblyMap } from '../../apps/web/src/Approval3dAssemblyMap.js';
import { jointView, projectPair } from '../../apps/web/src/approval3d-assembly-map.js';
import type { AssemblyReport, AssemblyPair } from '../../apps/web/src/approval3d-assembly-api.js';
import type { ApprovalScene } from '../../scripts/approval3d/geometry.mjs';

type Point = [number, number, number];
function fixture(right = false, rotated = false, nested = false) {
  // Корпус с несовпадающими задними краями плит. Модель повёрнута вокруг Y, затем сдвинута.
  const world = (x: number, y: number, z: number): Point => rotated ? [z - 70, y + 25, 800 - x] : [x, y, z];
  const sign = right ? -1 : 1;
  const outside = right ? 460 : 0;
  const thickness = 18.25;
  const y = right ? 620 - thickness / 2 : thickness / 2;
  const plate = (id: string, center: Point, size: Point) => ({
    id, name: id, center, size, rotation: [0, rotated ? Math.PI / 2 : 0, 0] as Point, material: 'board',
  });
  const scene: ApprovalScene = {
    name: 'Пробный стык', assumptions: [], questions: [], motions: [], materials: {}, size: [460, 620, 520],
    dimensionSources: { width: 'confirmed', height: 'confirmed', depth: 'confirmed' },
    parts: [plate('a', world(outside + sign * thickness / 2, 310, 260), [thickness, 620, 520]),
      plate('b', world(230, y, 290), [423.5, thickness, 460])],
  };
  const pair: AssemblyPair = { cabinetId: 'box', faceId: 'a', faceUid: 2, edgeId: 'b', edgeUid: 3,
    faceRole: right ? 'right' : 'left', edgeRole: right ? 'top' : 'base', lengthMm: 460,
    faceMaterial: 'board', edgeMaterial: 'board' };
  const placements = [87.375, 461.5].map((z, i) => ({
    ownerUid: i + 4, faceUid: pair.faceUid, edgeUid: pair.edgeUid, entry: world(outside, y, z),
    sample: { ownerUid: 9, faceUid: 7, edgeUid: 8 },
  }));
  const safety = { releaseAllowed: false, connectionsVerified: false, physicalDrillingVerified: false,
    materialCompatibilityVerified: false, referenceSha256: '', revisionId: '', decisionId: '' } as const;
  const report: AssemblyReport = {
    ...safety, version: 1, kind: 'approval-assembly', status: 'review', parts: 2, motions: 0,
    sketchSha256: '', dimensions: { width: 460, height: 620, depth: 520 }, carcassThicknessMm: thickness,
    samples: [], limitations: [], issues: [], pairs: [pair], placements,
    joints: { ...safety, status: 'matched', message: '', checked: 2, expected: 2, candidateSha256: '',
      uncheckedContacts: [], placements: placements.map(p => ({
        ...p, status: 'matched', hasMesh: true, materialNames: { face: 'same', edge: 'same' },
        measurement: { entry: p.entry, direction: rotated ? [0, 0, -sign] : [sign, 0, 0],
          secondaryStart: nested ? 'face' : 'edge',
          face: { entry: [42, 44, 0], exit: [42, 44, thickness], thicknessMm: thickness,
            depthMm: thickness, diameterMm: 7.25 },
          edge: { entry: [0, 44, thickness / 2], exit: [32.625, 44, thickness / 2],
            thicknessMm: thickness, depthMm: 32.625, diameterMm: 4.875 } },
      })) },
  };
  return { scene, report };
}

const close = (x: number, y: number) => assert.ok(Math.abs(x - y) < 1e-8, x + ' ≠ ' + y);
for (const right of [false, true]) for (const rotated of [false, true]) {
  it('показывает вход снаружи и отступы по общей глубине, ' +
      (right ? 'справа' : 'слева') + (rotated ? ' после поворота' : ''), () => {
    const { scene, report } = fixture(right, rotated);
    const first = jointView(scene, report, 0)!;
    const second = jointView(scene, report, 1)!;
    close(first.rear, 27.375);
    close(first.front, 432.625);
    close(second.rear, 401.5);
    close(second.front, 58.5);
    const dim = rotated ? 2 : 0;
    const scale = right === rotated ? 1 : -1;
    const start = report.placements[0].entry[dim];
    close(first.seam[dim], start + scale * 18.25);
    close(first.finish[dim], start + scale * 50.875);
    assert.deepEqual(first.second, first.seam);
    const view = projectPair(first, false);
    assert.equal(view.marks.length, 2);
    assert.equal(view.faces.length, 6);
    assert.equal(view.marks[0].x < view.marks[1].x, !right);
    assert.equal(view.finish.x > view.marks[0].x, !right);
    const zoom = projectPair(second, true);
    assert.ok(zoom.scale > view.scale);
    close(zoom.marks[1].x, zoom.width / 2);
    close(zoom.marks[1].y, zoom.height / 2);
  });
}

it('начинает вложенную ось на наружной пласти и единожды учитывает толщину', () => {
  const { scene, report } = fixture(true, true, true);
  const view = jointView(scene, report, 1)!;
  assert.deepEqual(view.second, report.placements[1].entry);
  assert.deepEqual(view.finish, [391.5, 635.875, 390.875]);
  assert.equal(view.secondLength, 50.875);
  assert.equal(view.remaining, 390.875);
});

it('не показывает непроверенные, отсутствующие или противоречивые координаты', () => {
  const { scene, report } = fixture();
  assert.equal(jointView(scene, { ...report, status: 'incomplete' }, 0), undefined);
  assert.equal(jointView(scene, report, 2), undefined);
  const check = report.joints!.placements[0];
  assert.ok(check.status === 'matched');
  check.measurement.direction[0] = -1;
  assert.equal(jointView(scene, report, 0), undefined);
});

it('открывает первую точку с разрезом, точными участками, названием пары и доступной навигацией', () => {
  const markup = renderToStaticMarkup(createElement(Approval3dAssemblyMap, fixture()));
  for (const label of ['Левая боковина и дно', 'Следующее крепление', 'Предыдущее крепление', 'Приблизить',
    '27,375 мм', '432,625 мм', '7,25 мм', '4,875 мм', '32,625 мм', '18,25 мм', 'Разрез'])
    assert.ok(markup.includes(label), label);
  assert.ok(!/NaN|Infinity|undefined/u.test(markup));
});

it('помечает приближение после поворота и оставляет исходные числа в раскрываемой части', () => {
  const data = fixture(false, true, true);
  const check = data.report.joints!.placements[0];
  assert.ok(check.status === 'matched');
  check.measurement.face.depthMm = 18.24999999999997;
  const markup = renderToStaticMarkup(createElement(Approval3dAssemblyMap, data));
  assert.match(markup, /≈ 18,25 мм/u);
  assert.match(markup, /Без округления/u);
  assert.match(markup, /18,24999999999997 мм/u);
  assert.match(markup, /Крепление 2\. Сзади/u);
});
