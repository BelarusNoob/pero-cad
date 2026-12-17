import { z } from 'zod';
import type { callModel } from './go.js';

export const cadModels = {
  'deepseek-v4.1-flash':'DeepSeek V4.1 Flash',
  'glm-5.3-flash':'GLM-5.3-Flash',
  'glm-5.4':'GLM-5.4',
  'kimi-k3.1-pro':'Kimi K3.1 Pro',
  'deepseek-v4.1-flash-fast':'DeepSeek V4.1 Flash Fast',
  'gpt-6-luna':'GPT-6 Luna',
} as const;
export const cadEfforts = {low:'Низкая',high:'Высокая',max:'Максимальная'} as const;
const profile = z.object({
  model: z.custom<keyof typeof cadModels>(value=>typeof value==='string' && Object.hasOwn(cadModels,value)),
  effort:z.enum(['low','high','max']),
}).strict();
export type CadProfile = z.infer<typeof profile>;
// При равном качестве выбираем более экономичный профиль. Явный выбор сотрудника сохраняется.
export const defaultCadProfile: CadProfile = {model:'deepseek-v4.1-flash',effort:'low'};
export function parseCadProfile(value:unknown): CadProfile {
  return value === undefined ? defaultCadProfile : profile.parse(value);
}

// Длинный расчёт ограничен отменой и таймером бездействия транспорта.
export function cadInvoker(invoke:typeof callModel, goProfile:CadProfile): typeof callModel {
  return request => invoke({...request,goProfile,deadline:Infinity});
}
