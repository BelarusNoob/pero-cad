import { describe, expect, it } from 'vitest';
import { expenseCsv, summarize } from '../../studio/usage/report.js';
import type { Expense } from '../../studio/usage/types.js';

function expense(id: string, changes: Partial<Expense> = {}): Expense {
  return {
    id, workspaceId: 'team', userId: 'anna', itemId: 'desk', revisionId: 'r1', jobId: 'job1',
    operation: 'create', role: 'designer', provider: 'service', profileVersion: 'p1', model: 'requested',
    actualModel: 'requested', status: 'answered',
    startedAt: '2026-12-29T10:00:00.000Z', endedAt: '2026-12-29T10:00:01.000Z',
    usage: { input: 100, output: 20, cached: 30, cacheWrite: 10, reasoning: 5 },
    tariff: { version: 'v1', currency: 'USD', rates: { input: '1', output: '2' } },
    amount: '0.00014', currency: 'USD',
    ...changes,
  };
}

describe('Сводка расходов', () => {
  it('учитывает неудачи и повторы, разделяет валюты и сохраняет точность без двойного учёта кэша и рассуждений', () => {
    const report = summarize([
      expense('a', {
        amount: '12345.6789', status: 'invalid',
        tariff: { version: 'v1', currency: 'USD', rates: { input: '123456789', output: '0' } },
      }),
      expense('b', {
        amount: '0.000000000000000001', operation: 'repair',
        usage: { input: 100, output: 20, cached: 1, cacheWrite: 10, reasoning: 5 },
        tariff: { version: 'v2', currency: 'USD', rates: { input: '0', cached: '0.000000000001', output: '0' } },
      }),
      expense('c', {
        currency: 'BYN', amount: '0',
        tariff: { version: 'v3', currency: 'BYN', rates: { input: '0', output: '0' } },
      }),
    ]);
    expect(report.total).toEqual({
      attempts: 3, unknownAmounts: 0,
      currencies: [
        { currency: 'USD', knownAmount: '12345.678900000000000001', knownAttempts: 2, unknownAttempts: 0 },
        { currency: 'BYN', knownAmount: '0', knownAttempts: 1, unknownAttempts: 0 },
      ],
      tokens: { input: 300, output: 60, cached: 61, cacheWrite: 30, reasoning: 15 },
    });
  });

  it('показывает покрытие и только известную часть стоимости, пропуски в счётчиках не считает нулями', () => {
    const report = summarize([
      expense('a'),
      expense('b', { status: 'failed', amount: null, usage: null }),
      expense('c', { status: 'cancelled', amount: null, currency: null, tariff: null }),
    ]);
    expect(report.total).toEqual({
      attempts: 3, unknownAmounts: 2,
      currencies: [
        { currency: 'USD', knownAmount: '0.00014', knownAttempts: 1, unknownAttempts: 1 },
        { currency: null, knownAmount: null, knownAttempts: 0, unknownAttempts: 1 },
      ],
      tokens: { input: null, output: null, cached: null, cacheWrite: null, reasoning: null },
    });
  });

  it('сохраняет известные категории и точные суммы сверх безопасного целого в JSON', () => {
    const usage = { input: Number.MAX_SAFE_INTEGER, output: 1, cached: 0, cacheWrite: 10, reasoning: null };
    const report = summarize([expense('a'), expense('b', { usage })]);
    expect(JSON.parse(JSON.stringify(report.total.tokens))).toEqual({
      input: '9007199254741091', output: 21, cached: 30, cacheWrite: 20, reasoning: null,
    });
  });

  it('группирует по пользователю, изделию, поставщику, модели, исполнителю и операции', () => {
    const report = summarize([
      expense('a', { actualModel: 'actual', amount: null }),
      expense('b', { jobId: 'job2', provider: 'another', userId: 'oleg', actualModel: 'actual', amount: null }),
      expense('c', { jobId: 'job3', operation: 'probe', role: 'reviewer', actualModel: null, amount: null,
        itemId: null, revisionId: null }),
    ]);
    expect(report.byUser).toMatchObject([{ key: 'anna', attempts: 2 }, { key: 'oleg', attempts: 1 }]);
    expect(report.byItem).toMatchObject([{ key: 'desk', attempts: 2 }, { key: null, attempts: 1 }]);
    expect(report.byProvider).toMatchObject([{ key: 'service', attempts: 2 }, { key: 'another', attempts: 1 }]);
    expect(report.byModel).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'service', key: 'actual', attempts: 1 }),
      expect.objectContaining({ provider: 'service', key: 'requested', attempts: 1 }),
      expect.objectContaining({ provider: 'another', key: 'actual', attempts: 1 }),
    ]));
    expect(report.byRole).toMatchObject([{ key: 'designer', attempts: 2 }, { key: 'reviewer', attempts: 1 }]);
    expect(report.byOperation).toMatchObject([{ key: 'create', attempts: 2 }, { key: 'probe', attempts: 1 }]);
  });

  it('учитывает только итоговую запись одной попытки вне зависимости от порядка повтора', () => {
    const pending = expense('a', {
      status: 'started', endedAt: null, usage: null, actualModel: null, amount: null,
    });
    const report = summarize([pending, expense('a'), pending, expense('a')]);
    expect(report.total).toMatchObject({
      attempts: 1, unknownAmounts: 0, tokens: { input: 100 }, currencies: [{ knownAmount: '0.00014' }],
    });
  });

  it('поддерживает позднюю привязку результата, отклоняет разные редакции одной попытки', () => {
    const pending = expense('a', { revisionId: null });
    expect(summarize([pending, expense('a'), pending]).total.attempts).toBe(1);
    expect(() => summarize([expense('a'), expense('a', { revisionId: 'r2' })])).toThrow(/попытк/);
  });

  it('отклоняет чужую область и противоречивые записи даже при совпадении идентификатора', () => {
    expect(() => summarize([expense('a'), expense('a', { workspaceId: 'other' })])).toThrow(/област/);
    expect(() => summarize([expense('a'), expense('a', { amount: '0.2' })])).toThrow(/попытк/);
    const started = expense('a', {
      status: 'started', userId: 'oleg', endedAt: null, usage: null, actualModel: null, amount: null,
    });
    expect(() => summarize([started, expense('a')])).toThrow(/попытк/);
  });
});

describe('Единый CSV расходов', () => {
  const link = (item: string, revision: string) => `https://example.test/items/${item}/revisions/${revision}`;

  it('пишет строку на попытку для русского Excel, сохраняет версию тарифа и отличает неизвестное от нуля', () => {
    const csv = expenseCsv([
      expense('a', { revisionId: null }), expense('a'), expense('a', { revisionId: null }),
      expense('b', { jobId: 'job2', status: 'failed', revisionId: null, usage: null, amount: null }),
      expense('c', { amount: '0', usage: { input: 0, output: 0, cached: 0, cacheWrite: 0, reasoning: 0 } }),
    ], link);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    const [header, a, b, c, end] = csv.slice(1).split('\r\n');
    expect(end).toBe('');
    const fields = header.split(';');
    const row = (line: string) => Object.fromEntries(fields.map((f, i) => [f, line.split(';')[i]]));
    expect(row(a)).toMatchObject({
      'Рабочая область': 'team', 'Пользователь': 'anna', 'Задание': 'job1', 'Попытка': 'a',
      'Изделие': 'desk', 'Редакция': 'r1', 'Ссылка на редакцию': 'https://example.test/items/desk/revisions/r1',
      'Операция': 'create', 'Исполнитель': 'designer', 'Поставщик': 'service',
      'Версия профиля': 'p1', 'Запрошенная модель': 'requested', 'Фактическая модель': 'requested',
      'Входные токены': '100', 'Выходные токены': '20', 'Чтение из кэша': '30',
      'Запись в кэш': '10', 'Рассуждения': '5', 'Версия тарифа': 'v1',
      'Денежный эквивалент': '0,00014', 'Валюта': 'USD', 'Стоимость известна': 'да',
    });
    expect(row(b)).toMatchObject({
      'Статус': 'failed', 'Ссылка на редакцию': '', 'Входные токены': '',
      'Денежный эквивалент': '', 'Стоимость известна': 'нет',
    });
    expect(row(c)).toMatchObject({ 'Денежный эквивалент': '0', 'Стоимость известна': 'да' });
  });

  it('экранирует кавычки и разделители, обезвреживает формулы и оставляет одну физическую строку', () => {
    const record = {
      ...expense('a'), userId: 'Аня; "Перо"', jobId: '=1+2', provider: '\t+3', model: ' -4',
      actualModel: '\r\n@SUM(A1)', profileVersion: '＝5', extra: 'лишний текст',
    };
    const csv = expenseCsv([record], link);
    expect(csv.split('\r\n')).toHaveLength(3);
    expect(csv).toContain(`;"Аня; ""Перо""";'=1+2;`);
    expect(csv).toMatch(/;'\s*\+3;'＝5;' -4;'\s*@SUM\(A1\);/);
    expect(csv).not.toContain('лишний текст');
  });

  it('отличает исходный апостроф от защиты Excel в идентификаторах пользователей и попыток', () => {
    const records = [
      expense('=demo', { userId: '=demo' }),
      expense("'=demo", { userId: "'=demo", jobId: 'job2' }),
    ];
    const csv = expenseCsv(records, link);
    expect(csv).toContain(";'=demo;job1;'=demo;");
    expect(csv).toContain(";''=demo;job2;''=demo;");
  });

  it('принимает только прямую HTTP(S) ссылку без встраивания учётных данных и параметров доступа', () => {
    const records = [expense('a')];
    for (const value of [
      '=HYPERLINK("https://example.test/")', 'javascript:void(0)', '/items/desk', 'https:example.test',
      'https://user@example.test/', 'https://example.test/?access=demo', 'https://example.test/#demo',
    ]) {
      expect(() => expenseCsv(records, () => value)).toThrow(/ссылк/i);
    }
    const url = 'http://example.test/items/desk/revisions/r1';
    expect(expenseCsv(records, () => url)).toContain(';' + url + ';');
  });

  it('разрешает только адрес подтверждённой редакции студии с двумя UUID и пустую ссылку архива',()=>{
    const item='1e426850-935e-4e00-b4d3-bc799cdbff31';
    const revision='bb9c78e0-8d70-4ff7-abfb-e3cca15d112c';
    const entries=[expense('a',{itemId:item,revisionId:revision})];
    const url='https://example.test/api/web/studio/?item='+item+'&revision='+revision;
    expect(expenseCsv(entries,()=>url)).toContain(';'+url+';');
    expect(expenseCsv(entries,()=>null)).toContain(';'+item+';'+revision+';;');
    for(const bad of [url+'&access=demo',url+'#private',url.replace(item,revision),url+'?',url.replace('item=','item=1')]){
      expect(()=>expenseCsv(entries,()=>bad)).toThrow(/ссылк/i);
    }
  });

  it('отклоняет экспорт попыток из разных областей, в том числе с разными идентификаторами', () => {
    const records = [expense('a'), expense('b', { workspaceId: 'other' })];
    expect(() => expenseCsv(records, link)).toThrow(/област/);
  });
});
