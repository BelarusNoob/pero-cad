import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileWebModel, planWebTurn, webSpecSchema } from '../src/index.js';
import { compileScene } from '../src/scene.js';
import { withoutUnconfirmedFittingFlags } from '../src/spec.js';

const { wardrobeSketch, designPrompt, editPrompt } = createRequire(import.meta.url)('../../../scripts/acceptance/fixtures.mjs') as {
  wardrobeSketch: (leaves: number) => Buffer;
  designPrompt: string;
  editPrompt: string;
};
const module = {
  id: 'wardrobe', name: 'Шкаф двустворчатый 600×720×400, 1 полка', width: 600, height: 720,
  depth: 400, doors: 2, shelves: 1, boardMaterial: 'board-white', backMaterial: 'back-white', frontMaterial: 'front-sage',
};
const flags = { joinery: true, hinges: true, runners: true } as const;
const photo = { mimeType: 'image/png' as const, data: wardrobeSketch(2).toString('base64'), name: 'эскиз.png' };
const reference = {
  subject: 'Один двустворчатый шкаф', mounting: 'floor', coverage: 'single-full',
  doors: 2, drawers: 0, drawerArrangement: 'unclear', frontMachining: 'none',
  ringsPerFront: 0, handles: 'none', carcass: 'laminated-board', front: 'unclear',
  hardware: [], observations: [], allowScaleEstimate: false, wantsDesign: true,
};
const base = { current: null, images: [photo], history: [], text: designPrompt, sessionId: 'fitting-qa' };
const raw = () => webSpecSchema.parse({ version: 1, name: module.name, modules: [{ ...module, fittingsSchedule: flags }] });

function reply(name: string, args: unknown) {
  return new Response(JSON.stringify({ model: 'glm-5.3-flash', choices: [{
    finish_reason: 'tool_calls',
    message: { role: 'assistant', tool_calls: [{ id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
  }] }), { headers: { 'content-type': 'application/json' } });
}

function planArgs(tool: string, width: number, shelves: number) {
  return tool === 'furniture_apply' ? { text: 'Построен шкаф.', modules: [{ ...module, width, shelves, fittingsSchedule: flags }] } :
    { id: module.id, name: module.name, width, height: module.height, depth: module.depth, doors: module.doors, shelves,
      drawerCount: 0, drawerLayout: 'stacked', bottomAboveFloor: 0, bodyMaterialId: module.boardMaterial,
      frontMaterialId: module.frontMaterial };
}

function checkCabinet(spec: ReturnType<typeof raw>, width: number, shelves: number) {
  const { scene, estimate, glb } = compileWebModel(spec);
  expect(scene.bounds.max).toEqual([width, 720, 400]);
  expect(scene.panels.filter(part => part.role === 'front')).toHaveLength(2);
  expect(scene.panels.filter(part => part.role === 'shelf')).toHaveLength(shelves);
  expect(glb.subarray(0, 4).toString()).toBe('glTF');
  expect(spec.fittings ?? []).toEqual([]);
  expect(estimate.groups.find(group => group.id === 'fastener')).toMatchObject({
    total: null,
    items: [
      { id: 'hinge-layout', quantity: 2, unitPrice: null, amount: null },
      { id: 'joinery-layout', quantity: 1, unitPrice: null, amount: null },
    ],
  });
  expect(estimate).toMatchObject({ complete: false, total: null });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Ведомость крепежа и геометрия шкафа', () => {
  it.each(['furniture_apply', 'furniture_build_casework'])('выпускает шкаф и его перерасчёт через %s', async (tool) => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
    const fetcher = vi.fn()
      .mockResolvedValueOnce(reply('furniture_read_reference', reference))
      .mockResolvedValueOnce(reply(tool, planArgs(tool, 600, 1)))
      .mockResolvedValueOnce(reply(tool, planArgs(tool, 800, 2)));
    vi.stubGlobal('fetch', fetcher);
    const generated = await planWebTurn(base);
    if (generated.kind !== 'propose') throw new Error('Ожидалась новая редакция шкафа.');
    checkCabinet(generated.spec, 600, 1);
    expect(generated.spec.modules[0].fittingsSchedule).toBeUndefined();
    const archive = webSpecSchema.parse({ ...generated.spec, modules: [{ ...generated.spec.modules[0], fittingsSchedule: flags }] });
    const rebuilt = await planWebTurn({
      ...base, images: [], current: archive,
      text: 'Полностью замени этот шкаф версией шириной 800 мм с двумя общими полками.',
    });
    if (rebuilt.kind !== 'propose') throw new Error('Ожидался перерасчёт шкафа.');
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(archive.modules[0].fittingsSchedule).toEqual(flags);
    expect(rebuilt.spec.modules[0].fittingsSchedule).toBeUndefined();
    checkCabinet(rebuilt.spec, 800, 2);
  });

  it('выполняет обычную пользовательскую правку 600→800 и 1→2 полки из архивной схемы без перечня', async () => {
    vi.stubEnv('OPENCODE_GO_API_KEY', 'test');
    const fetcher = vi.fn().mockResolvedValueOnce(reply('furniture_edit_objects', { operations: [
      { action: 'setParameters', target: { kind: 'module', id: module.id }, params: { width: 800, shelves: 2 } },
    ] }));
    vi.stubGlobal('fetch', fetcher);
    const previous = raw();
    checkCabinet(previous, 600, 1);
    const changed = await planWebTurn({ ...base, text: editPrompt, images: [], current: previous });
    if (changed.kind !== 'propose') throw new Error('Ожидалась правка существующего шкафа.');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(changed.spec.modules[0].fittingsSchedule).toBeUndefined();
    checkCabinet(changed.spec, 800, 2);
    expect(previous.modules[0].fittingsSchedule).toEqual(flags);
  });

  it('сохраняет подтверждённые позиции и их привязку при неполной комплектации', () => {
    const prior = raw();
    const explicit = {
      ...prior, fittings: [{ id: 'hinge-1', sku: 'CONFIRMED-HINGE', name: 'Петля из ведомости',
        group: 'fastener' as const, moduleId: module.id, quantity: 4 }],
    };
    const proposed = withoutUnconfirmedFittingFlags(explicit);
    expect(proposed.fittings).toEqual(explicit.fittings);
    expect(proposed.modules[0].fittingsSchedule).toEqual({ joinery: true, hinges: true });
    expect(explicit.modules[0].fittingsSchedule).toEqual(flags);
    const estimate = compileWebModel(proposed).estimate;
    expect(estimate.groups.find(group => group.id === 'fastener')?.items).toMatchObject([
      { sku: 'CONFIRMED-HINGE', quantity: 4, unitPrice: null, amount: null },
    ]);
  });

  it('продолжает отклонять потерянные привязки и пересечения корпусов', () => {
    const base = raw();
    expect(() => compileScene({ ...base, fittings: [
      { id: 'loose', sku: 'KNOWN', name: 'Ведомость с неверной привязкой', group: 'fastener', moduleId: 'missing', quantity: 4 },
    ] })).toThrow(/неизвестный модуль/u);
    expect(() => compileScene({
      ...base, modules: [...base.modules, { ...base.modules[0], id: 'another', x: 30 }],
    })).toThrow(/Пересекаются корпуса/u);
  });
});
