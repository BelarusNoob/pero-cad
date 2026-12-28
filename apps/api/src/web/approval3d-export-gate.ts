import { WebError } from './types.js';

// Эскиз и проверочная сборка используют один экспортёр. Два сотрудника могут работать одновременно.
export function createApprovalExportGate() {
  const active = new Set<string>();
  return (owner: string, kind: 'assembly' | 'sketch') => {
    if (active.has(owner))
      throw new WebError(409, 'Файл B3D уже готовится. Дождитесь окончания выгрузки.');
    if (active.size >= 2)
      throw new WebError(kind === 'assembly' ? 409 : 503, 'Сейчас готовятся другие выгрузки. Повторите скачивание позже.');
    active.add(owner);
    return () => active.delete(owner);
  };
}
