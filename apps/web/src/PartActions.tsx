import { Menu } from '@mantine/core';
import { DoorClosed, DoorOpen, EyeOff, MessageSquare, Palette, Settings2, TriangleAlert } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import type { Motion, Part, Vec2 } from './types';

export function PartActions({ part, point, touch, compact, motion, warning, open, onHide, onToggle, onMaterial, onComment, onPlannerSettings }: {
  part: Part;
  point: Vec2;
  touch: boolean;
  compact: boolean;
  motion?: Motion;
  warning?: string;
  open: boolean;
  onHide: () => void;
  onToggle: () => void;
  onMaterial?: () => void;
  onComment?: () => void;
  onPlannerSettings?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = ref.current;
    const stage = menu?.parentElement;
    if (!menu || !stage) return;
    const toolbar = compact ? stage.querySelector<HTMLElement>('.viewport-toolbar') : null;
    const details = compact ? stage.querySelector<HTMLElement>('.selected-part') : null;
    function place() {
      if (!menu || !stage) return;
      const margin = 8;
      const stageTop = stage.getBoundingClientRect().top + stage.clientTop;
      const minY = toolbar ? toolbar.getBoundingClientRect().bottom - stageTop + margin : margin;
      const bottom = details ? details.getBoundingClientRect().top - stageTop : stage.clientHeight;
      menu.style.setProperty('--part-context-height', compact ? `${Math.max(0, bottom - minY - margin)}px` : 'none');
      const maxX = stage.clientWidth - menu.offsetWidth - margin;
      const maxY = bottom - menu.offsetHeight - margin;
      const left = point[0] > maxX ? point[0] - menu.offsetWidth - margin : point[0] + margin;
      const top = point[1] > maxY ? point[1] - menu.offsetHeight - margin : point[1] + margin;
      menu.style.setProperty('--part-context-x', `${Math.max(margin, Math.min(maxX, left))}px`);
      menu.style.setProperty('--part-context-y', `${Math.max(minY, Math.min(maxY, top))}px`);
    }
    place();
    if (!touch) menu.querySelector<HTMLButtonElement>('[data-menu-item]')?.focus({ preventScroll: true });
    const resize = new ResizeObserver(place);
    resize.observe(stage);
    resize.observe(menu);
    if (toolbar) resize.observe(toolbar);
    if (details) resize.observe(details);
    return () => resize.disconnect();
  }, [point, touch, compact]);

  return <Menu opened withinPortal={false} hideDetached={false} closeOnClickOutside={false} closeOnEscape={false}
    closeOnItemClick={false} returnFocus={false} trapFocus={!touch} withInitialFocusPlaceholder={false}
    position="bottom-start" offset={0} middlewares={{ flip: false, shift: false }}
    radius="md" shadow="sm" zIndex={5} transitionProps={{ duration: 0 }}>
    <Menu.Target><span className="part-context-anchor" aria-hidden="true" /></Menu.Target>
    <Menu.Dropdown ref={ref} className="part-context" aria-label={`Действия с деталью ${part.name}`}
      style={{ width: 'min(228px, calc(100% - 16px))', left: 'var(--part-context-x, 8px)', top: 'var(--part-context-y, 8px)',
        maxHeight: 'var(--part-context-height, none)' }}>
      <Menu.Label className="part-context-label" title={part.name}>
        {motion?.label.split(' · ').find(label => /ящик|фасад|двер/i.test(label) && label.length < 23) ?? part.name.split(' · ').at(-1)}
      </Menu.Label>
      {motion && <Menu.Item onClick={onToggle}
        leftSection={open ? <DoorClosed size={16} aria-hidden="true" /> : <DoorOpen size={16} aria-hidden="true" />}>
        {open ? 'Закрыть' : 'Открыть'}
      </Menu.Item>}
      {onPlannerSettings && <Menu.Item onClick={onPlannerSettings} leftSection={<Settings2 size={16} aria-hidden="true" />}>
        {part.role?.startsWith('room-') ? 'Параметры проёма…' :
          part.groupId?.startsWith('room-context/catalog/') ? 'Параметры модели…' : 'Параметры блока…'}
      </Menu.Item>}
      {onMaterial && <Menu.Item onClick={onMaterial} leftSection={<Palette size={16} aria-hidden="true" />}>Материал…</Menu.Item>}
      {onComment && <Menu.Item onClick={onComment} leftSection={<MessageSquare size={16} aria-hidden="true" />}>Комментировать…</Menu.Item>}
      <Menu.Item onClick={onHide} leftSection={<EyeOff size={16} aria-hidden="true" />}>Скрыть</Menu.Item>
      {warning && <><Menu.Divider /><div className="movement-warning"><TriangleAlert size={14} aria-hidden="true" /><span>{warning}</span></div></>}
    </Menu.Dropdown>
  </Menu>;
}
