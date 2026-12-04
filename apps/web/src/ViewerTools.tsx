import { Button, Checkbox, Loader, Slider, Stack, Text } from '@mantine/core';
import { Camera, RotateCcw, Scan } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { millimetres } from './format';
import type { AuthoredDimension, Motion } from './types';
import type { MotionTargets } from './viewer-motion';
import type { MotionGroup } from './viewer-tools';

export type ViewerToolsSection = 'ruler' | 'view' | 'motion';

export function ViewerTools({ explosion, onExplosion, canCapture, capture, motions, groups, targets, onMotion,
  rulerEnabled, rulerAvailable, rulerExplanation, onRuler, authored, authoredDimensions, onAuthored, onAr, section }: {
  explosion: number;
  onExplosion: (value: number) => void;
  canCapture: boolean;
  capture: (signal: AbortSignal) => Promise<Blob | undefined>;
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
}) {
  const id = useId();
  const [snapshot, setSnapshot] = useState<'idle' | 'capturing' | 'ready' | 'failed'>('idle');
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  async function saveSnapshot() {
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
      const link = document.createElement('a');
      link.href = address;
      link.download = 'PERO-CAD.png';
      try {
        document.body.append(link);
        link.click();
      } finally {
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(address), 1000);
      }
      setSnapshot('ready');
    } catch {
      if (!abort.signal.aborted) setSnapshot('failed');
    } finally {
      if (pending.current === abort) pending.current = null;
    }
  }

  const showRuler = !section || section === 'ruler';
  const showView = !section || section === 'view';
  const showMotion = !section || section === 'motion';
  const showAuthored = showView && (onAuthored !== undefined || authored && Boolean(authoredDimensions?.length));
  const openIds = new Set((showMotion ? motions : []).filter(motion => (targets.get(motion.id) ?? motion.base) === 1).map(motion => motion.id));
  return <Stack gap={12} className="viewer-tools-panel">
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
    {showMotion && <section aria-labelledby={id + '-explosion'}>
      <div className="viewer-tools-heading">
        <Text component="h4" size="sm" fw={650} id={id + '-explosion'}>Разнесение деталей</Text>
        <Text size="sm" className="muted">{explosion}%</Text>
      </div>
      <Slider className="viewer-explosion-slider" min={0} max={100} step={1} value={explosion} onChange={onExplosion} disabled={rulerEnabled}
        thumbLabel="Разнесение деталей" thumbValueText={value => `${value}%`} label={value => `${value}%`} />
      <Button type="button" size="compact-sm" variant="subtle" aria-disabled={rulerEnabled} onClick={() => { if (!rulerEnabled) onExplosion(0); }}
        leftSection={<RotateCcw size={14} aria-hidden="true" />}>Сбросить разнесение</Button>
    </section>}
    {showView && <section>
      <Button type="button" variant="default" aria-disabled={!canCapture || snapshot === 'capturing'}
        aria-busy={snapshot === 'capturing'}
        leftSection={snapshot === 'capturing' ? <Loader size="xs" aria-hidden="true" /> : <Camera size={16} aria-hidden="true" />}
        onClick={() => { void saveSnapshot(); }}>Сохранить снимок PNG</Button>
      {snapshot === 'capturing' && <Text size="sm" role="status">Готовим снимок PNG…</Text>}
      {snapshot === 'ready' && <Text size="sm" role="status">Снимок PNG готов.</Text>}
      {snapshot === 'failed' && <Text size="sm" role="alert" className="form-error">Не удалось сохранить снимок PNG.</Text>}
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
