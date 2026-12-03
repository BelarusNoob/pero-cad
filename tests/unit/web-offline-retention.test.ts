import { describe, expect, it } from 'vitest';
import { offlinePackageExpired, offlinePackageExpiresAt } from '../../apps/web/src/offline-assembly-retention';

const timestamp = (value: string) => Date.parse(value);

describe('Срок хранения офлайн-комплекта', () => {
  it('прибавляет три календарных месяца и ограничивает день концом целевого месяца', () => {
    expect(offlinePackageExpiresAt({ downloadedAt: timestamp('2026-01-31T23:59:58.900Z') }))
      .toBe(timestamp('2026-04-30T23:59:58.900Z'));
    expect(offlinePackageExpiresAt({ downloadedAt: timestamp('2023-11-30T03:04:05.321Z') }))
      .toBe(timestamp('2024-02-29T03:04:05.321Z'));
    expect(offlinePackageExpiresAt({ downloadedAt: timestamp('2024-11-30T03:04:05.321Z') }))
      .toBe(timestamp('2025-02-28T03:04:05.321Z'));
  });

  it('отсчитывает срок от последнего открытия и считает границу просроченной', () => {
    const record = {
      downloadedAt: timestamp('2026-01-01T10:00:00Z'),
      lastOpenedAt: timestamp('2026-02-18T18:15:12Z'),
    };
    const cutoff = timestamp('2026-05-18T18:15:12Z');
    expect(offlinePackageExpiresAt(record)).toBe(cutoff);
    expect(offlinePackageExpired(record, cutoff - 1)).toBe(false);
    expect(offlinePackageExpired(record, cutoff)).toBe(true);
  });

  it('считает запись без достоверной даты просроченной', () => {
    expect(offlinePackageExpired({ downloadedAt: Number.NaN }, 1)).toBe(true);
    expect(offlinePackageExpired({ downloadedAt: 0, lastOpenedAt: Number.POSITIVE_INFINITY }, 1)).toBe(true);
  });
});
