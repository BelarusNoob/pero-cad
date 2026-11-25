import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import type { FastSources } from '../src/fast-sources.js';
import type { WebTurnInput } from '../src/planner.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema } from '../src/spec.js';

const call = vi.hoisted(() => vi.fn<(request: ModelCall) => Promise<ProviderMessage>>());
vi.mock('../src/go.js', () => ({ callModel: call }));
import { buildDimensionRecipe, prepareDimensionRecipe } from '../src/dimension-recipe.js';

const sources: FastSources = { notes: [], views: [], roles: [], sizes: [], hints: [] };
const input = (text: string): WebTurnInput => ({ text, current: null, images: [], history: [] });
const outline = ({ bounds }: ReturnType<typeof compileScene>) => bounds.max.map((value, index) => Math.round((value - bounds.min[index]) * 100) / 100);
const result = (value: unknown) => ({ role: 'assistant' as const, tool_calls: [{ id: 'recipe', type: 'function', function: {
  name: 'furniture_read_dimension_recipe', arguments: JSON.stringify(value),
} }] });

beforeEach(() => call.mockReset());

describe('Согласование размеров мебели с отдельной конструкцией', () => {
  it('предлагает габариты прямоугольного стола и меняет ширину без изменения сечения ножек', async () => {
    const draft = await prepareDimensionRecipe(input('Сделай прямоугольный стол на четырёх прямых ножках. Ширина 1200 мм, высота 750 мм. Сечение ножек 42 мм.'), sources, 'Стол');
    expect(draft?.groups[0].dimensions.map(row => [row.id, row.valueMm, row.source])).toEqual([
      ['width', 1200, 'user'], ['height', 750, 'user'], ['depth', 650, 'assumed'],
    ]);
    expect(draft?.groups[1].dimensions[0]).toMatchObject({ id: 'leg-section', valueMm: 42, source: 'user' });
    expect(draft?.snapshot.kind).toBe('recipe');
    const edit = await prepareDimensionRecipe({ ...input('Ширина 1350 мм.'), dimensionReview: { action: 'revise', draft } }, sources, 'Стол');
    const { spec } = buildDimensionRecipe(edit!);
    const scene = compileScene(spec);
    expect(outline(scene)).toEqual([1350, 750, 650]);
    expect(spec.modules).toEqual([]);
    expect(scene.panels.map(panel => panel.role)).toEqual(['countertop']);
    expect(scene.solids).toHaveLength(4);
    expect(scene.solids?.map(leg => Math.round(leg.max[0] - leg.min[0]))).toEqual([42, 42, 42, 42]);
    expect(call).not.toHaveBeenCalled();
  });

  it('строит два физических ящика навесной консоли после одного визуального разбора', async () => {
    call.mockResolvedValue(result({ form: 'console', name: 'Навесная консоль', mount: 'wall', frontAspect: 4,
      body: { drawers: 2, drawerLayout: 'side-by-side', frontMaterial: 'front-graphite' } }));
    const visual = { ...input('Навесная консоль по фото. Ширина 960 мм. Глубина 370 мм.'),
      images: [{ mimeType: 'image/png' as const, data: 'Y29uc29sZQ==' }] };
    const draft = await prepareDimensionRecipe(visual, { ...sources, roles: ['appearance'], sizes: [{ width: 800, height: 500 }] }, 'Консоль');
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][0].forceTool).toBe('furniture_read_dimension_recipe');
    expect(draft?.groups[0].dimensions[1]).toMatchObject({ valueMm: 240, source: 'estimated', scale: { anchorId: 'width', factor: .25 } });
    const { spec } = buildDimensionRecipe(draft!);
    const scene = compileScene(spec);
    expect(outline(scene)).toEqual([960, 240, 370]);
    expect(spec.modules[0]).toMatchObject({ drawers: 2, drawerLayout: 'side-by-side', partitions: 1, frontMaterial: 'front-graphite' });
    expect(scene.motions?.filter(motion => motion.kind === 'drawer')).toHaveLength(2);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('сверяет габариты сложной сохранённой сборки и отвергает изменение, которое нельзя выполнить по рецепту', async () => {
    const existing = webSpecSchema.parse({ version: 1, name: 'Кухня', modules: [{ id: 'shelf', name: 'Нижний шкаф', width: 710,
      height: 820, depth: 570, x: 20, y: 40, yaw: 90, doors: 1, kitchenRow: { id: 'lower', name: 'Нижний ряд', kind: 'lower' } }] });
    const draft = await prepareDimensionRecipe({ ...input('Сверь наружные размеры кухни.'), current: existing }, sources, 'Кухня');
    expect(draft?.groups[0].dimensions.map(row => [row.source, row.valueMm])).toEqual(outline(compileScene(existing)).map(value => ['measured', value]));
    expect(buildDimensionRecipe(draft!).spec).toEqual(existing);
    const mismatch = structuredClone(draft!);
    mismatch.groups[0].dimensions[0].valueMm += 100;
    expect(() => buildDimensionRecipe(mismatch)).toThrow(/требует правки сохранённой конструкции/u);
    expect(call).not.toHaveBeenCalled();
  });

  it('не подменяет нераспознанное изделие коробом или произвольным столом', async () => {
    const visual = { ...input('Сделай по снимку.'), images: [{ mimeType: 'image/png' as const, data: 'dGVzdA==' }] };
    expect(await prepareDimensionRecipe(visual, sources, 'Неопределённое изделие')).toBeUndefined();
    expect(await prepareDimensionRecipe({ ...visual, text: 'Нужен раздвижной стол.' }, sources, 'Стол')).toBeUndefined();
    expect(call).not.toHaveBeenCalled();
    call.mockResolvedValue(result({ form: 'unsupported' }));
    expect(await prepareDimensionRecipe(visual, sources, 'Стол')).toBeUndefined();
    expect(call).toHaveBeenCalledTimes(1);
    call.mockResolvedValue(result({ form: 'console', name: 'Подмена шкафа', mount: 'wall', body: { doors: 2 } }));
    expect(await prepareDimensionRecipe(visual, sources, 'Стол')).toBeUndefined();
  });
});
