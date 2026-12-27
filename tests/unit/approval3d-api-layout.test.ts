import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import { checkApproval, checkImportedRevision, generateApproval } from '../../apps/api/src/web/approval3d-ai.js';
import { checkFeatures } from '../../apps/api/src/web/approval3d-ai-compact.js';
import { changeRecipe } from '../../apps/api/src/web/approval3d-ai-preserve-structure.js';
import {
  actualMeasurements, assertRequirements, checkRequirementText, mergeRequirements, parseRequirements, requirementPrompt,
} from '../../apps/api/src/web/approval3d-requirements.js';

const spec = {
  name: 'Тумба', size: [900, 750, 450],
  cabinets: [{ id: 'cab', handle: 'bar', sections: [
    { rows: [{ kind: 'drawer', count: 2 }] }, { rows: [{ kind: 'open' }, { kind: 'drawer' }] },
  ] }],
};
const layout = { drawerRows: [2, 1], doorRows: [], handles: 3, openCells: 1, openColumns: [1] };
const rack = (columns: number[]) => ({
  name: 'Стеллаж', size: [2000, 900, 380],
  cabinets: [{ id: 'cab', sections: columns.map(n => ({ rows: [{ kind: 'open', shelves: n - 1 }] })) }],
});
const recipe = {
  kind: 'case', name: 'Тумба', size: [900, 750, 480], handle: 'bar',
  bands: [{ columns: [{ type: 'drawers', count: 3 }] }],
};

describe('Разбивка фасадов в задании и в готовой модели', () => {
  it('принимает только целые значения в допустимом диапазоне, отличает пропуск от нуля', () => {
    const empty = { drawerRows: [], doorRows: [], handles: 0, openCells: 0 };
    expect(parseRequirements(empty)).toEqual(empty);
    expect(parseRequirements({ doorRows: [32], handles: 1000, openCells: 1000 })).toEqual({
      doorRows: [32], handles: 1000, openCells: 1000,
    });
    for (const rows of [[0], [-1], [1, 32], Array(33).fill(1), [1.5], ['1'], '2 1', 0, null]) {
      expect(() => parseRequirements({ drawerRows: rows })).toThrow();
      expect(() => parseRequirements({ doorRows: rows })).toThrow();
    }
    for (const n of [-1, 0.1, '1', null, 1001]) {
      expect(() => parseRequirements({ handles: n })).toThrow();
      expect(() => parseRequirements({ openCells: n })).toThrow();
    }
  });

  it('проверяет суммы по обе стороны слияния и не сбрасывает ряды при правке другого поля', () => {
    expect(mergeRequirements(layout, { width: 900 })).toEqual({ ...layout, width: 900 });
    expect(() => mergeRequirements({ drawers: 2 }, layout)).toThrow(/ящик/iu);
    expect(() => mergeRequirements(layout, { doors: 1 })).toThrow(/створ/iu);
    expect(() => mergeRequirements(undefined, { drawerRows: [], drawerDirection: 'left' })).toThrow(/ящик/iu);
    expect(() => mergeRequirements(undefined, { doorRows: [2, 1], doors: 2 })).toThrow(/створ/iu);
  });

  it('отличает итог из текста от замера глубины, отдельного фасада и открывания', () => {
    const fixed = { ...layout, depth: 480 };
    for (const instruction of ['Четыре ящика', 'Одна створка', 'Всего 4 ручки', 'Две открытые ячейки', 'Открытых ячеек 0',
      'Комод без ручек', 'Ручек нет', 'Без открытых ячеек'])
      expect(() => checkRequirementText(instruction, fixed), instruction).toThrow(/текст/iu);
    for (const instruction of ['Глубина без ручек 450 мм, с ручками 480 мм', 'Три ящика с ручками',
      'Перекрась второй ящик слева в #abcd12', 'Возможно, четыре ручки?', 'По одной ручке на каждом ящике'])
      expect(() => checkRequirementText(instruction, fixed), instruction).not.toThrow();
  });

  it('сверяет список рядов и отдельный уровень, не принимает номер ряда за итог по изделию', () => {
    const fixed = { drawerRows: [3, 2, 2], doorRows: [2, 1], handles: 11 };
    for (const instruction of [
      'В первом ряду 3 ящика, во втором 2, в третьем 2', 'Сверху три ящика и снизу два ящика',
      'Ящики по рядам 3, 2, 2', 'Ряды ящиков 3 2 2', 'Створки по рядам сверху вниз 2, 1',
      'Ящики по рядам 3, 2, 2, 11 ручек', 'Семь ящиков с ручками и дверь без ручки',
      'Ряд 1 — 3 ящика, ряд 2 — 2 ящика', 'В верхнем ряду три ящика', 'Нижний ряд — две выдвижные секции',
      'Покрась фасад второго слева ящика в верхнем ряду', 'Перекрась 2-й ящик слева в нижнем ряду в #123456',
      'Перекрась 2 ящик слева в верхнем ряду', 'На каждом широком ящике по две ручки',
    ]) expect(() => checkRequirementText(instruction, fixed), instruction).not.toThrow();
    for (const instruction of [
      'Ящики по рядам 3, 4', 'Ряды ящиков 4 2 1', 'Створки по рядам 1, 2', 'Сверху три ящика и снизу четыре ящика',
      'В нижнем ряду три ящика', 'В первом ряду 3 ящика, во втором 1, в третьем 3', 'Ряд 2 — 1 ящик',
      'В верхнем ряду три створки', 'В первом ряду 3 ящика, всего шесть ящиков',
    ]) expect(() => checkRequirementText(instruction, fixed), instruction).toThrow(/текст/iu);
  });

  it('проверяет текст без полей и не принимает порядок сверху вниз за направление выдвижения', () => {
    const model = checkApproval(spec);
    const fixed = { ...layout, drawerDirection: 'front' as const };
    const checks = (text: string) => [
      () => checkRequirementText(text, fixed), () => checkImportedRevision(undefined, model, text),
      () => checkFeatures(model.scene, text),
    ];
    for (const text of ['Ящики по рядам сверху вниз 2 1', '2 ящика в первом ряду, 1 во втором',
      'Сверху два ящика, а снизу один', 'Всего 3 ручки, одна открытая ячейка'])
      for (const run of checks(text)) expect(run, text).not.toThrow();
    for (const text of ['Сверху 1 ящик и снизу 2 ящика', 'Сверху два ящика, а снизу два',
      'Сверху два ящика, снизу два', 'Всего 4 ручки', '2 открытые ячейки', '2 ящика в первом ряду, 2 во втором'])
      for (const run of checks(text)) expect(run, text).toThrow();
    expect(() => checkRequirementText('Ящики по рядам сверху вниз 2 1, выдвижение вниз', fixed)).toThrow();
  });

  it('отличает запрет добавлять двери от просьбы определить их количество по фото', async () => {
    const images = [{ name: 'a.png', mime: 'image/png', data: 'AA==' }];
    for (const doors of [0, 1]) {
      const fixture = structuredClone(spec);
      if (doors) fixture.cabinets[0].sections[1].rows[0].kind = 'door';
      const model = checkApproval(fixture);
      const quick = { ...recipe, bands: [
        { columns: [{ type: 'drawers', across: 2 }] },
        { columns: [{ type: 'drawers' }, { type: doors ? 'left' : 'open' }] },
      ] };
      for (const [instruction, allowed] of [
        ['Не добавляй двери', !doors], ['Двери не добавляй', !doors], ['Не добавлять дверей', !doors],
        ['Определи число ящиков и створок по фото', true], ['Определи по фото количество дверей', true],
        ['Сохрани число ящиков и створок как на фото', true], ['Повтори количество ящиков и дверей по фото', true],
        ['Сохрани количество ящиков и дверей по фото, одна дверь', !!doors],
        ['Число ящиков и створок определи по фото', true], ['Определи число ящиков по фото, одна дверь', !!doors],
        ['Не добавляй двери и сделай три ящика', !doors], ['Не добавляй двери над ящиками', !doors], ['Добавь дверь', !!doors],
      ] as const) {
        const checks = [
          () => checkRequirementText(instruction, { drawers: 3, doors }),
          () => checkImportedRevision(undefined, model, instruction),
          () => checkFeatures(model.scene, instruction),
        ];
        for (const run of checks) {
          if (allowed) expect(run, instruction).not.toThrow();
          else expect(run, instruction).toThrow();
        }
      }
      expect(() => checkRequirementText('Не добавляй двери', { doors }, model.scene)).not.toThrow();
      for (const compact of [false, true]) for (const instruction of ['Не добавляй двери', 'Определи число ящиков и створок по фото']) {
        const invoke = vi.fn(async () => ({ role: 'assistant' as const, content: JSON.stringify(compact ? quick : { spec: fixture }) }));
        const result = generateApproval({ instruction, compact, images, signal: AbortSignal.timeout(10_000), invoke });
        if (doors && instruction === 'Не добавляй двери') {
          await expect(result).rejects.toMatchObject({ statusCode: compact ? 502 : 422 });
        } else {
          await expect(result).resolves.toHaveProperty('scene');
          expect(invoke).toHaveBeenCalledTimes(1);
        }
      }
    }
  });

  it('требует разные уровни при указании верхнего и нижнего ряда одного типа фасадов', () => {
    const drawer = { kind: 'drawer' }, door = { kind: 'door' };
    for (const [valid, text, rows, fields] of [
      [false, 'Сверху два ящика, снизу два ящика', [drawer], { drawerRows: [2] }],
      [false, 'В верхнем ряду два ящика, в нижнем два', [drawer], { drawerRows: [2] }],
      [false, 'Снизу две двери, сверху две створки', [door], { doorRows: [2] }],
      [true, 'Сверху два ящика, снизу две двери', [door, drawer], { drawerRows: [2], doorRows: [2] }],
      [true, 'Сверху два ящика, снизу два ящика', [drawer, drawer], { drawerRows: [2, 2] }],
    ] as const) {
      const model = checkApproval({ ...spec, cabinets: [{ id: 'cab', sections: [{ rows }, { rows }] }] });
      for (const run of [() => checkRequirementText(text, parseRequirements(fields)),
        () => checkImportedRevision(undefined, model, text), () => checkFeatures(model.scene, text)]) {
        if (valid) expect(run, text).not.toThrow();
        else expect(run, text).toThrow();
      }
    }
  });

  it('не подтверждает явную разбивку из текста при несовпадающей высоте уровней', () => {
    const uneven = structuredClone(spec);
    uneven.cabinets[0].sections[1].rows.shift();
    const model = checkApproval(uneven);
    for (const text of ['Ящики по рядам 3, 4', 'В первом ряду 8 ящиков', 'Ящики по рядам 2, 1']) {
      expect(() => checkImportedRevision(undefined, model, text)).toThrow(/однозначно/iu);
      expect(() => checkFeatures(model.scene, text)).toThrow(/однозначно/iu);
    }
    for (const text of ['Ящики по рядам 3, 4', 'В первом ряду 8 ящиков'])
      expect(() => checkRequirementText(text, { drawers: 3 })).toThrow(/текст/iu);
    expect(() => checkRequirementText('Ящики по рядам 2, 1', { drawers: 3 })).not.toThrow();
    expect(() => checkImportedRevision(undefined, model, 'Всего три ящика')).not.toThrow();
  });

  it('убирает ручки у ящиков с сохранением самих ящиков', () => {
    const changed = structuredClone(spec);
    changed.cabinets[0].handle = 'none';
    const next = { ...layout, handles: 0 };
    for (const text of ['Убери ручки у ящиков', 'Убери ручки с ящиков']) {
      expect(() => checkRequirementText(text, next, compile(spec))).not.toThrow();
      expect(() => checkImportedRevision(spec, checkApproval(changed), text, next)).not.toThrow();
      expect(() => checkFeatures(compile(changed), text, compile(spec))).not.toThrow();
    }
  });

  it('показывает фактический порядок, отсутствие и невозможность определить ряд, сохраняя прежний формат замеров', () => {
    const scene = compile(spec);
    expect(() => assertRequirements(scene, layout)).not.toThrow();
    expect(actualMeasurements(scene)).toEqual({
      width: 900, height: 750, depth: 480, drawers: 3, doors: 0, drawerDirection: 'front',
    });
    expect(() => assertRequirements(scene, { drawerRows: [1, 2] })).toThrow(/сверху вниз.+1, 2.+по модели.+2, 1/iu);
    expect(() => checkImportedRevision(undefined, checkApproval(spec), 'Ящики по рядам 1, 2', { drawerRows: [1, 2] }))
      .toThrow(/сверху вниз.+1, 2.+по модели.+2, 1/iu);
    expect(() => assertRequirements(scene, { doorRows: [1] })).toThrow(/створ.+задано.+1.+по модели.+0/iu);
    expect(() => assertRequirements(scene, { handles: 4 })).toThrow(/ручек.+4.+по модели.+3/iu);
    expect(() => assertRequirements(scene, { openCells: 2 })).toThrow(/ячеек.+2.+по модели.+1/iu);
    scene.parts.find(p => p.id.endsWith('.face'))!.id = 'unclassified';
    expect(() => assertRequirements(scene, { drawerRows: layout.drawerRows })).toThrow(/однозначно/iu);
    expect(() => assertRequirements(scene, { drawers: 3 })).not.toThrow();
  });

  it('проверяет столбцы открытых ячеек, сумму из текста и ранее заданный итог', () => {
    for (const openColumns of [[], [1000], Array(100).fill(10)])
      expect(parseRequirements({ openColumns })).toEqual({ openColumns });
    for (const openColumns of [[0], [-1], [1.5], ['2'], [1001], [1, 1000], Array(101).fill(1), '2', null])
      expect(() => parseRequirements({ openColumns })).toThrow(/столбц/iu);
    const fixed = { openColumns: [1, 2] };
    expect(mergeRequirements(fixed, { openCells: 3 })).toEqual({ ...fixed, openCells: 3 });
    expect(() => mergeRequirements(fixed, { openCells: 4 })).toThrow(/столбц/iu);
    expect(() => mergeRequirements({ openCells: 3 }, { openColumns: [] })).toThrow(/столбц/iu);
    expect(() => checkRequirementText('Четыре открытые ячейки', fixed)).toThrow(/текст/iu);
    expect(() => checkRequirementText('Без открытых ячеек', fixed)).toThrow(/текст/iu);
    expect(() => checkRequirementText('Без открытых ячеек', { openColumns: [] })).not.toThrow();
    expect(() => assertRequirements(compile(rack([2, 1])), fixed)).toThrow(/слева направо.+1, 2.+по модели 2, 1/iu);
    const separated = compile({ ...rack([]), cabinets: [{ id: 'cab', sections: [
      { rows: [{ kind: 'open' }, { kind: 'panel' }, { kind: 'open' }] },
    ] }] });
    expect(() => assertRequirements(separated, { openCells: 2 })).not.toThrow();
    expect(() => assertRequirements(separated, { openColumns: [2] })).toThrow(/однозначно/iu);
  });

  it.each([false, true])('отличает восемь открытых ячеек в ряд от четырёх столбцов с полками, быстро %s', async compact => {
    const requirements = { openColumns: [2, 2, 2, 2] };
    const input = {
      instruction: 'Построй стеллаж', compact, requirements, signal: AbortSignal.timeout(10_000),
      images: [{ name: 'a.png', mime: 'image/png', data: 'AA==' }],
    };
    const run = (across: number, count: number) => generateApproval({ ...input, invoke: async () => {
      const spec = rack(Array(across).fill(count));
      const reply = compact ? { name: spec.name, size: spec.size, kind: 'case', bands: [{ columns: [{ type: 'open', across, count }] }] } : { spec };
      return { role: 'assistant', content: JSON.stringify(reply) };
    } });
    await expect(run(8, 1)).rejects.toMatchObject({
      statusCode: 422, message: expect.stringMatching(/слева направо.+2, 2, 2, 2.+по модели 1, 1, 1/iu),
    });
    const result = await run(4, 2);
    expect(() => assertRequirements(result.scene, { ...requirements, openCells: 8 })).not.toThrow();
    expect(requirementPrompt(requirements)).toMatch(/открытых ячеек 8.+слева направо.+2, 2, 2, 2/isu);
  });

  it('не меняет все повторённые секции при просьбе добавить один ящик или полку', () => {
    for (const type of ['drawers', 'open']) {
      const input = { bands: [{ columns: [{ type, count: 2, across: 3 }] }] };
      expect(() => changeRecipe(input, type === 'drawers' ? { kind: 'drawers', delta: 1, noHandles: false }
        : { kind: 'shelf', delta: 1, above: false })).toThrow(/секци/iu);
      expect(input.bands[0].columns[0].count).toBe(2);
    }
  });

  it.each([false, true])('отклоняет ту же сумму при другой раскладке и сообщает требования ИИ, быстро %s', async compact => {
    const requirements = { drawerRows: [1, 2], handles: 3 };
    const invoke = vi.fn(async () => ({ role: 'assistant' as const, content: JSON.stringify(compact ? recipe : { spec }) }));
    await expect(generateApproval({
      instruction: 'Построй тумбу', compact, requirements, invoke, signal: AbortSignal.timeout(10_000),
      images: [{ name: 'a.png', mime: 'image/png', data: 'AA==' }],
    })).rejects.toMatchObject({ statusCode: 422, message: expect.stringMatching(/сверху вниз.+1, 2.+по модели/iu) });
    const prompt = requirementPrompt(requirements);
    expect(prompt).toMatch(/число ящиков 3/iu);
    expect(prompt).toMatch(/сверху вниз.+1, 2/iu);
    expect(prompt).toMatch(/ручек 3/iu);
    const call = JSON.stringify(invoke.mock.calls[0]);
    expect(call).toContain('1, 2');
    if (compact) {
      expect(call).toMatch(/across.+горизонтал.+count.+вертикал/iu);
      expect(invoke).toHaveBeenCalledTimes(2);
    }
  });

  it('даёт быстрому черновику одну попытку уточнить заданную разбивку по исходному фото', async () => {
    const fixed = { ...recipe, bands: [
      { columns: [{ type: 'drawers', across: 2 }] }, { columns: [{ type: 'drawers' }, { type: 'open' }] },
    ] };
    const input = {
      instruction: 'Построй тумбу', compact: true, signal: AbortSignal.timeout(10_000),
      images: [{ name: 'a.png', mime: 'image/png', data: 'AA==' }],
    };
    const calls: unknown[] = [];
    const result = await generateApproval({ ...input, requirements: layout, invoke: async call => {
      calls.push(call.messages);
      return { role: 'assistant', content: JSON.stringify(calls.length === 1 ? { ...recipe, name: 'Чужой текст' } : fixed) };
    } });
    expect(calls).toHaveLength(2);
    const prompt = JSON.stringify(calls[1]);
    expect(prompt).toContain('data:image/png;base64,AA==');
    expect(prompt).toMatch(/сверху вниз.+2, 1.+по модели 1, 1, 1/iu);
    expect(prompt).not.toContain('Чужой текст');
    expect(() => assertRequirements(result.scene, layout)).not.toThrow();
    const invoke = vi.fn(async () => ({ role: 'assistant' as const, content: JSON.stringify(recipe) }));
    await expect(generateApproval({ ...input, invoke, requirements: { drawers: 4 } })).rejects.toMatchObject({ statusCode: 422 });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('проверяет локальную точечную правку даже без вызова ИИ', async () => {
    const input = { previous: checkApproval(spec).spec, instruction: 'Перекрась левый верхний фасад в #112233',
      images: [], signal: AbortSignal.timeout(10_000), invoke: vi.fn() };
    await expect(generateApproval({ ...input, requirements: { handles: 1 } })).rejects.toMatchObject({ statusCode: 422 });
    const result = await generateApproval({ ...input, requirements: layout });
    expect(Object.keys(result.spec.overrides ?? {})).toHaveLength(1);
    expect(input.invoke).not.toHaveBeenCalled();
  });

  it('возвращает в CLI реальную разбивку и объясняет перестановку рядов', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pero-layout-'));
    try {
      const file = join(dir, 'spec.json'), requirements = join(dir, 'requirements.json');
      writeFileSync(file, JSON.stringify(spec));
      for (const ok of [true, false]) {
        writeFileSync(requirements, JSON.stringify(ok ? layout : { ...layout, drawerRows: [1, 2] }));
        const run = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/approval3d/verify.mjs', file, requirements],
          { encoding: 'utf8', timeout: 15_000 });
        expect(run.status, run.stderr + run.stdout).toBe(ok ? 0 : 1);
        const report = JSON.parse(run.stdout);
        expect(report).toMatchObject({ ok, actual: { drawers: 3 } });
        expect(report.layout).toEqual(layout);
        if (!ok) expect(report.error).toMatch(/сверху вниз.+по модели/iu);
      }
      writeFileSync(file, JSON.stringify(rack(Array(8).fill(1))));
      writeFileSync(requirements, JSON.stringify({ openColumns: [2, 2, 2, 2] }));
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/approval3d/verify.mjs', file, requirements],
        { encoding: 'utf8', timeout: 15_000 });
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false, layout: { openCells: 8, openColumns: Array(8).fill(1) }, error: expect.stringMatching(/слева направо/iu),
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 35_000);
});
