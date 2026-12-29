import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AssemblySelection } from '../../apps/web/src/approval3d-assembly-api.js';
import { checkedAssemblyReport } from '../../apps/web/src/approval3d-assembly-verify.js';
import { readApproval } from '../../packages/web-model/src/approval-b3d-model.js';
import { readJointModel, sameJointEntries } from '../../packages/web-model/src/approval-b3d-joint-model.js';
import {
  envelopeFastId, envelopeSample, makeEnvelopeFixture, manualEnvelope,
} from '../../packages/web-model/tests/approval-b3d-assembly-envelope-fixture.js';
import { cadWebEnabled, useCadWebFixture } from './cad-web-fixture.js';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const reference = makeEnvelopeFixture();
const requirements = { width: 720, height: 812, depth: 450, carcassThicknessMm: 16 };
const importSpec = {
  name: 'Учебный корпус', size: [720, 812, 450],
  cabinets: [{ id: 'box', thickness: 16, size: [710, 792, 450], origin: [5, 0, 0],
    sections: [{ rows: [{ kind: 'open' }] }] }],
  parts: [{ id: 'lid', name: 'Крышка', material: 'oak', size: [720, 20, 450], min: [0, 792, 0] }],
};

describe.skipIf(!cadWebEnabled)('Габарит крепежа без сетки через HTTP и PostgreSQL', () => {
  const { resources, callPlannerModel, nativeExportCount } = useCadWebFixture();

  async function fixture() {
    const { httpOrigin, alice, bob } = resources();
    const root = httpOrigin + '/api/web/approval3d';
    async function save(url: string, value: object) {
      const response = await fetch(url, {
        method: 'POST', headers: { cookie: alice, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
        body: JSON.stringify(value),
      });
      const data = await response.json();
      expect(response.status, data.error).toBe(200);
      return data;
    }
    const { project } = await save(root + '/turn', { importSpec, requirements });
    const revision = project.revision;
    const projectUrl = root + '/projects/' + project.id;
    const path = projectUrl + '/revisions/' + revision.id + '/engineering';
    const input = {
      expectedDecisionId: null, confirmed: true, mode: 'parameters', order: 'Учебная сборка',
      measurements: revision.actual, details: { panels: 'Плиты 16 мм', hardware: 'Крепёж по образцу',
        connections: 'Боковины и дно', drilling: 'Две оси' },
    };
    const { current: decision } = await save(path, input);
    const context = { projectId: project.id, revision, decision };
    const initial = { version: 1, revisionId: revision.id, decisionId: decision.id, referenceSha256: hash(reference) };
    function post(route: string, command: object | string, file = reference, headers: Record<string, string> = { cookie: alice }) {
      const body = new FormData();
      body.append('command', typeof command === 'string' ? command : JSON.stringify(command));
      body.append('reference', new Blob([new Uint8Array(file)]), 'sample.b3d');
      return fetch(path + '/' + decision.id + '/assembly/' + route, { method: 'POST', headers, body });
    }
    async function preview(command: object, selection?: AssemblySelection) {
      const response = await post('preview', command);
      const data = await response.json();
      expect(response.status, data.error).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      return checkedAssemblyReport(data, context, initial.referenceSha256, selection);
    }
    const choices = await preview(initial);
    expect(choices.status).toBe('incomplete');
    expect(choices).not.toHaveProperty('envelope');
    expect(choices.samples).toHaveLength(2);
    expect(choices.samples.every(s => s.hasMesh === false && s.acceptsEnvelope === true)).toBe(true);
    const sample = choices.samples.find(s => s.ownerUid === envelopeSample.ownerUid)!;
    const pairs = choices.pairs.filter(p => p.edgeRole === 'base');
    expect(pairs).toHaveLength(2);
    const offsets = { startMm: 87.125, endMm: 72.5 };
    const selection = { choices, sample, pairs, offsets, envelope: manualEnvelope };
    const query = { ...initial, sketchSha256: choices.sketchSha256, sample: envelopeSample, offsets,
      targets: pairs.map(({ cabinetId, faceId, edgeId }) => ({ cabinetId, faceId, edgeId })), envelope: manualEnvelope };
    const plan = await preview(query, selection);
    expect(plan.status, plan.issues.join(' ')).toBe('review');
    const confirmation = { ...query, planSha256: plan.planSha256, confirmed: true, materialConfirmed: true };
    return { post, preview, query, plan, confirmation, selection, bob,
      share: async () => {
        const { token } = await save(projectUrl + '/share', { revisionId: revision.id });
        const headers = { 'X-Pero-Approval-Token': token };
        const guest = await fetch(root + '/guest', { headers });
        expect(guest.status).toBe(200);
        const snapshot = await guest.text();
        for (const secret of [decision.id, initial.referenceSha256, plan.planSha256!, 'diameterMm', 'insertionMm', 'projectionMm'])
          expect(snapshot).not.toContain(secret);
        return headers;
      },
      revoke: () => save(path, { ...input, expectedDecisionId: decision.id, confirmed: false }) };
  }

  async function rejected(response: Response, status = 422) {
    expect(response.status).toBe(status);
    expect(response.headers.has('content-disposition')).toBe(false);
    expect(response.headers.has('x-pero-assembly-sha256')).toBe(false);
    expect(await response.json()).toEqual({ error: expect.any(String) });
  }

  it('передаёт в проверочную копию только выбранные определения и сохраняет ограничение выпуска', async () => {
    const { plan, confirmation, post } = await fixture();
    expect(plan.envelope).toEqual(manualEnvelope);
    expect(plan.bounds?.localEnvelope?.combined).toEqual({ min: [0, -5.25, -5.25], max: [40.5, 5.25, 5.25] });
    expect(plan.joints?.checked).toBe(4);
    expect(plan.joints?.placements.every(p => p.status === 'matched' && p.hasMesh === false)).toBe(true);
    const response = await post('copy.b3d', confirmation);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-pero-assembly-release')).toBe('blocked');
    expect(response.headers.get('x-pero-assembly-plan')).toBe(plan.planSha256);
    const copy = Buffer.from(await response.arrayBuffer());
    expect(hash(copy)).toBe(plan.candidateSha256);
    expect(readApproval(copy, 'projection').summary).toMatchObject({ placements: 4, holes: 8, worldAxes: 8, issues: 0 });
    const model = readJointModel(copy, 4);
    expect(model.meshes.size).toBe(0);
    expect(model.catalog.size).toBe(1);
    expect(sameJointEntries(readJointModel(reference, 2), model)).toEqual(new Set([envelopeFastId]));
    for (const p of plan.placements) expect(model.links.get(p.ownerUid)).toBe(envelopeFastId);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('требует новый план после правки замера даже при совпадении байтов копии', async () => {
    const { plan, query, selection, confirmation, preview, post } = await fixture();
    const envelope = { ...manualEnvelope, insertionMm: 35.25000000000001 };
    const changed = await preview({ ...query, envelope }, { ...selection, envelope });
    expect(changed.candidateSha256).toBe(plan.candidateSha256);
    expect(changed.planSha256).not.toBe(plan.planSha256);
    for (const patch of [
      { envelope }, { envelope: undefined }, { envelope: { ...manualEnvelope, confirmed: false } },
      { envelope: { ...manualEnvelope, projectionMm: undefined } }, { materialConfirmed: false },
      { confirmed: false }, { sample: { ...query.sample, ownerUid: envelopeSample.ownerUid + 1 } },
      { targets: query.targets.slice(1) }, { offsets: { startMm: 86 } },
    ]) await rejected(await post('copy.b3d', { ...confirmation, ...patch }));
    await rejected(await post('copy.b3d', confirmation, makeEnvelopeFixture(18)));
    await rejected(await post('copy.b3d', JSON.stringify(confirmation).replace('"projectionMm":0', '"projectionMm":1,"projectionMm":0')));
    const retry = await post('copy.b3d', { ...confirmation, envelope, planSha256: changed.planSha256 });
    expect(retry.status).toBe(200);
    expect(hash(Buffer.from(await retry.arrayBuffer()))).toBe(plan.candidateSha256);
  });

  it('закрывает замеры от гостя и блокирует выдачу другому сотруднику или после отзыва решения', async () => {
    const { post, confirmation, query, share, revoke, bob } = await fixture();
    const guest = await share();
    const before = nativeExportCount();
    for (const [route, command] of [['preview', query], ['copy.b3d', confirmation]] as const) {
      await rejected(await post(route, command, reference, guest), 401);
      await rejected(await post(route, command, reference, { cookie: bob }), 404);
    }
    await revoke();
    await rejected(await post('copy.b3d', confirmation), 409);
    expect(nativeExportCount()).toBe(before);
  });
});
