export type CsvCell = string | number | undefined;

function quoteCell(value: CsvCell) {
  if (typeof value !== 'string') return value === undefined ? '' : String(value);
  const safe = /^\s*[=+\-@]/u.test(value) ? "'" + value : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function writeCsv(rows: readonly (readonly CsvCell[])[]): string {
  return '\uFEFF' + rows.map(row => row.map(quoteCell).join(';')).join('\r\n') + '\r\n';
}
