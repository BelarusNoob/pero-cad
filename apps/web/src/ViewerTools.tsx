import { Button, Checkbox, Loader, Slider, Stack, Text } from '@mantine/core';
import { RotateCcw, Scan } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { millimetres } from './format';
import type { AuthoredDimension, Motion } from './types';
import type { MotionTargets } from './viewer-motion';
import type { MotionGroup } from './viewer-tools';

export type ViewerToolsSection = 'ruler' | 'view' | 'motion';
export type NativeSourceRead = {
  status: 'ready' | 'reading'; disabled: boolean; error?: string; read: (beforeNoop: () => void) => void;
} | { status: 'done' };

export function useViewerSnapshot(canCapture: boolean, capture: (signal: AbortSignal) => Promise<Blob | undefined>) {
  const [snapshot, setSnapshot] = useState<'idle' | 'capturing' | 'ready' | 'failed'>('idle');
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  async function saveSnapshot(source: HTMLButtonElement) {
    if (!canCapture || pending.current) return;
    const abort = new AbortController();
    pending.current = abort;
    setSnapshot('capturing');
    try {
      const blob = await capture(abort.signal);
      if (abort.signal.aborted) return;
      if (!blob?.size || blob.type !== 'image/png') {
        setSnapshot('failed');
        return;
      }
      const address = URL.createObjectURL(blob);
      const doc = source.ownerDocument;
      const link = doc.createElement('a');
      link.href = address;
      link.download = 'PERO-CAD.png';
      try {
        doc.body.append(link);
        link.click();
      } finally {
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(address), 1000);
      }
      const restoreFocus = () => {
        const dialog = source.closest('[role="dialog"][aria-modal="true"]');
        const atContainer = doc.activeElement === doc.body || (dialog !== null && doc.activeElement === dialog);
        if (atContainer && source.isConnected && !source.closest('[inert], [aria-hidden="true"]') && source.getClientRects().length) {
          source.focus({ preventScroll: true });
        }
      };
      restoreFocus();
      doc.defaultView?.requestAnimationFrame(restoreFocus);
      setSnapshot('ready');
    } catch {
      if (!abort.signal.aborted) setSnapshot('failed');
    } finally {
      if (pending.current === abort) pending.current = null;
    }
  }
  return { snapshot, saveSnapshot };
}

function NativeSourceAction({ action, label, result, focusTarget }: {
  action: NativeSourceRead; label: string; result: string; focusTarget: RefObject<HTMLElement | null>;
}) {
  if (action.status === 'done') return <Text size="sm" role="status">{result}</Text>;
  const reading = action.status === 'reading';
  return <Stack gap={6}>
    <Button type="button" variant="default" aria-disabled={reading || action.disabled}
      aria-busy={reading} leftSection={reading ? <Loader size="xs" aria-hidden="true" /> : undefined}
      onClick={event => {
        if (reading || action.disabled) return;
        const button = event.currentTarget;
        action.read(() => {
          if (button.ownerDocument.activeElement === button) focusTarget.current?.focus({ preventScroll: true });
        });
      }}>{label}</Button>
    {action.error && <Text size="sm" role="alert" className="form-error">{action.error}</Text>}
  </Stack>;
}

export function ViewerTools({ explosion, onExplosion, motions, groups, targets, onMotion,
  rulerEnabled, rulerAvailable, rulerExplanation, onRuler, authored, authoredDimensions, onAuthored, onAr, section, nativeMotionRead, nativeCameraRead }: {
  explosion: number;
  onExplosion: (value: number) => void;
  motions: readonly Motion[];
  groups: readonly MotionGroup[];
  targets: MotionTargets;
  onMotion: (ids: readonly string[], open: boolean) => void;
  rulerEnabled: boolean;
  rulerAvailable: boolean;
  rulerExplanation?: string;
  onRuler: () => void;
  authored: boolean;
  authoredDimensions?: readonly AuthoredDimension[];
  onAuthored?: (shown: boolean) => void;
  onAr?: () => void;
  section?: ViewerToolsSection;
  nativeMotionRead?: NativeSourceRead;
  nativeCameraRead?: NativeSourceRead;
}) {
  const id = useId();
  const motionPanel = useRef<HTMLElement>(null);
  const viewPanel = useRef<HTMLDivElement>(null);
  const showRuler = !section || section === 'ruler';
  const showView = !section || section === 'view';
  const showMotion = !section || section === 'motion';
  const showAuthored = showView && (onAuthored !== undefined || authored && Boolean(authoredDimensions?.length));
  const openIds = new Set((showMotion ? motions : []).filter(motion => (targets.get(motion.id) ?? motion.base) === 1).map(motion => motion.id));
  return <Stack ref={viewPanel} tabIndex={showView && nativeCameraRead ? -1 : undefined} gap={12} className="viewer-tools-panel">
    {(showRuler || showAuthored) && <div className="viewer-measurement-toggle">
      {showRuler && <Button type="button" variant="default" disabled={!rulerAvailable} aria-pressed={rulerEnabled}
        aria-describedby={rulerExplanation ? id + '-ruler-explanation' : undefined} onClick={onRuler}>Линейка</Button>}
      {showRuler && rulerExplanation && <Text id={id + '-ruler-explanation'} size="xs" className="muted">{rulerExplanation}</Text>}
      {showView && onAuthored && <Checkbox label="Авторские размеры" checked={authored} onChange={event => onAuthored(event.currentTarget.checked)} />}
      {showView && authored && !!authoredDimensions?.length && <ul className="viewer-authored-values scrollable" aria-label="Значения авторских размеров">
        {authoredDimensions.map(dimension => {
          const value = `${millimetres(dimension.valueMm)} мм`;
          const label = dimension.label?.trim();
          return <li key={dimension.id}><Text size="sm">{label && label !== value ? `${label} · ${value}` : value}</Text></li>;
        })}
      </ul>}
    </div>}
    {showView && nativeCameraRead && <NativeSourceAction action={nativeCameraRead} focusTarget={viewPanel}
      label="Восстановить ракурс БАЗИС" result="В исходном файле БАЗИС не найден сохранённый ракурс." />}
    {showMotion && nativeMotionRead && <NativeSourceAction action={nativeMotionRead} focusTarget={motionPanel}
      label="Добавить движения из БАЗИС" result="Движения из БАЗИС прочитаны." />}
    {showMotion && <section ref={motionPanel} tabIndex={nativeMotionRead ? -1 : undefined} aria-labelledby={id + '-explosion'}>
      <div className="viewer-tools-heading">
        <Text component="h4" size="sm" fw={650} id={id + '-explosion'}>Разнесение деталей</Text>
        <Text size="sm" className="muted">{explosion}%</Text>
      </div>
      <Slider className="viewer-explosion-slider" min={0} max={100} step={1} value={explosion} onChange={onExplosion} disabled={rulerEnabled}
        thumbLabel="Разнесение деталей" thumbValueText={value => `${value}%`} label={value => `${value}%`} />
      <Button type="button" size="compact-sm" variant="subtle" aria-disabled={rulerEnabled} onClick={() => { if (!rulerEnabled) onExplosion(0); }}
        leftSection={<RotateCcw size={14} aria-hidden="true" />}>Сбросить разнесение</Button>
    </section>}
    {showView && onAr && <Button type="button" variant="default" aria-haspopup="dialog" onClick={onAr}
      leftSection={<Scan size={16} aria-hidden="true" />}>Примерить в AR</Button>}
    {showMotion && motions.length > 0 && <section aria-labelledby={id + '-motions'}>
      <Text component="h4" size="sm" fw={650} id={id + '-motions'}>Движение блоков</Text>
      <ul className="viewer-motion-list">
        {groups.map(group => {
          const count = group.motionIds.filter(motionId => openIds.has(motionId)).length;
          const open = count === group.motionIds.length;
          return <li key={'group:' + group.id} className="viewer-motion-row">
            <div className="viewer-motion-name"><Text size="sm" fw={650}>{group.name}</Text>
              <Text size="xs" className="muted">Открыто {count} из {group.motionIds.length}</Text></div>
            <Button type="button" size="compact-sm" variant="default" aria-label={`${open ? 'Закрыть' : 'Открыть'} группу ${group.name}`}
              onClick={() => onMotion(group.motionIds, !open)}>{open ? 'Закрыть группу' : 'Открыть группу'}</Button>
          </li>;
        })}
        {motions.map(motion => {
          const open = openIds.has(motion.id);
          const action = open ? 'Закрыть' : 'Открыть';
          return <li key={'motion:' + motion.id} className="viewer-motion-row">
            <div className="viewer-motion-name"><Text size="sm">{motion.label}</Text>
              <Text size="xs" className="muted">{open ? 'Открыто' : 'Закрыто'}</Text></div>
            <Button type="button" size="compact-sm" variant="default" aria-label={`${action} ${motion.label}`}
              onClick={() => onMotion([motion.id], !open)}>{action}</Button>
          </li>;
        })}
      </ul>
    </section>}
  </Stack>;
}
