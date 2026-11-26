import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { WebTurnInput } from '../src/planner.js';
import { checkpointKey, makeValidatedStepCache, readTurnCheckpoint, saveTurnCheckpoint, withTurnCheckpoints } from '../src/validated-step-cache.js';

const brief = 'Угловая кухня. Мойка должна остаться слева от варочной панели.';
const photos = [
  { mimeType: 'image/png' as const, data: 'first-private-image', name: 'план.png', source: 'current' as const },
  { mimeType: 'image/jpeg' as const, data: 'second-private-image', name: 'фасад.jpg', source: 'project' as const },
];
const request = (sessionId: string, changes: Partial<WebTurnInput> = {}): WebTurnInput => ({
  sessionId, text: brief, images: photos, current: null, history: [], ...changes,
});
const cabinet = z.object({ panel: z.object({ width: z.number().positive() }) }).strict();
const safe = { panel: { width: 600 } };
const argumentsSchema = { type: 'object', properties: { width: { type: 'number' } } };

it('восстанавливает проверенные поля из другого процесса только под той же схемой и источниками',async()=>{
  const durable=new Map<string,unknown>(), id=checkpointKey('read', ['image-a','image-b'], 1);
  const open=()=>({values:new Map(durable),save:async(k:string,v:unknown)=>{durable.set(k,structuredClone(v));}});
  await withTurnCheckpoints(open(),async()=>{
    await saveTurnCheckpoint(id,safe);
    await saveTurnCheckpoint('raw',{role:'assistant',content:'внутренний ответ'});
    await saveTurnCheckpoint('bytes',{photo:'data:image/png;base64,private'});
  });
  expect(durable.size).toBe(1);
  await withTurnCheckpoints(open(),async()=>{
    expect(readTurnCheckpoint(id,cabinet)).toEqual(safe);
    expect(readTurnCheckpoint(id,z.object({width:z.string()}))).toBeUndefined();
    expect(readTurnCheckpoint(checkpointKey('read',['image-b','image-a'],1),cabinet)).toBeUndefined();
  });
  expect(readTurnCheckpoint(id,cabinet)).toBeUndefined();
});

describe('Возобновление проверенных CAD-шагов', () => {
  it('держит результат на холодном ходе и читает его только по явному повтору в том же проекте', () => {
    const task = request('cache-gate');
    const writer = makeValidatedStepCache(task, false)!;
    const key = writer.key('cabinet:build', 'Собери корпус.', [{ row: 1 }], argumentsSchema);
    const original = { panel: { width: 600 } };
    writer.put(key, original);
    original.panel.width = 720;
    expect(writer.get(key, cabinet)).toBeUndefined();
    const retry = request('cache-gate', {
      text: 'Попробуй снова.', history: [{ role: 'user', text: brief }],
      images: photos.map((image) => ({ ...image, source: 'project' as const })),
      modelId: 'opencode-go/glm-5.3-flash',
    });
    const reader = makeValidatedStepCache(retry, true)!;
    expect(reader.key('cabinet:build', 'Собери корпус.', [{ row: 1 }], argumentsSchema)).toBe(key);
    const parsed = reader.get(key, cabinet)!;
    expect(parsed).toEqual(safe);
    parsed.panel.width = 900;
    expect(reader.get(key, cabinet)).toEqual(safe);
    expect(makeValidatedStepCache(request('other-project'), true)!.get(key, cabinet)).toBeUndefined();
    expect(makeValidatedStepCache(request(''), true)).toBeUndefined();
  });

  it('хэширует стадию, схему, исправления и точный порядок изображений', () => {
    const task = request('cache-keys');
    const cache = makeValidatedStepCache(task, true)!;
    const key = (owner = cache, tool = 'step-a', system = 'private-source-prompt', parts: unknown[] = [{ width: 600, row: 1 }],
      schema: unknown = argumentsSchema) => owner.key(tool, system, parts, schema);
    const original = key();
    expect(original).toMatch(/^[a-f0-9]{64}$/);
    expect(original).not.toContain('private');
    expect(key(cache, 'step-a', 'private-source-prompt', [{ row: 1, width: 600 }])).toBe(original);
    expect(key(cache, 'step-b')).not.toBe(original);
    expect(key(cache, 'step-a', 'new-system')).not.toBe(original);
    expect(key(cache, 'step-a', 'private-source-prompt', [{ row: 1, width: 601 }])).not.toBe(original);
    expect(key(cache, 'step-a', 'private-source-prompt', [{ row: 1, width: 600 }, { correction: 'правая дверца' }])).not.toBe(original);
    expect(key(cache, 'step-a', 'private-source-prompt', undefined,
      { ...argumentsSchema, required: ['width'] })).not.toBe(original);
    for (const changed of [
      request('changed-project'),
      request('cache-keys', { modelId: 'opencode/another-model' }),
      request('cache-keys', { text: brief + ' Цвет шалфей.' }),
      request('cache-keys', { images: [...photos].reverse() }),
      request('cache-keys', { images: [{ ...photos[0], data: 'changed-pixels' }, photos[1]] }),
      request('cache-keys', { images: [{ ...photos[0], name: 'другое назначение.png' }, photos[1]] }),
    ]) expect(key(makeValidatedStepCache(changed, true))).not.toBe(original);
  });

  it('повторно валидирует найденную запись и не принимает сырые ответы и изображения', () => {
    const cache = makeValidatedStepCache(request('cache-admission'), true)!;
    cache.put('changed-schema', safe);
    const changed = z.object({ panel: z.object({ width: z.number().min(700) }) }).strict();
    expect(cache.get('changed-schema', changed)).toBeUndefined();
    expect(cache.get('changed-schema', cabinet)).toBeUndefined();

    for (const value of [
      { role: 'assistant', content: 'internal' },
      { ok: { public_note: 'a public stream line' } },
      { ok: { reasoning_content: 'a hidden provider field' } },
      { parts: [{ type: 'reasoning', text: 'an internal part' }] },
      { ok: { image_url: { url: 'data:image/png;base64,AAAA' } } },
      { ok: { texture: 'data:image/jpeg;base64,AAAA' } },
      { ok: Buffer.from('image-bytes') },
    ]) {
      cache.put('blocked', value);
      expect(cache.get('blocked', z.unknown())).toBeUndefined();
    }
    cache.put('cad', { parts: [{ type: 'panel', role: 'front', texture: { image: 'oak-veneer' } }] });
    expect(cache.get('cad', z.unknown())).toEqual({ parts: [{ type: 'panel', role: 'front', texture: { image: 'oak-veneer' } }] });
  });

  it('ограничивает время жизни и число карточек, сохраняя недавно использованные', () => {
    const cache = makeValidatedStepCache(request('cache-ttl'), true)!;
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      cache.put('ttl', safe);
      clock.mockReturnValue(start + 30 * 60_000);
      expect(cache.get('ttl', cabinet)).toEqual(safe);
      clock.mockReturnValue(start + 60 * 60_000 + 1);
      expect(cache.get('ttl', cabinet)).toBeUndefined();
      for (let index = 0; index < 128; index++) cache.put('entry-' + index, safe);
      expect(cache.get('entry-0', cabinet)).toEqual(safe);
      cache.put('entry-128', safe);
      expect(cache.get('entry-1', cabinet)).toBeUndefined();
      expect(cache.get('entry-0', cabinet)).toEqual(safe);
      expect(cache.get('entry-128', cabinet)).toEqual(safe);
    } finally {
      clock.mockRestore();
    }
  });

  it('отбрасывает слишком большой шаг и держит общий бюджет данных', () => {
    const cache = makeValidatedStepCache(request('cache-ram'), true)!;
    const schema = z.object({ subject: z.string() });
    cache.put('over-limit', { subject: 'a'.repeat(70_000) });
    expect(cache.get('over-limit', schema)).toBeUndefined();
    const big = { subject: 'a'.repeat(50_000) };
    for (let index = 0; index < 12; index++) cache.put('big-' + index, big);
    expect(cache.get('big-0', schema)).toBeUndefined();
    expect(cache.get('big-11', schema)).toEqual(big);
  });
});
