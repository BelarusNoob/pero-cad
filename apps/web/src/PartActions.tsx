import { DoorClosed, DoorOpen, EyeOff, MessageSquare, Palette, Settings2, TriangleAlert } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import type { Motion, Part, Vec2 } from './types';

export function PartActions({ part, point, touch, compact, motion, warning, open, onHide, onToggle, onMaterial, onComment, onMotionSettings, onPlannerSettings }: {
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
  onMotionSettings?: () => void;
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
      const minY = toolbar ? toolbar.offsetTop + toolbar.offsetHeight + margin : margin;
      const bottom = details?.offsetTop ?? stage.clientHeight;
      menu.style.maxHeight = compact ? `${Math.max(0, bottom - minY - margin)}px` : '';
      const maxX = stage.clientWidth - menu.offsetWidth - margin;
      const maxY = bottom - menu.offsetHeight - margin;
      const left = point[0] > maxX ? point[0] - menu.offsetWidth - margin : point[0] + margin;
      const top = point[1] > maxY ? point[1] - menu.offsetHeight - margin : point[1] + margin;
      menu.style.left = `${Math.max(margin, Math.min(maxX, left))}px`;
      menu.style.top = `${Math.max(minY, Math.min(maxY, top))}px`;
    }
    place();
    if (!touch) menu.querySelector('button')?.focus({ preventScroll: true });
    const resize = new ResizeObserver(place);
    resize.observe(stage);
    resize.observe(menu);
    if (toolbar) resize.observe(toolbar);
    if (details) resize.observe(details);
    return () => resize.disconnect();
  }, [point, touch, compact]);

  return <div ref={ref} className="viewer-popover part-context" role="menu" aria-label={`Действия с деталью ${part.name}`} onKeyDown={event => {
    const items = Array.from(event.currentTarget.querySelectorAll('button'));
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
      event.key === 'ArrowUp' ? (current + items.length - 1) % items.length : event.key === 'ArrowDown' ? (current + 1) % items.length : undefined;
    if (next !== undefined) { event.preventDefault(); items[next]?.focus(); }
  }}>
    <h3 title={part.name}>{motion?.label.split(' · ').find(label => /ящик|фасад|двер/i.test(label) && label.length < 23) ?? part.name.split(' · ').at(-1)}</h3>
    {motion && <button type="button" role="menuitem" onClick={onToggle}>{open ? <DoorClosed size={16} /> : <DoorOpen size={16} />}{open ? 'Закрыть' : 'Открыть'}</button>}
    {onMotionSettings && <button type="button" role="menuitem" onClick={onMotionSettings}><Settings2 size={16} />Настроить движение…</button>}
    {onPlannerSettings && <button type="button" role="menuitem" onClick={onPlannerSettings}><Settings2 size={16} />
      {part.role?.startsWith('room-') ? 'Параметры проёма…' :
        part.groupId?.startsWith('room-context/catalog/') ? 'Параметры модели…' : 'Параметры блока…'}
    </button>}
    {onMaterial && <button type="button" role="menuitem" onClick={onMaterial}><Palette size={16} />Материал…</button>}
    {onComment && <button type="button" role="menuitem" onClick={onComment}><MessageSquare size={16} />Комментировать…</button>}
    <button type="button" role="menuitem" onClick={onHide}><EyeOff size={16} />Скрыть</button>
    {warning && <div className="movement-warning"><TriangleAlert size={14} /><span>{warning}</span></div>}
  </div>;
}
