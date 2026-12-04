import { ScrollArea } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { createContext, useContext, useMemo, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import './model-workspace.css';

const ModelDisplayContext = createContext<{
  host: HTMLDivElement | null;
  attach: (host: HTMLDivElement | null) => void;
} | null>(null);

export function useModelDisplayHost() {
  return useContext(ModelDisplayContext)?.host;
}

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
  const [host, attach] = useState<HTMLDivElement | null>(null);
  const display = useMemo(() => ({ host, attach }), [host]);
  return <ModelDisplayContext.Provider value={display}>
    <section className={`workspace-panel cad-review-view model-workspace ${compact ? '' : 'model-workspace-desktop '}${className}`}
    aria-label={label} ref={ref}>
      <div className="model-workspace-scene">{children}</div>
      {toolsSurface}
    </section>
  </ModelDisplayContext.Provider>;
}

export function ModelToolsAside({ heading, children }: { heading?: ReactNode; children: ReactNode }) {
  const display = useContext(ModelDisplayContext);
  return <aside className="model-workspace-tools" aria-label="Инструменты модели">
    <ScrollArea type="auto" scrollbars="y" scrollbarSize={8} offsetScrollbars overscrollBehavior="contain" viewportProps={{ tabIndex: 0 }}>
      {heading && <div className="model-workspace-tools-heading">{heading}</div>}
      {display && <div ref={display.attach} className="model-workspace-display-controls" />}
      {children}
    </ScrollArea>
  </aside>;
}
