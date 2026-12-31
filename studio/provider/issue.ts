import {z} from 'zod';

// В журнал и HTTP передаются только код из закрытого перечня и номер
// ответа. Внешние тексты, служебные заголовки и URL сюда не входят.
export const providerIssue=z.object({
  kind:z.enum(['authentication','access','region','quota','rate','context','output','request',
    'unavailable','timeout','stream','network','invalid','configuration','ledger']),
  httpStatus:z.number().int().min(400).max(599).optional(),
}).strict();
export type ProviderIssue=z.infer<typeof providerIssue>;

export function readProviderIssue(value:unknown):ProviderIssue|undefined{
  const result=providerIssue.safeParse(value);
  return result.success?result.data:undefined;
}
