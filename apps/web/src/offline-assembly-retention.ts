export type OfflinePackageAge = { downloadedAt: number; lastOpenedAt?: number };

export function offlinePackageExpiresAt({ downloadedAt, lastOpenedAt }: OfflinePackageAge): number {
  const date = new Date(lastOpenedAt ?? downloadedAt);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + 3);
  const endOfMonth = new Date(date);
  endOfMonth.setUTCMonth(endOfMonth.getUTCMonth() + 1, 0);
  date.setUTCDate(Math.min(day, endOfMonth.getUTCDate()));
  return date.getTime();
}

export function offlinePackageExpired(record: OfflinePackageAge, now = Date.now()): boolean {
  const expiresAt = offlinePackageExpiresAt(record);
  return !Number.isFinite(expiresAt) || expiresAt <= now;
}
