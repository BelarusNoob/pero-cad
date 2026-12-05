import { Button } from '@mantine/core';
import { useRef } from 'react';
import type { ReactNode } from 'react';
import { plannerCatalogDragType } from './planner-placement-editor-types';

export function PlannerPlacementButton({ children, disabled, onArm, onCancel, primary = false }: {
  children: ReactNode;
  disabled?: boolean;
  onArm: (dragging: boolean) => string | undefined;
  onCancel: (id: string) => void;
  primary?: boolean;
}) {
  const source = useRef<string>(undefined);
  return <Button variant={primary ? 'filled' : 'default'} autoContrast={primary} type="button"
    classNames={{ label: 'planner-placement-label' }}
    draggable={!disabled} disabled={disabled} onClick={() => onArm(false)} onDragStart={event => {
      const id = onArm(true);
      if (!id) { event.preventDefault(); return; }
      source.current = id;
      event.dataTransfer.effectAllowed = 'copy';
      event.dataTransfer.setData(plannerCatalogDragType, id);
    }} onDragEnd={event => {
      const id = source.current;
      source.current = undefined;
      if (id && event.dataTransfer.dropEffect === 'none') onCancel(id);
    }}>{children}</Button>;
}
