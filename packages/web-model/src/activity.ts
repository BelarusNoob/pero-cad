/** Public, short-lived progress suitable for the project owner while a turn is running. */
export type WebStage =
  | 'queue'
  | 'context'
  | 'reference'
  | 'detail'
  | 'planning'
  | 'validation'
  | 'review'
  | 'compile'
  | 'export'
  | 'save';

export interface WebActivity {
  stage: WebStage;
  title: string;
  detail?: string;
  /** Replace this live line within the current turn instead of appending each fragment. */
  updateKey?: string;
}
export type ActivityReporter = (item: WebActivity) => void;

import type { ReferenceIntent } from './reference-intent.js';
import type { Scene } from './spec.js';

export function referenceObservation(brief: ReferenceIntent): string {
  const parts: string[] = [];
  if (brief.mounting === 'wall') parts.push('настенное крепление');
  if (brief.mounting === 'floor') parts.push('напольная конструкция');
  if (brief.drawers !== null && brief.drawers > 0)
    parts.push(
      'ящиков — ' +
        brief.drawers +
        (brief.drawerArrangement === 'side-by-side'
          ? ' в один ряд'
          : brief.drawerArrangement === 'stacked'
            ? ' друг над другом'
            : ''),
    );
  if (brief.doors !== null && brief.doors > 0) parts.push('дверок — ' + brief.doors);
  if (brief.frontMachining === 'profiled-frame')
    parts.push('рамочная фрезеровка' + (brief.ringsPerFront ? ' в ' + brief.ringsPerFront + ' пояса' : ''));
  if (brief.handles === 'bar') parts.push('ручки-скобы');
  if (brief.carcass === 'painted-mdf') parts.push('корпус из МДФ под эмаль');
  return parts.length ? parts.join(' · ') : 'Признаки изделия переданы конструктору.';
}
export function geometryObservation(scene: Scene): string {
  const cuts = scene.panels.reduce((sum, p) => sum + (p.milling?.length ?? 0), 0);
  return [
    'Панелей — ' + scene.panels.length,
    scene.solids?.length ? 'объёмных деталей — ' + scene.solids.length : undefined,
    cuts ? 'фрезерованных профилей — ' + cuts : undefined,
    scene.motions?.length ? 'механизмов — ' + scene.motions.length : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}
