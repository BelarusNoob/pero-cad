import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { readProfiledFrontDetails } from '../src/casework-profile-perception.js';
import { rectifyMeasuredFace } from '../src/facade-line-plane.js';
import type { FastPerception } from '../src/fast-perception.js';
import { readOpenShelfStructure } from '../src/open-shelving-vision.js';
import type { WebTurnInput } from '../src/planner.js';

const loadCv = vi.hoisted(() => vi.fn());
vi.mock('node:module', async original => {
  const actual = await original<typeof import('node:module')>();
  return { ...actual, createRequire: (path: string | URL) => new Proxy(actual.createRequire(path), {
    apply: (target, thisArg, args: [string]) => args[0] === '@techstark/opencv-js' ? loadCv() : Reflect.apply(target, thisArg, args),
  }) };
});

const picture = () => sharp({ create: { width: 400, height: 240, channels: 3, background: '#aa987d' } }).png().toBuffer();

describe('Дополнительная оптика фасада', () => {
  it('завершает ожидание неинициализированного OpenCV при отсутствии callback', async () => {
    const image = await picture();
    loadCv.mockReturnValue({});
    vi.useFakeTimers();
    try {
      const pending = rectifyMeasuredFace(image, [[0, 0], [1000, 0], [1000, 1000], [0, 1000]]);
      const expected = expect(pending).rejects.toThrow(/OpenCV initialization timed out/u);
      await vi.advanceTimersByTimeAsync(5001);
      await expected;
      expect(loadCv).toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('оставляет проходимыми фасадное наблюдение и разбор открытых полок при отказе optional WebAssembly', async () => {
    const image = await picture();
    loadCv.mockImplementation(() => { throw Error('OpenCV unavailable in this process'); });
    try {
      const input: WebTurnInput = { text: 'Вид изделия на фото.', history: [], current: null,
        images: [{ name: 'fixture.png', mimeType: 'image/png', data: image.toString('base64'), source: 'current', sourceImageNumber: 1 }] };
      const sizes = [{ width: 400, height: 240 }];
      const layout: FastPerception = { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], accessories: [],
        blocks: [{ id: 'unit', kind: 'cabinet', bbox: [110, 120, 900, 900], faces: [{ kind: 'drawer', count: 2, repeat: 'x', bbox: [120, 130, 890, 890] }] }] };
      const profile = { kind: 'drawers', count: 2, arrangement: 'x',
        relief: { rings: 3, style: 'stepped', corners: 'square' }, basis: 'Видны две отдельные створки и замкнутые пояса.' };
      const context = { session: 'opencv-fallback', deadline: Infinity };
      const facade = await readProfiledFrontDetails(input, layout, sizes, [], { ...context,
        call: async () => ({ role: 'assistant', content: JSON.stringify({ status: 'read', features: profile }) }) });
      expect(facade.details).toMatchObject({ ringEvidence: 'visual-reading', features: { relief: { rings: 3 } } });

      const cabinet = await readOpenShelfStructure(input, layout, { ...context,
        call: async () => ({ role: 'assistant', content: JSON.stringify({ rows: [{ cells: 2, lower: 1000 }], back: 'panel' }) }) },
      [[44, 24], [360, 24], [360, 216], [44, 216]], sizes[0]);
      expect(cabinet.blocks[0].faces).toHaveLength(2);
      expect(cabinet.blocks[0].shelfGrid).toMatchObject({ back: true, backObserved: true });
    } finally { loadCv.mockReset(); }
  });
});
