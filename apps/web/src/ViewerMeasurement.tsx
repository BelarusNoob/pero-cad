import { Button, Text } from '@mantine/core';
import type { Ref } from 'react';
import { millimetres } from './format';
import { measurementDistance, type ViewerMeasurementPoint } from './viewer-measurements';
import './viewer-measurement.css';

const snapName = { vertex: 'Вершина', edge: 'Ребро', surface: 'Поверхность' } as const;

export function ViewerMeasurement({ points, focusRef, onClear, onClose }: {
  points: readonly ViewerMeasurementPoint[];
  focusRef: Ref<HTMLElement>;
  onClear: () => void;
  onClose: () => void;
}) {
  const [first, second] = points;
  const distance = first && second ? measurementDistance(first, second) : undefined;
  return <section className="viewer-measurement" ref={focusRef} tabIndex={-1} aria-label="Линейка" data-viewport-obstacle
    data-measurement-count={points.length} data-measurement-mm={distance} data-snap-first={first?.snap} data-snap-second={second?.snap}>
    <div role="status" className="viewer-measurement-result">
      <Text size="sm" className="viewer-measurement-line" fw={distance === undefined ? undefined : 650}>
        {distance === undefined ? first ? 'Выберите вторую точку' : 'Выберите первую точку' : `${millimetres(distance)} мм`}
      </Text>
      <Text size="xs" className="viewer-measurement-line muted" aria-hidden={!first}>
        {first && <>Точка 1 · {snapName[first.snap]}{second && <> · Точка 2 · {snapName[second.snap]}</>}</>}
      </Text>
    </div>
    <div className="viewer-measurement-actions">
      <Button type="button" size="compact-sm" variant="default" aria-label="Очистить измерение" onClick={onClear}>Очистить</Button>
      <Button type="button" size="compact-sm" variant="default" aria-label="Закрыть линейку" onClick={onClose}>Закрыть</Button>
    </div>
  </section>;
}
