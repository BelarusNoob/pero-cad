import { createHash, webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPartLabelSearch } from '../../apps/web/src/label-search';
import type { Panel, Scene } from '../../apps/web/src/types';

const projectId = 'c0ffee00-1000-4000-8000-000000000001';
const revisionId = 'c0ffee00-1000-4000-8000-000000000002';
const nextRevision = 'c0ffee00-1000-4000-8000-000000000003';
const otherProject = 'c0ffee00-1000-4000-8000-000000000004';
const origin = 'https://cad-stage.example';
const scope = { projectId, revisionId, origin };

function panel(id: string, values: Partial<Panel> = {}): Panel {
  return { id, name: id, moduleId: 'module', materialId: 'oak', role: 'loose', plane: 'xy',
    min: [0, 0, 0], max: [400, 600, 18], ...values };
}

function scene(...panels: Panel[]): Scene {
  return {
    name: 'Пробный набор', units: 'mm', panels,
    modules: [{ id: 'module', name: 'Изделие' }],
    groups: [{ id: 'g1', moduleId: 'module', name: 'Корпус' }, { id: 'g2', moduleId: 'module', name: 'Ящик' }],
    materials: [{ id: 'oak', name: 'Плита', kind: 'board', color: '#b2a292', unit: 'м²' }],
  };
}

function partKey(partId: string, project = projectId, revision = revisionId) {
  const hash = createHash('sha256').update(JSON.stringify([project, revision, partId])).digest('hex').slice(0, 32);
  return `p.${project}.${revision}.${hash}`;
}

describe('поиск детали по распознанной бирке', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('сначала ищет точную позицию с ведущими нулями и возвращает каждое совпадение', async () => {
    const model = scene(panel('left', { name: 'Боковина', groupId: 'g1', sourcePartNumber: '01.02' }),
      panel('right', { name: 'Стойка', groupId: 'g2', sourcePartNumber: '01.02' }),
      panel('number-as-name', { name: '01.02', sourcePartNumber: '07' }));
    const search = createPartLabelSearch(model, scope);
    const result = await search('  01.02\r\n');
    expect(result).toMatchObject({ status: 'found', candidates: [
      { partId: 'left', name: 'Боковина', groupName: 'Корпус', number: '01.02' },
      { partId: 'right', name: 'Стойка', groupName: 'Ящик', number: '01.02' },
    ] });
    expect(await search('1.2')).toEqual({ status: 'no-match' });
    expect(await search('01.02 Боковина')).toEqual({ status: 'no-match' });
  });

  it('ищет только полное имя с NFC, повторными пробелами и без учёта регистра', async () => {
    const search = createPartLabelSearch(scene(
      panel('first', { name: 'Ёлка    боковая', groupId: 'g1' }),
      panel('second', { name: 'ёлка боковая', groupId: 'g2' }),
      panel('short', { name: 'Лист боковой' }),
      panel('colon', { name: 'A: Полка' }),
    ), scope);
    expect(await search('  е\u0308ЛКА\t  Боковая ')).toMatchObject({ status: 'found', candidates: [
      { partId: 'first', groupName: 'Корпус' }, { partId: 'second', groupName: 'Ящик' },
    ] });
    expect(await search('боковая')).toEqual({ status: 'no-match' });
    expect(await search('а: полка')).toEqual({ status: 'no-match' });
    expect(await search('a: полка')).toMatchObject({ status: 'found', candidates: [{ partId: 'colon' }] });
  });

  it('показывает исходные номера модели у одинаковых деталей без ArtPos', async () => {
    const same = { name: 'Крючок', groupId: 'g1' };
    const search = createPartLabelSearch(scene(
      panel('wall', { name: 'Стена', moduleId: 'room-context', role: 'room-wall' }),
      panel('hook1', same), panel('other', { name: 'Планка' }), panel('hook2', same),
    ), scope);
    expect(await search('КРЮЧОК')).toEqual({ status: 'found', candidates: [
      { partId: 'hook1', name: 'Крючок', modelIndex: 2, groupName: 'Корпус', sizeMm: [400, 600, 18], drawingAvailable: true },
      { partId: 'hook2', name: 'Крючок', modelIndex: 4, groupName: 'Корпус', sizeMm: [400, 600, 18], drawingAvailable: true },
    ] });
    expect(await search('2')).toEqual({ status: 'no-match' });
    expect(await search('4')).toEqual({ status: 'no-match' });
  });

  it('не выдаёт порядковый номер за позицию и берёт габариты из локальной рамки', async () => {
    const rotated = panel('rotated', { name: 'Полка', groupId: 'g1',
      frame: { origin: [400, 30, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2], width: 600, height: 400, thickness: 18 },
    });
    const legacy = panel('legacy', { name: 'Панель без рамки', plane: 'yz',
      min: [2, 0, 0], max: [20, 600, 400] });
    const broken = panel('broken', { name: 'Панель с разрывом', contours: [[{ type: 'line', start: [0, 0], end: [20, 0] }]] });
    const input = scene(rotated, legacy, broken);
    input.previewParts = [{ ...panel('skp', { name: 'Видимый элемент' }), role: 'component', appearanceEditable: false }];
    const search = createPartLabelSearch(input, scope);
    expect(await search('1')).toEqual({ status: 'no-match' });
    const rotatedResult = await search('Полка');
    expect(rotatedResult).toEqual({ status: 'found', candidates: [
      { partId: 'rotated', name: 'Полка', modelIndex: 1, groupName: 'Корпус', sizeMm: [600, 400, 18], drawingAvailable: true },
    ] });
    expect(await search('Панель без рамки')).toMatchObject({ status: 'found',
      candidates: [{ partId: 'legacy', sizeMm: [600, 400, 18], drawingAvailable: true }],
    });
    expect(await search('Панель с разрывом')).toMatchObject({ status: 'found', candidates: [{ drawingAvailable: false }] });
    expect(await search('Видимый элемент')).toEqual({ status: 'found',
      candidates: [{ partId: 'skp', name: 'Видимый элемент', modelIndex: 4, drawingAvailable: false }],
    });
  });

  it('сверяет SHA-256 QR с ключом редакции и читает только корневую ссылку своего сайта', async () => {
    const id = 'узел/деталь №007';
    const input = scene(panel(id, { name: 'Деталь', sourcePartNumber: '007' }));
    const search = createPartLabelSearch(input, scope);
    const key = partKey(id);
    for (const payload of [key, `/?label=${key}`, `${origin}/?label=${key}`]) {
      expect(await search(payload)).toMatchObject({ status: 'found', candidates: [{ partId: id, number: '007' }] });
    }
    expect(await search(partKey('missing-id'))).toEqual({ status: 'no-match' });
  });

  it('различает другую редакцию, проект и QR подтверждённого остатка', async () => {
    const search = createPartLabelSearch(scene(panel('stock')), scope);
    expect(await search(partKey('stock', projectId, nextRevision))).toEqual({ status: 'different-revision' });
    expect(await search(partKey('stock', otherProject))).toEqual({ status: 'different-revision' });
    const offcut = partKey('stock').replace(/^p\./u, 'o.');
    expect(await search(offcut)).toEqual({ status: 'offcut' });
  });

  it('отказывает на внешних, неоднозначных и служебных ссылках без сетевых обращений', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const search = createPartLabelSearch(scene(panel('a')), scope);
    const key = partKey('a');
    for (const unsupported of [
      `https://outside.example/?label=${key}`, `https://cad-stage.example.bad/?label=${key}`,
      `http://cad-stage.example/?label=${key}`, `//cad-stage.example/?label=${key}`,
      `https://viewer@cad-stage.example/?label=${key}`,
      `${origin}/other?label=${key}`, `${origin}/other/../?label=${key}`,
      `${origin}/?label=${key}&label=${key}`, `${origin}/?label=${key}#part`,
      `${origin}/?Label=${key}`, `${origin}/?label=${key.replace('.', '%2E')}`, key.toUpperCase(),
      'javascript:alert(1)', 'data:image/png;base64,abc', 'a'.repeat(4096), '\0a',
    ]) expect(await search(unsupported)).toEqual({ status: 'unsupported-code' });
    expect(await search(' \r\n ')).toEqual({ status: 'no-match' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('кэширует хеши только внутри конкретной модели и редакции', async () => {
    const digest = vi.fn(webcrypto.subtle.digest.bind(webcrypto.subtle));
    vi.stubGlobal('crypto', { subtle: { digest } });
    const model = scene(panel('part1'), panel('part2'));
    const first = createPartLabelSearch(model, scope);
    const concurrently = await Promise.all([first(partKey('part1')), first(partKey('part2'))]);
    expect(concurrently.map(result => result.status)).toEqual(['found', 'found']);
    expect(digest).toHaveBeenCalledTimes(2);
    const next = createPartLabelSearch(model, { ...scope, revisionId: nextRevision });
    expect(await next(partKey('part1'))).toEqual({ status: 'different-revision' });
    expect(await next(partKey('part1', projectId, nextRevision))).toMatchObject({ status: 'found' });
    expect(digest).toHaveBeenCalledTimes(4);
  });

  it('сохраняет поиск по исходному тексту при недоступном WebCrypto', async () => {
    vi.stubGlobal('crypto', undefined);
    const search = createPartLabelSearch(scene(panel('a', { sourcePartNumber: '01.02' })), scope);
    expect(await search(partKey('a'))).toEqual({ status: 'unsupported-code' });
    expect(await search('01.02')).toMatchObject({ status: 'found', candidates: [{ partId: 'a' }] });
  });
});
