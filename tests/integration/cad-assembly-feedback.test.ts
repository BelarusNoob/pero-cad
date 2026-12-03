import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { CadStore } from '../../apps/api/src/web/cad-store.js';
import { registerWebRoutes } from '../../apps/api/src/web/routes.js';
import { digest } from '../../apps/api/src/web/storage.js';
import { migrate } from '../../packages/storage/src/migrate.js';
import {
  feedbackPageSize, feedbackTextLimit, type AssemblyFeedbackHistory, type AssemblyFeedbackOperation,
  type AssemblyFeedbackReceipt, type AssemblyProjectFeedback,
} from '../../packages/web-model/src/assembly-feedback-contract.js';
import { importB3d } from '../../packages/web-model/src/b3d-import.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import { makeWorkshopB3dFixture } from '../../scripts/acceptance/fixtures/workshop-b3d.mjs';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));

type Member = { id: string; email: string; ownerKey: string; cookie: string };
type Model = { projectId: string; revisionId: string };
type Assignment = { id: string; projectId: string; revision: { id: string } };

const assemblerPath = (assignmentId: string, revisionId: string) =>
  `assembly/assignments/${assignmentId}/revisions/${revisionId}/feedback`;
const masterPath = ({ projectId, revisionId }: Model, assignmentId: string) =>
  `cad/projects/${projectId}/assignments/${assignmentId}/revisions/${revisionId}/feedback`;
const indexPath = ({ projectId, revisionId }: Model) => `cad/projects/${projectId}/revisions/${revisionId}/assembly-feedback`;

const comment = (text: string) => ({ operationId: randomUUID(), kind: 'comment' as const, text });
const ready = () => ({ operationId: randomUUID(), kind: 'ready' as const });
const author = ({ id, email }: Member) => ({ id, email });

describe.skipIf(!database)('замечания и готовность закреплённой редакции через HTTP и PostgreSQL', () => {
  const schema = 'cad_feedback_http_' + randomUUID().replaceAll('-', '');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance | undefined;
  let base: string;
  let master: Member;
  let foreignMaster: Member;
  let assembler: Member;
  let colleague: Member;
  let outsider: Member;
  let pending: Member;
  let model: Model;
  let history: Model;
  let newest: Model;
  let many: Model;
  let foreign: Model;

  async function organization(name: string) {
    const id = randomUUID();
    await pool.query('INSERT INTO web_organizations (id,name) VALUES ($1,$2)', [id, name]);
    return id;
  }

  async function member(label: string, organizationId: string, role: 'master' | 'assembler', mustChange = false): Promise<Member> {
    const id = randomUUID();
    const email = `${label}@example.test`;
    const token = randomBytes(32).toString('base64url');
    const ownerKey = role === 'master' ? `organization:${organizationId}` : `assembler:${id}`;
    await pool.query(`
      INSERT INTO web_accounts (id,organization_id,email,password_hash,email_confirmed_at,role,must_change_password)
      VALUES ($1,$2,$3,'unused-fixture-hash',clock_timestamp(),$4,$5)
    `, [id, organizationId, email, role, mustChange]);
    await pool.query(`
      INSERT INTO web_sessions (token_hash,owner_key,account_id,expires_at)
      VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')
    `, [digest(token), ownerKey, id]);
    return { id, email, ownerKey, cookie: `pero_web_session=${token}` };
  }

  async function seed(cad: CadStore, ownerKey: string, previous?: Model): Promise<Model> {
    const source = makeWorkshopB3dFixture({ panels: previous ? 2 : 1, references: 0, omittedCuts: 0 });
    const sourceName = 'Контрольные панели.b3d';
    const project = await cad.queueImport(ownerKey, { requestKey: randomUUID(), sourceName, sourceFormat: 'b3d', source,
      projectId: previous?.projectId, baseRevisionId: previous?.revisionId });
    const job = await cad.claimImport();
    if (!job) throw Error('Не создано задание на контрольный импорт.');
    const scene = importB3d(source, sourceName);
    expect(await cad.finishImport(job, { scene, glb: makeGlb(scene) })).toBe(true);
    return { projectId: project.id, revisionId: (await cad.project(ownerKey, project.id)).revisions[0]!.id };
  }

  function request(route: string, actor?: Member, options: { method?: string; body?: object; headers?: Record<string, string> } = {}) {
    return fetch(`${base}/api/web/${route}`, {
      method: options.method ?? (options.body ? 'POST' : 'GET'),
      headers: { ...(actor && { cookie: actor.cookie }), ...(options.body && { 'Content-Type': 'application/json' }), ...options.headers },
      body: options.body && JSON.stringify(options.body),
    });
  }

  async function assign(target: Model, recipient = assembler, owner = master) {
    const response = await request(`cad/projects/${target.projectId}/assignments`, owner, {
      body: { assemblerId: recipient.id, revisionId: target.revisionId },
    });
    expect(response.status).toBe(201);
    return (await response.json() as { assignment: Assignment }).assignment;
  }

  async function submit(route: string, operation: AssemblyFeedbackOperation, actor = assembler) {
    const response = await request(route, actor, { body: operation });
    expect(response.status).toBe(200);
    return response.json() as Promise<AssemblyFeedbackReceipt>;
  }

  async function getFeedback(route: string, actor = assembler) {
    const response = await request(route, actor);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    return response.json() as Promise<AssemblyFeedbackHistory>;
  }

  async function index(target: Model) {
    const response = await request(indexPath(target), master);
    expect(response.status).toBe(200);
    return response.json() as Promise<AssemblyProjectFeedback>;
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    await migrate(pool, migrations);
    const alpha = await organization('Первая мастерская сборки');
    const beta = await organization('Вторая мастерская сборки');
    [master, foreignMaster, assembler, colleague, outsider, pending] = await Promise.all([
      member('feedback-master', alpha, 'master'), member('feedback-foreign-master', beta, 'master'),
      member('feedback-assembler', alpha, 'assembler'), member('feedback-colleague', alpha, 'assembler'),
      member('feedback-outsider', beta, 'assembler'), member('feedback-pending', alpha, 'assembler', true),
    ]);
    const cad = new CadStore(pool);
    model = await seed(cad, master.ownerKey);
    history = await seed(cad, master.ownerKey);
    newest = await seed(cad, master.ownerKey, history);
    many = await seed(cad, master.ownerKey);
    foreign = await seed(cad, foreignMaster.ownerKey);
    app = Fastify();
    await app.register(scope => registerWebRoutes(scope, pool, {
      staticRoot: 'apps/web/dist', demoEnabled: false, demoRecipeVersion: 1, invites: new Map(), secureCookies: false,
      runtime: {
        demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
        listModels: async () => ({ defaultId: '', models: [] }),
        applyPartDecor: () => { throw Error('Проверка замечаний не меняет декор.'); },
        plan: async () => { throw Error('Проверка замечаний не вызывает ИИ.'); },
        exportB3d: async () => { throw Error('Проверка замечаний не экспортирует B3D.'); },
      },
      convertCadImport: async () => { throw Error('Контрольный B3D уже подготовлен.'); },
    }), { prefix: '/api/web' });
    base = await app.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  it('подтверждает точный конкурентный повтор, отделяет операции двух сборщиков и сохраняет первое событие готовности', async () => {
    const first = await assign(model);
    const second = await assign(model, colleague);
    const route = assemblerPath(first.id, model.revisionId);
    const colleagueRoute = assemblerPath(second.id, model.revisionId);
    const operation = comment('  Проверить шкант\r\nСверить\tполку  ');
    const [receipt, duplicate] = await Promise.all([submit(route, operation), submit(route, operation)]);
    expect(duplicate).toEqual(receipt);
    expect(receipt).toMatchObject({ operationId: operation.operationId, kind: 'comment', assignmentId: first.id, revisionId: model.revisionId });
    expect((await request(route, assembler, { body: { ...operation, text: 'Проверить шкант\nСверить полку' } })).status).toBe(409);
    expect((await request(route, assembler, { body: { operationId: operation.operationId, kind: 'ready' } })).status).toBe(409);
    const independent = comment('Проверить шкант\nСверить полку');
    await submit(route, independent);
    const firstReady = ready();
    await submit(route, firstReady);
    const anotherReady = ready();
    const anotherReceipt = await submit(route, anotherReady);
    expect(await submit(route, anotherReady)).toEqual(anotherReceipt);
    await submit(colleagueRoute, { ...operation, text: 'Замечание второго сборщика' }, colleague);
    const saved = await getFeedback(route);
    expect(saved.comments).toEqual([
      { operationId: operation.operationId, text: 'Проверить шкант\nСверить полку', createdAt: receipt.createdAt, author: author(assembler) },
      { operationId: independent.operationId, text: 'Проверить шкант\nСверить полку', createdAt: expect.any(String), author: author(assembler) },
    ]);
    expect(saved.ready).toMatchObject({ operationId: firstReady.operationId, author: author(assembler) });
    expect(await getFeedback(masterPath(model, first.id), master)).toEqual(saved);
    expect(await getFeedback(colleagueRoute, colleague)).toMatchObject({ ready: null, comments: [
      { operationId: operation.operationId, text: 'Замечание второго сборщика', author: author(colleague) },
    ] });
    expect(await index(model)).toEqual({ revisionId: model.revisionId, nextBefore: null, assignments: [
      { assignmentId: second.id, author: author(colleague), ready: false, commentCount: 1 },
      { assignmentId: first.id, author: author(assembler), ready: true, commentCount: 2 },
    ] });
  });

  it('закрывает старую запись при переназначении и сохраняет для мастера историю после отзыва', async () => {
    const assignment = await assign(history);
    const oldRoute = assemblerPath(assignment.id, history.revisionId);
    const oldNote = comment('Готова прежняя версия');
    await submit(oldRoute, oldNote);
    await submit(oldRoute, ready());
    const past = await getFeedback(masterPath(history, assignment.id), master);
    const replacement = await assign(newest);
    expect(replacement.id).toBe(assignment.id);
    const latestRoute = assemblerPath(assignment.id, newest.revisionId);
    expect(await getFeedback(latestRoute)).toMatchObject({ ready: null, comments: [] });
    expect((await request(oldRoute, assembler)).status).toBe(404);
    expect((await request(oldRoute, assembler, { body: oldNote })).status).toBe(404);
    expect((await request(latestRoute, assembler, { body: oldNote })).status).toBe(409);
    const currentReady = ready();
    await submit(latestRoute, currentReady);
    const current = await getFeedback(masterPath(newest, assignment.id), master);
    expect(current.ready?.operationId).toBe(currentReady.operationId);
    expect((await request(`cad/projects/${history.projectId}/assignments/${assignment.id}`, master, { method: 'DELETE' })).status).toBe(204);
    expect((await request(latestRoute, assembler, { body: currentReady })).status).toBe(404);
    expect((await request(latestRoute, assembler)).status).toBe(404);
    expect(await getFeedback(masterPath(history, assignment.id), master)).toEqual(past);
    expect(await getFeedback(masterPath(newest, assignment.id), master)).toEqual(current);
    expect(await index(history)).toMatchObject({ assignments: [{ assignmentId: assignment.id, ready: true, commentCount: 1 }] });
    expect(await index(newest)).toMatchObject({ assignments: [{ assignmentId: assignment.id, ready: true, commentCount: 0 }] });
    expect(await (await request(`cad/projects/${history.projectId}/assignments`, master)).json()).toEqual({ assignments: [] });
  });

  it('изолирует организации и роли и не принимает произвольного автора или неверное замечание', async () => {
    const assigned = await assign(model, pending);
    const route = assemblerPath(assigned.id, model.revisionId);
    const regular = await assign(model);
    const normalRoute = assemblerPath(regular.id, model.revisionId);
    const foreignAssignment = await assign(foreign, outsider, foreignMaster);
    const review = await request(`cad/projects/${model.projectId}/review`, master, { body: { revisionId: model.revisionId } });
    expect(review.status).toBe(201);
    const { token, review: publication } = await review.json() as { token: string; review: { id: string } };
    const guest = { Authorization: 'Bearer ' + token, 'X-Pero-Review-Id': publication.id };
    expect((await request(route, pending, { body: ready() })).status).toBe(403);
    expect((await request(route, pending)).status).toBe(403);
    expect((await request(normalRoute, master, { body: ready() })).status).toBe(403);
    expect((await request(normalRoute, undefined, { headers: guest, body: ready() })).status).toBe(401);
    expect((await request(normalRoute, colleague)).status).toBe(404);
    expect((await request(normalRoute, outsider, { body: ready() })).status).toBe(404);
    expect((await request(masterPath(model, regular.id), foreignMaster)).status).toBe(404);
    expect((await request(masterPath(foreign, foreignAssignment.id), master)).status).toBe(404);
    expect((await request(masterPath({ ...model, revisionId: foreign.revisionId }, regular.id), master)).status).toBe(404);
    expect((await request(indexPath(model), foreignMaster)).status).toBe(404);
    expect((await request(indexPath(model), assembler)).status).toBe(403);
    expect((await request(indexPath(model), undefined, { headers: guest })).status).toBe(401);
    for (const body of [comment('  '), comment('Строка\u0000'), comment('А'.repeat(feedbackTextLimit + 1)),
      { ...ready(), operationId: 'нет' }, { ...comment('Заметка'), author: author(outsider) }]) {
      expect((await request(normalRoute, assembler, { body })).status).toBe(400);
    }
  });

  it('возвращает ограниченные страницы замечаний в хронологическом порядке', async () => {
    const assignment = await assign(many);
    const route = assemblerPath(assignment.id, many.revisionId);
    for (let n = 0; n <= feedbackPageSize; n++) await submit(route, comment(`Замечание ${n}`));
    const latest = await getFeedback(route);
    expect(latest.comments).toHaveLength(feedbackPageSize);
    expect(latest.comments[0]?.text).toBe('Замечание 1');
    expect(latest.comments.at(-1)?.text).toBe(`Замечание ${feedbackPageSize}`);
    expect(latest.nextBefore).toBeTruthy();
    const previous = await getFeedback(`${masterPath(many, assignment.id)}?before=${latest.nextBefore}`, master);
    expect(previous.comments.map(row => row.text)).toEqual(['Замечание 0']);
    expect(previous.nextBefore).toBeNull();
    expect((await request(route + '?before=99999999999999999999', assembler)).status).toBe(400);
  });
});
