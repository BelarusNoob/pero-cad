import type { Decimal } from './types';

const numbers = new Intl.NumberFormat('ru-BY', { maximumFractionDigits: 4 });
const lengths = new Intl.NumberFormat('ru-BY', { maximumFractionDigits: 1 });
const decimals = new Intl.NumberFormat('ru-BY', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const unitPrices = new Intl.NumberFormat('ru-BY', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const whole = new Intl.NumberFormat('ru-BY', { maximumFractionDigits: 0 });
const time = new Intl.DateTimeFormat('ru-BY', { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('ru-BY', { day: 'numeric', month: 'short' });
const plural = new Intl.PluralRules('ru-BY');

export const quantity = (value: number) => numbers.format(value);
export const millimetres = (value: number) => lengths.format(Math.abs(value) < .05 ? 0 : value);
export const money = (value: Decimal, round = false) => `${(round ? whole : decimals).format(value)} BYN`;
export const unitPrice = (value: Decimal) => `${unitPrices.format(value)} BYN`;
export const revisionNumber = (value: number) => String(value).padStart(2, '0');
export const clockTime = (iso?: string) => iso && time.format(new Date(iso));
export const dateLabel = (iso?: string) => iso && day.format(new Date(iso));
export const fullDate = (iso: string) => new Intl.DateTimeFormat('ru-BY').format(new Date(iso));
export const count = (value: number, one: string, few: string, many: string) => {
  const rule = plural.select(value);
  return `${quantity(value)} ${rule === 'one' ? one : rule === 'few' ? few : many}`;
};
