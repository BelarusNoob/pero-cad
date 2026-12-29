import { isDeepStrictEqual } from 'node:util';
import { Decimal } from 'decimal.js';
import type { Usage } from './pricing.js';
import type { Expense } from './types.js';

function reservation({ status, usage, actualModel, endedAt, amount, currency, ...start }: Expense) {
  return start;
}

function mergeAttempt(previous: Expense, next: Expense) {
  // Результат задания могут привязать уже после завершения всех его попыток.
  const a = { ...previous, revisionId: previous.revisionId ?? next.revisionId };
  const b = { ...next, revisionId: next.revisionId ?? previous.revisionId };
  if (isDeepStrictEqual(a, b)) return a;
  if (a.status !== b.status && (a.status === 'started' || b.status === 'started')
    && isDeepStrictEqual(reservation(a), reservation(b))) {
    return a.status === 'started' ? b : a;
  }
  throw new Error('Противоречивые записи одной попытки.');
}

function uniqueAttempts(records: readonly Expense[]) {
  const attempts = new Map<string, Expense>();
  for (const row of records) {
    if (row.workspaceId !== records[0].workspaceId) {
      throw new Error('В одном отчёте нельзя объединять разные рабочие области.');
    }
    const previous = attempts.get(row.id);
    attempts.set(row.id, previous ? mergeAttempt(previous, row) : row);
  }
  return [...attempts.values()];
}

function groups<K>(records: readonly Expense[], key: (record: Expense) => K) {
  const result = new Map<K, Expense[]>();
  for (const record of records) {
    const id = key(record);
    const items = result.get(id);
    if (items) items.push(record);
    else result.set(id, [record]);
  }
  return result;
}

function totals(records: readonly Expense[], Money: Decimal.Constructor) {
  const currencies = Array.from(groups(records, r => r.currency ?? r.tariff?.currency ?? null), ([currency, rows]) => {
    let amount = new Money(0);
    let knownAttempts = 0;
    for (const row of rows) {
      if (row.amount === null) continue;
      amount = amount.plus(row.amount);
      knownAttempts++;
    }
    const knownAmount = knownAttempts ? amount.toFixed() : null;
    return { currency, knownAmount, knownAttempts, unknownAttempts: rows.length - knownAttempts };
  });
  const count = (field: keyof Usage) => {
    let sum = 0n;
    for (const record of records) {
      const value = record.usage?.[field];
      if (value == null) return null;
      sum += BigInt(value);
    }
    return sum > Number.MAX_SAFE_INTEGER ? sum.toString() : Number(sum);
  };
  return {
    attempts: records.length,
    unknownAmounts: currencies.reduce((n, c) => n + c.unknownAttempts, 0),
    currencies,
    tokens: {
      input: count('input'), output: count('output'),
      cached: count('cached'), cacheWrite: count('cacheWrite'), reasoning: count('reasoning'),
    },
  };
}

export function summarize(source: readonly Expense[]) {
  const records = uniqueAttempts(source);
  // Тариф даёт до 18 знаков после запятой. Оставляем запас на перенос при сложении.
  const width = records.reduce((n, r) => Math.max(n, r.amount?.length ?? 0), 0);
  const Money = Decimal.clone({ precision: width + 18 + String(records.length).length });
  const by = <K>(keyOf: (record: Expense) => K, items = records) =>
    Array.from(groups(items, keyOf), ([key, rows]) => ({ key, ...totals(rows, Money) }));
  const byModel = Array.from(groups(records, r => r.provider)).flatMap(([provider, rows]) =>
    by(r => r.actualModel ?? r.model, rows).map(summary => ({ provider, ...summary })),
  );
  return {
    total: totals(records, Money),
    byUser: by(r => r.userId), byItem: by(r => r.itemId),
    byProvider: by(r => r.provider), byModel,
    byRole: by(r => r.role), byOperation: by(r => r.operation),
  };
}

type Cell = string | number | null | undefined;

function csvCell(value: Cell) {
  const text = String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ');
  // Кавычки CSV не запрещают Excel трактовать содержимое ячейки как формулу.
  // Исходный апостроф тоже экранируем, чтобы его можно было отличить от защитного.
  const safe = /^\s*['=+@-]/u.test(text.normalize('NFKC')) ? "'" + text : text;
  return /[;"]/.test(safe) ? '"' + safe.replaceAll('"', '""') + '"' : safe;
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function checkedUrl(value: string | null, item: string, revision: string) {
  // У старых испытаний сохранён код редакции, но нет доступного рабочего диалога.
  if (value === null) return null;
  const url = URL.parse(value);
  const query = value.indexOf('?');
  const studioLink = query < 0 || (uuid.test(item) && uuid.test(revision) &&
    value.slice(query) === '?item=' + item + '&revision=' + revision);
  if (!url || !/^https?:\/\/[^/]/i.test(value) || /[\s\p{C}\\#]/u.test(value) || url.username || url.password || !studioLink) {
    throw new Error('Для выгрузки нужна прямая ссылка на редакцию без параметров доступа.');
  }
  return url.href;
}

export function expenseCsv(records: readonly Expense[], revisionUrl: (itemId: string, revisionId: string) => string | null): string {
  const columns: Record<string, (record: Expense) => Cell> = {
    'Рабочая область': r => r.workspaceId,
    'Пользователь': r => r.userId,
    'Задание': r => r.jobId,
    'Попытка': r => r.id,
    'Изделие': r => r.itemId,
    'Редакция': r => r.revisionId,
    'Ссылка на редакцию': r => r.itemId && r.revisionId
      ? checkedUrl(revisionUrl(r.itemId, r.revisionId), r.itemId, r.revisionId) : null,
    'Операция': r => r.operation,
    'Исполнитель': r => r.role,
    'Поставщик': r => r.provider,
    'Версия профиля': r => r.profileVersion,
    'Запрошенная модель': r => r.model,
    'Фактическая модель': r => r.actualModel,
    'Статус': r => r.status,
    'Начало': r => r.startedAt,
    'Завершение': r => r.endedAt,
    'Входные токены': r => r.usage?.input,
    'Выходные токены': r => r.usage?.output,
    'Чтение из кэша': r => r.usage?.cached,
    'Запись в кэш': r => r.usage?.cacheWrite,
    'Рассуждения': r => r.usage?.reasoning,
    'Версия тарифа': r => r.tariff?.version,
    'Денежный эквивалент': r => r.amount?.replace('.', ','),
    'Валюта': r => r.currency ?? r.tariff?.currency,
    'Стоимость известна': r => r.amount === null ? 'нет' : 'да',
  };
  const fields = Object.values(columns);
  const lines = [Object.keys(columns).join(';')];
  for (const row of uniqueAttempts(records)) {
    lines.push(fields.map(read => csvCell(read(row))).join(';'));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}
