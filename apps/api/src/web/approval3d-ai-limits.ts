import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import { WebError } from './types.js';

export const maxSpecBytes = 512 * 1024;

// Проверяем до хеширования HTTP-запроса, а также перед развёртыванием полученной от ИИ модели.
export function checkImportLimits(spec: unknown) {
  const invalid = () => new WebError(422, 'Проверьте структуру и текст полей spec.json.');
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw invalid();
  let encoded: string;
  try {
    encoded = JSON.stringify(spec);
  } catch {
    throw invalid();
  }
  if (Buffer.byteLength(encoded) > maxSpecBytes) throw new WebError(413, 'Размер spec.json не должен превышать 512 КиБ.');
  function check(value: unknown, depth: number) {
    if (depth > 24 || (typeof value === 'number' && (!Number.isFinite(value) || Math.abs(value) > 1_000_000))) throw invalid();
    if (typeof value === 'string' && (value.length > 4096 || /[\u0000\uD800-\uDFFF]/u.test(value))) throw invalid();
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (key.startsWith('_approval'))
          throw new WebError(422, 'Уберите служебные поля из модели или рецепта.');
        if (key.length > 160 || (key === 'id' && typeof child === 'string' && child.length > 160)) throw invalid();
        check(key, depth + 1);
        check(child, depth + 1);
      }
    }
  }
  check(spec, 0);
}

// Время проверки зависит от числа пар деталей и контуров на каждом шаге открывания.
export function checkSceneLimits(scene: ApprovalScene) {
  if (scene.parts.length > 512 || scene.motions.length > 32)
    throw new WebError(422, 'Для проверки модели допускается до 512 деталей и 32 движений.');
  if (scene.parts.reduce((n, part) => n + (part.outline?.length ?? 0), 0) > 2048)
    throw new WebError(422, 'Упростите контуры изделия до 2048 точек в сумме.');
  if (Buffer.byteLength(JSON.stringify(scene)) > 1024 * 1024)
    throw new WebError(422, 'Размер собранной сцены превышает 1 МиБ. Сократите названия и число деталей.');
}
