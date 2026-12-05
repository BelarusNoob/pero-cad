import { ScrollArea, Tabs } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { Box, ClipboardCheck, FilePenLine, FolderOpen, Play, Ruler } from 'lucide-react';
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import './model-workspace.css';

type ViewerSection = 'ruler' | 'view' | 'motion';
export type ModelToolSection = ViewerSection | 'drawings' | 'project' | 'analysis';
type SectionHosts = Record<ViewerSection, HTMLDivElement | null>;
type DesktopViewerTools = {
  hosts: SectionHosts;
  section: ModelToolSection;
  setSection: (section: ModelToolSection) => void;
  partsToolsHidden: boolean;
  setPartsToolsHidden: (hidden: boolean) => void;
};
type ModelTools = DesktopViewerTools & {
  attach: Record<ViewerSection, (host: HTMLDivElement | null) => void>;
};

const ModelToolsContext = createContext<ModelTools | null>(null);
const emptyHosts: SectionHosts = { ruler: null, view: null, motion: null };
const sectionLabels = [
  { id: 'ruler', label: 'Линейка', icon: Ruler },
  { id: 'view', label: 'Вид', icon: Box },
  { id: 'motion', label: 'Анимации', icon: Play },
  { id: 'drawings', label: 'Чертежи', icon: FilePenLine },
  { id: 'project', label: 'Проект', icon: FolderOpen },
  { id: 'analysis', label: 'Проверка модели', icon: ClipboardCheck },
] as const;

function isViewerSection(section: ModelToolSection): section is ViewerSection {
  return section === 'ruler' || section === 'view' || section === 'motion';
}

export function ModelToolTabs({ sections, value, onChange, viewTab, surface, children }: {
  sections: readonly ModelToolSection[];
  value: ModelToolSection;
  onChange?: (section: ModelToolSection) => void;
  viewTab?: Ref<HTMLButtonElement>;
  surface: 'aside' | 'drawer' | 'fullscreen';
  children: ReactNode;
}) {
  const aside = surface === 'aside';
  const layout = aside ? 'model-workspace-tabs' : surface === 'drawer' ? 'viewer-compact-tabs' : 'viewer-fullscreen-tabs';
  return <Tabs variant="pills" value={value} keepMounted={aside} keepMountedMode="display-none" className={`model-tool-tabs ${layout}`}
    onChange={value => {
      const section = sections.find(id => id === value);
      if (section) onChange?.(section);
    }}>
    <Tabs.List aria-label="Разделы инструментов 3D">
      {sectionLabels.filter(({ id }) => sections.includes(id)).map(({ id, label, icon: Icon }) =>
        <Tabs.Tab key={id} value={id} data-model-tool-section={aside ? id : undefined}
          ref={id === 'view' ? viewTab : undefined} leftSection={<Icon size={16} aria-hidden="true" />}>{label}</Tabs.Tab>)}
    </Tabs.List>
    {children}
  </Tabs>;
}

export function useDesktopViewerTools(): DesktopViewerTools | null {
  return useContext(ModelToolsContext);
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
  const [hosts, setHosts] = useState(emptyHosts);
  const [section, setSection] = useState<ModelToolSection>('view');
  const [partsToolsHidden, setPartsToolsHidden] = useState(false);
  const attach = useMemo(() => {
    const refFor = (id: ViewerSection) => (host: HTMLDivElement | null) =>
      setHosts(previous => previous[id] === host ? previous : { ...previous, [id]: host });
    return { ruler: refFor('ruler'), view: refFor('view'), motion: refFor('motion') };
  }, []);
  const tools = useMemo(() => ({ hosts, attach, section, setSection, partsToolsHidden, setPartsToolsHidden }),
    [hosts, attach, section, partsToolsHidden]);
  return <ModelToolsContext.Provider value={tools}>
    <section className={`workspace-panel cad-review-view model-workspace ${compact ? '' : 'model-workspace-desktop '}${className}`}
      aria-label={label} ref={ref}>
      <div className="model-workspace-scene">{children}</div>
      {toolsSurface}
    </section>
  </ModelToolsContext.Provider>;
}

export function ModelToolsAside({ heading, drawings, project, analysis, viewExtras }: {
  heading?: ReactNode;
  drawings?: ReactNode;
  project?: ReactNode;
  analysis?: ReactNode;
  viewExtras?: ReactNode;
}) {
  const tools = useContext(ModelToolsContext);
  const extra = { drawings, project, analysis };
  const sections = sectionLabels.map(({ id }) => id).filter(id => isViewerSection(id)
    ? id === 'view' || !tools?.partsToolsHidden
    : Boolean(extra[id]));
  const section = tools?.section ?? 'view';
  const active = sections.includes(section) ? section : 'view';
  const select = tools?.setSection;
  const viewTab = useRef<HTMLButtonElement>(null);
  const scrollViewport = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (active === section) return;
    select?.(active);
    if (document.activeElement === document.body) viewTab.current?.focus({ preventScroll: true });
  }, [active, section, select]);
  useLayoutEffect(() => {
    scrollViewport.current?.scrollTo({ top: 0 });
  }, [active]);

  return <aside className="model-workspace-tools" aria-label="Инструменты модели">
    {heading && <div className="model-workspace-tools-heading">{heading}</div>}
    <ModelToolTabs sections={sections} value={active} viewTab={viewTab} onChange={select} surface="aside">
      <ScrollArea type="auto" scrollbars="y" scrollbarSize={8} offsetScrollbars overscrollBehavior="contain"
        viewportRef={scrollViewport} viewportProps={{ tabIndex: 0 }}>
        {sections.map(id => <Tabs.Panel key={id} value={id} p="sm">
          {isViewerSection(id) ? <>
            <div ref={tools?.attach[id]} className="model-workspace-viewer-controls" />
            {id === 'view' && viewExtras}
          </> : extra[id]}
        </Tabs.Panel>)}
      </ScrollArea>
    </ModelToolTabs>
  </aside>;
}
