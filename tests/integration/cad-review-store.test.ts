import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CadReviewStore } from '../../apps/api/src/web/cad-review-store.js';
import type { CadReviewCommentView } from '../../apps/api/src/web/cad-review-store.js';
import { CadStore } from '../../apps/api/src/web/cad-store.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import { compileScene } from '../../packages/web-model/src/scene.js';
import { webSpecSchema } from '../../packages/web-model/src/spec.js';

const connectionString = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const alice = 'employee:review-alice';
const bob = 'employee:review-bob';
const aliceReviewAccess = { ownerKey: alice, canUsePlanner: false };
const bobReviewAccess = { ownerKey: bob, canUsePlanner: false };
const unavailable = { statusCode: 404, message: 'Ссылка на обзор недоступна.' };
const view: CadReviewCommentView = { position: [1.2, 1, 2.4], target: [.3, .4, .2], up: [0, 1, 0], zoom: 1.7 };

describe.skipIf(!connectionString)('публичное согласование модели CAD', () => {
  const schema = `cad_review_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let cad: CadStore;
  let reviews: CadReviewStore;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, migrations);
    cad = new CadStore(pool);
    reviews = new CadReviewStore(pool);
  });

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  async function importCabinet(owner: string, width: number, project?: { id: string; revisionId: string }) {
    const scene = compileScene(webSpecSchema.parse({
      version: 1, name: 'Шкаф',
      modules: [{
        id: 'cabinet', name: 'Шкаф', width, height: 720, depth: 400, doors: 1, frontMaterial: 'front-glass-clear-6',
        frontHandle: { length: 128, centers: 96, projection: 24, barDiameter: 10, postDiameter: 8 },
      }],
    }));
    const glb = makeGlb(scene);
    const queued = await cad.queueImport(owner, {
      projectId: project?.id, baseRevisionId: project?.revisionId, requestKey: randomUUID(),
      sourceName: 'Кухонный шкаф.b3d', sourceFormat: 'b3d', source: Buffer.from('Закрытый исходник'),
    });
    const job = await cad.claimImport();
    expect(await cad.finishImport(job!, { scene, glb })).toBe(true);
    const ready = await cad.project(owner, queued.id);
    return { id: ready.id, revisionId: ready.revisions[0].id, scene, glb };
  }

  it('применяет миграцию обзоров рядом с неизменяемыми редакциями', async () => {
    const result = await pool.query(`
      SELECT to_regclass('cad_revisions')::text AS revisions, to_regclass('cad_reviews')::text AS reviews
    `);
    expect(result.rows).toEqual([{ revisions: 'cad_revisions', reviews: 'cad_reviews' }]);
  });

  it('открывает только выбранную редакцию после загрузки новой и хранит хеш ключа', async () => {
    const first = await importCabinet(alice, 600);
    expect(await reviews.active(aliceReviewAccess, first.id)).toBeNull();
    const { review, token } = await reviews.publish(aliceReviewAccess, first.id, first.revisionId);
    expect(token).toMatch(/^[a-zA-Z0-9_-]{43}$/u);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(review).toEqual({
      id: expect.any(String), revisionId: first.revisionId, number: 1, publishedAt: expect.any(String),
      allowAppearance: false, allowComments: false, allowOriginal: false, allowDrawings: false,
    });
    expect(await reviews.active(aliceReviewAccess, first.id)).toEqual(review);
    expect(await reviews.check(token)).toBe(true);
    const { rows } = await pool.query<{ token_hash: Buffer }>('SELECT token_hash FROM cad_reviews WHERE id=$1', [review.id]);
    expect(rows[0].token_hash).toEqual(createHash('sha256').update(token, 'ascii').digest());
    await importCabinet(alice, 800, first);
    expect(await reviews.guest(token)).toEqual({ ...review, name: 'Кухонный шкаф' });
    expect(await reviews.asset(token, 'scene')).toEqual(first.scene);
    expect(await reviews.asset(token, 'glb')).toEqual(first.glb);
    await expect(reviews.asset(token, 'source' as 'glb')).rejects.toMatchObject(unavailable);
  });

  it('показывает последнюю явно опубликованную редакцию по той же ссылке и сохраняет старые замечания', async () => {
    const first = await importCabinet(alice, 600);
    const { review: initial, token } = await reviews.publish(aliceReviewAccess, first.id, first.revisionId, true, true);
    const firstPart = first.scene.panels[0]!;
    const note = { partId: firstPart.id, text: 'Ракурс первой редакции', view, requestKey: randomUUID() };
    const oldComments = await reviews.addComment(token, note, initial.id);
    const next = await importCabinet(alice, 800, first);
    expect(next.scene.panels.some(part => part.id === firstPart.id)).toBe(true);
    expect((await reviews.guest(token)).id).toBe(initial.id);
    expect(await reviews.asset(token, 'scene', initial.id)).toEqual(first.scene);

    const attempts = await Promise.allSettled([
      reviews.republish(aliceReviewAccess, first.id, initial.id, next.revisionId),
      reviews.republish(aliceReviewAccess, first.id, initial.id, next.revisionId),
    ]);
    const applied = attempts.filter(result => result.status === 'fulfilled');
    const stale = attempts.filter(result => result.status === 'rejected');
    expect(applied).toHaveLength(1);
    expect(stale).toHaveLength(1);
    expect(stale[0]?.reason).toMatchObject({ statusCode: 409 });
    const current = await reviews.guest(token);
    expect(current).toMatchObject({ revisionId: next.revisionId, number: 2, allowAppearance: true, allowComments: true });
    expect(current.id).not.toBe(initial.id);
    expect(await reviews.watchState(token)).toEqual({
      reviewId: current.id, appearanceVersion: 0, commentsVersion: 0, allowOriginal: false, allowDrawings: false,
    });
    expect(await reviews.asset(token, 'scene', current.id)).toEqual(next.scene);
    await expect(reviews.asset(token, 'scene', initial.id)).rejects.toMatchObject({ statusCode: 412 });
    await expect(reviews.addComment(token, { ...note, requestKey: randomUUID() }, initial.id)).rejects.toMatchObject({ statusCode: 412 });
    expect(await reviews.ownerComments(aliceReviewAccess, first.id, first.revisionId)).toEqual(oldComments.comments);
    expect(await reviews.comments(token, current.id)).toEqual({ version: 0, comments: [] });
    expect((await reviews.addComment(token, { ...note, text: 'Вторая редакция', requestKey: randomUUID() }, current.id)).version).toBe(1);

    const digest = createHash('sha256').update(token, 'ascii').digest();
    const stored = await pool.query<{ id: string }>('SELECT id FROM cad_reviews WHERE token_hash=$1 AND revoked_at IS NULL', [digest]);
    expect(stored.rows).toEqual([{ id: current.id }]);
    expect(await reviews.revoke(aliceReviewAccess, first.id, initial.id)).toBe(false);
    expect((await reviews.guest(token)).id).toBe(current.id);
    expect(await reviews.revoke(aliceReviewAccess, first.id, current.id)).toBe(true);
    await expect(reviews.guest(token)).rejects.toMatchObject(unavailable);
  });

  it('ожидающая запись не проходит после переноса токена на другую публикацию', async () => {
    const first = await importCabinet(alice, 600);
    const { review: previous, token } = await reviews.publish(aliceReviewAccess, first.id, first.revisionId, false, true);
    const next = await importCabinet(alice, 800, first);
    const blocker = await pool.connect();
    async function waitForBlock(blockingPid: number) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const { rows } = await pool.query<{ pid: number }>(
          'SELECT pid FROM pg_stat_activity WHERE $1::integer=ANY(pg_blocking_pids(pid))', [blockingPid],
        );
        if (rows[0]) return rows[0].pid;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw Error('Проверочный запрос не дошёл до блокировки.');
    }
    let released = false;
    try {
      await blocker.query('BEGIN');
      const { rows } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await blocker.query('LOCK TABLE cad_revisions IN ACCESS EXCLUSIVE MODE');
      const publication = Promise.allSettled([
        reviews.republish(aliceReviewAccess, first.id, previous.id, next.revisionId),
      ]);
      const publisherPid = await waitForBlock(rows[0]!.pid);
      const note = { partId: first.scene.panels[0]!.id, text: 'Устаревший ракурс', view, requestKey: randomUUID() };
      const write = Promise.allSettled([reviews.addComment(token, note, previous.id)]);
      await waitForBlock(publisherPid);
      await blocker.query('COMMIT');
      released = true;
      expect((await publication)[0]).toMatchObject({ status: 'fulfilled' });
      expect((await write)[0]).toMatchObject({ status: 'rejected', reason: { statusCode: 412 } });
      const current = await reviews.guest(token);
      expect(current.revisionId).toBe(next.revisionId);
      expect(await reviews.comments(token, current.id)).toEqual({ version: 0, comments: [] });
      expect(await reviews.ownerComments(aliceReviewAccess, first.id, first.revisionId)).toEqual([]);
    } finally {
      if (!released) await blocker.query('ROLLBACK');
      blocker.release();
    }
  });

  it('отказывает чужому владельцу и не связывает обзор с редакцией другого проекта', async () => {
    const own = await importCabinet(alice, 600);
    const foreign = await importCabinet(bob, 700);
    const { review, token } = await reviews.publish(aliceReviewAccess, own.id, own.revisionId);
    await expect(reviews.active(bobReviewAccess, own.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(reviews.publish(bobReviewAccess, own.id, own.revisionId)).rejects.toMatchObject({ statusCode: 404 });
    await expect(reviews.publish(bobReviewAccess, foreign.id, own.revisionId)).rejects.toMatchObject({ statusCode: 404 });
    await expect(reviews.revoke(bobReviewAccess, own.id, review.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(reviews.revoke(bobReviewAccess, foreign.id, review.id)).rejects.toMatchObject({ statusCode: 404 });
    expect(await reviews.check(token)).toBe(true);
  });

  it('создаёт один обзор при одновременной публикации и не заменяет действующую ссылку', async () => {
    const first = await importCabinet(alice, 600);
    const later = await importCabinet(alice, 800, first);
    const outcomes = await Promise.allSettled([
      reviews.publish(aliceReviewAccess, first.id, first.revisionId),
      reviews.publish(aliceReviewAccess, first.id, later.revisionId),
    ]);
    const winner = outcomes.find(outcome => outcome.status === 'fulfilled');
    const loser = outcomes.find(outcome => outcome.status === 'rejected');
    expect(winner?.status).toBe('fulfilled');
    expect(loser?.reason).toMatchObject({ statusCode: 409 });
    const active = await reviews.active(aliceReviewAccess, first.id);
    expect(active).toEqual(winner?.value.review);
    expect(await reviews.check(winner!.value.token)).toBe(true);
  });

  it('отзывает доступ и повторный отзыв старой ссылки оставляет новую доступной', async () => {
    const uploaded = await importCabinet(alice, 600);
    const previous = await reviews.publish(aliceReviewAccess, uploaded.id, uploaded.revisionId);
    await reviews.revoke(aliceReviewAccess, uploaded.id, previous.review.id);
    expect(await reviews.active(aliceReviewAccess, uploaded.id)).toBeNull();
    const current = await reviews.publish(aliceReviewAccess, uploaded.id, uploaded.revisionId);
    await reviews.revoke(aliceReviewAccess, uploaded.id, previous.review.id);
    expect(await reviews.active(aliceReviewAccess, uploaded.id)).toEqual(current.review);
    expect(await reviews.check(current.token)).toBe(true);
    for (const token of ['', 'broken', randomBytes(32).toString('base64url'), previous.token]) {
      expect(await reviews.check(token)).toBe(false);
      await expect(reviews.guest(token)).rejects.toMatchObject(unavailable);
      await expect(reviews.asset(token, 'scene')).rejects.toMatchObject(unavailable);
      await expect(reviews.asset(token, 'glb')).rejects.toMatchObject(unavailable);
    }
    await expect(reviews.revoke(aliceReviewAccess, uploaded.id, randomUUID())).rejects.toMatchObject({ statusCode: 404 });
  });

  it('показывает разрешение на смену декора и по умолчанию блокирует её', async () => {
    const uploaded = await importCabinet(alice, 600);
    const { review, token } = await reviews.publish(aliceReviewAccess, uploaded.id, uploaded.revisionId);
    expect(review.allowAppearance).toBe(false);
    expect((await reviews.guest(token)).allowAppearance).toBe(false);
    expect(await reviews.appearanceVersion(token)).toBe(0);
    await expect(reviews.appearance(token)).rejects.toMatchObject({ statusCode: 403 });
    await expect(reviews.saveAppearance(token, uploaded.scene.panels[0].id, 'facade-a')).rejects.toMatchObject({ statusCode: 403 });
    await reviews.revoke(aliceReviewAccess, uploaded.id, review.id);
    expect(await reviews.appearanceVersion(token)).toBeNull();
    await expect(reviews.appearance(token)).rejects.toMatchObject(unavailable);
  });

  it('объединяет параллельные назначения и меняет версию только при изменении декора', async () => {
    const uploaded = await importCabinet(alice, 600);
    const { review, token } = await reviews.publish(aliceReviewAccess, uploaded.id, uploaded.revisionId, true);
    const [left, right] = uploaded.scene.panels.filter(part => uploaded.scene.materials
      .some(material => material.id === part.materialId && material.kind === 'board'))
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const first = { partId: left.id, decorId: 'facade-a' };
    const second = { partId: right.id, decorId: 'facade-b' };
    expect(await reviews.active(aliceReviewAccess, uploaded.id)).toEqual(review);
    expect((await reviews.guest(token)).allowAppearance).toBe(true);
    expect(await reviews.appearance(token)).toEqual({ version: 0, overrides: [] });
    const saved = await Promise.all([
      reviews.saveAppearance(token, first.partId, first.decorId),
      reviews.saveAppearance(token, second.partId, second.decorId),
    ]);
    expect(saved.map(value => value.version).sort()).toEqual([1, 2]);
    expect(await reviews.appearanceVersion(token)).toBe(2);
    expect(await reviews.appearance(token)).toEqual({ version: 2, overrides: [first, second] });
    expect(await reviews.saveAppearance(token, second.partId, second.decorId))
      .toEqual({ version: 2, overrides: [first, second] });
    expect(await reviews.saveAppearance(token, first.partId, null)).toEqual({ version: 3, overrides: [second] });
    expect(await reviews.saveAppearance(token, first.partId, null)).toEqual({ version: 3, overrides: [second] });
    expect(await reviews.asset(token, 'scene')).toEqual(uploaded.scene);
    expect(await reviews.asset(token, 'glb')).toEqual(uploaded.glb);
  });

  it('принимает только подходящую панель опубликованной редакции и запрещает правку после отзыва', async () => {
    const uploaded = await importCabinet(alice, 600);
    const { review, token } = await reviews.publish(aliceReviewAccess, uploaded.id, uploaded.revisionId, true);
    const { scene } = uploaded;
    const board = scene.panels.find(part => scene.materials.some(material => material.id === part.materialId && material.kind === 'board'))!;
    const glass = scene.panels.find(part => part.materialId === 'front-glass-clear-6')!;
    const back = scene.panels.find(part => scene.materials.some(material => material.id === part.materialId && material.kind === 'back'))!;
    await expect(reviews.saveAppearance(token, 'другой-проект', 'facade-a')).rejects.toMatchObject({ statusCode: 422 });
    for (const partId of [glass.id, back.id, scene.solids![0].id]) {
      await expect(reviews.saveAppearance(token, partId, 'facade-a')).rejects.toMatchObject({ statusCode: 422 });
    }
    expect(await reviews.appearanceVersion(token)).toBe(0);
    await reviews.saveAppearance(token, board.id, 'facade-a');
    await reviews.revoke(aliceReviewAccess, uploaded.id, review.id);
    await expect(reviews.saveAppearance(token, board.id, null)).rejects.toMatchObject(unavailable);
    expect(await reviews.appearanceVersion(token)).toBeNull();
    const current = await reviews.publish(aliceReviewAccess, uploaded.id, uploaded.revisionId, true);
    expect(await reviews.appearance(current.token)).toEqual({ version: 0, overrides: [] });
  });

  it('показывает разрешение на комментарии и по умолчанию блокирует их у гостя', async () => {
    const uploaded = await importCabinet(alice, 600);
    const { review, token } = await reviews.publish(aliceReviewAccess, uploaded.id, uploaded.revisionId);
    expect(review.allowComments).toBe(false);
    expect((await reviews.guest(token)).allowComments).toBe(false);
    expect(await reviews.watchState(token)).toEqual({
      reviewId: review.id, appearanceVersion: 0, commentsVersion: 0, allowOriginal: false, allowDrawings: false,
    });
    await expect(reviews.comments(token)).rejects.toMatchObject({ statusCode: 403 });
    const request = { requestKey: randomUUID(), partId: uploaded.scene.panels[0].id, text: 'Уточните материал.', view };
    await expect(reviews.addComment(token, request)).rejects.toMatchObject({ statusCode: 403 });
    expect(await reviews.ownerComments(aliceReviewAccess, uploaded.id, uploaded.revisionId)).toEqual([]);
  });

  it('сохраняет ракурс, название детали и единственный комментарий при одновременном повторе', async () => {
    const uploaded = await importCabinet(alice, 600);
    const { review, token } = await reviews.publish(aliceReviewAccess, uploaded.id, uploaded.revisionId, false, true);
    expect(review.allowComments).toBe(true);
    expect((await reviews.guest(token)).allowComments).toBe(true);
    expect(await reviews.comments(token)).toEqual({ version: 0, comments: [] });
    const part = uploaded.scene.panels[0];
    const request = { requestKey: randomUUID(), partId: part.id, text: 'Вот здесь нужна другая кромка.', view };
    const [saved, replayed] = await Promise.all([reviews.addComment(token, request), reviews.addComment(token, request)]);
    expect(saved).toEqual(replayed);
    expect(saved).toEqual({
      version: 1, comments: [{ id: expect.any(String), partId: part.id, partName: part.name,
        text: request.text, view, createdAt: expect.any(String) }],
    });
    expect(await reviews.comments(token)).toEqual(saved);
    expect(await reviews.watchState(token)).toEqual({
      reviewId: review.id, appearanceVersion: 0, commentsVersion: 1, allowOriginal: false, allowDrawings: false,
    });
    await expect(reviews.addComment(token, { ...request, text: 'Другой текст' })).rejects.toMatchObject({ statusCode: 409 });
    await expect(reviews.addComment(token, { ...request, view: { ...view, zoom: 1.4 } })).rejects.toMatchObject({ statusCode: 409 });
    await expect(reviews.addComment(token, { ...request, requestKey: randomUUID(), partId: 'missing-part' }))
      .rejects.toMatchObject({ statusCode: 422 });
    expect(await reviews.comments(token)).toEqual(saved);
  });

  it('показывает владельцу комментарии всех ссылок к редакции и отзывает гостевой доступ', async () => {
    const uploaded = await importCabinet(alice, 600);
    const first = await reviews.publish(aliceReviewAccess, uploaded.id, uploaded.revisionId, false, true);
    const panel = uploaded.scene.panels[0], solid = uploaded.scene.solids![0];
    const request = { requestKey: randomUUID(), partId: panel.id, text: 'Замечание к панели.', view };
    const before = await reviews.addComment(first.token, request);
    await reviews.revoke(aliceReviewAccess, uploaded.id, first.review.id);
    expect(await reviews.watchState(first.token)).toBeNull();
    await expect(reviews.comments(first.token)).rejects.toMatchObject(unavailable);
    await expect(reviews.addComment(first.token, request)).rejects.toMatchObject(unavailable);
    const current = await reviews.publish(aliceReviewAccess, uploaded.id, uploaded.revisionId, false, true);
    const after = await reviews.addComment(current.token, { ...request, partId: solid.id, text: 'Замечание к ручке.' });
    expect(after).toMatchObject({ version: 1, comments: [{ partId: solid.id, partName: solid.name }] });
    expect(await reviews.ownerComments(aliceReviewAccess, uploaded.id, uploaded.revisionId)).toEqual([...before.comments, ...after.comments]);
    await expect(reviews.ownerComments(bobReviewAccess, uploaded.id, uploaded.revisionId)).rejects.toMatchObject({ statusCode: 404 });
    const newer = await importCabinet(alice, 800, uploaded);
    expect(await reviews.ownerComments(aliceReviewAccess, newer.id, newer.revisionId)).toEqual([]);
  });

  it('ограничивает объём истории редакции, сохраняя точный повтор и отзыв ссылки', async () => {
    const uploaded = await importCabinet(alice, 600);
    const first = await reviews.publish(aliceReviewAccess, uploaded.id, uploaded.revisionId, false, true);
    const part = uploaded.scene.panels[0];
    const request = { requestKey: 'initial-note', partId: part.id, text: 'Комментарий к панели.', view };
    await reviews.addComment(first.token, request);
    await pool.query(`
      INSERT INTO cad_review_comments (review_id, part_id, part_name, text, view, request_key)
      SELECT $1, $2, $3, $4, $5, 'cap-' || n FROM generate_series(1,249) n
    `, [first.review.id, part.id, part.name, request.text, JSON.stringify(view)]);
    await pool.query('UPDATE cad_reviews SET comments_version=250 WHERE id=$1', [first.review.id]);

    expect((await reviews.addComment(first.token, request)).version).toBe(250);
    await expect(reviews.addComment(first.token, { ...request, requestKey: 'next-note' }))
      .rejects.toMatchObject({ statusCode: 409 });
    await reviews.revoke(aliceReviewAccess, uploaded.id, first.review.id);
    const next = await reviews.publish(aliceReviewAccess, uploaded.id, uploaded.revisionId, false, true);
    await expect(reviews.addComment(next.token, request)).rejects.toMatchObject({ statusCode: 409 });
    expect(await reviews.ownerComments(aliceReviewAccess, uploaded.id, uploaded.revisionId)).toHaveLength(250);
  });
});
