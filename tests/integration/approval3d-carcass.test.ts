import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readApproval } from '../../packages/web-model/src/approval-b3d-model.js';
import { nativeProperties, nativeValue } from '../../packages/web-model/src/native-artifact.js';
import { inspect, type ApprovalScene } from '../../scripts/approval3d/geometry.mjs';
import { cadWebEnabled, useCadWebFixture } from './cad-web-fixture.js';

const dimensions = { width: 600, height: 720, depth: 440 };
const recipe = {
  kind: 'case', name: 'Комод', size: [600, 720, 440], handle: 'none',
  view: { azimuth: 0.6, elevation: 0.3 },
  bands: [{ columns: [{ type: 'drawers', count: 2 }] }],
};
const control = {
  id: 'cover', source: 'confirmed', label: 'Замер крышки сотрудником', axis: 'x', mm: 600,
  from: { part: 'top', edge: 'min' }, to: { part: 'top', edge: 'max' },
};
const cabinet = { id: 'case', sections: [{ rows: [{ kind: 'open', shelves: 1 }] }] };
const spec = { name: 'Стеллаж', size: recipe.size, cabinets: [cabinet] };
const thickness = (carcassThicknessMm: number) => ({ carcassThicknessMm });
const base = (project: { id: string; currentId: string }) => ({ projectId: project.id, baseRevisionId: project.currentId });
const part = (scene: ApprovalScene, id: string) => scene.parts.find(item => item.id === id)!;

function checkChest(scene: ApprovalScene, mm: number) {
  expect(inspect(scene)).toMatchObject({ ok: true, overallSize: recipe.size });
  const opening = 600 - mm * 2;
  for (const [key, x] of [['left', mm / 2], ['right', 600 - mm / 2]] as const) {
    const wall = part(scene, 'unit.b1.' + key);
    expect(wall.center[0]).toBe(x);
    expect(wall.size[0]).toBe(mm);
  }
  for (const key of ['top', 'base']) expect(part(scene, 'unit.b1.' + key).size.slice(0, 2)).toEqual([opening, mm]);
  expect(part(scene, 'top').size[1]).toBe(24);
  expect(part(scene, 'unit.b1.back').size[2]).toBe(4);
  for (const id of ['unit.b1.s1.r1', 'unit.b1.s1.r2']) {
    expect(part(scene, id + '.face').size[2]).toBe(18);
    expect(part(scene, id + '.bottom').size.slice(0, 2)).toEqual([opening - 26, 6]);
    expect(part(scene, id + '.left').size[0]).toBe(12);
  }
}

describe.skipIf(!process.env.BAZIS_WEB_TEST_DATABASE_URL)('Толщина корпуса через HTTP и PostgreSQL', () => {
  const { resources, callPlannerModel, nativeExportCount } = useCadWebFixture();
  let images: object[];
  beforeAll(async () => {
    vi.stubEnv('PERO_CONSTRUCTION_INDEX', '');
    const png = await sharp({ create: { width: 48, height: 36, channels: 3, background: '#8b5431' } }).png().toBuffer();
    images = [{ name: 'Комод.png', mime: 'image/png', data: png.toString('base64') }];
  });
  afterAll(() => { vi.unstubAllEnvs(); });

  function request(path: string, body?: object, headers: Record<string, string> = { cookie: resources().alice }, key = randomUUID()) {
    return fetch(resources().httpOrigin + '/api/web/approval3d/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { ...headers, ...(body && { 'Content-Type': 'application/json', 'Idempotency-Key': key }) },
      body: body && JSON.stringify(body),
    });
  }

  async function project(path: string, body?: object, key = randomUUID()) {
    const response = await request(path, body, undefined, key);
    const data = await response.json();
    expect(response.status, data.error).toBe(200);
    return data.project;
  }

  it('пересчитывает старый рецепт с 18 на 16 и обратно, сохраняет отделку, привязки и историю', async () => {
    const first = await project('turn', { importRecipe: { ...recipe, controlDimensions: [control] }, requirements: dimensions });
    const path = 'projects/' + first.id;
    expect(first.revision.requirements).toEqual(dimensions);
    checkChest(first.revision.scene, 18);
    const painted = await project('turn', { ...base(first), instruction: 'Перекрась фасад верхнего ящика в #abcdef' });
    const original: ApprovalScene = painted.revision.scene;
    const face = 'unit.b1.s1.r2.face';
    expect(original.materials[part(original, face).material].color.toLowerCase()).toBe('#abcdef');
    const key = randomUUID();
    const change = { ...base(painted), requirements: thickness(16) };
    const thin = await project('turn', change, key);
    expect(thin.revision.carcass).toEqual({ thicknessMm: 16, panelCount: 4 });
    expect(thin.revision.requirements).toEqual({ ...dimensions, ...thickness(16) });
    expect(thin.revision.actual).toEqual(first.revision.actual);
    expect(thin.revision.actual).not.toHaveProperty('carcassThicknessMm');
    const scene: ApprovalScene = thin.revision.scene;
    checkChest(scene, 16);
    expect(scene.controlDimensions).toEqual([control]);
    expect(scene.view).toEqual(recipe.view);
    expect(scene.dimensionSources).toEqual(original.dimensionSources);
    expect(scene.motions).toEqual(original.motions);
    expect(scene.materials).toEqual(original.materials);
    expect(scene.parts.map(item => item.id)).toEqual(original.parts.map(item => item.id));
    for (const id of [face, 'unit.b1.s1.r1.face', 'unit.b1.back', 'top']) expect(part(scene, id)).toEqual(part(original, id));

    expect((await project('turn', change, key)).revision).toEqual(thin.revision);
    expect((await request('turn', { ...change, requirements: thickness(18) }, undefined, key)).status).toBe(409);
    const restored = await project('turn', { ...base(thin), requirements: thickness(18) });
    expect(restored.revision.scene.parts).toEqual(original.parts);
    expect(restored.revision.carcass).toEqual({ thicknessMm: 18, panelCount: 4 });
    const branch = await project('turn', { ...base(thin), requirements: { ...thickness(16.125), height: 780 } });
    expect(branch.revision).toMatchObject({
      number: 5, carcass: { thicknessMm: 16.125, panelCount: 4 }, actual: { ...dimensions, height: 780 },
      scene: { controlDimensions: [control] },
    });
    expect(part(branch.revision.scene, 'unit.b1.base').size.slice(0, 2)).toEqual([567.75, 16.125]);
    for (const prior of [first, painted, thin, restored])
      expect((await project(path + '?revisionId=' + prior.currentId)).revision).toEqual(prior.revision);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it.each([true, false])('применяет замер сотрудника по фото и меняет только толщину без повторного вызова ИИ, quick=%s', async quick => {
    const observation = quick ? { ...recipe, ...thickness(25) } : { spec: { ...spec, cabinets: [{ ...cabinet, thickness: 25 }] } };
    callPlannerModel.mockResolvedValue({ role: 'assistant', content: JSON.stringify(observation) });
    const first = await project('turn', { images, quick, requirements: { ...dimensions, ...thickness(16) } });
    const next = await project('turn', { ...base(first), quick, requirements: thickness(18) });
    const path = 'projects/' + first.id;
    for (const [version, mm] of [[first, 16], [next, 18]] as const) {
      const { revision } = await project(path + '?revisionId=' + version.currentId);
      expect(revision).toEqual(version.revision);
      expect(revision.requirements).toEqual({ ...dimensions, ...thickness(mm) });
      expect(revision.actual).toEqual(first.revision.actual);
      expect(revision.carcass).toEqual({ thicknessMm: mm, panelCount: quick ? 4 : 5 });
      if (quick) checkChest(revision.scene, mm);
      else expect(part(revision.scene, 'case.s1.r1.shelf1').size.slice(0, 2)).toEqual([600 - 2 * mm, mm]);
    }
    const replaced = await request('turn', { ...base(next), images, quick, requirements: thickness(16) });
    expect(replaced.status).toBe(422);
    expect((await project(path)).revisions).toHaveLength(2);
    expect(callPlannerModel).toHaveBeenCalledTimes(1);
  });

  it('не записывает догадку ИИ в рецепт и позволяет подтвердить значение без смены габаритов', async () => {
    callPlannerModel.mockResolvedValue({ role: 'assistant', content: JSON.stringify({ ...recipe, ...thickness(25) }) });
    const first = await project('turn', { images, quick: true });
    expect(first.revision.requirements).toBeUndefined();
    expect(first.revision.carcass).toEqual({ thicknessMm: 18, panelCount: 4 });
    const changed = await project('turn', { ...base(first), instruction: 'Измени толщину корпуса на 16,5 мм' });
    expect(changed.revision.requirements).toEqual(thickness(16.5));
    checkChest(changed.revision.scene, 16.5);
    const { rows } = await resources().pool.query(`
      SELECT spec -> '_approvalRecipe' AS recipe, spec -> '_approvalRequirements' AS requirements
      FROM cad_approval3d_revisions WHERE project_id=$1 ORDER BY number
    `, [first.id]);
    expect(rows[0].recipe).not.toHaveProperty('carcassThicknessMm');
    expect(rows[0].requirements).toBeNull();
    expect(rows[1].recipe).toMatchObject(thickness(16.5));
    expect(rows[1].requirements).toEqual(thickness(16.5));
    expect(callPlannerModel).toHaveBeenCalledTimes(1);
  });

  it('пересчитывает загруженный корпус с полкой и отклоняет неявную замену новым файлом', async () => {
    const first = await project('turn', { importSpec: spec });
    const thin = await project('turn', { ...base(first), requirements: thickness(16) });
    expect(thin.revision.carcass).toEqual({ thicknessMm: 16, panelCount: 5 });
    expect(part(thin.revision.scene, 'case.s1.r1.shelf1').size.slice(0, 2)).toEqual([568, 16]);
    for (const body of [
      { importSpec: spec },
      { importSpec: spec, requirements: thickness(18) },
      { importSpec: { ...spec, cabinets: [{ ...cabinet, thickness: 16 }], members: [] } },
    ]) expect((await request('turn', { ...base(thin), ...body })).status).toBe(422);
    expect(await project('projects/' + first.id)).toEqual(thin);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('отклоняет конфликт, неверный тип и недоказуемый замер до записи и обращения к ИИ', async () => {
    const before = await (await request('projects')).json();
    const requirements = thickness(16);
    for (const carcassThicknessMm of [null, 0, '16', false, -1, 1_000_001]) {
      const response = await request('turn', { images, requirements: { carcassThicknessMm } });
      expect(response.status).toBe(400);
    }
    for (const body of [
      { images, instruction: 'Корпус из ЛДСП 18 мм' },
      { importRecipe: recipe },
      { importSpec: spec },
      { importSpec: { name: 'Плита', size: [16, 720, 440], parts: [
        { id: 'case.left', name: 'Боковина', material: 'oak', min: [0, 0, 0], size: [16, 720, 440] },
      ] } },
    ]) expect((await request('turn', { ...body, requirements })).status).toBe(422);
    expect(await (await request('projects')).json()).toEqual(before);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('сверяет сцену старого spec с исходной схемой до первого подтверждения толщины', async () => {
    const first = await project('turn', { importSpec: spec });
    const other = await project('turn', { importSpec: { ...spec, size: [900, 720, 440] } });
    const { pool } = resources();
    const replaced = await pool.query(`
      UPDATE cad_approval3d_revisions SET scene=(SELECT scene FROM cad_approval3d_revisions WHERE id=$2)
      WHERE id=$1 AND NOT (spec ? '_approvalRecipe') AND NOT (spec ? '_approvalRequirements')
    `, [first.currentId, other.currentId]);
    expect(replaced.rowCount).toBe(1);
    const response = await request('turn', { ...base(first), requirements: thickness(16) });
    expect(response.status).toBe(422);
    const { rows } = await pool.query('SELECT id FROM cad_approval3d_revisions WHERE project_id=$1', [first.id]);
    expect(rows).toEqual([{ id: first.currentId }]);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('сверяет дробный замер с латинским обозначением миллиметров до обращения к ИИ', async () => {
    const before = await (await request('projects')).json();
    const response = await request('turn', {
      images, quick: true, instruction: 'Толщина корпуса 16,5mm', requirements: thickness(16),
    });
    expect(response.status).toBe(422);
    expect(callPlannerModel).not.toHaveBeenCalled();
    expect(await (await request('projects')).json()).toEqual(before);
  });

  it('отклоняет изменение подтверждённого просвета и невозможное сечение без новой редакции', async () => {
    const opening = {
      ...control, label: 'Просвет', mm: 564,
      from: { part: 'unit.b1.left', edge: 'max' }, to: { part: 'unit.b1.right', edge: 'min' },
    };
    const first = await project('turn', { importRecipe: { ...recipe, controlDimensions: [opening] } });
    for (const mm of [16, 300]) expect((await request('turn', { ...base(first), requirements: thickness(mm) })).status).toBe(422);
    expect(await project('projects/' + first.id)).toEqual(first);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('оставляет гостю геометрию выбранной редакции, закрывает чужое изменение и скачивание', async () => {
    const first = await project('turn', { importRecipe: recipe });
    const thin = await project('turn', { ...base(first), requirements: thickness(16) });
    const latest = await project('turn', { ...base(thin), requirements: thickness(18) });
    const path = 'projects/' + first.id;
    const share = await request(path + '/share', { revisionId: thin.currentId });
    expect(share.status).toBe(200);
    const guest = { 'x-pero-approval-token': (await share.json()).token };
    const response = await request('guest', undefined, guest);
    expect(response.status).toBe(200);
    const view = await response.json();
    expect(view.number).toBe(2);
    checkChest(view.scene, 16);
    expect(JSON.stringify(view)).not.toMatch(/carcass|thicknessMm|panelCount|members|_approval|requirements|revisions/iu);
    const exports = nativeExportCount();
    // В этой фикстуре деморежим выключен, поэтому его cookie не открывает сеанс.
    const denied: [Record<string, string>, number][] = [
      [{}, 401], [guest, 401], [{ cookie: resources().bob }, 404], [{ cookie: 'pero_web_demo=1' }, 401],
    ];
    for (const [headers, status] of denied) {
      expect((await request(path, undefined, headers)).status).toBe(status);
      expect((await request('turn', { ...base(thin), requirements: thickness(19) }, headers)).status).toBe(status);
      expect((await request(path + '/revisions/' + thin.currentId + '/sketch.b3d', undefined, headers)).status).toBe(status);
    }
    expect(nativeExportCount()).toBe(exports);
    expect(await project(path)).toEqual(latest);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it.skipIf(!cadWebEnabled)('сверяет толщину всех четырёх плит в B3D выбранной ранней редакции и текущей', async () => {
    const first = await project('turn', { importRecipe: recipe });
    const thin = await project('turn', { ...base(first), requirements: thickness(16) });
    const restored = await project('turn', { ...base(thin), requirements: thickness(18) });
    for (const [version, mm] of [[thin, 16], [restored, 18]] as const) {
      const file = await request('projects/' + version.id + '/revisions/' + version.currentId + '/sketch.b3d');
      expect(file.status).toBe(200);
      expect(file.headers.get('x-pero-sketch-revision')).toBe(version.currentId);
      const { members } = readApproval(Buffer.from(await file.arrayBuffer()), 'measurement');
      const panels = [...members.values()].filter(({ node }) => nativeProperties(node).has('PERO_PANEL_ID'));
      for (const key of ['left', 'right', 'top', 'base']) {
        const matches = panels.filter(({ node }) => nativeProperties(node).get('PERO_PANEL_ID') === 'unit.b1.' + key);
        expect(matches).toHaveLength(1);
        const { node, parent } = matches[0];
        expect(nativeValue(node, 'Type')).toBe(4002);
        expect(nativeValue(node, 'Thick')).toBe(mm);
        expect(nativeProperties(members.get(parent!)!.node).get('PERO_GROUP_ID')).toBe('fixed');
      }
    }
  });

  it.each(['position', 'thickness', 'recipe', 'requirements'])('подмена %s блокирует чтение, пересчёт и выгрузку', async field => {
    const first = await project('turn', {
      importRecipe: { ...recipe, ...thickness(16) },
      ...(field === 'requirements' && { requirements: thickness(16) }),
    });
    const scene: ApprovalScene = first.revision.scene;
    const index = scene.parts.findIndex(item => item.id === 'unit.b1.left');
    expect(index).toBeGreaterThanOrEqual(0);
    const { rowCount } = await resources().pool.query(`
      UPDATE cad_approval3d_revisions SET
        scene = CASE WHEN $2='position' THEN jsonb_set(scene, ARRAY['parts',$3,'center','0'], '9')
                     WHEN $2='thickness' THEN jsonb_set(scene, ARRAY['parts',$3,'size','0'], '18') ELSE scene END,
        spec = CASE WHEN $2='recipe' THEN jsonb_set(spec, '{_approvalRecipe,carcassThicknessMm}', '18')
                    WHEN $2='requirements' THEN jsonb_set(spec, '{_approvalRequirements,carcassThicknessMm}', '18') ELSE spec END
      WHERE id=$1
    `, [first.currentId, field, String(index)]);
    expect(rowCount).toBe(1);
    const path = 'projects/' + first.id;
    const exports = nativeExportCount();
    expect((await request(path)).status).toBe(422);
    expect((await request('turn', { ...base(first), requirements: thickness(18) })).status).toBe(422);
    const file = await request(path + '/revisions/' + first.currentId + '/sketch.b3d');
    expect(file.status).toBe(422);
    expect(file.headers.has('content-disposition')).toBe(false);
    expect(nativeExportCount()).toBe(exports);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });
});
