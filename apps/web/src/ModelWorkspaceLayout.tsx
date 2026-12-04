import { ScrollArea } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import type { ReactNode, Ref } from 'react';
import './model-workspace.css';

export function useCompactWorkspace() {
  const narrow = useMediaQuery('(max-width: 47.99375em)', undefined, { getInitialValueInEffect: false });
  const shortTouchLandscape = useMediaQuery('(pointer: coarse) and (orientation: landscape) and (max-height: 480px)',
    undefined, { getInitialValueInEffect: false });
  return narrow || shortTouchLandscape;
}

export function ModelWorkspaceLayout({ compact, className = '', label = 'Просмотр модели', children, toolsSurface, ref }: {
  compact: boolean;
  className?: string;
  label?: string;
  children: ReactNode;
  toolsSurface?: ReactNode;
  ref?: Ref<HTMLElement>;
}) {
  return <section className={`workspace-panel cad-review-view model-workspace ${compact ? '' : 'model-workspace-desktop '}${className}`}
    aria-label={label} ref={ref}>
    <div className="model-workspace-scene">{children}</div>
    {toolsSurface}
  </section>;
}

export function ModelToolsAside({ children }: { children: ReactNode }) {
  return <aside className="model-workspace-tools" aria-label="Инструменты модели">
    <ScrollArea type="auto" scrollbars="y" scrollbarSize={8} offsetScrollbars overscrollBehavior="contain" viewportProps={{ tabIndex: 0 }}>
      {children}
    </ScrollArea>
  </aside>;
}
