import { ActionIcon, Button, Drawer } from '@mantine/core';
import { useDisclosure, useMediaQuery } from '@mantine/hooks';
import { TriangleAlert } from 'lucide-react';
import { count } from './format';
import { sceneParts } from './geometry';
import type { Scene } from './types';

const title = 'Пропущенные обработки в 3D';
const fastenerTitle = 'Крепёж пропущен в 3D';
const bendTitle = 'Изгиб показан по траектории';
const sweepTitle = 'Тела по дуге требуют сверки';
const sectionsTitle = 'Сечения тел показаны контурами';
const doorTitle = 'Открывание дверей показано приблизительно';
const warningsTitle = 'Предупреждения модели';
const materialNotice = 'Материалы без исходных данных о цвете или текстуре показаны в приблизительных цветах.';

export function ImportMachiningNotice({ scene, iconOnly = false }: { scene: Scene; iconOnly?: boolean }) {
  const compact = useMediaQuery('(max-width: 47.99375em)', undefined, { getInitialValueInEffect: false });
  const [opened, { open, close }] = useDisclosure(false);
  const skippedByPart = new Map<string, { machining: number; edges: number }>();
  for (const warning of scene.importWarnings ?? []) {
    if (!Number.isSafeInteger(warning.count) || warning.count <= 0) continue;
    const skipped = skippedByPart.get(warning.partId) ?? { machining: 0, edges: 0 };
    if (warning.code === 'UNSUPPORTED_B3D_MACHINING') skipped.machining += warning.count;
    else if (warning.code === 'UNSUPPORTED_B3D_EDGE_TREATMENTS') skipped.edges += warning.count;
    else continue;
    skippedByPart.set(warning.partId, skipped);
  }
  const estimatedMaterials = scene.materials.some(material => material.appearanceEstimate);
  const unresolvedFasteners = scene.unresolvedB3dFasteners ?? 0;
  const fastenersMissing = Number.isSafeInteger(unresolvedFasteners) && unresolvedFasteners > 0;
  const unresolvedBends = scene.unresolvedB3dBendThickness ?? 0;
  const bendsPartial = Number.isSafeInteger(unresolvedBends) && unresolvedBends > 0;
  const unresolvedSweeps = scene.unresolvedB3dSweepBodies ?? 0;
  const sweepsMissing = Number.isSafeInteger(unresolvedSweeps) && unresolvedSweeps > 0;
  const unresolvedSections = scene.unresolvedB3dSectionFill ?? 0;
  const sectionsPartial = Number.isSafeInteger(unresolvedSections) && unresolvedSections > 0;
  const estimatedDoor = scene.motions?.some(motion => motion.kind === 'door' &&
    scene.estimatedMotionIds?.includes(motion.id) && motion.tracks.some(track => track.type === 'hinge'));
  if (!skippedByPart.size && !estimatedMaterials && !fastenersMissing && !bendsPartial &&
      !sweepsMissing && !sectionsPartial && !estimatedDoor) return null;
  const names = new Map(sceneParts(scene).map(part => [part.id, part.name]));

  const notices = <>
    {skippedByPart.size > 0 && <aside className="cad-import-warning" aria-label={title}>
      <p className="cad-import-warning-title" role="status"><TriangleAlert size={15} aria-hidden="true" />{title}</p>
      <ul className="cad-import-warning-list scrollable">
        {[...skippedByPart].map(([partId, skipped]) => <li key={partId}>
          {names.get(partId) || partId}
          {skipped.machining > 0 && ` · ${count(skipped.machining, 'обработка', 'обработки', 'обработок')}`}
          {skipped.edges > 0 && ` · ${count(skipped.edges, 'запись кромки', 'записи кромки', 'записей кромки')}`}
        </li>)}
      </ul>
    </aside>}
    {fastenersMissing && <aside className="cad-import-warning" aria-label={fastenerTitle}>
      <p className="cad-import-warning-title" role="status"><TriangleAlert size={15} aria-hidden="true" />{fastenerTitle}</p>
      <p>{count(unresolvedFasteners, 'позиция', 'позиции', 'позиций')} без подтверждённой геометрии.</p>
    </aside>}
    {bendsPartial && <aside className="cad-import-warning" aria-label={bendTitle}>
      <p className="cad-import-warning-title" role="status"><TriangleAlert size={15} aria-hidden="true" />{bendTitle}</p>
      <p>Сторону толщины нужно сверить с исходной моделью для {count(unresolvedBends, 'гнутой детали', 'гнутых деталей', 'гнутых деталей')}.</p>
    </aside>}
    {sweepsMissing && <aside className="cad-import-warning" aria-label={sweepTitle}>
      <p className="cad-import-warning-title" role="status"><TriangleAlert size={15} aria-hidden="true" />{sweepTitle}</p>
      <p>{count(unresolvedSweeps, 'тело', 'тела', 'тел')} с неподтверждённым положением сечения.</p>
    </aside>}
    {sectionsPartial && <aside className="cad-import-warning" aria-label={sectionsTitle}>
      <p className="cad-import-warning-title" role="status"><TriangleAlert size={15} aria-hidden="true" />{sectionsTitle}</p>
      <p>{count(unresolvedSections, 'тело', 'тела', 'тел')} с неподтверждённой заливкой.</p>
    </aside>}
    {estimatedDoor && <aside className="cad-import-warning" aria-label={doorTitle}>
      <p className="cad-import-warning-title" role="status"><TriangleAlert size={15} aria-hidden="true" />{doorTitle}</p>
      <p>Проверьте ход в БАЗИСе. Для прежнего эскиза или проверочной сборки повторите выгрузку из исходной редакции.</p>
    </aside>}
    {estimatedMaterials && <p className="cad-status" role="status">{materialNotice}</p>}
  </>;

  if (!compact && !iconOnly) return notices;

  return <>
    {iconOnly ? <ActionIcon type="button" size={44} variant="default" className="cad-viewport-warning"
      title={warningsTitle} aria-label={warningsTitle} aria-haspopup="dialog" aria-expanded={opened} onClick={open}>
      <TriangleAlert size={18} aria-hidden="true" />
    </ActionIcon> : <div className="cad-import-warning-trigger">
      <Button variant="default" size="compact-sm" leftSection={<TriangleAlert size={15} aria-hidden="true" />}
        aria-haspopup="dialog" aria-expanded={opened} onClick={open}>{warningsTitle}</Button>
    </div>}
    <Drawer opened={opened} onClose={close} title={warningsTitle} position="bottom" size="auto"
      classNames={{ content: 'cad-import-tools' }} closeButtonProps={{ 'aria-label': 'Закрыть' }}>
      {notices}
    </Drawer>
  </>;
}
