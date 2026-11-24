import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import { modelOutputLimit } from '../src/model-limit.js';
import type { StepContext } from '../src/model-steps.js';
import type { WebTurnInput } from '../src/planner.js';
import type { SourceNote } from '../src/reference-context.js';
import { makeReviewImage } from '../src/reference-preview.js';
import { modelError, type WebSpec } from '../src/spec.js';
import { buildStorageComposition } from '../src/storage-composition.js';
import { reviewStorageAppearance } from '../src/storage-visual-review.js';

vi.mock('../src/reference-preview.js', () => ({ makeReviewImage: vi.fn() }));

const spec = buildStorageComposition({
  name: 'Прихожая',
  blocks: [{ id: 'base', name: 'Шкаф', x: 80, width: 600, height: 900, depth: 400,
    bays: [{ id: 'main', name: 'Секция', width: 600, zones: [{ id: 'lower', name: 'Низ', height: 900, front: { kind: 'mirror', count: 2 } }] }],
  }],
  wallPanels: [{ id: 'wall', name: 'Открытая зона', x: 850, width: 600, height: 800, materialId: 'board-oak',
    slats: { count: 10, width: 15, projection: 8, materialId: 'board-oak' },
    mirrors: [{ id: 'steel', name: 'Настенное зеркало', x: 200, y: 150, width: 300, height: 450 }],
  }],
}).spec;

const mockPng = Buffer.from('CAD output used in every review');
const source = (image: number, role: SourceNote['role'], needsOriginal = false): SourceNote => ({
  image, role, ...(needsOriginal ? { needsOriginal: true } : {}), subject: 'Источник ' + image,
  measured: [], layout: [], requirements: [], uncertainty: [],
});
const input = (count: number): WebTurnInput => ({ text: 'Сделайте прихожую по целевому виду', current: null, history: [],
  images: Array.from({ length: count }, (_, index) => ({ mimeType: index % 2 ? 'image/jpeg' : 'image/png',
    name: 'Мебель ' + (index + 1), data: Buffer.from('source-' + (index + 1)).toString('base64'),
  })),
});
type Issue = { feature: string; target: string; observation: string; correction: string };
type Row = { image: number; comparison: string; issues: Issue[] };
type Content = ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[];

function contents(request: ModelCall) {
  expect(request.forceTool).toBe('furniture_review_storage');
  expect(request.tools).toHaveLength(1);
  return (request.messages[1] as { content: Content }).content;
}

function numbered(request: ModelCall) {
  return contents(request).flatMap(part => {
    const match = part.type === 'text' && /^Целевое изображение №(\d+)/u.exec(part.text);
    return match ? [Number(match[1])] : [];
  });
}

const row = (image: number, issues: Issue[] = [], comparison = 'compared'): Row => ({ image, issues, comparison });
const facade: Issue = { feature: 'facades', target: 'Антресоль шкафа', observation: 'Вместо четырёх видны две створки.',
  correction: 'Разделить антресоль на четыре равных вертикальных фасада.' };

function result(args: { views: Row[] } | Omit<Row, 'image'>): ProviderMessage {
  return { role: 'assistant', tool_calls: [{ id: 'review', type: 'function',
    function: { name: 'furniture_review_storage', arguments: JSON.stringify(args) } }] };
}

function reply(views: Row[]): ProviderMessage {
  return result({ views });
}

function replies(request: ModelCall, views: Row[]) {
  const target = numbered(request);
  const single = views[0];
  return target.length === 1 && views.length === 1 && single.image === target[0]
    ? result({ comparison: single.comparison, issues: single.issues }) : reply(views);
}

function context(call: StepContext['call'] = async request => replies(request, numbered(request).map(image => row(image)))) {
  return { session: 'storage-review-test', deadline: Infinity, call: vi.fn(call), report: vi.fn() };
}

beforeEach(() => vi.mocked(makeReviewImage).mockReset().mockResolvedValue(mockPng));

describe('сверка видимых признаков хранения перед сохранением', () => {
  it('без назначенного вида не рендерит CAD и не делает вызовов', async () => {
    const ctx = context();
    await expect(reviewStorageAppearance(input(3), [source(1, 'layout'), source(2, 'specification', true)], ctx, {} as WebSpec))
      .resolves.toEqual({ issues: [] });
    expect(ctx.call).not.toHaveBeenCalled();
    expect(makeReviewImage).not.toHaveBeenCalled();
  });

  it('сопоставляет все целевые фотографии с кадром фактического GLB и сохраняет номера оригиналов', async () => {
    const original = await vi.importActual<typeof import('../src/reference-preview.js')>('../src/reference-preview.js');
    vi.mocked(makeReviewImage).mockImplementationOnce(original.makeReviewImage);
    const data = input(5);
    data.images[3].sourceImageNumber = 7;
    const ctx = context(async (request, stage, recovery) => {
      expect(stage).toBe('review');
      expect(recovery).toBe('split');
      expect(request).toMatchObject({ session: 'storage-review-test', deadline: Infinity });
      expect(numbered(request)).toEqual([2, 4]);
      const parts = contents(request);
      expect(parts).toContainEqual({ type: 'text', text: 'Целевое изображение №4 · Мебель 4 · В исходной партии №7' });
      expect(parts).toContainEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + data.images[1].data } });
      expect(parts).toContainEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + data.images[3].data } });
      const final = parts.at(-1);
      expect(final?.type).toBe('image_url');
      const png = Buffer.from(final && final.type === 'image_url' ? final.image_url.url.split(',')[1] : '', 'base64');
      expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      expect(parts).toContainEqual({ type: 'text', text: expect.stringContaining('"wallMirrors":1') });
      expect(parts).toContainEqual({ type: 'text', text: expect.stringContaining('Зеркало серебряное') });
      return reply([row(4), row(2, [facade])]);
    });
    const result = await reviewStorageAppearance(data,
      [source(1, 'layout'), source(2, 'appearance'), source(3, 'specification'), source(4, 'mixed', true)], ctx, spec);
    expect(result.issues).toEqual([expect.stringMatching(/Вид №2.*Антресоль шкафа\nНаблюдение: .*\nПравка: Разделить/u)]);
    expect(makeReviewImage).toHaveBeenCalledTimes(1);
    expect(ctx.call).toHaveBeenCalledTimes(1);
  });

  it('разбивает крупные тела запроса и последовательно проверяет все назначенные виды', async () => {
    const data = input(11);
    const last = data.images[10].data;
    const loadLast = vi.fn(() => last);
    Object.defineProperty(data.images[10], 'data', { get: loadLast });
    for (const image of data.images) image.byteLength = 7 * 1024 * 1024;
    const ctx = context(async request => {
      const target = numbered(request);
      if (!target.includes(11)) expect(loadLast).not.toHaveBeenCalled();
      return reply(target.map(image => row(image)));
    });
    await expect(reviewStorageAppearance(data, data.images.map((_, index) => source(index + 1, 'appearance')), ctx, spec))
      .resolves.toEqual({ issues: [] });
    expect(ctx.call.mock.calls.map(([request]) => numbered(request))).toEqual([[1, 2, 3, 4, 5, 6], [7, 8, 9, 10, 11]]);
    expect(loadLast).toHaveBeenCalledTimes(1);
    expect(makeReviewImage).toHaveBeenCalledTimes(1);
  });

  it('проверяет 20 маленьких целевых изображений одним пакетным запросом', async () => {
    const data = input(20);
    const ctx = context();
    await expect(reviewStorageAppearance(data, data.images.map((_, index) => source(index + 1, 'appearance')), ctx, spec))
      .resolves.toEqual({ issues: [] });
    expect(ctx.call).toHaveBeenCalledTimes(1);
    expect(numbered(ctx.call.mock.calls[0][0])).toEqual(data.images.map((_, index) => index + 1));
  });

  it('привязывает одно изображение к исходному номеру без повторного номера модели', async () => {
    const ctx = context(async request => {
      expect(numbered(request)).toEqual([2]);
      expect(request.tools[0]).toMatchObject({ function: { parameters: { required: ['comparison', 'issues'] } } });
      return result({ comparison: 'compared', issues: [facade] });
    });
    await expect(reviewStorageAppearance(input(3), [source(1, 'layout'), source(2, 'appearance'), source(3, 'specification')], ctx, spec))
      .resolves.toEqual({ issues: [expect.stringContaining('Вид №2')] });
  });

  it('после неверного одиночного результата один раз упрощает команду, сохраняя оба кадра', async () => {
    let check = 0;
    const ctx = context(async () => ++check === 1 ? reply([row(1)]) : result({ comparison: 'compared', issues: [facade] }));
    await expect(reviewStorageAppearance(input(3), [source(2, 'appearance')], ctx, spec))
      .resolves.toEqual({ issues: [expect.stringContaining('Вид №2')] });
    const [first, second] = ctx.call.mock.calls.map(([request]) => request);
    expect(ctx.call).toHaveBeenCalledTimes(2);
    expect(contents(second).filter(part => part.type === 'image_url')).toEqual(contents(first).filter(part => part.type === 'image_url'));
    expect(JSON.stringify(second.messages).length).toBeLessThan(JSON.stringify(first.messages).length);
    expect(makeReviewImage).toHaveBeenCalledTimes(1);
  });

  it.each([
    modelError('PROVIDER_CONTEXT_LIMIT', 'Провайдер не вернул проверку.'), modelOutputLimit({ stage: 'review' }),
  ])('разделяет пакет при $code, не скрывает ошибку отдельного кадра', async limit => {
    const ctx = context(async request => {
      const ids = numbered(request);
      if (ids.length > 1 || ids[0] === 3) throw limit;
      return replies(request, [row(ids[0])]);
  });
    await expect(reviewStorageAppearance(input(3), [source(1, 'appearance'), source(3, 'mixed', true)], ctx, spec))
      .rejects.toBe(limit);
    expect(ctx.call.mock.calls.map(([request]) => numbered(request))).toEqual([[1, 3], [1], [3]]);
    expect(makeReviewImage).toHaveBeenCalledTimes(1);
    });

  it.each(['PROVIDER_AUTH', 'PROVIDER_RATE_LIMIT', 'PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE'])('не повторяет проверку после %s', async code => {
    const failure = modelError(code, 'Провайдер не вернул проверку.');
    const ctx = context(async request => {
      expect(request.retryConnection).toBe(false);
      throw failure;
    });
    await expect(reviewStorageAppearance(input(2), [source(1, 'appearance'), source(2, 'mixed')], ctx, spec)).rejects.toBe(failure);
    expect(ctx.call).toHaveBeenCalledTimes(1);
  });

  it('не принимает неполное подтверждение, а нечитабельный вид пересматривает отдельно', async () => {
    const ctx = context(async request => {
      const ids = numbered(request);
      return replies(request, ids.length > 1 ? [row(2, [facade]), row(1, [], 'unreadable')] : [row(ids[0])]);
    });
    await expect(reviewStorageAppearance(input(2), [source(1, 'appearance'), source(2, 'appearance')], ctx, spec))
      .resolves.toEqual({ issues: [expect.stringContaining('Вид №2')] });
    expect(ctx.call.mock.calls.map(([request]) => numbered(request))).toEqual([[1, 2], [1]]);
    const incomplete = context(async () => reply([row(9)]));
    await expect(reviewStorageAppearance(input(2), [source(1, 'appearance'), source(2, 'appearance')], incomplete, spec))
      .rejects.toMatchObject({ message: expect.stringContaining('Нет полного результата'), code: 'MODEL_INVALID', evidenceFailure: true });
    expect(incomplete.call.mock.calls.map(([request]) => numbered(request))).toEqual([[1, 2], [1], [1]]);
  });

  it('честно возвращает сбой, если единственный назначенный вид недоступен', async () => {
    await expect(reviewStorageAppearance(input(1), [source(2, 'appearance')], context(), spec))
      .rejects.toMatchObject({ message: expect.stringContaining('№2 отсутствует'), code: 'MODEL_INVALID', evidenceFailure: true });
    await expect(reviewStorageAppearance(input(1), [source(1, 'appearance')], context(async () => result({ comparison: 'unreadable', issues: [] })), spec))
      .rejects.toMatchObject({ message: expect.stringContaining('Не удалось сравнить'), code: 'MODEL_INVALID', evidenceFailure: true });
  });
});
