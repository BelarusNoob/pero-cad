import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as models from '../../apps/api/src/web/approval3d-model-runtime.js';
import * as transport from '../../apps/api/src/web/approval3d-model-transport.js';
import { envelopeSample, makeEnvelopeFixture, manualEnvelope } from '../../packages/web-model/tests/approval-b3d-assembly-envelope-fixture.js';
import { readApproval } from '../../packages/web-model/src/approval-b3d-model.js';
import { nativeProperties, nativeValue } from '../../packages/web-model/src/native-artifact.js';
import type { ApprovalScene } from '../../scripts/approval3d/geometry.mjs';
import { cadWebEnabled, useCadWebFixture } from './cad-web-fixture.js';

const recipe = {
  kind: 'case', name: 'Учебный комод', size: [670, 790, 520], handle: 'knob',
  bands: [{ columns: [{ type: 'drawers', count: 2 }] }],
};
const overlay = { bottom: 'overlay', wallMm: 15, bottomMm: 9, gapMm: 12, depthMm: 370, travelMm: 320, riseMm: 0 };
const inset = { bottom: 'insetRear', wallMm: 14, bottomMm: 13, gapMm: 9, depthMm: 380, travelMm: 345, riseMm: 10 };
const instruction = 'Все ящики: стенки 14 мм, дно вкладное 13 мм, подъём дна 10 мм, зазор сбоку 9 мм, глубина короба 380 мм, ход 345 мм';
const requirements = { drawerBox: inset };
const base = (project: { id: string; currentId: string }) => ({ projectId: project.id, baseRevisionId: project.currentId });
const sketch = (project: { id: string; currentId: string }) => 'projects/' + project.id + '/revisions/' + project.currentId + '/sketch.b3d';
const part = (scene: ApprovalScene, suffix: string) => scene.parts.find(item => item.id === 'unit.b1.s1.r1.' + suffix);
const outside = (scene: ApprovalScene) => scene.parts.filter(p => !p.motion || p.role === 'handle' || p.id.endsWith('.face'));

describe.skipIf(!process.env.BAZIS_WEB_TEST_DATABASE_URL)('Короба всех ящиков через HTTP и PostgreSQL', () => {
  const profileId = 'openai:gpt-6.3-astra';
  let images: object[];
  beforeAll(async () => {
    const config = models.approvalProfileConfig({
      PERO_APPROVAL3D_PROFILES: profileId, PERO_APPROVAL3D_PROFILE_OWNERS: 'alice',
      PERO_APPROVAL3D_OPENAI_API_KEY: 'mock', PERO_APPROVAL3D_OPENAI_MAX_CALLS: '80',
      PERO_APPROVAL3D_OPENAI_BASE_URL: 'https://api.openai.com/v1',
    });
    const create = models.createApprovalModels;
    vi.spyOn(models, 'createApprovalModels').mockImplementation(pool => create(pool, config));
    vi.stubEnv('PERO_CONSTRUCTION_INDEX', '');
    const png = await sharp({ create: { width: 49, height: 37, channels: 3, background: '#875123' } }).png().toBuffer();
    images = [{ name: 'Комод.png', mime: 'image/png', data: png.toString('base64') }];
  });
  const { resources, callPlannerModel, nativeExportCount } = useCadWebFixture({
    allowed: owner => owner === 'employee:alice',
    read: async (_owner, thicknessMm) => {
      if (thicknessMm !== 18) return;
      const reference = Buffer.from(makeEnvelopeFixture(18));
      return {
        id: 'example-18', label: 'Учебный узел', indexSha256: 'a'.repeat(64), thicknessMm, reference,
        referenceSha256: createHash('sha256').update(reference).digest('hex'), sample: envelopeSample,
        offsets: { startMm: 55, endMm: 45 }, envelope: manualEnvelope,
      };
    },
  });
  afterAll(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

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

  it('меняет короба по сообщению и форме на выбранной ветке, сохраняет окраску, ручки и движение при пересчёте', async () => {
    const first = await project('turn', { importRecipe: recipe, requirements: { width: 670 } });
    expect(first.revision.canEditDrawerBox).toBe(true);
    const painted = await project('turn', { ...base(first), instruction: 'Перекрась фасад верхнего ящика в #34567a' });
    const key = randomUUID();
    const change = { ...base(painted), requirements: { width: 670 }, instruction };
    const next = await project('turn', change, key);
    expect(await project('turn', change, key)).toEqual(next);
    expect((await request('turn', { ...change, instruction: instruction.replace('345', '330') }, undefined, key)).status).toBe(409);
    expect(next.revision.requirements).toEqual({ width: 670, ...requirements });
    expect(next.revision.actual).toEqual(first.revision.actual);
    expect(next.revision.scene.materials).toEqual(painted.revision.scene.materials);
    expect(outside(next.revision.scene)).toEqual(outside(painted.revision.scene));
    expect(next.revision.changes).toMatchObject({ added: 0, removed: 2, finish: 0 });
    for (const motion of next.revision.scene.motions) expect(motion.delta).toEqual([0, 0, 345]);
    expect(part(next.revision.scene, 'front')).toBeUndefined();
    expect(part(next.revision.scene, 'left')?.size).toEqual([14, 180, 380]);
    const recolored = await project('turn', { ...base(next), instruction: 'Перекрась фасад верхнего ящика в #123456' });
    const wider = await project('turn', { ...base(recolored), requirements: { width: 705, carcassThicknessMm: 17 } });
    expect(wider.revision.requirements).toEqual({ ...requirements, width: 705, carcassThicknessMm: 17 });
    expect(part(wider.revision.scene, 'bottom')?.size).toEqual([705 - 34 - 18 - 28, 13, 366]);
    expect(wider.revision.scene.motions).toEqual(next.revision.scene.motions);
    const branch = await project('turn', { ...base(next), requirements: { drawerBox: { ...overlay, heightMm: 120 } } });
    expect(outside(branch.revision.scene)).toEqual(outside(next.revision.scene));
    expect(part(branch.revision.scene, 'front')?.size).toEqual([670 - 36 - 24 - 30, 120, 15]);
    for (const item of [first, painted, next, wider]) {
      const prior = await project('projects/' + item.id + '?revisionId=' + item.currentId);
      expect(prior.revision).toEqual(item.revision);
    }
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('подтверждает явный профиль из рецепта и показывает гостю только выбранную геометрию', async () => {
    const first = await project('turn', { importRecipe: { ...recipe, ...requirements } });
    expect(first.revision.requirements).toEqual(requirements);
    const changed = await project('turn', { ...base(first), requirements: { drawerBox: overlay } });
    const path = 'projects/' + first.id;
    const share = await request(path + '/share', { revisionId: first.currentId });
    const guest = { 'x-pero-approval-token': (await share.json()).token };
    const view = await (await request('guest', undefined, guest)).json();
    expect(view.scene.parts).toEqual(first.revision.scene.parts);
    expect(view.scene.motions).toEqual(first.revision.scene.motions);
    expect(JSON.stringify(view)).not.toMatch(/drawerBox|wallMm|riseMm|_approval|requirements|revisions/iu);
    for (const [headers, status] of [[guest, 401], [{ cookie: resources().bob }, 404]] as const) {
      expect((await request('turn', { ...base(changed), requirements }, headers)).status).toBe(status);
      expect((await request(sketch(first), undefined, headers)).status).toBe(status);
    }
    expect(await project(path)).toEqual(changed);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('отклоняет подмену параметров модели, совмещённые команды, неполный или невозможный замер без обращения к ИИ', async () => {
    const first = await project('turn', { importRecipe: recipe });
    const spec = { name: 'Блок', size: recipe.size, cabinets: [{ id: 'case', sections: [{ rows: [{ kind: 'drawer' }] }] }] };
    const raw = await project('turn', { importSpec: spec });
    const other = await project('turn', { importRecipe: { ...recipe, bands: [{ columns: [{ type: 'open', count: 2 }] }] } });
    expect(raw.revision.canEditDrawerBox).toBeUndefined();
    expect(other.revision.canEditDrawerBox).toBeUndefined();
    for (const body of [
      { images, quick: true, requirements }, { images, quick: true, instruction },
      { images, quick: true, instruction: 'Сделай комод, дно ящика в пазе' },
      { images, quick: false, instruction: 'Комод с пазами под дно' },
      { ...base(first), instruction: 'Пазы для днища' },
      { ...base(first), instruction: 'Ящики без пазов. В нижнем ящике дно в пазах' },
      { importRecipe: { ...recipe, drawerBox: overlay }, requirements },
      { ...base(raw), requirements }, { ...base(other), instruction },
      { ...base(first), instruction, requirements: { drawerBox: overlay } },
      { ...base(first), instruction, requirements: { width: 690 } },
      { ...base(first), instruction: 'Все ящики: дно накладное 6 мм' },
      { ...base(first), instruction: instruction + ', ширина 920 мм' },
      { ...base(first), instruction: 'Дно в пазах', requirements },
      { ...base(first), instruction: 'Перекрась фасад верхнего ящика в #34567a', requirements },
      { ...base(first), requirements: { drawerBox: { ...inset, heightMm: 630 } } },
      { ...base(first), requirements: { drawerBox: { ...inset, depthMm: 890 } } },
    ]) expect((await request('turn', body)).status, JSON.stringify(body)).toBe(422);
    for (const drawerBox of [null, {}, { ...inset, riseMm: '10' }, { ...overlay, unknown: true }])
      expect((await request('turn', { ...base(first), requirements: { drawerBox } })).status).toBe(400);
    expect(await project('projects/' + first.id)).toEqual(first);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('не применяет выдуманные ИИ замеры по фото, разрешает последующую локальную правку', async () => {
    callPlannerModel.mockResolvedValue({ role: 'assistant', content: JSON.stringify({ ...recipe, drawerBox: overlay }) });
    const first = await project('turn', { images, quick: true, instruction: 'Комод с ящиками без пазов' });
    expect(first.revision.requirements).toBeUndefined();
    expect(part(first.revision.scene, 'left')?.size[0]).toBe(12);
    const next = await project('turn', { ...base(first), requirements, quick: true });
    expect(next.revision.requirements).toEqual(requirements);
    expect((await request('turn', { ...base(next), instruction: 'Вставь дно ящика в паз' })).status).toBe(422);
    const result = await resources().pool.query(
      "SELECT spec -> '_approvalRecipe' AS recipe FROM cad_approval3d_revisions WHERE project_id=$1 ORDER BY number", [first.id]);
    expect(result.rows[0].recipe).not.toHaveProperty('drawerBox');
    expect(result.rows[1].recipe.drawerBox).toEqual(inset);
    expect((await request('turn', { ...base(next), images, quick: true })).status).toBe(422);
    expect(await project('projects/' + first.id)).toEqual(next);
    expect(callPlannerModel).toHaveBeenCalledTimes(1);
  });

  it('проверяет переходы по выбранной ветке до изменения общей высоты стола', async () => {
    const desk = {
      ...recipe, kind: 'desk', name: 'Учебный стол', size: [1370, 765, 630], top: 'flush',
      desk: { pedestal: 'left', support: 'panel', pedestalWidth: 425, thickness: 33, pedestalHeight: 732 },
    };
    const provider = vi.spyOn(transport, 'callApprovalProfile').mockImplementation(async (_profile, _key, _input, beforeSend) => {
      const permit = await beforeSend();
      if (permit) permit();
      return { actual: profileId, inputTokens: 4, outputTokens: 2, message: { role: 'assistant', content: JSON.stringify(desk) } };
    });
    const first = await project('turn', { images, quick: true, profileId, instruction: 'Стол, общие размеры 1370 × 630 × 765 мм (Ш × Г × В).' });
    const form = await project('turn', { ...base(first), requirements: { drawerBox: overlay } });
    const changed = await project('turn', { ...base(form), instruction: instruction + ', без пазов' });
    const paint = await project('turn', { ...base(changed), instruction: 'Перекрась фасад верхнего ящика в #34567a' });
    const edit = { ...base(paint), requirements: { height: 812 } };
    const higher = await project('turn', edit);
    expect(higher.revision.requirements).toEqual({ height: 812, ...requirements });
    expect(higher.revision.actual.height).toBe(812);
    expect(higher.revision.scene.motions).toEqual(changed.revision.scene.motions);
    expect(higher.revision.scene.materials).toEqual(paint.revision.scene.materials);
    expect(higher.revision.deskSupport).toEqual(first.revision.deskSupport);
    await resources().pool.query('UPDATE cad_approval3d_revisions SET note=$2 WHERE id=$1',
      [changed.currentId, instruction.replace('345', '322')]);
    expect((await request('turn', edit)).status).toBe(422);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it.each(['scene', 'recipe', 'requirements'])('подмена %s блокирует чтение, пересчёт и выгрузку', async field => {
    const first = await project('turn', { importRecipe: { ...recipe, ...requirements } });
    const { rowCount } = await resources().pool.query(`
      UPDATE cad_approval3d_revisions SET
        scene = CASE WHEN $2='scene' THEN jsonb_set(scene,'{motions,0,delta,2}','317') ELSE scene END,
        spec = CASE WHEN $2='recipe' THEN jsonb_set(spec,'{_approvalRecipe,drawerBox,travelMm}','317')
                    WHEN $2='requirements' THEN spec #- '{_approvalRequirements,drawerBox}' ELSE spec END
      WHERE id=$1
    `, [first.currentId, field]);
    expect(rowCount).toBe(1);
    const exports = nativeExportCount();
    expect((await request('projects/' + first.id)).status).toBe(422);
    expect((await request('turn', { ...base(first), requirements: { drawerBox: overlay } })).status).toBe(422);
    expect((await request(sketch(first))).status).toBe(422);
    expect(nativeExportCount()).toBe(exports);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it.skipIf(!cadWebEnabled)('повторно открывает эскиз B3D выбранной редакции для обеих схем', async () => {
    const first = await project('turn', { importRecipe: { ...recipe, ...requirements } });
    const second = await project('turn', { ...base(first), requirements: { drawerBox: overlay } });
    for (const [version, box] of [[first, inset], [second, overlay]] as const) {
      const file = await request(sketch(version));
      expect(file.status).toBe(200);
      expect(file.headers.get('x-pero-sketch-revision')).toBe(version.currentId);
      const { members } = readApproval(Buffer.from(await file.arrayBuffer()), 'drawer');
      const panels = new Map([...members.values()].map(({ node }) => [nativeProperties(node).get('PERO_PANEL_ID'), node]));
      for (const prefix of ['unit.b1.s1.r1.', 'unit.b1.s1.r2.']) {
        expect(panels.has(prefix + 'front')).toBe(box.bottom === 'overlay');
        for (const name of ['left', 'right', 'back', 'bottom'])
          expect(nativeValue(panels.get(prefix + name)!, 'Thick')).toBe(name === 'bottom' ? box.bottomMm : box.wallMm);
      }
    }
  });

  it.skipIf(!cadWebEnabled)('рассчитывает соединения корпуса без выдачи подтверждения направляющих или присадки', async () => {
    const first = await project('turn', { importRecipe: { ...recipe, ...requirements } });
    const path = 'projects/' + first.id + '/revisions/' + first.currentId + '/production/';
    const response = await request(path + 'prepare', { version: 1 });
    const report = await response.json();
    expect(response.status, report.error).toBe(200);
    expect(report, report.blocking.join(' ')).toMatchObject({
      status: 'review', releaseAllowed: false, connectionsVerified: false, physicalDrillingVerified: false,
      drawers: 2, counts: { pairs: 4, mounts: 8, holes: 16 },
    });
    expect(report.outstanding.join(' ')).toMatch(/направляющие в сборку не входят/iu);
  });
});
