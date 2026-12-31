import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as models from '../../apps/api/src/web/approval3d-model-runtime.js';
import { approvalTurnHash } from '../../apps/api/src/web/approval3d-model-budget.js';
import { useCadWebFixture } from './cad-web-fixture.js';

const profileId = 'openai:gpt-6.3-astra';
const recipe = {
  kind: 'desk', name: 'Учебный стол', size: [1320, 780, 610], top: 'flush', handle: 'knob',
  desk: { pedestal: 'left', support: 'panel', pedestalWidth: 410, thickness: 32, pedestalHeight: 748 },
  bands: [{ columns: [{ type: 'drawers', count: 2 }] }],
};
const description = 'Стол, общие размеры 1320 × 610 × 780 мм (Ш × Г × В).';
const increase = 'Измени только высоту до 840 мм, сохрани остальные размеры и конструкцию.';
const paint = 'Перекрась фасад верхнего ящика в #41527a';
const base = (project: { id: string; currentId: string }) => ({ projectId: project.id, baseRevisionId: project.currentId });
const local = globalThis.fetch;

describe.skipIf(!process.env.BAZIS_WEB_TEST_DATABASE_URL)('Высота опорной тумбы в истории HTTP и PostgreSQL', () => {
  const provider = vi.fn<typeof fetch>();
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
    vi.stubGlobal('fetch', provider);
    const bytes = await sharp({ create: { width: 41, height: 39, channels: 3, background: '#766273' } }).png().toBuffer();
    images = [{ name: 'sample.png', mime: 'image/png', data: bytes.toString('base64') }];
  });
  const { resources, callPlannerModel } = useCadWebFixture();
  beforeEach(() => {
    provider.mockReset().mockImplementation(async () => Response.json({
      status: 'completed', model: 'gpt-6.3-astra', service_tier: 'default',
      output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(recipe) }] }],
      usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
    }));
  });
  afterAll(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function turn(body: object, key = randomUUID()) {
    return local(resources().httpOrigin + '/api/web/approval3d/turn', {
      method: 'POST', headers: { cookie: resources().alice, 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({ profileId, ...body }),
    });
  }

  async function project(body: object, key = randomUUID()) {
    const response = await turn(body, key);
    const data = await response.json();
    expect(response.status, data.error).toBe(200);
    expect(JSON.stringify(data)).not.toMatch(/_approval|previousFlushPedestal|turn_hash|request_key/u);
    return data.project;
  }

  it.each([true, false])('сохраняет посадку и отделку на выбранной ветке, быстрый режим правки %s', async quick => {
    const first = await project({ images, quick: true, instruction: description });
    expect(first.revision.inference.execution).toBe('provider');
    expect(first.revision.deskSupport).toMatchObject({ status: 'proposed', side: 'right', kind: 'panel' });
    const painted = await project({ ...base(first), quick, instruction: paint });
    expect(painted.revision.changes.finish).toBe(1);
    const form = await project({ ...base(first), quick, requirements: { height: 820 } });
    expect(form.revision.scene.materials).toEqual(first.revision.scene.materials);
    expect(form.revision.scene.parts).toHaveLength(first.revision.scene.parts.length);
    const key = randomUUID();
    const edit = { ...base(painted), quick, instruction: increase };
    const taller = await project(edit, key);
    expect(await project(edit, key)).toEqual(taller);
    expect(taller.revision.actual).toMatchObject({ width: 1320, depth: 610, height: 840, drawers: 2 });
    const shorter = await project({ ...base(taller), quick, requirements: { height: 740, carcassThicknessMm: 16 } });
    expect(shorter.revision.actual.height).toBe(740);
    const next = await project({ ...base(shorter), quick, instruction: 'Общая высота стола 800 мм' });
    expect(next.revision.actual.height).toBe(800);
    for (const { revision } of [taller, shorter, next]) {
      expect(revision.inference.execution).toBe('local');
      expect(revision.deskSupport).toEqual(first.revision.deskSupport);
      expect(revision.scene.materials).toEqual(painted.revision.scene.materials);
      expect(revision.changes).toMatchObject({ finish: 0, added: 0, removed: 0 });
    }
    expect((await turn({ ...edit, requirements: { height: 814 } })).status).toBe(422);
    expect((await turn({ ...base(next), requirements: { height: 20 } })).status).toBe(422);
    expect((await turn({ ...base(next), instruction: '' })).status).toBe(400);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('учитывает замеры формы и ранее подтверждённую сторону опоры', async () => {
    const requirements = { width: 1320, height: 780, depth: 610, deskSupport: { kind: 'panel', side: 'right' } };
    const first = await project({ images, requirements, quick: true });
    const taller = await project({ ...base(first), instruction: increase, requirements });
    expect(taller.revision.deskSupport).toMatchObject({ ...requirements.deskSupport, status: 'confirmed' });
    expect(taller.revision.actual.height).toBe(840);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it.each([
    { instruction: 'Подтверждаю опору из плиты справа' },
    { requirements: { height: 800, deskSupport: { kind: 'panel', side: 'right' } } },
  ])('сохраняет посадку после подтверждения опоры %o', async confirmation => {
    const first = await project({ images, quick: true, instruction: description });
    const confirmed = await project({ ...base(first), ...confirmation });
    expect(confirmed.revision.deskSupport.status).toBe('confirmed');
    expect(confirmed.revision.actual.height).toBe('requirements' in confirmation ? 800 : 780);
    const next = await project({ ...base(confirmed), instruction: increase });
    expect(next.revision.deskSupport).toEqual(confirmed.revision.deskSupport);
    expect(next.revision.actual.height).toBe(840);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it.each(['Высота тумбы 748 мм.', 'Не меняй размеры тумбы.', 'Тумба 410 × 570 × 748 мм (Ш × Г × В).'])(
    'отказывается менять отдельно заданную тумбу после перекраски при условии «%s»', async extra => {
      const first = await project({ images, quick: true, instruction: description + ' ' + extra });
      const painted = await project({ ...base(first), instruction: paint });
      expect((await turn({ ...base(painted), instruction: increase })).status).toBe(422);
      expect((await turn({ ...base(painted), requirements: { height: 840 } })).status).toBe(422);
      expect(provider).toHaveBeenCalledTimes(1);
    });

  it('не приравнивает оценку по фото без замеров к заданному общему габариту', async () => {
    const first = await project({ images, quick: true });
    expect((await turn({ ...base(first), instruction: increase })).status).toBe(422);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it.each([
    'Высота тумбы зафиксирована по замеру сотрудника.',
    'Тумба В=748, менять нельзя.',
    'Тумба Н=748 по чертежу заказчика.',
    'Левая боковина тумбы 748, строго по эскизу заказчика.',
  ])('учитывает ограничение в допущениях исходного рецепта «%s»', async text => {
    const first = await project({ images, quick: true, instruction: description });
    await resources().pool.query(`
      UPDATE cad_approval3d_revisions
      SET spec = jsonb_set(spec, '{_approvalRecipe,assumptions}', $2::jsonb)
      WHERE id=$1
    `, [first.currentId, JSON.stringify([text])]);
    expect((await turn({ ...base(first), instruction: increase })).status).toBe(422);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('не переносит ограничение из соседней ветки, проверяет текст выбранной', async () => {
    const first = await project({ images, quick: true, instruction: description });
    const painted = await project({ ...base(first), instruction: paint });
    await resources().pool.query('UPDATE cad_approval3d_revisions SET note=$2 WHERE id=$1',
      [painted.currentId, 'У тумбы должна остаться высота 748 мм.']);
    expect((await turn({ ...base(painted), instruction: increase })).status).toBe(422);
    const branch = await project({ ...base(first), instruction: increase });
    expect(branch.revision.actual.height).toBe(840);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('сверяет переход между редакциями, даже если подменённый рецепт совпадает со своей сценой', async () => {
    const first = await project({ images, quick: true, instruction: description });
    const wider = await project({ ...base(first), requirements: { width: 1400 } });
    const edit = { ...base(wider), instruction: increase };
    expect((await project(edit)).revision.actual.height).toBe(840);
    const replacement = await project({ importRecipe: {
      ...recipe, size: [1400, 780, 610],
      desk: { ...recipe.desk, pedestal: 'right', support: 'legs', thickness: 38, pedestalHeight: 742 },
    } });
    await resources().pool.query(`
      UPDATE cad_approval3d_revisions r
      SET scene=b.scene, spec=b.spec || jsonb_build_object(
        '_approvalInference',r.spec -> '_approvalInference', '_approvalRequirements',r.spec -> '_approvalRequirements')
      FROM cad_approval3d_revisions b WHERE r.id=$1 AND b.id=$2
    `, [wider.currentId, replacement.currentId]);
    expect((await turn(edit)).status).toBe(422);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('не доверяет полю клиента или совпадению высоты при импорте', async () => {
    const first = await project({ importRecipe: recipe, instruction: description });
    const edit = { ...base(first), instruction: increase };
    expect((await turn({ ...edit, previousFlushPedestal: true })).status).toBe(400);
    expect((await turn(edit)).status).toBe(422);
    expect(provider).not.toHaveBeenCalled();
  });

  it('не доверяет статусу редакции без квитанции или после изменения исходной сцены', async () => {
    const key = randomUUID();
    const first = await project({ images, quick: true, instruction: description }, key);
    const painted = await project({ ...base(first), instruction: paint });
    const { pool } = resources();
    await pool.query("UPDATE cad_approval3d_revisions SET scene = scene || '{\"size\":[900,780,610]}' WHERE id=$1", [first.currentId]);
    expect((await turn({ ...base(painted), instruction: increase })).status).toBe(422);
    await pool.query('UPDATE cad_approval3d_revisions SET scene=$2 WHERE id=$1', [first.currentId, first.revision.scene]);
    await pool.query('DELETE FROM cad_approval3d_provider_attempts WHERE turn_hash=$1', [approvalTurnHash('employee:alice', key)]);
    expect((await turn({ ...base(painted), instruction: increase })).status).toBe(422);
    expect(provider).toHaveBeenCalledTimes(1);
  });
});
