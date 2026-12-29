import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { it } from 'vitest';
import Fastify from 'fastify';
import type { Pool } from 'pg';
import { canonicalHash } from '@bazis/contracts';
import { registerApproval3dAssemblyRoutes } from '../../apps/api/src/web/approval3d-assembly-routes.js';
import { Approval3dEngineeringStore } from '../../apps/api/src/web/approval3d-engineering-store.js';
import { WebError } from '../../apps/api/src/web/types.js';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { makeAssemblyFixture } from '../../scripts/acceptance/fixtures/approval-assembly.mjs';

const projectId = randomUUID(), revisionId = randomUUID(), decisionId = randomUUID();
const path = '/approval3d/projects/' + projectId + '/revisions/' + revisionId + '/engineering/' + decisionId + '/assembly/';
const bytes = makeAssemblyFixture();
const job = { version: 1, revisionId, decisionId, referenceSha256: createHash('sha256').update(bytes).digest('hex') };
const boundary = '----CheckForm-' + randomUUID();
const contentType = 'multipart/form-data; boundary="' + boundary + '"';

function command(data: string | Buffer = JSON.stringify(job)) {
  return Buffer.concat([Buffer.from('Content-Disposition: form-data; name="command"\r\n\r\n'), Buffer.from(data)]);
}
function reference(name = 'sample.b3d', data = bytes) {
  return Buffer.concat([Buffer.from('Content-Disposition: form-data; name="reference"; filename="' + name +
    '"\r\nContent-Type: application/octet-stream\r\n\r\n'), data]);
}
function form(...parts: Buffer[]) {
  return Buffer.concat([...parts.flatMap(part => [Buffer.from('--' + boundary + '\r\n'), part, Buffer.from('\r\n')]),
    Buffer.from('--' + boundary + '--\r\n')]);
}

function row() {
  const spec = { name: 'Пробный шкаф', size: [720, 860, 450],
    cabinets: [{ id: 'cab', thickness: 18, sections: [{ rows: [{ kind: 'open' }] }] }] };
  const dimensions = { width: 720, height: 860, depth: 450 };
  const decision = { confirmed: true, mode: 'parameters', order: 'private-order',
    measurements: { ...dimensions, drawers: 0, doors: 0 },
    details: { panels: 'плита', connections: 'стыки', hardware: 'винты', drilling: 'по образцу' } };
  const expectedDecisionId = randomUUID();
  return { number: 7, spec, scene: compile(spec), hasRequirements: true, requirements: { ...dimensions, carcassThicknessMm: 18 },
    decisionId, decisionOwner: 'owner', decision: { ...decision, questions: [] }, expectedDecisionId, decisionNumber: 2,
    requestHash: canonicalHash({ projectId, revisionId, input: { ...decision, expectedDecisionId } }) };
}

async function fixture() {
  const app = Fastify();
  const state = { row: row(), exports: 0, authorized: true, reads: 0 };
  const db = { async query() { state.reads++; return { rows: [structuredClone(state.row)] }; } };
  app.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof WebError)) return reply.code(500).send({ error: 'Ошибка сервера' });
    return reply.code(error.statusCode).send({ error: error.message });
  });
  registerApproval3dAssemblyRoutes(app, new Approval3dEngineeringStore(db as unknown as Pool), async () => {
    if (!state.authorized) throw new WebError(401, 'Войдите на сайт.');
    return 'owner';
  }, async () => { state.exports++; throw new Error('private-error'); });
  await app.ready();
  async function send(payload: Buffer, suffix = 'preview', type = contentType) {
    const response = await app.inject({ method: 'POST', url: path + suffix, headers: { 'content-type': type }, payload });
    assert.doesNotMatch(response.body, /private-order|private-error|sample\.b3d/u);
    assert.equal(response.headers['cache-control'], 'no-store');
    return response.statusCode;
  }
  return { app, state, send };
}

it('проверяет доступ до чтения задания и не принимает изменённое решение с тем же номером', async () => {
  const { app, state, send } = await fixture();
  try {
    state.authorized = false;
    assert.equal(await send(Buffer.from('{'), 'preview', 'application/json'), 401);
    assert.equal(state.reads, 0);
    state.authorized = true;
    state.row.decisionOwner = 'other';
    assert.equal(await send(Buffer.alloc(0)), 409);
    for (const patch of [
      { order: 'изменён' }, { confirmed: 'true' }, { questions: ['не подтверждено'] }, { expectedDecisionId: null },
      { details: { ...state.row.decision.details, drilling: '' } }, { unexpected: true },
    ]) {
      state.row = row();
      Object.assign(state.row.decision, patch);
      assert.equal(await send(Buffer.alloc(0)), 409);
    }
    state.row = row();
    state.row.expectedDecisionId = randomUUID();
    assert.equal(await send(Buffer.alloc(0)), 409);
    state.row = row();
    Object.assign(state.row, { hasRequirements: false, requirements: null });
    assert.equal(await send(Buffer.alloc(0)), 422);
    assert.equal(state.exports, 0);
  } finally { await app.close(); }
});

it('отклоняет повторы, усечение, нарушение UTF-8, дополнительные части и поля, подмену редакции и режима', async () => {
  const { app, state, send } = await fixture();
  try {
    const body = form(reference(), command());
    for (const payload of [form(command()), form(reference()), form(command(), command(), reference()),
      form(command(), reference(), reference()), form(reference('file.png'), command()), body.subarray(0, -4),
      form(command(), reference(), Buffer.from('Content-Disposition: form-data; name="extra"\r\n\r\nx')),
      form(command(Buffer.concat([Buffer.from([0xff]), Buffer.from(JSON.stringify(job))])), reference()),
      Buffer.concat([body, Buffer.from('extra')])]) {
      assert.equal(await send(payload), 400);
    }
    assert.equal(await send(body, 'preview?mode=x'), 400);
    assert.equal(await send(body, 'preview', contentType + '; boundary=fake'), 400);
    for (const text of [
      '{"version":1,' + JSON.stringify(job).slice(1),
      JSON.stringify({ ...job, revisionId: randomUUID() }), JSON.stringify({ ...job, decisionId: undefined, revisionId: undefined }),
      JSON.stringify({ ...job, localRevisionSha256: job.referenceSha256 }), JSON.stringify({ ...job, confirmed: true }),
      JSON.stringify({ ...job, sketchSha256: job.referenceSha256, offsets: { startMm: 28 } }),
    ]) assert.equal(await send(form(command(text), reference())), 422);
    assert.equal(await send(body, 'copy.b3d'), 422);
    assert.equal(state.exports, 0);
    assert.equal(await send(body), 503);
    assert.equal(await send(form(command(), reference())), 503);
    assert.equal(state.exports, 2);
  } finally { await app.close(); }
});

it('ограничивает поле команды в байтах до удаления пробелов и освобождает место после ошибки', async () => {
  const { app, state, send } = await fixture();
  try {
    const limit = 256 * 1024;
    assert.equal(await send(form(command(JSON.stringify(job).padEnd(limit + 1)), reference())), 413);
    assert.equal(await send(form(command(JSON.stringify(job).padEnd(limit)), reference())), 503);
    assert.equal(state.exports, 1);
  } finally { await app.close(); }
});

it('дожидается конца потока и освобождает место после обрыва даже при полной форме в первом фрагменте', async () => {
  const { app, state, send } = await fixture();
  try {
    const payload = form(command(), reference()).subarray(0, -2);
    const options = { method: 'POST' as const, url: path + 'preview', headers: { 'content-type': contentType }, payload };
    const excess = await app.inject({ ...options, headers: { ...options.headers, 'content-length': 34 * 1024 * 1024 } });
    assert.equal(excess.statusCode, 413);
    const cut = await app.inject({ ...options, simulate: { split: true, end: false, error: false, close: true } });
    assert.equal(cut.statusCode, 400);
    assert.equal(state.exports, 0);
    assert.equal(await send(payload), 503);
    assert.equal(state.exports, 1);
  } finally { await app.close(); }
});
