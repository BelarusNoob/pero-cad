import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { changeWebMaterial, compileWebModel, materialOptions, webSpecSchema, type DimensionReviewDraft,
  type WebTurnInput, type WebTurnResult } from '@bazis/web-model';
import { buildApp } from '../../apps/api/src/app.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { LEGACY_GLM_MODEL } from '../../apps/api/src/web/types.js';
import { beginProviderReceipt } from '../../packages/web-model/src/provider-receipt.js';

const connectionString = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN7kAAAAASUVORK5CYII=', 'base64');
const hidden = 'private-planning-snapshot';
const fixtureSpec = (width: number) => webSpecSchema.parse({ version: 1, name: 'Контрольный шкаф',
  modules: [{ id: 'cabinet', name: 'Шкаф', width, height: 720, depth: 400, doors: 2 }], panels: [] });
function draft(width: number): DimensionReviewDraft {
  return { groups: [{ id: 'cabinet', label: 'Шкаф', dimensions: [{ id: 'w', label: 'Ширина', valueMm: width,
    source: width === 600 ? 'estimated' : 'user', basis: width === 600 ? 'По эскизу' : 'Уточнено пользователем',
    scale: { anchorId: 'internal-calibration', factor: .5 } }] }],
    snapshot: { kind: 'component', spec: fixtureSpec(width), bindings: [], brief: hidden, notes: [], imageSizes: [] },
  };
}

describe.skipIf(!connectionString)('подтверждение версионированных размеров в веб-проекте', () => {
  const schema = `web_dimension_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Pool, pool: pg.Pool, app: FastifyInstance;
  let owner: string, other: string;
  const exports = vi.fn(async () => Buffer.from('BZ85dimension-review-fixture'));
  const planner = vi.fn<(input: WebTurnInput) => Promise<WebTurnResult>>();
  const models = vi.fn(async () => ({ defaultId: LEGACY_GLM_MODEL.id, models: [{
    ...LEGACY_GLM_MODEL, provider: 'opencode-go', free: false, vision: true, available: true,
  }] }));
  const suggestion = (width: number): WebTurnResult => ({ kind: 'clarify', text: 'Согласуйте размеры.', dimensionReview: draft(width) });
  const base = '/api/web/projects';

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString, options: `-c search_path=${schema},pg_catalog` });
    for (const file of ['004_web_projects.sql', '005_shared_web_demo.sql', '006_web_viewer_cache.sql', '007_web_model_receipts.sql',
      '008_web_release_gate.sql', '009_web_receipt_telemetry.sql', '010_web_dimension_reviews.sql']) {
      await pool.query(await readFile(new URL(`../../packages/storage/migrations/${file}`, import.meta.url), 'utf8'));
    }
    app = await buildApp({
      cfg: { postgres: { host: '', port: 0, database: '', user: '', password: '' }, apiHost: '127.0.0.1', apiPort: 0,
        publicApiUrl: 'http://localhost', masterKey: 'dimension-review-fixture', opencodeUrl: '' },
      pool,
      web: { demoEnabled: false, demoRecipeVersion: 1, staticRoot: 'apps/web/dist', secureCookies: false,
        invites: new Map([['employee:dimension-reviewer', digest('dimension-owner')], ['employee:dimension-foreign', digest('dimension-foreign')]]),
        runtime: { plan: planner, compile: spec => compileWebModel(spec), demo: () => fixtureSpec(600),
          listModels: models, materials: materialOptions, changeMaterial: changeWebMaterial, exportB3d: exports } },
    });
    await app.ready();
    async function login(token: string) {
      const result = await app.inject({ method: 'POST', url: '/api/web/session', payload: { token } });
      expect(result.statusCode).toBe(200);
      return String(result.headers['set-cookie']).split(';')[0];
    }
    owner = await login('dimension-owner');
    other = await login('dimension-foreign');
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  async function create(cookie = owner) {
    const result = await app.inject({ method: 'POST', url: base, headers: { cookie }, payload: { name: 'Согласование' } });
    expect(result.statusCode).toBe(201);
    return (result.json().project.id as string);
  }
  const get = (project: string, cookie = owner) => app.inject({ method: 'GET', url: `${base}/${project}`, headers: { cookie } });
  const send = (project: string, payload: object, key: string = randomUUID(), cookie = owner) => app.inject({
    method: 'POST', url: `${base}/${project}/messages`, headers: { cookie, 'idempotency-key': key }, payload,
  });
  const address = (id: string, version: number, action: 'confirm' | 'decline' | 'revise' | 'prepare') => ({
    reviewId: id, reviewVersion: version, reviewAction: action,
  });
  function upload(project: string, fields: Record<string, string | number>, name: string) {
    const boundary = 'fixture-' + randomUUID();
    const controls = Object.entries(fields).map(([key, value]) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`).join('');
    const header = `--${boundary}\r\nContent-Disposition: form-data; name="images"; filename="${name}"\r\nContent-Type: image/png\r\n\r\n`;
    return app.inject({ method: 'POST', url: `${base}/${project}/messages`, headers: { cookie: owner, 'idempotency-key': randomUUID(),
      'content-type': 'multipart/form-data; boundary=' + boundary },
    payload: Buffer.concat([Buffer.from(controls + header), png, Buffer.from(`\r\n--${boundary}--\r\n`)]) });
  }
  async function wait(project: string, turnId: string, status: string) {
    await vi.waitFor(async () => {
      const response = await app.inject({ method: 'GET', url: `${base}/${project}/turns/${turnId}/receipt`, headers: { cookie: owner } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ status, calls: [] });
    }, { timeout: 7000, interval: 30 });
    return (await get(project)).json().project;
  }
  const proposal = (project: { messages: { id: string; dimensionReview?: unknown }[] }, id: string) =>
    project.messages.find(message => message.id === id + '-reply')?.dimensionReview as
      { id: string; version: number; state: string; groups: DimensionReviewDraft['groups'] };

  it('сохраняет версии, поправки, новые изображения и решение одного владельца без преждевременного B3D', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    planner.mockImplementation(async input => {
      switch (input.dimensionReview?.action) {
        case 'revise':
          // A bare assent delivered as a correction must not publish even if the planner proposes geometry.
          if (input.text === 'Да.') return { kind: 'propose', text: 'Готово', spec: fixtureSpec(600) };
          return suggestion(input.images.length ? 750 : 700);
        case 'confirm':
          await held;
          return { kind: 'propose', text: 'Собрано по согласованной версии.', execution: 'fast-casework', spec: fixtureSpec(750) };
        default: return suggestion(600);
      }
    });
    const project = await create();
    const start = await upload(project, { text: 'Собери по эскизу.' }, 'before.png');
    expect(start.statusCode).toBe(202);
    const origin: string = start.json().turn.id;
    let current = await wait(project, origin, 'clarify');
    const first = proposal(current, origin);
    expect(first).toMatchObject({ state: 'pending', version: 1, groups: [{ dimensions: [{ valueMm: 600, source: 'estimated' }] }] });
    expect(JSON.stringify(current)).not.toMatch(/private-planning-snapshot|internal-calibration|sourceIds/u);
    expect(current.revisions).toHaveLength(0);
    expect(current.dimensionReviewRecovery).toBeUndefined();
    const original = current.messages.find((message: {id: string}) => message.id === origin).images[0];
    expect((await get(project, other)).statusCode).toBe(404);
    const foreign = await create(other);
    expect((await send(foreign, address(first.id, 1, 'confirm'), randomUUID(), other)).statusCode).toBe(404);

    const calls = planner.mock.calls.length, catalogue = models.mock.calls.length;
    const declined = await send(project, address(first.id, 1, 'decline'), 'decline-once');
    expect(declined.statusCode).toBe(200);
    expect(declined.json().turn.status).toBe('clarify');
    expect(proposal(declined.json().project, origin)).toMatchObject({ id: first.id, version: 1, state: 'declined' });
    expect((await send(project, address(first.id, 1, 'decline'), 'decline-once')).json().turn.id).toBe(declined.json().turn.id);
    expect(planner).toHaveBeenCalledTimes(calls);
    expect(models).toHaveBeenCalledTimes(catalogue);
    expect(exports).not.toHaveBeenCalled();

    const ambient = await send(project, { text: 'Да.' });
    current = await wait(project, ambient.json().turn.id, 'clarify');
    expect(planner.mock.calls.at(-1)?.[0].dimensionReview).toMatchObject({ action: 'revise', draft: {groups: first.groups} });
    expect(proposal(current, origin).state).toBe('declined');
    expect(current.revisions).toHaveLength(0);
    expect(exports).not.toHaveBeenCalled();

    const text = await send(project, { ...address(first.id, 1, 'revise'), text: 'Ширина 700 мм.' });
    current = await wait(project, text.json().turn.id, 'clarify');
    expect(proposal(current, origin).state).toBe('superseded');
    expect(proposal(current, text.json().turn.id)).toMatchObject({ id: first.id, version: 2, state: 'pending', groups: [{dimensions: [{valueMm: 700}]}] });
    expect(planner.mock.calls.at(-1)?.[0].images).toHaveLength(0);
    expect((await send(project, address(first.id, 1, 'confirm'))).statusCode).toBe(409);

    const updated = await upload(project, { ...address(first.id, 2, 'revise'), text: 'Учти новый эскиз.' }, 'after.png');
    expect(updated.statusCode).toBe(202);
    current = await wait(project, updated.json().turn.id, 'clarify');
    const after = current.messages.find((message: {id: string}) => message.id === updated.json().turn.id).images[0];
    expect(proposal(current, updated.json().turn.id)).toMatchObject({ id: first.id, version: 3, state: 'pending' });
    expect(planner.mock.calls.at(-1)?.[0].images.map(image => [image.name, image.source, image.data])).toEqual([
      ['before.png', 'project', png.toString('base64')], ['after.png', 'current', png.toString('base64')],
    ]);
    expect(exports).not.toHaveBeenCalled();
    expect((await send(project, { ...address(first.id, 3, 'confirm'), text: 'Да и сделай высоту 900 мм.' })).statusCode).toBe(400);

    let confirmId: string;
    try {
      const confirmation = { ...address(first.id, 3, 'confirm'), text: 'Подтверждаю размеры.' };
      const requests = await Promise.all([send(project, confirmation, 'confirm-once'), send(project, confirmation, 'confirm-once')]);
      for (const request of requests) expect(request.statusCode).toBe(202);
      confirmId = requests[0].json().turn.id;
      expect(requests[1].json().turn.id).toBe(confirmId);
      expect((await send(project, confirmation)).statusCode).toBe(409);
      expect((await get(project)).json().project.revisions).toHaveLength(0);
    } finally { release(); }
    current = await wait(project, confirmId!, 'ready');
    expect(planner.mock.calls.filter(([input]) => input.dimensionReview?.action === 'confirm')).toHaveLength(1);
    expect(planner.mock.calls.at(-1)?.[0].images).toEqual([]);
    expect(planner.mock.calls.at(-1)?.[0].dimensionReview?.draft?.groups[0].dimensions[0].valueMm).toBe(750);
    expect(proposal(current, updated.json().turn.id).state).toBe('confirmed');
    expect(current.revisions).toHaveLength(1);
    const revision = current.revisions[0];
    expect(revision.scene.bounds.max[0]).toBe(750);
    expect(revision.dimensionProvenance).toMatchObject({ id: first.id, version: 3, sourceAttachmentIds: [original.id, after.id],
      groups: [{ dimensions: [{ valueMm: 750, source: 'user' }] }] });
    expect(current.messages.find((message: {id:string}) => message.id === confirmId + '-reply')).not.toHaveProperty('modelId');
    expect(JSON.stringify(current)).not.toMatch(/private-planning-snapshot|internal-calibration/u);
    expect(exports).toHaveBeenCalledTimes(1);

    const rebuilt = await app.inject({ method: 'POST', url: `${base}/${project}/revisions/${revision.id}/rebuild`,
      headers: { cookie: owner, 'idempotency-key': randomUUID() } });
    expect(rebuilt.statusCode).toBe(202);
    current = await wait(project, rebuilt.json().turn.id, 'ready');
    expect(current.revisions[0].dimensionProvenance).toEqual(revision.dimensionProvenance);
    expect((await app.inject({ method: 'GET', url: original.url, headers: { cookie: owner } })).rawPayload).toEqual(png);
  });

  it('восстанавливает последнее старое уточнение из его прежнего задания и исходной партии', async () => {
    planner.mockImplementation(async input => input.dimensionReview?.action === 'prepare'
      ? suggestion(600) : { kind: 'clarify', text: 'Уточните ширину изделия и глубину.' });
    exports.mockClear();
    const project = await create();
    const before = await upload(project, { text: 'Построй шкаф по исходному эскизу.' }, 'legacy.png');
    await wait(project, before.json().turn.id, 'clarify');
    const clarification = await send(project, { text: 'Пока известна только ширина.' });
    const legacyId: string = clarification.json().turn.id;
    let current = await wait(project, legacyId, 'clarify');
    expect(current.dimensionReviewRecovery).toEqual({ turnId: legacyId });
    expect((await send(project, address(before.json().turn.id, 0, 'prepare'))).statusCode).toBe(409);
    const prepared = await send(project, address(legacyId, 0, 'prepare'), 'prepare-once');
    expect(prepared.statusCode).toBe(202);
    current = await wait(project, prepared.json().turn.id, 'clarify');
    expect(current.dimensionReviewRecovery).toBeUndefined();
    expect(planner.mock.calls.at(-1)?.[0]).toMatchObject({ dimensionReview: { action: 'prepare' }, images: [{ name: 'legacy.png', source: 'project' }] });
    expect(planner.mock.calls.at(-1)?.[0].text).toContain('Построй шкаф по исходному эскизу.');
    expect(planner.mock.calls.at(-1)?.[0].text).toContain('Пока известна только ширина.');
    expect(proposal(current, prepared.json().turn.id)).toMatchObject({ version: 1, state: 'pending' });
    expect(current.revisions).toHaveLength(0);
    expect(exports).not.toHaveBeenCalled();
  });

  it('повторно подготавливает размеры после ответа без карточки с теми же фото и замороженным заданием', async () => {
    let preparations = 0;
    planner.mockImplementation(async input => input.dimensionReview?.action === 'prepare' && ++preparations === 2
      ? suggestion(600) : { kind: 'clarify', text: 'Нужен более читаемый ориентир.' });
    const project = await create();
    const original = await upload(project, { text: 'Построй шкаф по общему виду.' }, 'reference.png');
    const originalId: string = original.json().turn.id;
    await wait(project, originalId, 'clarify');
    const sizes = await send(project, { text: 'Высота шкафа 2400 мм.' });
    const legacyId: string = sizes.json().turn.id;
    await wait(project, legacyId, 'clarify');

    const first = await send(project, address(legacyId, 0, 'prepare'), 'prepare-incomplete');
    expect(first.statusCode).toBe(202);
    const firstId: string = first.json().turn.id;
    const interim = await wait(project, firstId, 'clarify');
    expect(interim.dimensionReviewRecovery).toEqual({ turnId: firstId });
    expect(proposal(interim, firstId)).toBeUndefined();
    expect(interim.revisions).toHaveLength(0);
    expect((await send(project, address(legacyId, 0, 'prepare'))).statusCode).toBe(409);
    expect((await send(project, address(legacyId, 0, 'prepare'), 'prepare-incomplete')).json().turn.id).toBe(firstId);

    const second = await send(project, address(firstId, 0, 'prepare'), 'prepare-second');
    expect(second.statusCode).toBe(202);
    const secondId: string = second.json().turn.id;
    const finished = await wait(project, secondId, 'clarify');
    const inputs = planner.mock.calls.map(([input]) => input).filter(input => input.sessionId === project && input.dimensionReview?.action === 'prepare');
    expect(inputs).toHaveLength(2);
    expect(inputs[1].text).toBe(inputs[0].text);
    expect(inputs[1].text).toBe('Построй шкаф по общему виду.\nВысота шкафа 2400 мм.');
    expect(inputs[1].images).toEqual(inputs[0].images);
    expect(inputs[1].images).toHaveLength(1);
    expect(inputs[1].images[0]).toMatchObject({ name: 'reference.png', data: png.toString('base64'), sourceTurnId: originalId });
    expect(finished.dimensionReviewRecovery).toBeUndefined();
    expect(proposal(finished, secondId)).toMatchObject({ version: 1, state: 'pending' });
    expect(finished.revisions).toHaveLength(0);
  });

  it('не предлагает повторную подготовку старого ответа без карточки при опубликованной редакции', async () => {
    planner.mockImplementation(async input => input.text === 'Собери по точным габаритам.'
      ? { kind: 'propose', text: 'Собрано.', spec: fixtureSpec(600) }
      : { kind: 'clarify', text: 'Нужен различимый ориентир.' });
    const project = await create();
    const created = await send(project, { text: 'Собери по точным габаритам.' });
    const published = await wait(project, created.json().turn.id, 'ready');
    const initial = await upload(project, { text: 'Оцени размеры по виду.' }, 'reference.png');
    const initialId: string = initial.json().turn.id;
    const before = await wait(project, initialId, 'clarify');
    expect(before.dimensionReviewRecovery).toEqual({ turnId: initialId });

    const prepared = await send(project, address(initialId, 0, 'prepare'));
    expect(prepared.statusCode).toBe(202);
    const preparedId: string = prepared.json().turn.id;
    const latest = await wait(project, preparedId, 'clarify');
    expect(latest.dimensionReviewRecovery).toBeUndefined();
    expect(latest.revisions.map(({ id }: { id: string }) => id)).toEqual([published.activeRevisionId]);
    expect((await send(project, address(preparedId, 0, 'prepare'))).statusCode).toBe(409);
  });

  it.each(['casework', 'partition', 'recipe'] as const)('нормализует наблюдения %s при чтении карточки и решения, сохраняя данные в БД', async kind => {
    const dimensions: DimensionReviewDraft['groups'] = [
      { id: 'product', label: 'Шкаф', dimensions: [
        { id: 'width', label: 'Ширина', valueMm: 600, source: 'estimated', basis: 'По фото', scale: { anchorId: 'anchor-door-b-height', factor: .3 } },
        { id: 'height', label: 'Высота', valueMm: 720, source: 'estimated', basis: 'По фото' },
      ] },
      { id: 'scale-reference', label: 'Ориентиры', dimensions: ['a', 'b'].map(key =>
        ({ id: `anchor-door-${key}-height`, label: 'Высота двери', valueMm: 2000, source: 'user', basis: 'По сообщению' })) },
    ];
    type Cabinet = NonNullable<Extract<DimensionReviewDraft['snapshot'], {kind:'casework'}>['perception']>;
    const photo: Cabinet = { kind: 'cabinet', subject: 'Шкаф', sources: [{ image: 1, role: 'appearance' }],
      overview: { image: 1, framing: 'full', pose: 'front', quad: [[0, 0], [100, 0], [100, 100], [0, 100]] },
      anchors: ['a', 'b'].map(key => ({ id: 'door-' + key, kind: 'door', image: 1, label: 'Дверь', plane: 'coplanar',
        basis: 'Видимый ориентир', quad: [[10, 10], [20, 10], [20, 40], [10, 40]] })) };
    const context = { brief: `Высота шкафа 720 мм. ${hidden}`, notes: [], imageSizes: [{ width: 101, height: 101 }] };
    const common = { ...context, perception: photo };
    const snapshot: DimensionReviewDraft['snapshot'] = kind === 'casework'
      ? { ...common, kind, layout: { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [], accessories: [] }, views: [], bindings: [] }
      : kind === 'partition'
        ? { ...common, kind, perception: { ...photo, kind: 'partition', partition: { image: 1, mounting: 'unknown', bands: [{ kind: 'slat' }],
          finish: { wood: 'unknown', tone: 'unknown' } } } }
        : { ...common, kind, recipe: { form: 'existing', spec: fixtureSpec(600) } };
    const stored = { groups: dimensions, snapshot };
    planner.mockImplementation(async input => input.dimensionReview?.action === 'confirm'
      ? { kind: 'propose', text: 'Собрано.', spec: fixtureSpec(600) }
      : input.dimensionReview?.action === 'revise'
        ? { kind: 'answer', text: 'Проверено.' }
        : { kind: 'clarify', text: 'Согласуйте размеры.', dimensionReview: stored });
    const project = await create();
    const original = await send(project, { text: 'Оцени размеры шкафа.' });
    const turnId: string = original.json().turn.id;
    const offered = proposal(await wait(project, turnId, 'clarify'), turnId);
    expect(Object.keys(offered).sort()).toEqual(['groups', 'id', 'state', 'version']);
    expect(offered.version).toBe(1);
    expect(offered.groups).toMatchObject([
      { id: 'product', dimensions: [ { id: 'width', valueMm: 600 }, { id: 'height', valueMm: 720, source: 'user' } ] },
      { id: 'scale-reference', dimensions: [{ id: 'anchor-door-a-height', valueMm: 2000 }] },
    ]);
    expect(JSON.stringify(offered)).not.toMatch(/scale"|perception|private-planning-snapshot/u);

    const available = models.getMockImplementation()!;
    models.mockRejectedValue(new Error('каталог отключён для проверки локальной правки'));
    try {
      const corrected = await send(project, { ...address(offered.id, 1, 'revise'), text: 'Высота двери 2200 мм.' });
      expect(corrected.statusCode).toBe(202);
      await wait(project, corrected.json().turn.id, 'clarify');
      const context = planner.mock.calls.at(-1)?.[0].dimensionReview?.draft;
      expect(context?.groups[0].dimensions[0].scale?.anchorId).toBe('anchor-door-a-height');
      expect(context?.groups[1].dimensions).toHaveLength(1);

      const confirm = await send(project, address(offered.id, 1, 'confirm'));
      expect(confirm.statusCode).toBe(202);
      const finished = await wait(project, confirm.json().turn.id, 'ready');
      expect(planner.mock.calls.at(-1)?.[0].dimensionReview?.draft?.groups).toEqual(context?.groups);
      expect(finished.revisions[0].dimensionProvenance).toMatchObject({ id: offered.id, version: 1, groups: offered.groups });
      expect(finished.revisions[0].dimensionProvenance).not.toHaveProperty('draft');
      const raw = await pool.query('SELECT version,draft FROM web_dimension_reviews WHERE id=$1', [offered.id]);
      expect(raw.rows).toEqual([{ version: 1, draft: stored }]);
    } finally { models.mockImplementation(available); }
  });

  it('заменяет неподходящую подтверждённую версию и строит единожды по исправленной карточке', async () => {
    planner.mockImplementation(async input => {
      if (input.dimensionReview?.action !== 'confirm') return suggestion(600);
      const supplied = input.dimensionReview.draft?.groups[0].dimensions[0].valueMm;
      if (supplied === 600) return { ...suggestion(710), text: 'Ширина 600 мм не вмещает выбранные детали. Предлагаю 710 мм.' };
      return { kind: 'propose', text: 'Готова редакция шириной 710 мм.', spec: fixtureSpec(710) };
    });
    exports.mockClear();
    const project = await create();
    const original = await send(project, { text: 'Собери шкаф с предполагаемыми габаритами.' });
    expect(original.statusCode).toBe(202);
    const originalId = original.json().turn.id;
    const proposed = proposal(await wait(project, originalId, 'clarify'), originalId);
    const first = await send(project, { ...address(proposed.id, 1, 'confirm'), text: 'Да, построить.' });
    expect(first.statusCode).toBe(202);
    const attempt = first.json().turn.id;
    const response = await wait(project, attempt, 'clarify');
    expect(response.revisions).toHaveLength(0);
    expect(proposal(response, originalId).state).toBe('superseded');
    expect(proposal(response, attempt)).toMatchObject({ id: proposed.id, version: 2, state: 'pending' });
    expect((await send(project, address(proposed.id, 1, 'confirm'))).statusCode).toBe(409);
    expect(exports).not.toHaveBeenCalled();

    const corrected = await send(project, address(proposed.id, 2, 'confirm'));
    expect(corrected.statusCode).toBe(202);
    const final = await wait(project, corrected.json().turn.id, 'ready');
    expect(final.revisions).toHaveLength(1);
    expect(final.revisions[0].dimensionProvenance).toMatchObject({ id: proposed.id, version: 2 });
    expect(final.revisions[0].scene.bounds.max[0]).toBe(710);
    expect(exports).toHaveBeenCalledTimes(1);
  });

  it('после сбоя экспорта повторяет тот же подтверждённый ход и ту же версию', async () => {
    planner.mockImplementation(async input => input.dimensionReview?.action === 'confirm'
      ? { kind: 'propose', text: 'Принято.', spec: fixtureSpec(input.dimensionReview.draft!.groups[0].dimensions[0].valueMm) }
      : suggestion(680));
    const project = await create();
    const initial = await send(project, { text: 'Подготовь размеры для шкафа.' });
    const origin: string = initial.json().turn.id;
    const offered = proposal(await wait(project, origin, 'clarify'), origin);
    exports.mockRejectedValueOnce(new Error('synthetic export interruption'));
    const submitted = await send(project, address(offered.id, offered.version, 'confirm'), 'confirm-retry-key');
    expect(submitted.statusCode).toBe(202);
    const turnId: string = submitted.json().turn.id;
    const failed = await wait(project, turnId, 'failed');
    expect(proposal(failed, origin).state).toBe('confirmed');
    expect(failed.revisions).toHaveLength(0);
    const repeat = () => app.inject({ method: 'POST', url: `${base}/${project}/turns/${turnId}/retry`, headers: { cookie: owner }, payload: { generation: 0 } });
    expect((await repeat()).statusCode).toBe(202);
    const published = await wait(project, turnId, 'ready');
    expect((await repeat()).json().turn.id).toBe(turnId);
    expect(published.revisions[0].dimensionProvenance).toMatchObject({ id: offered.id, version: offered.version });
    expect(published.revisions[0].scene.bounds.max[0]).toBe(680);
    const confirms = planner.mock.calls.map(([input]) => input).filter(input => input.dimensionReview?.action === 'confirm' &&
      input.sessionId === project);
    expect(confirms).toHaveLength(2);
    expect(confirms[0].dimensionReview).toEqual(confirms[1].dimensionReview);
    expect(confirms.every(input => input.images.length === 0)).toBe(true);
  });

  it('выполняет числовую поправку без каталога, а текст и новые фото проходят обычную проверку модели', async () => {
    let simulateProvider = false;
    planner.mockImplementation(async input => {
      if (simulateProvider) await beginProviderReceipt('opencode-go', 'glm-5.3-flash', 'reference');
      const width = Number(input.text.match(/Ширина (\d+)/u)?.[1] ?? 600);
      return suggestion(width);
    });
    const implementation = models.getMockImplementation()!;
    const project = await create();
    const initial = await upload(project, { text: 'Подготовь размеры шкафа.' }, 'reference.png');
    expect(initial.statusCode).toBe(202);
    const origin: string = initial.json().turn.id;
    const first = proposal(await wait(project, origin, 'clarify'), origin);
    models.mockRejectedValue(new Error('fixture catalogue offline'));
    try {
      const queried = models.mock.calls.length;
      const local = { ...address(first.id, 1, 'revise'), text: 'Ширина 760 мм.', modelId: 'opencode/unavailable-selection' };
      const post = await send(project, local, 'outage-revision');
      expect(post.statusCode).toBe(202);
      const turnId: string = post.json().turn.id;
      let current = await wait(project, turnId, 'clarify');
      expect(proposal(current, turnId)).toMatchObject({ id: first.id, version: 2, groups: [{ dimensions: [{ valueMm: 760 }] }] });
      expect(planner.mock.calls.at(-1)?.[0].images).toHaveLength(0);
      expect((await send(project, local, 'outage-revision')).json().turn.id).toBe(turnId);
      expect((await send(project, { ...local, text: 'Ширина 765 мм.' }, 'outage-revision')).statusCode).toBe(409);
      expect((await send(project, local)).statusCode).toBe(409);
      expect(models).toHaveBeenCalledTimes(queried);

      const ambiguity = await send(project, { ...address(first.id, 2, 'revise'), text: 'Почему предлагается такой габарит?', localDimensionReview: true });
      expect(ambiguity.statusCode).toBe(503);
      const photo = await upload(project, { ...address(first.id, 2, 'revise'), text: 'Ширина 770 мм.' }, 'new-photo.png');
      expect(photo.statusCode).toBe(503);
      expect(models).toHaveBeenCalledTimes(queried + 2);

      // The worker keeps this guarantee even if a planner erroneously attempts a provider request.
      simulateProvider = true;
      const work = await send(project, { ...address(first.id, 2, 'revise'), text: 'Ширина 780 мм.' });
      expect(work.statusCode).toBe(202);
      const retryId: string = work.json().turn.id;
      current = await wait(project, retryId, 'failed');
      expect(proposal(current, turnId).state).toBe('pending');
      expect(proposal(current, retryId)).toBeUndefined();
      const persisted = await pool.query('SELECT request FROM web_turns WHERE id=$1', [retryId]);
      expect(persisted.rows[0].request).toMatchObject({ localDimensionReview: true });
      simulateProvider = false;
      const resumed = await app.inject({ method: 'POST', url: `${base}/${project}/turns/${retryId}/retry`, headers: { cookie: owner }, payload: { generation: 0 } });
      expect(resumed.statusCode).toBe(202);
      current = await wait(project, retryId, 'clarify');
      expect(proposal(current, retryId)).toMatchObject({ id: first.id, version: 3, groups: [{ dimensions: [{ valueMm: 780 }] }] });
      expect(current.revisions).toHaveLength(0);
      expect(models).toHaveBeenCalledTimes(queried + 2);
    } finally {
      models.mockImplementation(implementation);
    }
  });
});
