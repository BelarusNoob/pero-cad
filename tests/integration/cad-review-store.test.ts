import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CadReviewStore } from '../../apps/api/src/web/cad-review-store.js';
import { CadStore } from '../../apps/api/src/web/cad-store.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import { compileScene } from '../../packages/web-model/src/scene.js';
import { webSpecSchema } from '../../packages/web-model/src/spec.js';

const connectionString = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const alice = 'employee:review-alice';
const bob = 'employee:review-bob';
const unavailable = { statusCode: 404, message: 'Ссылка на обзор недоступна.' };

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
      modules: [{ id: 'cabinet', name: 'Шкаф', width, height: 720, depth: 400 }],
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
    expect(await reviews.active(alice, first.id)).toBeNull();
    const { review, token } = await reviews.publish(alice, first.id, first.revisionId);
    expect(token).toMatch(/^[a-zA-Z0-9_-]{43}$/u);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(review).toEqual({
      id: expect.any(String), revisionId: first.revisionId, number: 1, publishedAt: expect.any(String),
    });
    expect(await reviews.active(alice, first.id)).toEqual(review);
    expect(await reviews.check(token)).toBe(true);
    const { rows } = await pool.query<{ token_hash: Buffer }>('SELECT token_hash FROM cad_reviews WHERE id=$1', [review.id]);
    expect(rows[0].token_hash).toEqual(createHash('sha256').update(token, 'ascii').digest());
    await importCabinet(alice, 800, first);
    expect(await reviews.guest(token)).toEqual({ ...review, name: 'Кухонный шкаф' });
    expect(await reviews.asset(token, 'scene')).toEqual(first.scene);
    expect(await reviews.asset(token, 'glb')).toEqual(first.glb);
    await expect(reviews.asset(token, 'source' as 'glb')).rejects.toMatchObject(unavailable);
  });

  it('отказывает чужому владельцу и не связывает обзор с редакцией другого проекта', async () => {
    const own = await importCabinet(alice, 600);
    const foreign = await importCabinet(bob, 700);
    const { review, token } = await reviews.publish(alice, own.id, own.revisionId);
    await expect(reviews.active(bob, own.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(reviews.publish(bob, own.id, own.revisionId)).rejects.toMatchObject({ statusCode: 404 });
    await expect(reviews.publish(bob, foreign.id, own.revisionId)).rejects.toMatchObject({ statusCode: 404 });
    await expect(reviews.revoke(bob, own.id, review.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(reviews.revoke(bob, foreign.id, review.id)).rejects.toMatchObject({ statusCode: 404 });
    expect(await reviews.check(token)).toBe(true);
  });

  it('создаёт один обзор при одновременной публикации и не заменяет действующую ссылку', async () => {
    const first = await importCabinet(alice, 600);
    const later = await importCabinet(alice, 800, first);
    const outcomes = await Promise.allSettled([
      reviews.publish(alice, first.id, first.revisionId),
      reviews.publish(alice, first.id, later.revisionId),
    ]);
    const winner = outcomes.find(outcome => outcome.status === 'fulfilled');
    const loser = outcomes.find(outcome => outcome.status === 'rejected');
    expect(winner?.status).toBe('fulfilled');
    expect(loser?.reason).toMatchObject({ statusCode: 409 });
    const active = await reviews.active(alice, first.id);
    expect(active).toEqual(winner?.value.review);
    expect(await reviews.check(winner!.value.token)).toBe(true);
  });

  it('отзывает доступ и повторный отзыв старой ссылки оставляет новую доступной', async () => {
    const uploaded = await importCabinet(alice, 600);
    const previous = await reviews.publish(alice, uploaded.id, uploaded.revisionId);
    await reviews.revoke(alice, uploaded.id, previous.review.id);
    expect(await reviews.active(alice, uploaded.id)).toBeNull();
    const current = await reviews.publish(alice, uploaded.id, uploaded.revisionId);
    await reviews.revoke(alice, uploaded.id, previous.review.id);
    expect(await reviews.active(alice, uploaded.id)).toEqual(current.review);
    expect(await reviews.check(current.token)).toBe(true);
    for (const token of ['', 'broken', randomBytes(32).toString('base64url'), previous.token]) {
      expect(await reviews.check(token)).toBe(false);
      await expect(reviews.guest(token)).rejects.toMatchObject(unavailable);
      await expect(reviews.asset(token, 'scene')).rejects.toMatchObject(unavailable);
      await expect(reviews.asset(token, 'glb')).rejects.toMatchObject(unavailable);
    }
    await expect(reviews.revoke(alice, uploaded.id, randomUUID())).rejects.toMatchObject({ statusCode: 404 });
  });
});
