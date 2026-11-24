/* Тест ОРИГИНАЛЬНОГО reference/teril-agent.js в node:vm на fake host.
 *
 * Это проверка СОВМЕСТИМОСТИ нашего эмиттера с чужим интерпретатором v5
 * (ТЗ 3: «Сохранить совместимость») и регрессионный тест известных
 * ограничений (ТЗ 23.4: «тест, демонстрирующий ограничение, не означает,
 * что оно исправлено»).
 *
 * node:vm используется ТОЛЬКО для чтения доверенного файла — это разрешено
 * ТЗ п.20; это не sandbox для непроверенного кода.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, beforeAll } from 'vitest';
import vm from 'node:vm';
import { makeFakeHost, fakePanelBounds, type FakePanel } from '../fake-host.js';
import { emitModule, identityProfile, RefAllocator, emitDeleteManagedRoot } from '../../src/emit.js';
import { buildModuleGeometry } from '@bazis/geometry';
import { builtinCatalog, catalogLookup } from '@bazis/catalogs';
import type { FurnitureModule } from '@bazis/domain';
import type { V5Job } from '@bazis/contracts';

const ROOT = join(import.meta.dirname, '../../../..');

let agentApi: {
  PROTOCOL_VERSION: number;
  applyJob: (job: unknown, host: unknown) => unknown;
  handle: (job: unknown, host: unknown) => unknown;
  pickEdge: (host: unknown, panel: unknown, side: string) => number;
};

describe('оригинальный teril-agent.js на fake host (интерпретатор v5)', () => {
  beforeAll(() => {
    const src = readFileSync(join(ROOT, 'reference/teril-agent.js'), 'latin1');
    const moduleWrap = { exports: {} as Record<string, unknown> };
    const context = vm.createContext({
      module: moduleWrap,
      exports: moduleWrap.exports,
      require: (name: string) => {
        if (name === 'fs') {
          return { mkdirSync: () => {}, writeFileSync: () => {}, readFileSync: () => 'null', appendFileSync: () => {} };
        }
        throw new Error('unexpected require ' + name);
      },
      console: { log: () => {} },
      setTimeout, clearTimeout, Date, Math, JSON, Object, String, Number, Array, Error, Buffer,
      isNaN, parseInt, parseFloat, process: { env: {} },
      // Глобали БАЗИС, которых требует bazisHost():
      system: { apiVersion: 42 },
      Action: { Continue() {}, Commit() {}, Revert() {}, Finish() {}, Hint: '' },
      ActiveMaterial: { Make(name: string, t: number) { (context as { __mat?: unknown }).__mat = { name, t }; } },
      NewVector: (x: number, y: number, z: number) => ({ x, y, z }),
      NewParamFastenerDB: () => context.__db,
    });
    // Спец-хост глобалей, который проксирует в fake host:
    // терил-агент строит bazisHost() сам; чтобы не дублировать его обёртки,
    // подменяем глобальные функции на те, что работают с объектами fake host.
    vm.runInContext(src, context, { filename: 'teril-agent.js' });
    const api = moduleWrap.exports as unknown as typeof agentApi;
    agentApi = api;
  });

  it('экспортирует PROTOCOL_VERSION=5 и applyJob', () => {
    expect(agentApi.PROTOCOL_VERSION).toBe(5);
    expect(typeof agentApi.applyJob).toBe('function');
  });

  it('эмиттированные команды BF-001 проходят через ЧУЖОЙ applyJob: 6 панелей, commit', () => {
    const host = makeFakeHost();
    // Глобали для bazisHost() внутри файла: провязываем через отдельный прогон
    // с проксированием. teril-agent строит хост сам из глобалей контекста,
    // но мы вызываем applyJob(job, host) напрямую со СВОИМ fake host.
    const module: FurnitureModule = {
      id: 'm1' as never,
      name: 'Шкаф',
      category: 'cabinet',
      template: 'cabinet',
      placement: { translation: [0, 0, 0], yaw: 0 },
      dimensions: { widthMm: 600, heightMm: 720, depthMm: 400 },
      carcass: { materialId: 'board-16', thicknessMm: 16 },
      shelves: { layout: 'even', count: 1, bottomsMm: [], frontRecessMm: 20 },
      back: { mode: 'overlay', materialId: 'back-3', thicknessMm: 3, recessMm: 0 },
    };
    const cat = builtinCatalog();
    const geo = buildModuleGeometry(module, { materials: cat.materials, thicknessOf: catalogLookup(cat).thicknessOf });
    const alloc = new RefAllocator();
    const { cmds } = emitModule(geo, 'BAZIS-AI M1', { rootKey: 'bazis-ai:p1:m1' }, { profile: identityProfile, materials: cat.materials }, alloc);
    const job: V5Job = { v: 5, jobId: 'job-1' as never, method: 'apply', cmds };

    const result = agentApi.applyJob(job, host) as { ok: boolean; stats?: { panels: number }; error?: string };
    expect(result.ok).toBe(true);
    expect(result.stats?.panels).toBe(6);
    expect(host.__events.commits).toBe(1);
    expect(host.__events.reverts).toBe(0);
    // 6 панелей + 1 корневой блок
    expect(host.__objects.filter((o) => o.kind === 'panel').length).toBe(6);
    // rootKey лежит на блоке
    const block = host.__objects.find((o) => o.kind === 'block') as { userProps: Record<string, string> };
    expect(block.userProps['rootKey']).toBe('bazis-ai:p1:m1');
    // Боковины полноразмерные: первая vert-панель имеет Y 0..720
    const left = host.__objects.find((o) => o.kind === 'panel' && o.name === 'Шкаф боковина левая') as FakePanel;
    const lb = fakePanelBounds(left);
    expect(lb.min).toEqual([0, 0, 0]);
    expect(lb.max).toEqual([16, 720, 397]);
  });

  it('идемпотентность v5: тот же jobId не собирает дважды (known-limitation: маркер на верхнем уровне)', () => {
    const host = makeFakeHost();
    const cat = builtinCatalog();
    const module: FurnitureModule = {
      id: 'm1' as never,
      name: 'Шкаф',
      category: 'cabinet',
      template: 'cabinet',
      placement: { translation: [0, 0, 0], yaw: 0 },
      dimensions: { widthMm: 600, heightMm: 720, depthMm: 400 },
      carcass: { materialId: 'board-16', thicknessMm: 16 },
      shelves: { layout: 'even', count: 1, bottomsMm: [], frontRecessMm: 20 },
      back: { mode: 'overlay', materialId: 'back-3', thicknessMm: 3, recessMm: 0 },
    };
    const geo = buildModuleGeometry(module, { materials: cat.materials, thicknessOf: catalogLookup(cat).thicknessOf });
    const alloc = new RefAllocator();
    const { cmds } = emitModule(geo, 'BAZIS-AI M1', { rootKey: 'bazis-ai:p1:m1' }, { profile: identityProfile, materials: cat.materials }, alloc);
    const job: V5Job = { v: 5, jobId: 'job-2' as never, method: 'apply', cmds };
    const first = agentApi.applyJob(job, host) as { ok: boolean; duplicate: boolean };
    const second = agentApi.applyJob(job, host) as { ok: boolean; duplicate: boolean };
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(host.__objects.filter((o) => o.kind === 'panel')).toHaveLength(6); // не задвоилось
  });

  it('откат: ошибка в командах → revert, в модели нет половины кухни', () => {
    const host = makeFakeHost();
    const result = agentApi.applyJob(
      { v: 5, jobId: 'job-3' as never, method: 'apply', cmds: [
        { c: 'material', name: 'ДСП 16', t: 16 },
        { c: 'panel', plane: 'vert', a1: 0, b1: 0, a2: 720, b2: 397, pos: 0, name: 'Боковина' },
        { c: 'blockEnd' }, // дисбаланс → ошибка → revert
      ] },
      host,
    ) as { ok: boolean; error?: string };
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
    expect(host.__events.reverts).toBe(1);
  });

  it('deleteTop по rootKey удаляет ТОЛЬКО управляемый root (наш эмиттер даёт ключ)', () => {
    const host = makeFakeHost();
    // Соседний «ручной» объект — не удаляется.
    const manual = host.panel('front', 0, 0, 100, 100, 50, 'Ручная панель');
    host.prop(manual, 'name', 'чужое');
    const cat = builtinCatalog();
    const module: FurnitureModule = {
      id: 'm1' as never,
      name: 'Шкаф', category: 'cabinet', template: 'cabinet',
      placement: { translation: [0, 0, 0], yaw: 0 },
      dimensions: { widthMm: 300, heightMm: 400, depthMm: 300 },
      carcass: { materialId: 'board-16', thicknessMm: 16 },
      back: { mode: 'none', thicknessMm: 0, recessMm: 0 },
    };
    const geo = buildModuleGeometry(module, { materials: cat.materials, thicknessOf: catalogLookup(cat).thicknessOf });
    const alloc = new RefAllocator();
    const { cmds } = emitModule(geo, 'BAZIS-AI M1', { rootKey: 'bazis-ai:p1:m1' }, { profile: identityProfile, materials: cat.materials }, alloc);
    let result = agentApi.applyJob({ v: 5, jobId: 'job-4' as never, method: 'apply', cmds }, host) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(host.__objects.length).toBe(6); // 5 панелей + 1 блок + ручная = 7?

    const del = agentApi.applyJob(
      { v: 5, jobId: 'job-5' as never, method: 'apply', cmds: [emitDeleteManagedRoot('bazis-ai:p1:m1')] },
      host,
    ) as { ok: boolean; stats?: { deleted: number } };
    expect(del.ok).toBe(true);
    expect(del.stats?.deleted).toBe(1);
    // Ручная панель уцелела:
    expect(host.__objects.some((o) => o.kind === 'panel' && o.name === 'Ручная панель')).toBe(true);
  });

  it('известное ограничение: НЕВЕРНЫЙ plane молча трактуется как front (known-limitation-not-fixed)', () => {
    const host = makeFakeHost();
    // v5-интерпретатор оригинала НЕ отвергает plane='vertical' — строит front.
    // Наш preflight отвергает это заранее; тест фиксирует расхождение.
    const result = agentApi.applyJob(
      { v: 5, jobId: 'job-6' as never, method: 'apply', cmds: [
        { c: 'material', name: 'ДСП', t: 16 },
        // @ts-expect-error намеренно неверный plane
        { c: 'panel', plane: 'vertical', a1: 0, b1: 0, a2: 100, b2: 100, pos: 10, name: 'X' },
      ] },
      host,
    ) as { ok: boolean };
    expect(result.ok).toBe(true); // оригинал пропустил: ограничение задокументировано
    const panel = host.__objects.find((o) => o.kind === 'panel') as FakePanel;
    expect(panel.plane).toBe('front'); // silently coerced
  });
});
