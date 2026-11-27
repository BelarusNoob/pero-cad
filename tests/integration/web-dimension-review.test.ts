import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { changeWebMaterial, compileWebModel, designWebFurniture, materialOptions, reviewBuiltArtifact, webSpecSchema, type CaseworkInput, type DimensionReviewDraft,
  type WebTurnInput, type WebTurnResult } from '@bazis/web-model';
import { buildApp } from '../../apps/api/src/app.js';
import { digest, WebStore } from '../../apps/api/src/web/storage.js';
import { LEGACY_GLM_MODEL } from '../../apps/api/src/web/types.js';
import { beginProviderReceipt } from '../../packages/web-model/src/provider-receipt.js';
import { answerDimensionReview } from '../../packages/web-model/src/dimension-review.js';
import { prepareMeasuredHandleReview } from '../../packages/web-model/src/measured-handle-review.js';
import { handleReferencePng, measuredHandleFixture } from '../../packages/web-model/tests/measured-handle-fixture.js';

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
  const exports = vi.fn<(scene: ReturnType<typeof compileWebModel>['scene']) => Promise<Buffer>>(async () => Buffer.from('BZ85dimension-review-fixture'));
  const planner = vi.fn<(input: WebTurnInput) => Promise<WebTurnResult>>();
  const inspect = vi.fn<typeof reviewBuiltArtifact>(async (_input, proposal) => ({ proposal, review: { method: 'engineering-observations' } }));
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
      '008_web_release_gate.sql', '009_web_receipt_telemetry.sql', '010_web_dimension_reviews.sql', '011_web_turn_checkpoints.sql', '012_web_receipt_diagnostics.sql']) {
      await pool.query(await readFile(new URL(`../../packages/storage/migrations/${file}`, import.meta.url), 'utf8'));
    }
    app = await buildApp({
      cfg: { postgres: { host: '', port: 0, database: '', user: '', password: '' }, apiHost: '127.0.0.1', apiPort: 0,
        publicApiUrl: 'http://localhost', masterKey: 'dimension-review-fixture', opencodeUrl: '' },
      pool,
      web: { demoEnabled: false, demoRecipeVersion: 1, staticRoot: 'apps/web/dist', secureCookies: false,
        invites: new Map([['employee:dimension-reviewer', digest('dimension-owner')], ['employee:dimension-foreign', digest('dimension-foreign')]]),
        runtime: { plan: planner, reviewArtifact: inspect, compile: spec => compileWebModel(spec), demo: () => fixtureSpec(600),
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
  function upload(project: string, fields: Record<string, string | number>, name: string, bytes = png, cookie = owner) {
    const boundary = 'fixture-' + randomUUID();
    const controls = Object.entries(fields).map(([key, value]) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`).join('');
    const header = `--${boundary}\r\nContent-Disposition: form-data; name="images"; filename="${name}"\r\nContent-Type: image/png\r\n\r\n`;
    return app.inject({ method: 'POST', url: `${base}/${project}/messages`, headers: { cookie, 'idempotency-key': randomUUID(),
      'content-type': 'multipart/form-data; boundary=' + boundary },
    payload: Buffer.concat([Buffer.from(controls + header), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]) });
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

  function measuredHandleSetup(withChoices: boolean) {
    const { input, sources, pending } = measuredHandleFixture(withChoices);
    pending.image = input.layout.visualImage = 1;
    input.layout.sources = [{ image: 1, role: 'appearance' }];
    sources.roles = ['appearance'];
    sources.sizes.length = 1;
    const saved = prepareMeasuredHandleReview(input, sources, pending)!;
    planner.mockImplementation(async params => params.dimensionReview ? designWebFurniture(params) :
      { kind: 'clarify', text: 'Уточните ручку у стыка.', dimensionReview: saved });
    return saved;
  }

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

  it('передаёт конструктивный источник от актуальной редакции, сохраняет архив и соблюдает текстовый режим', async () => {
    const privateSource = 'frozen-private-construction-fixture';
    const initialSpec = fixtureSpec(600);
    const installed = (y: number) => ({ ...initialSpec, modules: initialSpec.modules.map(module => ({ ...module, y })) });
    const layout: CaseworkInput['layout'] = { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], accessories: [], blocks: [{
      id: 'cabinet', name: 'Шкаф', kind: 'cabinet', bbox: [100, 100, 900, 900], dimensions: { widthMm: 580 },
      faces: [{ kind: 'door', count: 2, repeat: 'x', bbox: [100, 100, 900, 900] }],
    }] };
    const agreed: DimensionReviewDraft = { groups: [{ id: 'product', label: 'Шкаф', dimensions: [
      { id: 'width', label: 'Ширина', valueMm: 600, source: 'user', basis: 'По заданию' },
      { id: 'height', label: 'Высота', valueMm: 720, source: 'user', basis: 'По заданию' },
      { id: 'depth', label: 'Глубина', valueMm: 400, source: 'estimated', basis: 'Согласовано по виду' },
    ] }], snapshot: { kind: 'casework', layout, notes: [], views: [], brief: privateSource, imageSizes: [{ width: 1, height: 1 }],
      bindings: [{ row: 'width', kind: 'block', id: 'cabinet', axis: 'widthMm' },
        { row: 'height', kind: 'block', id: 'cabinet', axis: 'heightMm' }, { row: 'depth', kind: 'block', id: 'cabinet', axis: 'depthMm' }] } };
    const inherited: CaseworkInput = { layout: { ...layout, blocks: [{ ...layout.blocks[0], dimensions: { widthMm: 600, heightMm: 720, depthMm: 400 } }] },
      notes: [], views: [], brief: privateSource, requestText: 'Габариты изделия 600 × 720 × 400 мм.' };
    function revisedSource(y: number): CaseworkInput {
      const [block] = inherited.layout.blocks;
      return { ...inherited, brief: `${privateSource}. Низ шкафа ${y} мм от пола.`,
        layout: { ...inherited.layout, blocks: [{ ...block, dimensions: { ...block.dimensions, yMm: y } }] } };
    }
    const referenceEdit = 'Исправь положение корпуса по референсу.';
    const textEdit = 'Пересобери корпус по референсу. Низ шкафа 180 мм от пола.';
    const afterMaterial = 'Сверь расположение корпуса по референсу.';
    planner.mockImplementation(async input => {
      if (input.dimensionReview?.action === 'confirm') return { kind: 'propose', text: 'Готова исходная редакция.', spec: initialSpec };
      if (input.text === referenceEdit) return { kind: 'propose', text: 'Уточнено положение.', spec: installed(150),
        preservedEnvelope: true, caseworkSource: revisedSource(150) };
      if (input.text === textEdit) return { kind: 'propose', text: 'Изменена отметка.', spec: installed(180),
        preservedEnvelope: true, caseworkSource: revisedSource(180) };
      if (input.text === afterMaterial) return { kind: 'answer', text: 'Проверена текущая редакция.' };
      return { kind: 'clarify', text: 'Подтвердите размеры.', dimensionReview: agreed };
    });
    const originalExport = exports.getMockImplementation()!;
    const imageReads = vi.spyOn(WebStore.prototype, 'images');
    exports.mockImplementation(async scene => Buffer.from('BZ85:' + JSON.stringify(scene.bounds)));
    try {
      const project = await create();
      const inputs = (text: string) => planner.mock.calls.map(([input]) => input).filter(input => input.sessionId === project && input.text === text);
      const start = await upload(project, { text: 'Оцени размеры шкафа по исходному фото.' }, 'original-cabinet.png');
      expect(start.statusCode).toBe(202);
      const initialTurn: string = start.json().turn.id;
      const initial = await wait(project, initialTurn, 'clarify');
      const offered = proposal(initial, initialTurn);
      const photo = initial.messages.find((message: { id: string }) => message.id === initialTurn).images[0];
      const confirm = await send(project, address(offered.id, 1, 'confirm'));
      expect(confirm.statusCode).toBe(202);
      const confirmTurn: string = confirm.json().turn.id;
      const first = (await wait(project, confirmTurn, 'ready')).revisions[0];
      const archivedRow = async () => (await pool.query('SELECT spec,scene,estimate,b3d,glb FROM web_revisions WHERE project_id=$1 AND id=$2',
        [project, first.id])).rows[0];
      const archive = await archivedRow();
      const artifact = (url: string, cookie = owner) => app.inject({ method: 'GET', url, headers: { cookie } });
      expect((await pool.query("SELECT request ? 'caseworkSource' AS saved FROM web_turns WHERE id=$1", [confirmTurn])).rows[0].saved).toBe(false);
      expect(first.scene.bounds).toEqual({ min: [0, 0, 0], max: [600, 720, 400] });
      expect(first.dimensionProvenance).toMatchObject({ id: offered.id, version: 1, sourceAttachmentIds: [photo.id], groups: offered.groups });

      const key = 'construction-edit-once';
      const [edit, duplicate] = await Promise.all([send(project, { text: referenceEdit }, key), send(project, { text: referenceEdit }, key)]);
      expect(edit.statusCode).toBe(202);
      expect(duplicate.json().turn.id).toBe(edit.json().turn.id);
      const secondTurn: string = edit.json().turn.id;
      const secondProject = await wait(project, secondTurn, 'ready');
      const second = secondProject.revisions[0];
      expect(second.number).toBe(2);
      expect(inputs(referenceEdit)).toHaveLength(1);
      const [used] = inputs(referenceEdit);
      expect(used.current).toEqual(initialSpec);
      expect(used.caseworkSource).toEqual(inherited);
      expect(used.images).toEqual([expect.objectContaining({ name: 'original-cabinet.png', mimeType: 'image/png', data: png.toString('base64'),
        source: 'project', sourceImageNumber: 1, sourceTurnId: initialTurn })]);
      expect(imageReads.mock.calls.some(([job]) => job.id === secondTurn)).toBe(true);
      expect(second.scene.bounds.min[1]).toBe(150);
      expect(second.dimensionProvenance).toEqual(first.dimensionProvenance);
      const storedSource = async (id: string) => (await pool.query("SELECT request->'caseworkSource' AS source FROM web_turns WHERE id=$1", [id])).rows[0].source;
      expect(await storedSource(secondTurn)).toEqual({ input: revisedSource(150), sourceIds: [photo.id] });

      const editWithoutImages = await send(project, { text: textEdit, referenceMode: 'text-only' });
      expect(editWithoutImages.statusCode).toBe(202);
      const thirdTurn: string = editWithoutImages.json().turn.id;
      const thirdProject = await wait(project, thirdTurn, 'ready');
      const third = thirdProject.revisions[0];
      expect(thirdProject.revisions.map((revision: { number: number }) => revision.number)).toEqual([3, 2, 1]);
      expect(inputs(textEdit)).toHaveLength(1);
      const [textOnly] = inputs(textEdit);
      expect(textOnly.current).toEqual(installed(150));
      expect(textOnly.caseworkSource).toEqual(revisedSource(150));
      expect(textOnly.images).toEqual([]);
      expect(imageReads.mock.calls.some(([job]) => job.id === thirdTurn)).toBe(false);
      expect(await storedSource(thirdTurn)).toEqual({ input: revisedSource(180), sourceIds: [photo.id] });
      expect(third.scene.bounds.min[1]).toBe(180);
      expect(third.dimensionProvenance).toEqual(first.dimensionProvenance);
      expect((await send(project, { text: referenceEdit }, key)).json().turn.id).toBe(secondTurn);
      expect(inputs(referenceEdit)).toHaveLength(1);

      const beforeMaterial = planner.mock.calls.length;
      const change = await app.inject({ method: 'POST', url: `${base}/${project}/materials`, headers: { cookie: owner, 'idempotency-key': randomUUID() },
        payload: { baseRevisionId: third.id, fromId: 'board-oak', toId: 'board-white' } });
      expect(change.statusCode).toBe(202);
      const changeTurn: string = change.json().turn.id;
      const fourth = (await wait(project, changeTurn, 'ready')).revisions[0];
      expect(planner).toHaveBeenCalledTimes(beforeMaterial);
      expect(await storedSource(changeTurn)).toBeNull();
      expect(fourth.dimensionProvenance).toEqual(first.dimensionProvenance);
      const followup = await send(project, { text: afterMaterial, referenceMode: 'text-only' });
      expect(followup.statusCode).toBe(202);
      const finished = await wait(project, followup.json().turn.id, 'ready');
      expect(finished.activeRevisionId).toBe(fourth.id);
      expect(inputs(afterMaterial)).toHaveLength(1);
      expect(inputs(afterMaterial)[0].current?.modules[0]).toMatchObject({ y: 180, boardMaterial: 'board-white' });
      expect(inputs(afterMaterial)[0]).not.toHaveProperty('caseworkSource');

      expect((await get(project, other)).statusCode).toBe(404);
      expect((await send(project, { text: referenceEdit }, randomUUID(), other)).statusCode).toBe(404);
      expect((await artifact(photo.url, other)).statusCode).toBe(404);
      expect((await artifact(photo.url)).rawPayload).toEqual(png);
      for (const [url, before] of [[first.bazis.url, archive.b3d], [first.glb.url, archive.glb]] as const) {
        expect((await artifact(url, other)).statusCode).toBe(404);
        const response = await artifact(url);
        expect(response.statusCode).toBe(200);
        expect(response.rawPayload).toEqual(before);
      }
      expect((await artifact(third.bazis.url)).rawPayload).not.toEqual(archive.b3d);
      expect((await artifact(third.glb.url)).rawPayload).not.toEqual(archive.glb);
      expect(await archivedRow()).toEqual(archive);
      expect((await pool.query('SELECT owner_key FROM web_projects WHERE id=$1', [project])).rows[0].owner_key).toBe('employee:dimension-reviewer');
      const original = finished.revisions.at(-1);
      expect(original.scene.bounds).toEqual(first.scene.bounds);
      expect(original.dimensionProvenance).toEqual(first.dimensionProvenance);
      expect(JSON.stringify([secondProject, thirdProject, finished])).not.toMatch(new RegExp(`caseworkSource|${privateSource}`, 'u'));
    } finally {
      imageReads.mockRestore();
      exports.mockImplementation(originalExport);
    }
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
    expect(confirms).toHaveLength(1);
    expect(confirms.every(input => input.images.length === 0)).toBe(true);
  });

  it.each(['measurable', 'legacy-retry', 'legacy-changed', 'mismatch', 'insufficient', 'visible-crop', 'visible-mismatch',
    'changed-bytes', 'wrong-order', 'forged-hash', 'foreign-source'] as const)
  ('проверяет при подтверждении исходники выбранной версии и сохраняет достоверный результат (%s)', async mode => {
    const cropped = mode === 'visible-crop' || mode === 'visible-mismatch';
    const estimated = cropped || mode === 'insufficient';
    const body = cropped ? '<rect y="40" width="600" height="720" fill="#95734e"/>' +
      '<path d="M185 40v720 M400 40v720 M0 270h600 M0 520h600" stroke="#372d24" stroke-width="2"/>' :
      '<rect x="100" y="40" width="600" height="720" fill="#644c40"/>';
    const photo = await sharp(Buffer.from('<svg width="800" height="800"><rect width="800" height="800" fill="white"/>' +
      body + '</svg>')).png().toBuffer();
    const brief = estimated ? 'Высота шкафа 720 мм, ширину оцени по исходному фото.' : 'Шкаф размером 600 × 720 × 400 мм.';
    const bbox: [number,number,number,number] = cropped ? [0, 50, 750, 950] : [125, 50, 875, 950];
    const card = (visualImage: number): DimensionReviewDraft => ({
      sourceHashes: ['PRIVATE_UNTRUSTED_PLANNER_VALUE'],
      groups: [{ id: 'product', label: 'Шкаф', dimensions: [
        { id: 'width', label: 'Ширина', valueMm: 600, source: estimated ? 'estimated' : 'user',
          basis: cropped ? 'Ширина видимой части фасада' : 'По заданию',
          ...(cropped && { scale: { anchorId: 'height', factor: 600 / 720,
            optical: { scope: 'visible-width', sourceImage: visualImage } } }) },
        { id: 'height', label: 'Высота', valueMm: 720, source: 'user', basis: 'По заданию' },
        { id: 'depth', label: 'Глубина', valueMm: 400, source: 'user', basis: 'По заданию' },
      ] }],
      snapshot: { kind: 'casework', brief, notes: [], views: [], imageSizes: visualImage === 2 ? [{ width: 1, height: 1 }, { width: 800, height: 800 }] : [{ width: 1, height: 1 }],
        layout: { visualImage, sources: visualImage === 2 ? [{ image: 1, role: 'detail' }, { image: 2, role: 'appearance' }] : [{ image: 1, role: 'appearance' }],
          accessories: [], blocks: [{ id: 'cabinet', name: 'Шкаф', kind: 'cabinet', bbox,
            faces: [{ kind: 'door', count: 2, repeat: 'x', bbox }] }] },
        ...(cropped && { perception: { kind: 'cabinet', subject: 'Шкаф', sources: [{ image: visualImage, role: 'appearance' }],
          overview: { image: visualImage, pose: 'front', framing: 'side-cropped', quad: [[0,40],[600,40],[600,760],[0,760]] } } }),
        bindings: [{ row: 'width', kind: 'block', id: 'cabinet', axis: 'widthMm' }, { row: 'height', kind: 'block', id: 'cabinet', axis: 'heightMm' },
          { row: 'depth', kind: 'block', id: 'cabinet', axis: 'depthMm' }] },
    });
    planner.mockImplementation(async input => {
      if (input.text === 'Контрольная архивная основа.') return { kind: 'propose', spec: fixtureSpec(500), text: 'Собрал исходную редакцию.' };
      if (input.dimensionReview?.action === 'confirm') {
        const actual = await answerDimensionReview(input);
        if ((mode === 'mismatch' || mode === 'visible-mismatch') && actual.kind === 'propose')
          return { ...actual, spec: fixtureSpec(645) };
        return actual;
      }
      const revised = input.dimensionReview?.action === 'revise';
      return { kind: 'clarify', text: 'Проверьте размеры.', dimensionReview: card(revised && input.images.length === 2 ? 2 : 1) };
    });
    const oldInspector = inspect.getMockImplementation()!, oldExporter = exports.getMockImplementation()!;
    inspect.mockClear().mockImplementation(reviewBuiltArtifact);
    const network = vi.fn(() => { throw new Error('Confirmed verification must stay offline.'); });
    vi.stubGlobal('fetch', network);
    try {
      const project = await create();
      let oldRevision: string | undefined;
      const legacy = mode === 'legacy-retry' || mode === 'legacy-changed';
      if (legacy) {
        const archived = await send(project, { text: 'Контрольная архивная основа.' });
        oldRevision = (await wait(project, archived.json().turn.id, 'ready')).revisions[0].id;
      }
      const prelude = await upload(project, { text: 'Предложи размеры по исходнику.' }, 'reference-card.png');
      expect(prelude.statusCode).toBe(202);
      const oldTurn: string = prelude.json().turn.id;
      const offered = proposal(await wait(project, oldTurn, 'clarify'), oldTurn);
      const second = await upload(project, { ...address(offered.id, 1, 'revise'), text: 'Возьми этот общий вид.' }, 'target-silhouette.png', photo);
      expect(second.statusCode).toBe(202);
      const newTurn: string = second.json().turn.id;
      const revised = await wait(project, newTurn, 'clarify'), approved = proposal(revised, newTurn);
      expect(approved).toMatchObject({ id: offered.id, version: 2 });
      const ids = [oldTurn,newTurn].map(turn => revised.messages.find((message: {id:string})=>message.id===turn).images[0].id as string);
      const binding = (await pool.query(`SELECT source_attachment_ids, draft->'sourceHashes' AS hashes
        FROM web_dimension_reviews WHERE project_id=$1 AND id=$2 AND version=2`, [project, approved.id])).rows[0];
      expect(binding).toEqual({ source_attachment_ids: ids, hashes: [digest(png),digest(photo)] });
      expect(JSON.stringify(revised)).not.toMatch(/sourceHashes|PRIVATE_UNTRUSTED_PLANNER_VALUE|visible-width/u);
      if (legacy) await pool.query("UPDATE web_dimension_reviews SET draft=draft-'sourceHashes' WHERE project_id=$1 AND id=$2 AND version=2",
        [project, approved.id]);
      if (mode === 'changed-bytes') await pool.query('UPDATE web_attachments SET bytes=$2 WHERE id=$1', [ids[1], png]);
      if (mode === 'wrong-order') await pool.query('UPDATE web_dimension_reviews SET source_attachment_ids=$3 WHERE project_id=$1 AND id=$2 AND version=2',
        [project, approved.id, [...ids].reverse()]);
      if (mode === 'forged-hash') await pool.query("UPDATE web_dimension_reviews SET draft=jsonb_set(draft,'{sourceHashes,1}',to_jsonb($3::text)) WHERE project_id=$1 AND id=$2 AND version=2",
        [project, approved.id, 'f'.repeat(64)]);
      if (mode === 'foreign-source') {
        const foreign = await create(other);
        expect((await send(foreign, address(approved.id, 2, 'confirm'), randomUUID(), other)).statusCode).toBe(404);
        const foreignPhoto = await upload(foreign, { text: 'Другой проект.' }, 'other-owner.png', photo, other);
        expect(foreignPhoto.statusCode).toBe(202);
        const { id: forbidden } = (await pool.query('SELECT id FROM web_attachments WHERE turn_id=$1', [foreignPhoto.json().turn.id])).rows[0];
        await pool.query('UPDATE web_dimension_reviews SET source_attachment_ids=$3 WHERE project_id=$1 AND id=$2 AND version=2',
          [project, approved.id, [ids[0], forbidden]]);
      }
      if (legacy) exports.mockRejectedValueOnce(new Error('Exporter interrupted after reference comparison.'));
      const ready = await send(project, address(approved.id, 2, 'confirm'));
      expect(ready.statusCode).toBe(202);
      const confirmId: string = ready.json().turn.id;
      const receipt = async () => (await app.inject({ method: 'GET', url: `${base}/${project}/turns/${confirmId}/receipt`, headers: { cookie: owner } })).json();
      const isIntegrityError = ['changed-bytes', 'wrong-order', 'forged-hash', 'foreign-source'].includes(mode);
      const failsBeforeExport = isIntegrityError || mode === 'mismatch' || mode === 'visible-mismatch';
      let result = await wait(project, confirmId, failsBeforeExport || legacy ? 'failed' : 'ready');
      if (failsBeforeExport) {
        expect(result.revisions).toHaveLength(0);
        expect(await receipt()).not.toHaveProperty('artifactReview');
        if (mode === 'mismatch') expect(result.error).toMatch(/Внешний контур на изображении №2 расходится/u);
        if (mode === 'visible-mismatch') expect(result.error).toMatch(/Контур видимой части на изображении №2 расходится/u);
        if (isIntegrityError) expect(inspect.mock.calls.filter(([input]) => input.sessionId === project)).toHaveLength(0);
      }
      if (legacy) {
        expect(result.revisions.map((revision: { id: string }) => revision.id)).toEqual([oldRevision]);
        if (mode === 'legacy-retry') {
          // Simulate a prepared plan saved before confirmation bound its review to the originals.
          await pool.query(`UPDATE web_turn_checkpoints SET steps=(SELECT jsonb_object_agg(key,
            (value-'reviewBinding') || jsonb_build_object('review',jsonb_build_object('method','engineering-observations')))
            FROM jsonb_each(steps)) WHERE id=$1`, [confirmId]);
        } else {
          const recoded = await sharp(photo).png({ compressionLevel: 0 }).toBuffer();
          expect(digest(recoded)).not.toBe(digest(photo));
          await pool.query('UPDATE web_attachments SET bytes=$2 WHERE id=$1', [ids[1], recoded]);
        }
        const repeat = await app.inject({ method: 'POST', url: `${base}/${project}/turns/${confirmId}/retry`,headers: { cookie: owner }, payload: { generation: 0 } });
        expect(repeat.statusCode).toBe(202);
        result = await wait(project, confirmId, mode === 'legacy-retry' ? 'ready' : 'failed');
        if (mode === 'legacy-retry') {
          expect(result.revisions).toHaveLength(2);
          expect(result.revisions[1].id).toBe(oldRevision);
        } else {
          expect(result.revisions.map((revision: { id:string }) => revision.id)).toEqual([oldRevision]);
          expect(result.error).toMatch(/Исходники сохранённого предложения изменились/u);
          expect(await receipt()).not.toHaveProperty('artifactReview');
        }
        expect(planner.mock.calls.filter(([input])=>input.sessionId===project&&input.dimensionReview?.action==='confirm')).toHaveLength(1);
      }
      if (!failsBeforeExport && mode!=='legacy-changed') {
        const details = await receipt();
        if (mode === 'insufficient') expect(details.artifactReview).toEqual({ method: 'engineering-observations' });
        else expect(details.artifactReview).toMatchObject({ method: 'pixel-projection', image: 2,
          silhouetteIoU: expect.any(Number), boundaryFraction: expect.any(Number), ...(cropped && { scope: 'visible-outline' }) });
        expect(result.revisions[0].dimensionProvenance.sourceAttachmentIds).toEqual(ids);
        expect(JSON.stringify(result)).not.toMatch(/sourceHashes|фото проверено|исходное фото сверено/iu);
      }
      const inspected = inspect.mock.calls.filter(([input])=>input.sessionId===project);
      expect(inspected).toHaveLength(isIntegrityError ? 0 : mode==='legacy-retry' ? 2 : 1);
      for (const [input, plan, , , settings] of inspected) {
        expect(input.images).toHaveLength(0);
        expect(plan.caseworkSource?.layout.visualImage).toBe(2);
        expect(settings.sourcePixels).toEqual(new Map([[2,photo]]));
        expect(settings.approved).toBe(true);
        if (cropped) expect(settings.approvedDraft?.snapshot).toMatchObject({ perception: { overview: { image: 2, framing: 'side-cropped' } } });
      }
      expect(network).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      inspect.mockImplementation(oldInspector);
      exports.mockImplementation(oldExporter);
    }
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
  it('атомарно принимает ровно один точный ответ о ручке в той же версии после повторного открытия проекта', async () => {
    const saved = measuredHandleSetup(true);
    const project = await create(), unrelated = await create();
    const origin = (await upload(project, { text: 'Два шкафа по чертежу и фото.' }, 'source.png')).json().turn.id;
    const first = proposal(await wait(project, origin, 'clarify'), origin);
    expect(first).toMatchObject({ version: 1, state: 'pending', groups: saved.groups });
    const foreign = await send(unrelated, { text: 'На левой створке.', ...address(first.id, 1, 'revise') });
    expect(foreign.statusCode).toBe(404);
    const stale = await send(project, { text: 'На левой створке.', ...address(first.id, 2, 'revise') });
    expect(stale.statusCode).toBe(409);
    const build = exports.mock.calls.length, provider = models.mock.calls.length;
    for (const response of [{ text: 'Да' }, { text: 'Нет.' }, { text: 'На обеих.' }, { text: '', ...address(first.id, 1, 'confirm') }]) {
      const followup = await send(project, response);
      expect(followup.statusCode).toBe(202);
      const state = await wait(project, followup.json().turn.id, 'clarify');
      expect(proposal(state, origin)).toMatchObject({ version: 1, state: 'pending' });
      expect(state.revisions).toHaveLength(0);
    }
    expect(exports.mock.calls.length).toBe(build);
    const keys = [randomUUID(), randomUUID()], payload = { text: 'На правой створке.' };
    const [a, b] = await Promise.all(keys.map(key => send(project, payload, key)));
    expect([a.statusCode, b.statusCode].sort()).toEqual([202, 409]);
    const decision = (a.statusCode === 202 ? a : b).json().turn.id;
    const finished = await wait(project, decision, 'ready');
    expect(finished.revisions).toHaveLength(1);
    expect(proposal(finished, origin)).toMatchObject({ version: 1, state: 'confirmed' });
    expect((await send(project, payload)).statusCode).toBe(409);
    const replay = await send(project, payload, keys[a.statusCode === 202 ? 0 : 1]);
    expect(replay.statusCode).toBe(200);
    expect(replay.json().turn.id).toBe(decision);
    expect(models.mock.calls.length).toBe(provider);
    expect(exports.mock.calls.length).toBe(build+1);
    const state = await pool.query(`SELECT d.source_attachment_ids AS ids,d.draft,s.request FROM web_dimension_reviews d
      JOIN web_turns s ON s.id=d.decision_turn_id WHERE d.project_id=$1`, [project]);
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({ ids: [expect.any(String)], draft: { snapshot: { closurePlacement: 'measured-slots',
      measuredHandle: { resolution: { method: 'reply', side: 'right', image: 1 } } } }, request: { text: payload.text,
      dimensionReview: { action: 'confirm', id: first.id, version: 1 } } });
  });

  it('сохраняет исходный снимок и связывает проверенный крупный план с новой версией того же вопроса', async () => {
    measuredHandleSetup(false);
    const [original, revealed] = await Promise.all([handleReferencePng('none', 27), handleReferencePng('left', 27)]);
    const detail = await sharp(revealed).extract({ left: 110, top: 120, width: 410, height: 470 }).resize({ width: 650 }).png().toBuffer();
    const project = await create(), initial = await upload(project, { text: 'Два шкафа по чертежу и фото.' }, 'reference.png', original);
    const origin = initial.json().turn.id, first = proposal(await wait(project, origin, 'clarify'), origin);
    const followup = await upload(project, { text: 'Крупный план ручки.' }, 'closeup.png', detail);
    expect(followup.statusCode).toBe(202);
    const closeup = followup.json().turn.id, checked = await wait(project, closeup, 'clarify');
    const reviewed = proposal(checked, closeup);
    expect(reviewed, checked.messages.find((row: { id: string }) => row.id === closeup + '-reply')?.text)
      .toMatchObject({ id: first.id, version: 2, state: 'pending', groups: first.groups });
    expect(checked.revisions).toHaveLength(0);
    const confirm = await send(project, { text: 'Да.' });
    expect(confirm.statusCode).toBe(202);
    const result = await wait(project, confirm.json().turn.id, 'ready');
    expect(result.revisions).toHaveLength(1);
    expect(inspect.mock.lastCall?.[4]?.sourcePixels?.get(1)).toEqual(original);
    expect(inspect.mock.lastCall?.[4]?.sourcePixels?.get(2)).toEqual(detail);
    expect(inspect.mock.lastCall?.[1].caseworkSource?.closurePlacement).toBe('measured-slots');
  });

});
