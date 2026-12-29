import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as legacy from '../../apps/api/src/web/approval3d-ai-analogs.js';
import type { KnowledgeCard, KnowledgeMode } from '../../apps/api/src/web/approval3d-knowledge-index.js';
import { Approval3dStore } from '../../apps/api/src/web/approval3d-store.js';
import { useCadWebFixture } from './cad-web-fixture.js';

const card: KnowledgeCard = {
  id: 'd'.repeat(24), s: [0, 0, 0, 0, 11, [0]], h: [0, 0, 0, 0], r: 0,
  b: [1, 615, 750, 450], n: [1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  p: [[10, 3, 3, 18, 0, 0, [0, 732, 0], [615, 18, 450], 615, 450]],
};
const spec = { name: 'Тумба', size: [600, 750, 450],
  cabinets: [{ id: 'box', sections: [{ rows: [{ kind: 'drawer', count: 2 }] }] }] };
const recipe = { kind: 'case', name: 'Тумба', size: [600, 750, 450], handle: 'bar',
  bands: [{ columns: [{ type: 'drawers', count: 2 }] }] };
const reply = (data: object) => ({ role: 'assistant' as const, content: JSON.stringify(data) });
const base = (project: { id: string; currentId: string }) =>
  ({ projectId: project.id, baseRevisionId: project.currentId });

describe.skipIf(!process.env.BAZIS_WEB_TEST_DATABASE_URL)('Образцы в ходе согласования через HTTP и PostgreSQL', () => {
  let mode: KnowledgeMode | undefined;
  let enabled: boolean;
  let input: object;
  const read = vi.fn(async (_owner: string) => {
    if (!mode) throw new Error('synthetic-secret');
    return { mode, cards: [card] };
  });
  const { resources, callPlannerModel } = useCadWebFixture(undefined, {
    get mode() { return mode; },
    allowed: owner => enabled && owner === 'employee:alice',
    read,
  });

  beforeEach(async () => {
    mode = 'pilot';
    enabled = true;
    read.mockReset();
    vi.spyOn(legacy, 'analogs').mockResolvedValue(undefined);
    const bytes = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#bbccdd' } }).png().toBuffer();
    input = { quick: false, instruction: 'Построй тумбу',
      images: [{ name: 'Фото.png', mime: 'image/png', data: bytes.toString('base64') }] };
    callPlannerModel.mockResolvedValue(reply({ spec }));
  });
  afterEach(() => vi.restoreAllMocks());

  async function request(path: string, body?: object, status = 200, key = randomUUID(), cookie = resources().alice) {
    const response = await fetch(resources().httpOrigin + '/api/web/approval3d/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { cookie, ...(body && { 'Content-Type': 'application/json', 'Idempotency-Key': key }) },
      body: body && JSON.stringify(body),
    });
    const data = await response.json();
    expect(response.status, data.error).toBe(status);
    expect(JSON.stringify(data)).not.toMatch(/_approvalKnowledge|synthetic-secret/u);
    return data;
  }

  function sent(at: number) {
    const call = callPlannerModel.mock.calls[at][0];
    expect(call.stage).toBe('planning');
    const messages = call.messages as { role: string; content: string | { type: string; text?: string }[] }[];
    expect(JSON.stringify(messages)).not.toMatch(/_approvalKnowledge|synthetic-secret|Аналоги PERO/u);
    return messages.flatMap(m => m.role === 'user' && Array.isArray(m.content)
      ? m.content.flatMap(item => item.type === 'text' && item.text?.startsWith('Образцы PERO') ? [item.text] : []) : []);
  }

  function checkSent(at: number, knowledge: unknown) {
    const texts = sent(at);
    expect(texts).toHaveLength(1);
    const text = texts[0];
    expect(text).toMatch(/монтаж/iu);
    expect(text).not.toContain(card.id);
    expect(text).not.toMatch(/"id"|"l"|library|pilot|sha256/iu);
    const json = text.split('\n').at(-1)!;
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(5000);
    expect(JSON.parse(json)).toEqual(knowledge);
    expect(knowledge).toMatchObject({ version: 1, releaseAllowed: false, status: 'supplied',
      items: expect.arrayContaining([expect.objectContaining({ familyHint: 'Тумба' })]) });
  }

  it('сохраняет переданную выборку для конкретной редакции, повтор и ветка не подменяют историю', async () => {
    const key = randomUUID();
    const { project: first } = await request('turn', input, 200, key);
    checkSent(0, first.revision.knowledge);
    expect(first.revision.scene.size).toEqual(spec.size);
    const { pool } = resources();
    const { rows } = await pool.query('SELECT spec, scene FROM cad_approval3d_revisions WHERE id=$1', [first.currentId]);
    expect(rows[0].spec._approvalKnowledge).toEqual(first.revision.knowledge);
    expect(rows[0].spec._approvalKnowledgeMode).toBe('pilot');
    expect(JSON.stringify(rows[0].scene)).not.toMatch(/knowledge/iu);
    const store = new Approval3dStore(pool);
    for (const result of [await store.sketchSource('employee:alice', { projectId: first.id, revisionId: first.currentId }),
      await store.source('employee:alice', { projectId: first.id, revisionId: first.currentId })])
      expect(JSON.stringify(result)).not.toMatch(/knowledge/iu);
    const path = 'projects/' + first.id;
    for (const width of [720, 680]) {
      callPlannerModel.mockResolvedValueOnce(reply({ spec: { ...spec, size: [width, 750, 450] } }));
      const { project } = await request('turn', { ...base(first), quick: false, instruction: 'Ширина ' + width + ' мм' });
      expect(project.revision.scene.size[0]).toBe(width);
      checkSent(project.revisions.length - 1, project.revision.knowledge);
      expect(project.revision.knowledge.items[0]).toMatchObject({
        dimensions: { width: 615 }, limits: expect.arrayContaining(['sizeDiffers']),
      });
      expect(JSON.stringify(project.revisions)).not.toMatch(/knowledge/iu);
    }
    const selected = path + '?revisionId=' + first.currentId;
    expect((await request(selected)).project.revision.knowledge).toEqual(first.revision.knowledge);
    await request(selected, undefined, 404, randomUUID(), resources().bob);
    const { token } = await request(path + '/share', { revisionId: first.currentId });
    const guest = await fetch(resources().httpOrigin + '/api/web/approval3d/guest', { headers: { 'X-Pero-Approval-Token': token } });
    expect(guest.status).toBe(200);
    expect(await guest.text()).not.toMatch(/knowledge|releaseAllowed|familyHint/iu);
    mode = 'library';
    expect((await request(selected)).project.revision).not.toHaveProperty('knowledge');
    mode = 'pilot';
    enabled = false;
    expect((await request(selected)).project.revision).not.toHaveProperty('knowledge');
    expect((await request('turn', input, 200, key)).project.revision).not.toHaveProperty('knowledge');
    enabled = true;
    expect((await request('turn', input, 200, key)).project.revision.knowledge).toEqual(first.revision.knowledge);
    expect(callPlannerModel).toHaveBeenCalledTimes(3);
    expect(legacy.analogs).not.toHaveBeenCalled();
  });

  it('быстрый черновик получает сводку, локальный пересчёт и покраска её не наследуют', async () => {
    callPlannerModel.mockResolvedValueOnce(reply(recipe));
    const { project: first } = await request('turn', { ...input, quick: true });
    checkSent(0, first.revision.knowledge);
    read.mockClear();
    const { project: resized } = await request('turn', { ...base(first), requirements: { width: 740 } });
    expect(resized.revision).not.toHaveProperty('knowledge');
    const { project: painted } = await request('turn',
      { ...base(first), quick: true, instruction: 'Перекрась фасад верхнего ящика в #ff9900' });
    expect(painted.revision).not.toHaveProperty('knowledge');
    expect(callPlannerModel).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });

  it('при отказе и пустой выдаче продолжает без примеров и без прежнего каталога', async () => {
    read.mockRejectedValue(new Error('synthetic-secret'));
    for (const [i, status] of ['unavailable', 'noMatch'].entries()) {
      if (i) read.mockResolvedValue({ mode: 'pilot', cards: [] });
      const { project } = await request('turn', input);
      expect(project.revision.knowledge).toMatchObject({ version: 1, releaseAllowed: false, status, items: [] });
      expect(sent(i)).toEqual([]);
    }
    expect(callPlannerModel).toHaveBeenCalledTimes(2);
    expect(legacy.analogs).not.toHaveBeenCalled();
  });

  it('показывает недоступность при ошибочной настройке режима без перехода к старой библиотеке', async () => {
    mode = undefined;
    const { project } = await request('turn', input);
    expect(project.revision.knowledge).toMatchObject({ status: 'unavailable', items: [] });
    expect(sent(0)).toEqual([]);
    expect(legacy.analogs).not.toHaveBeenCalled();
  });

  it('при повторной попытке передаёт ту же сводку без повторного чтения файла', async () => {
    callPlannerModel.mockResolvedValueOnce(reply({}));
    const { project } = await request('turn', input);
    expect(callPlannerModel).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(1);
    for (const attempt of [0, 1]) checkSent(attempt, project.revision.knowledge);
  });

  it('перед повторной отправкой проверяет права на уже подобранные образцы', async () => {
    callPlannerModel.mockImplementationOnce(async () => {
      enabled = false;
      return reply({});
    });
    await request('turn', input, 403);
    expect(sent(0)).toHaveLength(1);
    expect(callPlannerModel).toHaveBeenCalledTimes(1);
    expect(legacy.analogs).not.toHaveBeenCalled();
  });

  it('продолжает без подсказок, если доступ сняли во время подбора', async () => {
    read.mockImplementationOnce(async () => {
      enabled = false;
      return { mode: 'pilot', cards: [card] };
    });
    const { project } = await request('turn', input);
    expect(project.revision).not.toHaveProperty('knowledge');
    expect(sent(0)).toEqual([]);
    expect(callPlannerModel).toHaveBeenCalledTimes(1);
    expect(legacy.analogs).not.toHaveBeenCalled();
  });

  it('не прикладывает данные прошлой редакции к ответу ИИ об отделке', async () => {
    const { project: first } = await request('turn', input);
    checkSent(0, first.revision.knowledge);
    read.mockClear();
    const part = first.revision.scene.parts[0].id;
    callPlannerModel.mockResolvedValueOnce(reply({ overrides: { [part]: { material: 'black' } } }));
    const { project } = await request('turn', { ...base(first), quick: false, instruction: 'Измени отделку первой детали' });
    expect(project.revision).not.toHaveProperty('knowledge');
    expect(sent(1)).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(callPlannerModel).toHaveBeenCalledTimes(2);
  });

  it('не передаёт подсказки для чужого приглашения и не вызывает прежний подбор', async () => {
    const { project } = await request('turn', input, 200, randomUUID(), resources().bob);
    expect(project.revision).not.toHaveProperty('knowledge');
    expect(sent(0)).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(legacy.analogs).not.toHaveBeenCalled();
  });

  it('игнорирует подмену сохранённой сводки и отклоняет её передачу с клиента', async () => {
    const forged = { version: 1, releaseAllowed: true, status: 'supplied', items: [{ note: 'synthetic-secret' }] };
    await request('turn', { ...input, knowledge: forged }, 400);
    await request('turn', { importRecipe: { ...recipe, _approvalKnowledge: forged } }, 422);
    await request('turn', { importSpec: { ...spec, _approvalKnowledge: forged } }, 422);
    const { project } = await request('turn', { importRecipe: recipe });
    expect(project.revision).not.toHaveProperty('knowledge');
    expect(callPlannerModel).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    const { project: generated } = await request('turn', input);
    await resources().pool.query(
      "UPDATE cad_approval3d_revisions SET spec=jsonb_set(spec,'{_approvalKnowledge}',$1::jsonb) WHERE id=$2",
      [forged, generated.currentId]);
    expect((await request('projects/' + generated.id)).project.revision).not.toHaveProperty('knowledge');
  });
});
