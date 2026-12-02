import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import multipart from '@fastify/multipart';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerCadReviewStageRoutes } from '../../apps/api/src/web/cad-review-stage-routes.js';
import { CadReviewStageStore } from '../../apps/api/src/web/cad-review-stage-store.js';
import { CadReviewStore } from '../../apps/api/src/web/cad-review-store.js';
import { CadStore } from '../../apps/api/src/web/cad-store.js';
import { WebError } from '../../apps/api/src/web/types.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import { compileScene } from '../../packages/web-model/src/scene.js';
import { webSpecSchema } from '../../packages/web-model/src/spec.js';

const connectionString = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const owner = { ownerKey: 'employee:cad-stage-owner', canUsePlanner: false };
const other = { ownerKey: 'employee:cad-stage-other', canUsePlanner: false };
const empty = { stages: [], version: 0 };

describe.skipIf(!connectionString)('история этапов CAD по ссылке на обзор', () => {
  const schema = `cad_stage_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let cad: CadStore;
  let reviews: CadReviewStore;
  let app: FastifyInstance;
  let origin: string;
  const refreshed: string[] = [];

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, migrations);
    cad = new CadStore(pool);
    reviews = new CadReviewStore(pool);
    app = Fastify();
    await app.register(multipart, { limits: { files: Infinity, parts: Infinity, fileSize: 8 * 1024 * 1024 + 1,
      fields: 6, fieldSize: 32_000, headerPairs: 30 } });
    app.setErrorHandler((error, _request, reply) => {
      reply.code(error instanceof WebError ? error.statusCode : error.statusCode ?? 500).send({ message: error.message });
    });
    registerCadReviewStageRoutes(app, {
      store: new CadReviewStageStore(pool),
      requireOwner: async request => {
        const key = request.headers['x-test-owner'];
        if (key === owner.ownerKey) return owner;
        if (key === other.ownerKey) return other;
        throw new WebError(401, 'Требуется вход.');
      },
      guestToken: (request, reply) => {
        reply.header('X-Robots-Tag', 'noindex, nofollow');
        const match = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(request.headers.authorization ?? '');
        if (!match) throw new WebError(404, 'Ссылка на обзор недоступна.');
        return match[1]!;
      },
      expectedReview: request => {
        const id = request.headers['x-pero-review-id'];
        if (typeof id !== 'string') throw new WebError(428, 'Укажите публикацию обзора.');
        return id;
      },
      refresh: id => { refreshed.push(id); },
    });
    origin = await app.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  async function importProject(width: number, previous?: { projectId: string; revisionId: string }) {
    const scene = compileScene(webSpecSchema.parse({ version: 1, name: 'Шкаф', modules: [{
      id: 'cabinet', name: 'Шкаф', width, height: 720, depth: 400,
    }] }));
    const queued = await cad.queueImport(owner.ownerKey, {
      projectId: previous?.projectId, baseRevisionId: previous?.revisionId, requestKey: randomUUID(),
      sourceName: 'Шкаф.b3d', sourceFormat: 'b3d', source: Buffer.from('Закрытый исходник'),
    });
    const job = await cad.claimImport();
    expect(await cad.finishImport(job!, { scene, glb: makeGlb(scene) })).toBe(true);
    const ready = await cad.project(owner.ownerKey, queued.id);
    return { projectId: ready.id, revisionId: ready.revisions[0]!.id };
  }

  function ownerPath(projectId: string, reviewId: string) {
    return `/cad/projects/${projectId}/review/${reviewId}/stages`;
  }

  function employee(path: string, init?: RequestInit, who = owner.ownerKey) {
    const headers = new Headers(init?.headers);
    headers.set('x-test-owner', who);
    return fetch(origin + path, { ...init, headers });
  }

  function guest(token: string, reviewId?: string, suffix = '') {
    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (reviewId) headers.set('x-pero-review-id', reviewId);
    return fetch(`${origin}/cad/review/stages${suffix}`, { headers });
  }

  function addJson(path: string, payload: Record<string, unknown>, key = randomUUID()) {
    return employee(path, { method: 'POST', body: JSON.stringify(payload), headers: {
      'content-type': 'application/json', 'idempotency-key': key,
    } });
  }

  function addPhoto(path: string, bytes: Buffer, mimeType: string, key = randomUUID()) {
    const form = new FormData();
    form.append('label', '  Монтаж  ');
    form.append('comment', '  Установлены фасады.  ');
    form.append('priceByn', '01234,5');
    form.append('photo', new Blob([new Uint8Array(bytes)], { type: mimeType }), 'montazh.png');
    return employee(path, { method: 'POST', body: form, headers: { 'idempotency-key': key } });
  }

  async function waitForBlock(blockingPid: number): Promise<number> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const { rows } = await pool.query<{ pid: number }>(
        'SELECT pid FROM pg_stat_activity WHERE $1::integer=ANY(pg_blocking_pids(pid))', [blockingPid]);
      if (rows[0]) return rows[0].pid;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Проверочный запрос не дошёл до блокировки.');
  }

  it('сохраняет этапы с фото и исходной редакцией после перепубликации', async () => {
    const first = await importProject(600);
    const { review: initial, token } = await reviews.publish(owner, first.projectId, first.revisionId);
    const path = ownerPath(first.projectId, initial.id);
    expect((await employee(path)).status).toBe(200);
    expect(await (await employee(path)).json()).toEqual(empty);
    expect(await (await guest(token, initial.id)).json()).toEqual(empty);
    expect(await reviews.watchState(token)).toEqual({ reviewId: initial.id, appearanceVersion: 0,
      commentsVersion: 0, allowOriginal: false, allowDrawings: false });

    const png = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#fe903c' } }).png().toBuffer();
    const key = randomUUID();
    const added = await addPhoto(path, png, 'image/png', key);
    expect(added.status).toBe(200);
    const state = await added.json();
    expect(state).toEqual({ version: 1, stages: [{
      id: expect.any(String), sequence: 1, revisionId: first.revisionId, revisionNumber: 1,
      label: 'Монтаж', comment: 'Установлены фасады.', priceByn: '1234.50', createdAt: expect.any(String),
      photo: { mimeType: 'image/png', sha256: createHash('sha256').update(png).digest('hex') },
    }] });
    const stage = state.stages[0];
    expect(await (await addPhoto(path, png, 'image/png', key)).json()).toEqual(state);
    expect((await addJson(path, { label: 'Другая запись' }, key)).status).toBe(409);
    expect(refreshed).toEqual([initial.id]);

    const suffix = `/${stage.id}/photo`;
    for (const response of [await employee(path + suffix), await guest(token, initial.id, suffix)]) {
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
    }
    expect((await employee(path + suffix, undefined, other.ownerKey)).status).toBe(404);
    expect((await guest(token)).status).toBe(428);
    expect(await reviews.watchState(token)).toMatchObject({ stageVersion: 1 });
    const { token: embed } = await reviews.issueEmbed(owner, first.projectId, initial.id);
    expect((await guest(embed, initial.id)).status).toBe(404);
    expect((await guest(embed, initial.id, suffix)).status).toBe(404);
    expect(await reviews.watchState(embed, undefined, 'embed')).not.toHaveProperty('stageVersion');

    const next = await importProject(800, first);
    const { review: current } = await reviews.republish(owner, first.projectId, initial.id, next.revisionId);
    const nextPath = ownerPath(first.projectId, current.id);
    expect((await guest(token, initial.id)).status).toBe(412);
    expect((await guest(token, initial.id, suffix)).status).toBe(412);
    expect((await addJson(path, { label: 'Устаревший этап' })).status).toBe(409);
    expect((await employee(path + suffix)).status).toBe(409);
    expect(await (await employee(nextPath)).json()).toEqual(state);
    expect(await (await guest(token, current.id)).json()).toEqual(state);
    expect(Buffer.from(await (await guest(token, current.id, suffix)).arrayBuffer())).toEqual(png);
    expect(await reviews.watchState(token)).toMatchObject({ reviewId: current.id, stageVersion: 1 });

    const following = await addJson(nextPath, { label: 'Приёмка' });
    expect(following.status).toBe(200);
    const followingState = await following.json();
    expect(followingState).toMatchObject({ version: 2, stages: [stage, {
      sequence: 2, revisionId: next.revisionId, revisionNumber: 2, label: 'Приёмка', comment: null, priceByn: null, photo: null,
    }] });
    expect((await guest(token, current.id, `/${followingState.stages[1].id}/photo`)).status).toBe(404);
    await reviews.revoke(owner, first.projectId, current.id);
    expect((await guest(token, current.id)).status).toBe(404);
    expect((await guest(token, current.id, suffix)).status).toBe(404);
    const fresh = await reviews.publish(owner, first.projectId, next.revisionId);
    expect(await (await guest(fresh.token, fresh.review.id)).json()).toEqual(empty);
    expect((await guest(fresh.token, fresh.review.id, suffix)).status).toBe(404);
  });

  it('отклоняет чужие, недействительные и слишком большие записи, а параллельные сохранения нумерует один раз', async () => {
    const project = await importProject(650);
    const { review, token } = await reviews.publish(owner, project.projectId, project.revisionId);
    const path = ownerPath(project.projectId, review.id);
    expect((await employee(path, undefined, other.ownerKey)).status).toBe(404);
    expect((await employee(ownerPath(project.projectId, randomUUID()))).status).toBe(404);
    expect((await addJson(path, { label: ' ' })).status).toBe(400);
    expect((await addJson(path, { label: 'Расчёт', priceByn: -1 })).status).toBe(400);
    expect((await addJson(path, { label: 'Расчёт', photo: 'недопустимо' })).status).toBe(400);
    expect((await addPhoto(path, Buffer.from('<svg></svg>'), 'image/png')).status).toBe(415);
    const png = await sharp({ create: { width: 2, height: 3, channels: 3, background: '#4411cc' } }).png().toBuffer();
    expect((await addPhoto(path, png.subarray(0, 40), 'image/png')).status).toBe(415);
    expect((await addPhoto(path, png, 'image/jpeg')).status).toBe(415);
    expect((await addPhoto(path, Buffer.alloc(8 * 1024 * 1024 + 1), 'image/png')).status).toBe(413);
    expect(await (await guest(token, review.id)).json()).toEqual(empty);

    const key = randomUUID();
    const responses = await Promise.all([
      addJson(path, { label: 'Пиление' }, key), addJson(path, { label: 'Пиление' }, key), addJson(path, { label: 'Сборка' }),
    ]);
    expect(responses.map(response => response.status)).toEqual([200, 200, 200]);
    const state = await (await guest(token, review.id)).json();
    expect(state.version).toBe(2);
    expect(state.stages.map((stage: { sequence: number }) => stage.sequence)).toEqual([1, 2]);
    expect(state.stages.map((stage: { label: string }) => stage.label).sort()).toEqual(['Пиление', 'Сборка']);

    const jpeg = await sharp({ create: { width: 6, height: 4, channels: 3, background: '#354fa7' } }).jpeg().toBuffer();
    const photoResponse = await addPhoto(path, jpeg, 'image/jpeg');
    expect(photoResponse.status).toBe(200);
    const photoStage = (await photoResponse.json()).stages[2];
    expect(photoStage.photo).toEqual({ mimeType: 'image/jpeg', sha256: createHash('sha256').update(jpeg).digest('hex') });
    const photo = await guest(token, review.id, `/${photoStage.id}/photo`);
    expect(photo.headers.get('content-type')).toBe('image/jpeg');
    expect(Buffer.from(await photo.arrayBuffer())).toEqual(jpeg);
  });

  it('отклоняет добавление этапа, ожидающее параллельную перепубликацию', async () => {
    const first = await importProject(690);
    const { review: initial, token } = await reviews.publish(owner, first.projectId, first.revisionId);
    const next = await importProject(720, first);
    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      const { rows } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await blocker.query('LOCK TABLE cad_revisions IN ACCESS EXCLUSIVE MODE');

      const publication = Promise.allSettled([reviews.republish(owner, first.projectId, initial.id, next.revisionId)]);
      const publisherPid = await waitForBlock(rows[0]!.pid);
      const stage = Promise.allSettled([addJson(ownerPath(first.projectId, initial.id), { label: 'Этап предыдущей публикации' })]);
      await waitForBlock(publisherPid);
      await blocker.query('COMMIT');

      const [published] = await publication;
      const [saved] = await stage;
      if (published.status === 'rejected') throw published.reason;
      if (saved.status === 'rejected') throw saved.reason;
      expect(saved.value.status).toBe(409);
      expect(await (await guest(token, published.value.review.id)).json()).toEqual(empty);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
  });
});
