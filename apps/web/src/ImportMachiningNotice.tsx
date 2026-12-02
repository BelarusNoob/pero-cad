import { TriangleAlert } from 'lucide-react';
import { count } from './format';
import { sceneParts } from './geometry';
import type { Scene } from './types';

const title = 'Пропущенные обработки в 3D';

export function ImportMachiningNotice({ scene }: { scene: Scene }) {
  const skippedByPart = new Map<string, number>();
  for (const warning of scene.importWarnings ?? []) {
    if (warning.code !== 'UNSUPPORTED_B3D_MACHINING' || !Number.isSafeInteger(warning.count) || warning.count <= 0) continue;
    skippedByPart.set(warning.partId, (skippedByPart.get(warning.partId) ?? 0) + warning.count);
  }
  if (!skippedByPart.size) return null;
  const names = new Map(sceneParts(scene).map(part => [part.id, part.name]));

  return <aside className="cad-import-warning" aria-label={title}>
    <p className="cad-import-warning-title" role="status"><TriangleAlert size={15} aria-hidden="true" />{title}</p>
    <ul className="cad-import-warning-list scrollable">
      {[...skippedByPart].map(([partId, skipped]) => <li key={partId}>
        {names.get(partId) || partId} · {count(skipped, 'обработка', 'обработки', 'обработок')}
      </li>)}
    </ul>
  </aside>;
}
