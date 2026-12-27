import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '@bazis/storage';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { buildApp } from '../../apps/api/src/app.js';
import { digest } from '../../apps/api/src/web/storage.js';
import type { callModel } from '../../packages/web-model/src/go.js';
import type { ApprovalScene } from '../../scripts/approval3d/geometry.mjs';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const spec = {
  name: 'Тумба', size: [600, 750, 450],
  cabinets: [{ id: 'unit', sections: [{ rows: [{ kind: 'drawer', count: 2 }] }] }],
};
const recipe = {
  kind: 'case', name: 'Тумба', size: [720, 870, 465], handle: 'bar',
  colors: { front: '#a66331' }, wood: ['front'],
  bands: [{ weight: 1, columns: [{ weight: 1, type: 'drawers', count: 3 }] }],
};

describe.skipIf(!database)('3D-модель для согласования через HTTP и PostgreSQL', () => {
  const schema = 'approval3d_' + randomUUID().replaceAll('-', '');
  const invites = new Map<string, string>();
  const inbox = new Map<string, string>();
  const invoke = vi.fn<typeof callModel>();
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let origin: string;

  beforeEach(() => {
    vi.stubEnv('PERO_APPROVAL3D_COMPACT', '');
    invoke.mockReset().mockResolvedValue({ role: 'assistant', content: JSON.stringify({ spec }) });
  });

  beforeAll(async () => {
    vi.stubEnv('PERO_CONSTRUCTION_INDEX', '');
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url)));
    app = await buildApp({
      pool,
      cfg: {
        postgres: { host: '', port: 0, database: '', user: '', password: '' },
        apiHost: '127.0.0.1', apiPort: 0, masterKey: 'integration', opencodeUrl: '', publicApiUrl: 'https://cad.example.test',
      },
      web: {
        demoEnabled: true, demoRecipeVersion: 1, staticRoot: 'apps/web/dist', secureCookies: true,
        invites, callPlannerModel: invoke,
        publicOrigin: 'https://cad.example.test',
        sendConfirmation: async (email, link) => { inbox.set(email, link); },
        runtime: {
          demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
          listModels: async () => ({ defaultId: '', models: [] }),
          applyPartDecor: () => { throw new Error('Согласование не меняет декоры архива.'); },
          plan: async () => { throw new Error('Согласование не требует планировщика архива.'); },
          exportB3d: async () => { throw new Error('Согласование не требует экспорта B3D.'); },
        },
      },
    });
    origin = await app.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await app?.close();
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  function request(path: string, cookie?: string, body?: object, key?: string) {
    return fetch(`${origin}/api/web/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(cookie && { cookie }),
        ...(body && { 'Content-Type': 'application/json' }),
        ...(key && { 'Idempotency-Key': key }),
      },
      body: body && JSON.stringify(body),
    });
  }

  async function session(credentials: object) {
    const response = await request('session', undefined, credentials);
    expect(response.status).toBe(200);
    return response.headers.getSetCookie()[0]!.split(';')[0]!;
  }

  async function login() {
    const token = randomUUID();
    invites.set('employee:' + token, digest(token));
    return session({ token });
  }

  async function photo(format: 'jpeg' | 'png' | 'webp') {
    const image = sharp({ create: { width: 40, height: 30, channels: 3, background: '#c68833' } });
    if (format === 'jpeg') image.withMetadata({ orientation: 6 });
    const bytes = await image.toFormat(format).toBuffer();
    return { name: 'Референс.' + format, mime: 'image/' + format, data: bytes.toString('base64') };
  }

  it('показывает сотруднику список проектов без конвертера B3D', async () => {
    const cookie = await login();
    const response = await request('approval3d/projects', cookie);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ projects: [] });
  });

  it('параллельно строит быстрый черновик по фото и обычную модель, не смешивая профили', async () => {
    const cookie = await login();
    const body = { instruction: 'Построй тумбу с ящиками', images: [await photo('png')] };
    invoke.mockImplementation(async call => ({
      role: 'assistant', content: JSON.stringify(call.outputValidator?.operation === 'approval3d_perceive' ? recipe : { spec }),
    }));
    const [quick, regular] = await Promise.all([
      request('approval3d/turn', cookie, { ...body, quick: true }, randomUUID()),
      request('approval3d/turn', cookie, body, randomUUID()),
    ]);
    expect([quick.status, regular.status]).toEqual([200, 200]);
    expect(invoke.mock.calls.map(([call]) => [call.outputValidator?.operation, call.goProfile])).toEqual(expect.arrayContaining([
      ['approval3d_perceive', { model: 'glm-5.3-flash', effort: 'low' }],
      ['approval3d_design', { model: 'deepseek-v4.1-flash', effort: 'max' }],
    ]));
    const draft = (await quick.json()).project;
    expect(draft.revision.scene.motions).toHaveLength(3);
    expect(draft.revision.quick).toBe(true);
    expect(draft.revisions).toMatchObject([{ quick: true }]);
    const standard = (await regular.json()).project;
    expect(standard.revision.scene.motions).toHaveLength(2);
    expect(standard.revision).not.toHaveProperty('quick');
    expect(standard.revisions[0]).not.toHaveProperty('quick');
  });

  it('принимает только логический флаг быстрого режима, без параметров подключения и модели', async () => {
    const cookie = await login();
    const body = { instruction: 'Построй тумбу', images: [await photo('png')] };
    for (const extra of [
      { quick: 1 }, { quick: 'true' }, { quick: null }, { quick: {} }, { quick: [] },
      { quick: true, model: 'glm-5.3-flash' }, { profile: { model: 'glm-5.4', effort: 'low' } },
      { quick: false, url: 'https://other.invalid' }, { apiKey: 'fixture' }, { compact: true },
      { recipe }, { _approvalRecipe: recipe }, { hasNewImages: false },
    ]) {
      expect((await request('approval3d/turn', cookie, { ...body, ...extra }, randomUUID())).status).toBe(400);
    }
    expect(invoke).not.toHaveBeenCalled();
    expect(await (await request('approval3d/projects', cookie)).json()).toEqual({ projects: [] });
    const normal = await request('approval3d/turn', cookie, { ...body, quick: false }, randomUUID());
    expect(normal.status).toBe(200);
    expect((await normal.json()).project.revision).not.toHaveProperty('quick');
  });

  it('оставляет локальный эксперимент без отметки сотрудника и позволяет явно выключить его', async () => {
    vi.stubEnv('PERO_APPROVAL3D_COMPACT', '1');
    const cookie = await login();
    const body = { instruction: 'Построй тумбу', images: [await photo('png')] };
    invoke.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(recipe) });
    const internal = await request('approval3d/turn', cookie, body, randomUUID());
    const disabled = await request('approval3d/turn', cookie, { ...body, quick: false }, randomUUID());
    expect([internal.status, disabled.status]).toEqual([200, 200]);
    expect(invoke.mock.calls.map(([call]) => call.outputValidator?.operation)).toEqual([
      'approval3d_perceive', 'approval3d_design',
    ]);
    for (const response of [internal, disabled]) {
      const { project } = await response.json();
      expect(project.revision).not.toHaveProperty('quick');
      expect(project.revisions[0]).not.toHaveProperty('quick');
    }
    expect(invoke.mock.calls[1][0].goProfile).toEqual({ model: 'deepseek-v4.1-flash', effort: 'max' });
  });

  it('помнит режим каждой редакции и оба замера глубины, но не навязывает режим следующей правке', async () => {
    const cookie = await login();
    invoke.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify({ ...recipe, top: 'overhang', frame: true }) });
    const start = await request('approval3d/turn', cookie, {
      quick: true, instruction: 'Глубина до фасада 435 мм, с ручками 465 мм', images: [await photo('png')],
    }, randomUUID());
    expect(start.status).toBe(200);
    const { project: first } = await start.json();
    expect(first.revision.scene.size[2]).toBe(449);
    const partId = first.revision.scene.parts[0].id;
    async function edit(baseRevisionId: string, material: string, quick?: boolean) {
      invoke.mockResolvedValueOnce({
        role: 'assistant', content: JSON.stringify({ overrides: { [partId]: { material } } }),
      });
      const response = await request('approval3d/turn', cookie, {
        projectId: first.id, baseRevisionId, instruction: 'Измени отделку первой детали', quick,
      }, randomUUID());
      expect(response.status).toBe(200);
      return (await response.json()).project;
    }
    const second = await edit(first.currentId, 'black', true);
    const third = await edit(second.currentId, 'white');
    expect(second.revision.quick).toBe(true);
    expect(third.revision).not.toHaveProperty('quick');
    expect(invoke.mock.calls[1][0].goProfile).toEqual({ model: 'glm-5.3-flash', effort: 'low' });
    expect(invoke.mock.calls[2][0].goProfile).toEqual({ model: 'deepseek-v4.1-flash', effort: 'max' });
    for (const [call] of invoke.mock.calls.slice(1)) {
      const prompt = JSON.stringify(call.messages);
      expect(prompt).toContain('435 мм');
      expect(prompt).toContain('465 мм');
      expect(prompt).not.toMatch(/_approvalQuick|_approvalRecipe|"quick"|"bands"/u);
    }
    const path = 'approval3d/projects/' + first.id;
    const history = (await (await request(path + '?revisionId=' + first.currentId, cookie)).json()).project;
    expect(history.revision).toEqual(first.revision);
    expect(history.revisions.map((revision: { quick?: true }) => revision.quick)).toEqual([true, true, undefined]);
    expect(history.currentId).toBe(third.currentId);
    const publish = await request(path + '/share', cookie, { revisionId: second.currentId });
    const { token } = await publish.json();
    const guest = await fetch(origin + '/api/web/approval3d/guest', { headers: { 'X-Pero-Approval-Token': token } });
    expect(guest.status).toBe(200);
    expect(await guest.text()).not.toMatch(/_approvalQuick|_approvalRecipe|"quick"|"bands"/u);
  });

  it('использует рецепт выбранной редакции через перекраску и передаёт новые фото модели', async () => {
    const cookie = await login();
    const desk = {
      ...recipe, kind: 'desk', name: 'Стол с тумбой', size: [1450, 765, 710],
      desk: { pedestal: 'right', support: 'panel' }, pedestalWidth: 400,
    };
    invoke.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(desk) });
    const first = await request('approval3d/turn', cookie, {
      quick: true, instruction: 'Письменный стол с тумбой. Высота 770 мм', images: [await photo('png')],
    }, randomUUID());
    expect(first.status).toBe(200);
    const { project } = await first.json();
    async function edit(baseRevisionId: string, instruction: string, images?: object[]) {
      const response = await request('approval3d/turn', cookie, {
        quick: true, projectId: project.id, baseRevisionId, instruction, images,
      }, randomUUID());
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(JSON.stringify(body)).not.toMatch(/_approvalRecipe|pedestalWidth|"bands"/u);
      return body.project.revision;
    }
    const painted = await edit(project.currentId, 'Перекрась фасад верхнего ящика в #ff9900');
    const moved = await edit(painted.id, 'Перенеси тумбу налево и смени цвет только столешницы на #123456');
    const wider = await edit(moved.id, 'Измени только ширину до 1800 мм');
    expect(wider.scene.size).toEqual([1800, 770, 710]);
    expect(wider.scene.motions).toHaveLength(3);
    const face = wider.scene.parts.find((p: { id: string }) => p.id === 'left.b1.s1.r3.face');
    expect(face.center[0]).toBe(200);
    expect(wider.scene.materials[face.material]).toMatchObject({ color: '#ff9900', texture: 'wood' });
    const side = await edit(project.currentId, 'Ширина 1600 мм');
    expect(side.scene.parts.find((p: { id: string }) => p.id === 'right.b1.s1.r3.face').center[0]).toBe(1400);
    expect(invoke).toHaveBeenCalledTimes(1);
    invoke.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify({ overrides: { top: { material: 'black' } } }) });
    await edit(side.id, 'Перекрась только столешницу в #2c2d30', [await photo('jpeg')]);
    expect(invoke).toHaveBeenCalledTimes(2);
    const prompt = JSON.stringify(invoke.mock.calls[1][0].messages);
    expect(prompt).not.toMatch(/_approvalRecipe|pedestalWidth|"bands"/u);
    expect(prompt).toContain('data:image/jpeg;base64,');
    expect(prompt).toContain('data:image/png;base64,');
  });

  it('импортирует проверенный spec.json без ИИ и открывает сохранённую сцену по идентификатору', async () => {
    const cookie = await login();
    const result = await request('approval3d/turn', cookie, { instruction: '', importSpec: spec }, randomUUID());
    expect(result.status).toBe(200);
    const { project } = await result.json();
    expect(project).toMatchObject({
      name: 'Тумба', currentId: expect.any(String), updatedAt: expect.any(String),
      revisions: [{ id: project.currentId, number: 1, note: 'Импорт модели', answer: expect.stringContaining('600'), createdAt: expect.any(String) }],
      revision: { id: project.currentId, number: 1, scene: { size: [600, 750, 450], motions: [{ kind: 'slide' }, { kind: 'slide' }] } },
    });
    const { id, name, currentId, updatedAt } = project;
    expect(await (await request('approval3d/projects', cookie)).json()).toEqual({ projects: [{ id, name, currentId, updatedAt }] });
    expect(await (await request('approval3d/projects/' + id, cookie)).json()).toEqual({ project });
    const imported = await request('approval3d/turn', cookie, { instruction: '', quick: true, importSpec: spec }, randomUUID());
    expect(imported.status).toBe(200);
    expect((await imported.json()).project.revision).not.toHaveProperty('quick');
    const forged = await request('approval3d/turn', cookie, {
      instruction: '', quick: true, importSpec: { ...spec, _approvalRecipe: recipe },
    }, randomUUID());
    expect(forged.status).toBe(422);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('сверяет фактические габариты с ручками и движения до сохранения, защищает поля и ключ повтора', async () => {
    const cookie = await login();
    const importSpec = { ...spec, cabinets: [{ ...spec.cabinets[0], handle: 'bar' }] };
    const body = { instruction: '', importSpec };
    const requirements = { width: 600, height: 750, depth: 480, drawers: 2, doors: 0, drawerDirection: 'front' };
    const key = randomUUID();
    for (const invalid of [null, [], { width: '600' }, { depth: null }, { width: 0 }, { drawerDirection: 'mixed' },
      { drawers: 33 }, { doors: -1 }, { doors: 0.1 }, { length: 600 }]) {
      expect((await request('approval3d/turn', cookie, { ...body, requirements: invalid }, key)).status).toBe(400);
    }
    for (const invalid of [{ depth: 450 }, { drawers: 0 }, { doors: 1 }, { drawerDirection: 'left' }]) {
      const failed = await request('approval3d/turn', cookie, { ...body, requirements: invalid }, key);
      expect(failed.status).toBe(422);
      expect(await failed.text()).toMatch(/задано.+по модели/iu);
    }
    expect((await request('approval3d/turn', cookie, {
      ...body, importSpec: { ...importSpec, _approvalRequirements: requirements },
    }, key)).status).toBe(422);
    expect(await (await request('approval3d/projects', cookie)).json()).toEqual({ projects: [] });
    const saved = await request('approval3d/turn', cookie, { ...body, requirements }, key);
    expect(saved.status).toBe(200);
    const { project } = await saved.json();
    expect(project.revision).toMatchObject({ requirements, actual: requirements, scene: {
      size: spec.size, dimensionSources: { width: 'confirmed', height: 'confirmed', depth: 'calculated' },
    } });
    expect(project.revision).not.toHaveProperty('changes');
    expect((await request('approval3d/turn', cookie, { ...body, requirements: { depth: 480 } }, key)).status).toBe(409);
    expect(invoke).not.toHaveBeenCalled();
    const path = 'approval3d/projects/' + project.id;
    const { token } = await (await request(path + '/share', cookie, { revisionId: project.currentId })).json();
    const guest = await fetch(origin + '/api/web/approval3d/guest', { headers: { 'X-Pero-Approval-Token': token } });
    expect(guest.status).toBe(200);
    expect(await guest.text()).not.toMatch(/_approval|requirements|"actual"|"changes"|"layout"|drawerRows|doorRows|openCells|openColumns/u);
  });

  it('проверяет разбивку при импорте и наследует её без подмены или потери после правки отделки', async () => {
    const cookie = await login();
    const submit = (body: object) => request('approval3d/turn', cookie, body, randomUUID());
    const layout = { drawerRows: [1, 1], doorRows: [], handles: 0, openCells: 0 };
    const saved = await submit({ importSpec: spec, requirements: layout });
    expect(saved.status).toBe(200);
    const { project } = await saved.json();
    expect(project.revision).toMatchObject({ requirements: layout, layout, actual: { drawers: 2 } });
    expect(project.revision.actual).not.toHaveProperty('drawerRows');
    const base = { projectId: project.id, baseRevisionId: project.currentId };
    const sideBySide = { ...spec, cabinets: [{ id: 'unit', sections: [
      { rows: [{ kind: 'drawer' }] }, { rows: [{ kind: 'drawer' }] },
    ] }] };
    for (const requirements of [undefined, {}, { width: 600 }, { drawers: 1 }]) {
      const failed = await submit({ ...base, importSpec: sideBySide, requirements });
      expect(failed.status).toBe(422);
      expect(await failed.text()).toMatch(/ящик/iu);
    }
    expect((await submit({ ...base, importSpec: { ...sideBySide, _approvalLayout: layout } })).status).toBe(422);
    expect((await submit({ ...base, importSpec: sideBySide, layout })).status).toBe(400);
    expect((await submit({ ...base, importSpec: sideBySide, requirements: { drawerRows: null } })).status).toBe(400);
    const unclear = await submit({ ...base, requirements: { drawerRows: [2] } });
    expect(unclear.status).toBe(422);
    expect(await unclear.text()).toMatch(/уточните в чате.+секции/iu);
    const painted = await submit({ ...base, instruction: 'Перекрась только верхний ящик в #815A31' });
    expect(painted.status).toBe(200);
    const next = (await painted.json()).project;
    expect(next.revisions).toHaveLength(2);
    expect(next.revision).toMatchObject({ requirements: layout, layout, changes: { finish: 1, geometry: 0 } });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('наследует столбцы открытых ячеек при импорте и не принимает то же число ячеек без полок', async () => {
    const cookie = await login();
    const submit = (body: object) => request('approval3d/turn', cookie, body, randomUUID());
    const rack = (count: number, shelves: number) => ({
      name: 'Стеллаж', size: [2000, 900, 380],
      cabinets: [{ id: 'unit', sections: Array.from({ length: count }, () => ({ rows: [{ kind: 'open', shelves }] })) }],
    });
    const requirements = { openColumns: [2, 2, 2, 2] };
    const saved = await submit({ importSpec: rack(4, 1), requirements });
    expect(saved.status).toBe(200);
    const { project } = await saved.json();
    expect(project.revision).toMatchObject({ requirements, layout: { ...requirements, openCells: 8 } });
    const base = { projectId: project.id, baseRevisionId: project.currentId };
    const wrong = await submit({ ...base, importSpec: rack(8, 0), requirements: { openCells: 8 } });
    expect(wrong.status).toBe(422);
    expect(await wrong.text()).toMatch(/слева направо.+2, 2, 2, 2.+по модели 1, 1, 1/iu);
    const kept = await submit({ ...base, requirements: { openCells: 8 } });
    expect(kept.status).toBe(200);
    expect((await kept.json()).project.revision.requirements).toEqual({ ...requirements, openCells: 8 });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('не сохраняет ошибочную раскладку или нехватку ручек в обоих режимах и проверяет текст до ИИ', async () => {
    const cookie = await login();
    const images = [await photo('png')];
    const submit = (body: object) => request('approval3d/turn', cookie, { images, ...body }, randomUUID());
    const requirements = { drawerRows: [2], doorRows: [], handles: 4, openCells: 0 };
    for (const instruction of ['Три ящика', 'Три ручки', 'Одна открытая ячейка', 'Две створки']) {
      expect((await submit({ instruction, requirements })).status).toBe(422);
    }
    expect(invoke).not.toHaveBeenCalled();
    for (const quick of [false, true]) {
      const value = { ...recipe, handle: 'knob', bands: [{ columns: [{ type: 'drawers', count: 2 }] }] };
      invoke.mockResolvedValue({ role: 'assistant', content: JSON.stringify(quick ? value : { spec }) });
      const failed = await submit({ quick, requirements });
      expect(failed.status).toBe(422);
      const message = await failed.text();
      expect(message).toMatch(/сверху вниз.+2.+по модели.+1, 1/iu);
      expect(message).toMatch(/ручек.+4.+по модели/iu);
    }
    expect(await (await request('approval3d/projects', cookie)).json()).toEqual({ projects: [] });
    const correct = { ...recipe, handle: 'knob', handleCount: 2, bands: [{ columns: [{ type: 'drawers', across: 2 }] }] };
    invoke.mockResolvedValue({ role: 'assistant', content: JSON.stringify(correct) });
    const passed = await submit({ quick: true, requirements });
    expect(passed.status).toBe(200);
    expect((await passed.json()).project.revision).toMatchObject({ requirements, layout: requirements });
  });

  it('сливает заданные поля выбранной версии и сравнивает с ней, сохраняя ранние редакции', async () => {
    const cookie = await login();
    const requirements = { width: 600, height: 750, drawers: 2 };
    const { project } = await (await request('approval3d/turn', cookie, {
      instruction: '', importSpec: spec, requirements,
    }, randomUUID())).json();
    const base = { projectId: project.id, baseRevisionId: project.currentId };
    const changed = { ...spec, size: [800, 750, 450] };
    const body = { ...base, instruction: 'Ширина 800 мм', importSpec: changed };
    for (const fields of [undefined, {}, { drawers: 2 }]) {
      expect((await request('approval3d/turn', cookie, { ...body, requirements: fields }, randomUUID())).status).toBe(422);
    }
    const second = await request('approval3d/turn', cookie, { ...body, requirements: { width: 800 } }, randomUUID());
    expect(second.status).toBe(200);
    const { project: wider } = await second.json();
    expect(wider.revision.requirements).toEqual({ ...requirements, width: 800 });
    expect(wider.revision.changes.geometry).toBeGreaterThan(0);
    const altered = await request('approval3d/turn', cookie, {
      ...body, requirements: { width: 800 }, importSpec: {
        ...changed, cabinets: [{ ...spec.cabinets[0], handle: 'bar' }],
      },
    }, randomUUID());
    expect(altered.status).toBe(422);
    const branch = await request('approval3d/turn', cookie, {
      ...base, instruction: '', importSpec: { ...spec, cabinets: [{ ...spec.cabinets[0], front: 'black' }] },
    }, randomUUID());
    expect(branch.status).toBe(200);
    const { project: painted } = await branch.json();
    expect(painted.revisions).toHaveLength(3);
    expect(painted.revision.requirements).toEqual(requirements);
    expect(painted.revision.changes).toEqual({ added: 0, removed: 0, geometry: 0, finish: 2, motions: 0 });
    const read = await request('approval3d/projects/' + project.id + '?revisionId=' + wider.currentId, cookie);
    expect((await read.json()).project.revision).toEqual(wider.revision);
    expect(JSON.stringify(painted)).not.toMatch(/_approval|baseScene|"spec"/u);
  });

  it('импортирует рецепт без фото и пересчитывает три замера после перекраски в обоих режимах', async () => {
    const cookie = await login();
    const importRecipe = { ...recipe, size: [900, 850, 490], depthToFront: true, frame: true, top: 'overhang', handle: 'knob' };
    const send = (body: object, key = randomUUID()) => request('approval3d/turn', cookie, { instruction: '', ...body }, key);
    invoke.mockRejectedValue(new Error('Внешний провайдер отключён'));
    const key = randomUUID();
    const start = await send({ importRecipe }, key);
    expect(start.status).toBe(200);
    const { project } = await start.json();
    expect(project.revision).toMatchObject({ canResize: true, actual: { depth: 518 }, scene: { size: [900, 850, 504] } });
    expect(project.revision).not.toHaveProperty('quick');
    expect((await send({ importRecipe: { ...importRecipe, handle: 'bar' } }, key)).status).toBe(409);
    const base = { projectId: project.id, baseRevisionId: project.currentId };
    const paint = await send({ ...base, instruction: 'Перекрась фасад верхнего ящика в #ff9900' });
    expect(paint.status).toBe(200);
    const painted = (await paint.json()).project.revision;
    expect(painted.canResize).toBe(true);
    const requirements = { width: 1020, height: 860, depth: 550, drawers: 3, handles: 3, drawerRows: [1, 1, 1] };
    for (const quick of [false, true]) {
      const body = { ...base, baseRevisionId: painted.id, requirements, quick };
      const requestId = randomUUID();
      const response = await send(body, requestId);
      expect(response.status).toBe(200);
      const current = (await response.json()).project;
      expect(current.revision).toMatchObject({
        requirements, actual: { width: 1020, height: 860, depth: 550 }, scene: { size: [1020, 860, 536] },
        canResize: true, answer: expect.stringMatching(/локально/iu), changes: { added: 0, removed: 0, finish: 0 },
      });
      expect(current.revision.scene.materials).toEqual(painted.scene.materials);
      expect(current.revision.changes.geometry).toBeGreaterThan(0);
      expect(JSON.stringify(current)).not.toMatch(/_approval|"recipe"|"bands"|depthToFront/u);
      expect((await (await send(body, requestId)).json()).project).toEqual(current);
      const incompatible = await send({ ...body, requirements: { ...requirements, drawerRows: [3] } });
      expect(incompatible.status).toBe(422);
    }
    const path = 'approval3d/projects/' + project.id;
    const history = (await (await request(path + '?revisionId=' + project.currentId, cookie)).json()).project;
    expect(history.revision).toEqual(project.revision);
    expect(history.revisions).toHaveLength(4);
    const { token } = await (await request(path + '/share', cookie, { revisionId: history.currentId })).json();
    const guest = await fetch(origin + '/api/web/approval3d/guest', { headers: { 'X-Pero-Approval-Token': token } });
    expect(guest.status).toBe(200);
    expect(await guest.text()).not.toMatch(/_approval|"recipe"|"bands"|canResize|depthToFront/u);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('перекрашивает только верхний правый фасад с рамкой и сохраняет выбор в истории после двух пересчётов', async () => {
    const cookie = await login();
    const submit = (body: object) => request('approval3d/turn', cookie, body, randomUUID());
    const send = async (body: object) => {
      const response = await submit(body);
      expect(response.status).toBe(200);
      const { project } = await response.json();
      expect(JSON.stringify(project)).not.toMatch(/_approval|"recipe"|"bands"|"spec"|baseScene/u);
      return project;
    };
    const instruction = 'Измени цвет только правого верхнего фасада вместе с его рамкой на сине-зелёный #446167. Сохрани рисунок древесины, ручки и всё остальное без изменений.';
    const importRecipe = {
      ...recipe, size: [900, 800, 490], handle: 'knob', frame: true, ornament: 'diamond', sideFrame: true,
      bands: [2, 3].map(across => ({ columns: [{ type: 'drawers', count: 1, across }] })),
    };
    const layout = { drawerRows: [2, 3], handles: 5 };
    const first = await send({ importRecipe, requirements: { ...layout, depth: 490 } });
    const base = { projectId: first.id, baseRevisionId: first.currentId };
    const motion = 'unit.b1.s2.r1';
    const ids = ['face', 'frame.left', 'frame.right', 'frame.top', 'frame.bottom'].map(key => motion + '.' + key);
    function checkTint(scene: ApprovalScene, x: number, y: number) {
      const painted = scene.parts.filter(p => scene.materials[p.material].color === '#446167');
      expect(painted.map(p => p.id).sort()).toEqual([...ids].sort());
      for (const part of painted) {
        expect(part.motion).toBe(motion);
        expect(scene.materials[part.material]).toMatchObject({ texture: 'wood' });
      }
      expect(painted.find(p => p.id === ids[0])?.center).toEqual([x, y, 447]);
      expect(scene.parts.find(p => p.id === motion + '.handle')?.center).toEqual([x, y, 481]);
    }
    const painted = await send({ ...base, instruction, quick: false });
    expect(painted.revision).toMatchObject({
      note: instruction, canResize: true, layout, changes: { added: 0, removed: 0, geometry: 0, finish: 5, motions: 0 },
    });
    checkTint(painted.revision.scene, 672, 582);
    const wider = await send({ ...base, baseRevisionId: painted.currentId, requirements: { width: 1020 } });
    checkTint(wider.revision.scene, 762, 582);
    const taller = await send({ ...base, baseRevisionId: wider.currentId, requirements: { height: 860 }, quick: true });
    expect(taller.revision).toMatchObject({
      canResize: true, layout, actual: { width: 1020, height: 860, depth: 490 }, changes: { finish: 0 },
    });
    checkTint(taller.revision.scene, 762, 627);
    const rejected = await submit({
      ...base, baseRevisionId: taller.currentId,
      instruction: 'Перекрась верхний правый фасад вместе с его рамкой в #446187, но рамку не меняй',
    });
    expect(rejected.status).toBe(422);
    const branch = await send({ ...base, instruction, quick: true });
    expect(branch.revision.scene).toEqual(painted.revision.scene);
    const path = 'approval3d/projects/' + first.id;
    const history = (await (await request(path + '?revisionId=' + first.currentId, cookie)).json()).project;
    expect(history.revisions).toHaveLength(5);
    expect(history.revision).toEqual(first.revision);
    const { token } = await (await request(path + '/share', cookie, { revisionId: taller.currentId })).json();
    const guest = await fetch(origin + '/api/web/approval3d/guest', { headers: { 'X-Pero-Approval-Token': token } });
    expect(guest.status).toBe(200);
    const published = await guest.json();
    checkTint(published.scene, 762, 627);
    expect(JSON.stringify(published)).not.toMatch(/_approval|"recipe"|"bands"|"spec"|"note"|"quick"|canResize|requirements/u);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('защищает импорт рецепта от служебных полей, подмены редакции и несовместимых параметров', async () => {
    const cookie = await login();
    const send = (body: object) => request('approval3d/turn', cookie, { instruction: '', importRecipe: recipe, ...body }, randomUUID());
    const { project } = await (await send({ requirements: { width: 720, drawerRows: [1, 1, 1] } })).json();
    for (const extra of [{ importSpec: spec }, { images: [await photo('png')] }, { projectId: project.id, baseRevisionId: project.currentId }])
      expect((await send(extra)).status).toBe(400);
    for (const extra of [
      { importRecipe: { ...recipe, _approvalRecipe: recipe } }, { importRecipe: { ...recipe, materials: {} } },
      { importRecipe: { ...recipe, depthToBody: true, depthToFront: true } }, { requirements: { drawerRows: [3] } },
      { requirements: { handles: 4 } }, { requirements: { depth: 460 } }, { instruction: 'Ширина 900 мм' },
    ]) expect((await send(extra)).status).toBe(422);
    expect((await send({ importRecipe: { ...recipe, name: 'я'.repeat(270000) } })).status).toBe(413);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('сохраняет рецепт фото при выключении быстрого режима и подтверждении прежних значений', async () => {
    const cookie = await login();
    invoke.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(recipe) });
    const start = await request('approval3d/turn', cookie, {
      instruction: '', quick: true, images: [await photo('png')], requirements: { width: 810, drawers: 3 },
    }, randomUUID());
    let { project } = await start.json();
    invoke.mockRejectedValue(new Error('Внешний провайдер отключён'));
    for (const width of [810, 920, 980]) {
      const requirements = { width, drawers: 3, height: 910, depth: 540 };
      const response = await request('approval3d/turn', cookie, {
        projectId: project.id, baseRevisionId: project.currentId, instruction: '', quick: false, requirements,
      }, randomUUID());
      expect(response.status).toBe(200);
      project = (await response.json()).project;
      expect(project.revision).toMatchObject({ canResize: true, requirements, actual: requirements });
    }
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('применяет изменение одного замера из формы без повторного фото или дублирования параметров в сообщении', async () => {
    const cookie = await login();
    invoke.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(recipe) });
    const start = await request('approval3d/turn', cookie, {
      instruction: '', quick: true, images: [await photo('png')], requirements: { width: 720, drawers: 3 },
    }, randomUUID());
    expect(start.status).toBe(200);
    const { project } = await start.json();
    const response = await request('approval3d/turn', cookie, {
      projectId: project.id, baseRevisionId: project.currentId, instruction: '', quick: true,
      requirements: { width: 800, drawers: 3 },
    }, randomUUID());
    expect(response.status).toBe(200);
    const { project: edited } = await response.json();
    expect(edited.revision).toMatchObject({
      note: 'Ширина 800 мм', actual: { width: 800, drawers: 3 }, requirements: { width: 800, drawers: 3 },
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('блокирует конфликт выдвижения и потерю второго замера при правке из формы в обоих режимах', async () => {
    const cookie = await login();
    const cabinet = { ...spec, size: [800, 720, 440], cabinets: [{ ...spec.cabinets[0], handle: 'bar' }] };
    const start = await request('approval3d/turn', cookie, {
      instruction: '', requirements: { drawerDirection: 'front', depth: 470 },
      importSpec: { ...cabinet, confirmedFrontDepth: 440, confirmedOverallDepth: 470, dimensionSources: { depth: 'confirmed' } },
    }, randomUUID());
    const { project } = await start.json();
    const base = { projectId: project.id, baseRevisionId: project.currentId };
    for (const quick of [false, true]) {
      for (const instruction of ['Пусть ящики выезжают влево', 'Ящики не должны выдвигаться вперёд']) {
        const reply = await request('approval3d/turn', cookie, { ...base, instruction, quick }, randomUUID());
        expect(reply.status).toBe(422);
        expect(await reply.text()).toMatch(/текст/iu);
      }
    }
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockResolvedValue({ role: 'assistant', content: JSON.stringify({ spec: { ...cabinet, size: [800, 720, 470] } }) });
    for (const quick of [false, true]) {
      const reply = await request('approval3d/turn', cookie, {
        ...base, instruction: '', requirements: { depth: 500 }, quick,
      }, randomUUID());
      expect(reply.status).toBe(422);
      expect(await reply.text()).toMatch(/фасад.+440.+470/iu);
    }
    expect(await (await request('approval3d/projects/' + project.id, cookie)).json()).toEqual({ project });
  });

  it('разрешает изменение ящиков через форму с комментарием и не дублирует совпадающую команду', async () => {
    const cookie = await login();
    const first = await request('approval3d/turn', cookie, {
      instruction: '', importSpec: spec, requirements: { drawers: 2 },
    }, randomUUID());
    const { project } = await first.json();
    const base = { projectId: project.id, baseRevisionId: project.currentId, requirements: { drawers: 3 } };
    const changed = { ...spec, cabinets: [{ id: 'unit', sections: [{ rows: [{ kind: 'drawer', count: 3 }] }] }] };
    invoke.mockResolvedValue({ role: 'assistant', content: JSON.stringify({ spec: changed }) });
    for (const quick of [false, true]) {
      for (const instruction of ['Остальное сохрани', 'Добавь один ящик', 'Число ящиков 3', 'Сделай три ящика']) {
        invoke.mockClear();
        const reply = await request('approval3d/turn', cookie, { ...base, instruction, quick }, randomUUID());
        expect(reply.status).toBe(200);
        expect(invoke).toHaveBeenCalledTimes(1);
        expect((await reply.json()).project.revision).toMatchObject({
          note: instruction, actual: { drawers: 3 }, requirements: { drawers: 3 },
        });
      }
      invoke.mockClear();
      for (const instruction of ['Добавь два ящика', 'Не меняй число ящиков']) {
        const invalid = await request('approval3d/turn', cookie, { ...base, instruction, quick }, randomUUID());
        expect(invalid.status).toBe(422);
      }
      const imported = await request('approval3d/turn', cookie, {
        ...base, instruction: 'Остальное сохрани', importSpec: changed, quick,
      }, randomUUID());
      expect(imported.status).toBe(200);
      expect(invoke).not.toHaveBeenCalled();
    }
  });

  it('объясняет расхождения с текстом до вызова ИИ и проверяет ответы обоих режимов', async () => {
    const cookie = await login();
    const images = [await photo('png')];
    for (const instruction of ['Ширина 700 мм', 'Три ящика', 'Ящики выдвигаются вправо']) {
      const response = await request('approval3d/turn', cookie, {
        images, instruction, requirements: { width: 600, drawers: 2, drawerDirection: 'front' },
      }, randomUUID());
      expect(response.status).toBe(422);
      expect(await response.text()).toMatch(/текст/iu);
    }
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockImplementation(async call => ({
      role: 'assistant', content: JSON.stringify(call.outputValidator?.operation === 'approval3d_perceive' ? recipe : { spec }),
    }));
    for (const quick of [false, true]) {
      const response = await request('approval3d/turn', cookie, {
        images, instruction: 'Построй тумбу', quick, requirements: { drawers: 4, drawerDirection: 'front' },
      }, randomUUID());
      expect(response.status).toBe(422);
      expect(await response.text()).toMatch(/задано 4.+по модели/iu);
    }
    expect(JSON.stringify(invoke.mock.calls[0][0].messages)).toContain('ящиков 4');
    expect(await (await request('approval3d/projects', cookie)).json()).toEqual({ projects: [] });
  });

  it('правит выбранную раннюю редакцию и сохраняет все предыдущие сцены', async () => {
    const cookie = await login();
    const start = await request('approval3d/turn', cookie, { instruction: '', importSpec: spec }, randomUUID());
    const { project: first } = await start.json();
    const base = { projectId: first.id, baseRevisionId: first.revision.id };
    for (const width of [800, 900]) {
      invoke.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify({ spec: { ...spec, size: [width, 750, 450] } }) });
      const instruction = 'Ширина ' + width + ' мм';
      const result = await request('approval3d/turn', cookie, { ...base, instruction }, randomUUID());
      expect(result.status).toBe(200);
      const { project } = await result.json();
      expect(project.revision.scene.size).toEqual([width, 750, 450]);
      expect(project.revision.note).toBe(instruction);
    }
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(invoke.mock.calls[1][0].messages)).toContain('[600,750,450]');
    const path = 'approval3d/projects/' + first.id;
    const { project } = await (await request(path, cookie)).json();
    expect(project.revisions).toMatchObject([{ number: 1 }, { number: 2 }, { number: 3 }]);
    expect(project.revision.id).toBe(project.currentId);
    for (const [index, width] of [600, 800, 900].entries()) {
      const revision = project.revisions[index];
      const selected = await request(path + '?revisionId=' + revision.id, cookie);
      expect(await selected.json()).toMatchObject({
        project: { currentId: project.currentId, revision: { ...revision, scene: { size: [width, 750, 450] } } },
      });
    }
  });

  it('передаёт ИИ референсы выбранной редакции и скрывает их от браузера', async () => {
    const cookie = await login();
    const images = [await photo('jpeg'), await photo('png')];
    const start = await request('approval3d/turn', cookie, { instruction: '', images }, randomUUID());
    expect(start.status).toBe(200);
    const { project } = await start.json();
    expect(project.revision.note).toBe('Создать черновик по фото');
    const edit = { projectId: project.id, baseRevisionId: project.currentId, instruction: 'Измени отделку первой детали' };
    const partId = project.revision.scene.parts[0].id;
    for (const material of ['black', 'white', 'black']) {
      invoke.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify({ overrides: { [partId]: { material } } }) });
    }
    const withPhoto = await request('approval3d/turn', cookie, { ...edit, images: [await photo('webp')] }, randomUUID());
    expect(withPhoto.status).toBe(200);
    const { project: second } = await withPhoto.json();
    const latest = await request('approval3d/turn', cookie, { ...edit, baseRevisionId: second.currentId }, randomUUID());
    expect(latest.status).toBe(200);
    const branch = await request('approval3d/turn', cookie, edit, randomUUID());
    expect(branch.status).toBe(200);
    const attachments = invoke.mock.calls.map(([call]) =>
      JSON.stringify(call.messages).match(/data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+/gu));
    expect(attachments[0]).toEqual([expect.stringContaining('image/jpeg'), expect.stringContaining('image/png')]);
    const cleaned = await sharp(Buffer.from(attachments[0]![0].split(',')[1], 'base64')).metadata();
    expect(cleaned).toMatchObject({ width: 30, height: 40 });
    expect(cleaned.exif).toBeUndefined();
    expect(attachments[1]).toEqual([...attachments[0]!, expect.stringContaining('image/webp')]);
    expect(attachments[2]).toEqual(attachments[1]);
    expect(attachments[3]).toEqual(attachments[0]);
    const opened = await request('approval3d/projects/' + project.id, cookie);
    const payload = JSON.stringify([project, second, await opened.json(), await branch.json(), await latest.json()]);
    expect(payload).not.toMatch(/Референс\.|"images"|"spec"|"data"|"image_ids"/u);
    for (const image of attachments[1]!) expect(payload).not.toContain(image.split(',')[1]);
  });

  it('исключает повторную генерацию и сохранение, даже когда первый запрос ещё выполняется', async () => {
    const cookie = await login();
    const key = randomUUID();
    const body = { instruction: 'Сделай тумбу', images: [await photo('png')] };
    const turn = (owner = cookie) => request('approval3d/turn', owner, body, key);
    expect((await request('approval3d/turn', cookie, body)).status).toBe(400);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    invoke.mockImplementationOnce(async () => {
      started.resolve();
      await resume.promise;
      return { role: 'assistant', content: JSON.stringify({ spec }) };
    });
    const first = turn();
    try {
      await started.promise;
      const retries = [await turn(), await turn()];
      expect(retries.map(response => response.status)).toEqual([503, 503]);
      const changed = await request('approval3d/turn', cookie, { ...body, instruction: 'Шкаф' }, key);
      expect(changed.status).toBe(409);
    } finally {
      resume.resolve();
    }
    const { project } = await (await first).json();
    const replay = await turn();
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ project });
    expect(project.revisions).toMatchObject([{ id: project.currentId, number: 1 }]);
    const changed = await request('approval3d/turn', cookie, { ...body, instruction: 'Шкаф' }, key);
    expect(changed.status).toBe(409);
    const switched = await request('approval3d/turn', cookie, { ...body, quick: true }, key);
    expect(switched.status).toBe(409);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect((await (await request('approval3d/projects', cookie)).json()).projects).toHaveLength(1);
    const other = await (await turn(await login())).json();
    expect(other.project.id).not.toBe(project.id);
  });

  it('проверяет формат, содержимое и размер вложений до обращения к ИИ', async () => {
    const cookie = await login();
    const image = await photo('png');
    const malformed = [
      { ...image, mime: 'image/jpeg' },
      { ...image, data: image.data + '!' },
      { ...image, data: Buffer.from('<svg onload="alert(1)"/>').toString('base64') },
      { ...image, data: Buffer.from(image.data, 'base64').subarray(0, 40).toString('base64') },
    ];
    const send = (images: unknown[]) => request('approval3d/turn', cookie, { instruction: 'Построй тумбу', images }, randomUUID());
    for (const bad of malformed) expect((await send([bad])).status).toBe(400);
    expect((await send(Array(5).fill(image))).status).toBe(400);
    expect((await send([{ ...image, data: Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64') }])).status).toBe(413);
    expect(invoke).not.toHaveBeenCalled();
    expect(await (await request('approval3d/projects', cookie)).json()).toEqual({ projects: [] });
  });

  it('начинает проект только по фото или по проверенному spec.json ограниченного размера', async () => {
    const cookie = await login();
    const submit = (body: object) => request('approval3d/turn', cookie, { instruction: 'Создать проект', ...body }, randomUUID());
    expect((await submit({})).status).toBe(400);
    expect((await submit({ importSpec: { ...spec, name: 'Ф'.repeat(280_000) } })).status).toBe(413);
    expect((await submit({ importSpec: { ...spec, size: [600, 750, -5] } })).status).toBe(422);
    expect((await submit({ importSpec: { ...spec, cabinets: [{ ...spec.cabinets[0], back: 500 }] } })).status).toBe(422);
    expect(invoke).not.toHaveBeenCalled();
    expect(await (await request('approval3d/projects', cookie)).json()).toEqual({ projects: [] });
  });

  it('открывает раздел мастеру и не пускает анонимного посетителя, демо и сборщика', async () => {
    const email = 'master@approval.example.test';
    const password = 'Согласование 3D мастером';
    const registration = await request('registration', undefined, { email, organizationName: 'Мебель' });
    expect(registration.status).toBe(202);
    const token = new URLSearchParams(new URL(inbox.get(email)!).hash.slice(1)).get('confirm-email');
    expect((await request('registration/confirm', undefined, { token, password })).status).toBe(200);
    const master = await session({ email, password });
    const create = { instruction: '', importSpec: spec };
    const { project } = await (await request('approval3d/turn', master, create, randomUUID())).json();
    expect(project.name).toBe('Тумба');
    const worker = 'worker@approval.example.test';
    const temporaryPassword = 'Временный пароль сборщика';
    expect((await request('assemblers', master, { email: worker, temporaryPassword })).status).toBe(201);
    const initial = await session({ email: worker, password: temporaryPassword });
    const nextPassword = 'Новый пароль сборщика';
    expect((await request('account/password', initial, { currentPassword: temporaryPassword, newPassword: nextPassword })).status).toBe(200);
    const assembler = await session({ email: worker, password: nextPassword });
    for (const [cookie, code] of [[undefined, 401], ['pero_web_demo=1', 403], [assembler, 403]] as const) {
      expect((await request('approval3d/projects', cookie)).status).toBe(code);
      expect((await request('approval3d/projects/' + project.id, cookie)).status).toBe(code);
      expect((await request('approval3d/turn', cookie, create, randomUUID())).status).toBe(code);
    }
  });

  it('не читает и не передаёт ИИ чужие проекты и редакции другого изделия', async () => {
    const cookie = await login();
    const other = await login();
    const create = () => request('approval3d/turn', cookie, { instruction: '', importSpec: spec }, randomUUID());
    const { project: first } = await (await create()).json();
    const { project: second } = await (await create()).json();
    const path = 'approval3d/projects/' + first.id;
    expect(await (await request('approval3d/projects', other)).json()).toEqual({ projects: [] });
    expect((await request(path, other)).status).toBe(404);
    expect((await request(path + '?revisionId=' + second.currentId, cookie)).status).toBe(404);
    const edit = { instruction: 'Поменять цвет', projectId: first.id, baseRevisionId: first.currentId };
    expect((await request('approval3d/turn', other, edit, randomUUID())).status).toBe(404);
    expect((await request('approval3d/turn', cookie, { ...edit, baseRevisionId: second.currentId }, randomUUID())).status).toBe(404);
    expect((await request('approval3d/turn', cookie, { ...edit, baseRevisionId: undefined }, randomUUID())).status).toBe(400);
    expect(invoke).not.toHaveBeenCalled();
    expect(await (await request(path, cookie)).json()).toEqual({ project: first });
  });

  it('сверяет первый импорт с заданием и сохраняет все подтверждённые замеры до следующей загрузки', async () => {
    const cookie = await login();
    const importSpec = { ...spec, cabinets: [{ ...spec.cabinets[0], handle: 'bar' }] };
    const submit = (instruction: string) => request('approval3d/turn', cookie, { importSpec, instruction }, randomUUID());
    for (const instruction of [
      'Ширина 1200 мм, три ящика', 'Три ящика', 'Две створки', 'Ящики выезжают влево',
      'Ширина 600 мм, ширина 800 мм', 'Глубина с ручками 450 мм', 'Глубина до фасада 480 мм',
    ]) expect((await submit(instruction)).status).toBe(422);
    expect(await (await request('approval3d/projects', cookie)).json()).toEqual({ projects: [] });
    const result = await submit('Ширина 600 мм, высота 750 мм, глубина до фасада 450 мм, с ручками 480 мм. Два ящика');
    expect(result.status).toBe(200);
    const { project } = await result.json();
    const base = { projectId: project.id, baseRevisionId: project.currentId, instruction: '' };
    const loaded = await request('approval3d/turn', cookie, { ...base, importSpec }, randomUUID());
    expect(loaded.status).toBe(200);
    const { project: second } = await loaded.json();
    for (const revision of [project.revision, second.revision]) {
      expect(revision.scene.dimensionSources).toEqual({ width: 'confirmed', height: 'confirmed', depth: 'calculated' });
      expect(revision.answer).toContain('Глубина до фасадов 450 мм');
    }
    const wrongDepth = await request('approval3d/turn', cookie, {
      ...base, baseRevisionId: second.currentId, importSpec: spec,
    }, randomUUID());
    expect(wrongDepth.status).toBe(422);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('переносит замеры из чата при повторном импорте и отклоняет несовместимые файлы', async () => {
    const cookie = await login();
    const cabinet = { ...spec, cabinets: [{ ...spec.cabinets[0], handle: 'bar' }] };
    invoke.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify({ spec: cabinet }) });
    const start = await request('approval3d/turn', cookie, {
      instruction: 'Ширина 600 мм, высота 750 мм, глубина до фасада 450 мм, с ручками 480 мм',
      images: [await photo('png')],
    }, randomUUID());
    expect(start.status).toBe(200);
    const { project } = await start.json();
    const submit = (baseRevisionId: string, instruction: string, importSpec: object, requirements?: object) =>
      request('approval3d/turn', cookie, { projectId: project.id, baseRevisionId, instruction, importSpec, requirements }, randomUUID());
    const painted = { ...cabinet, cabinets: [{ ...cabinet.cabinets[0], front: 'black' }] };
    for (const note of ['', 'Рабочая версия']) {
      const saved = await submit(project.currentId, note, painted);
      expect(saved.status).toBe(200);
      const { project: updated } = await saved.json();
      expect(updated.revision.scene.dimensionSources).toEqual({ width: 'confirmed', height: 'confirmed', depth: 'calculated' });
      expect(updated.revision.answer).toContain('Глубина до фасадов 450 мм');
      expect(updated.revision.changes.finish).toBe(2);
      for (const bad of [
        { ...painted, size: [800, 750, 450], dimensionSources: { width: 'confirmed' } },
        { ...painted, size: [600, 800, 450] }, { ...painted, size: [600, 750, 460] },
        { ...painted, cabinets: [{ ...painted.cabinets[0], handle: 'none' }] },
      ]) expect((await submit(updated.currentId, note, bad)).status).toBe(422);
    }
    const wider = { ...cabinet, size: [800, 750, 450] };
    for (const response of [
      await submit(project.currentId, 'Ширина 800 мм', wider),
      await submit(project.currentId, '', wider, { width: 800 }),
    ]) {
      expect(response.status).toBe(200);
      expect((await response.json()).project.revision.actual).toMatchObject({ width: 800, height: 750, depth: 480 });
    }
    expect((await submit(project.currentId, 'Ширина 700 мм', wider, { width: 800 })).status).toBe(422);
    const latest = await request('approval3d/projects/' + project.id, cookie);
    expect((await latest.json()).project.revisions).toHaveLength(5);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('защищает отдельную глубину корпуса старой редакции даже без замера до фасада', async () => {
    const cookie = await login();
    const start = await request('approval3d/turn', cookie, {
      instruction: '', importSpec: { ...spec, dimensionSources: { depth: 'confirmed' } },
    }, randomUUID());
    const { project } = await start.json();
    const edit = { projectId: project.id, baseRevisionId: project.currentId, instruction: '' };
    const invalid = await request('approval3d/turn', cookie, {
      ...edit, importSpec: { ...spec, size: [600, 750, 500] },
    }, randomUUID());
    expect(invalid.status).toBe(422);
    const valid = await request('approval3d/turn', cookie, {
      ...edit, importSpec: { ...spec, size: [700, 750, 450] },
    }, randomUUID());
    expect(valid.status).toBe(200);
    expect((await valid.json()).project.revision.scene.dimensionSources.depth).toBe('confirmed');
  });

  it('сохраняет обе одновременные правки из локальных файлов в одном проекте', async () => {
    const cookie = await login();
    const start = await request('approval3d/turn', cookie, { instruction: '', importSpec: spec }, randomUUID());
    const { project } = await start.json();
    const edit = { projectId: project.id, baseRevisionId: project.currentId, instruction: '' };
    const append = (width: number, key: string) => request('approval3d/turn', cookie, {
      ...edit, importSpec: { ...spec, size: [width, 750, 450] },
    }, key);
    const key = randomUUID();
    const invalid = await append(-1, key);
    expect(invalid.status).toBe(422);
    const results = await Promise.all([append(700, key), append(750, randomUUID())]);
    expect(results.map(response => response.status)).toEqual([200, 200]);
    const [a, b] = await Promise.all(results.map(async response => (await response.json()).project.revision));
    expect(a.scene.size[0]).toBe(700);
    expect(b.scene.size[0]).toBe(750);
    expect([a.number, b.number].sort()).toEqual([2, 3]);
    const replay = await (await append(700, key)).json();
    expect(replay.project.revision).toEqual(a);
    const loaded = await (await request('approval3d/projects/' + project.id, cookie)).json();
    expect(loaded.project.revisions).toMatchObject([{ number: 1 }, { number: 2 }, { number: 3 }]);
    expect(loaded.project.revision.number).toBe(3);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('не сохраняет результат при отказе ИИ и выходе из кабинета, разрешает повторить ход', async () => {
    const token = randomUUID();
    invites.set('employee:retry', digest(token));
    const cookie = await session({ token });
    const key = randomUUID();
    const body = { instruction: 'Построй тумбу', images: [await photo('png')] };
    const create = (sessionCookie: string) => request('approval3d/turn', sessionCookie, body, key);
    invoke.mockRejectedValueOnce(Object.assign(new Error('PRIVATE_TOKEN'), { code: 'PROVIDER_UNAVAILABLE' }));
    const failure = await create(cookie);
    expect(failure.status).toBe(503);
    expect(await failure.text()).not.toContain('PRIVATE_TOKEN');
    invoke.mockImplementationOnce(async () => {
      await fetch(origin + '/api/web/session', { method: 'DELETE', headers: { cookie } });
      return { role: 'assistant', content: JSON.stringify({ spec }) };
    });
    expect((await create(cookie)).status).toBe(401);
    const next = await session({ token });
    expect(await (await request('approval3d/projects', next)).json()).toEqual({ projects: [] });
    const completed = await create(next);
    expect(completed.status).toBe(200);
    expect(completed.headers.get('content-type')).toContain('application/json');
    expect(completed.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await completed.json()).project.revisions).toHaveLength(1);
  });
});
