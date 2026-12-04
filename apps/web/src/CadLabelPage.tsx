import { Alert, Button, Card, Group, Loader, Stack, Text, Title } from '@mantine/core';
import { Box, Undo2 } from 'lucide-react';
import { useCallback, useEffect } from 'react';
import { parseCadLabelKey } from '../../../packages/web-model/src/cad-label-key';
import type { CadLabelLookup } from '../../../packages/web-model/src/cad-label-types';
import { readCadLabel } from './cad-label-api';
import { quantity, revisionNumber } from './format';
import type { CadLabelRead } from './offline-label';
import { useCadRead, type SessionExpired } from './use-cad-read';

const noPoll = () => false;
const grainText = { none: 'Направление текстуры не задано', x: 'Текстура вдоль ширины', y: 'Текстура вдоль высоты' };
const loadLiveLabel = async (key: string, signal: AbortSignal): Promise<CadLabelRead> =>
  ({ result: await readCadLabel(key, signal), fromCache: false });

export function CadLabelPage({ labelKey, onHome, onOpen, onExpired, loadLabel = loadLiveLabel, canShowCached }: {
  labelKey: string;
  onHome: () => void;
  onOpen: (result: CadLabelLookup) => void;
  onExpired: SessionExpired;
  loadLabel?: (key: string, signal: AbortSignal) => Promise<CadLabelRead>;
  canShowCached?: (result: CadLabelLookup) => boolean;
}) {
  const valid = Boolean(parseCadLabelKey(labelKey));
  const read = useCallback((signal: AbortSignal) => loadLabel(labelKey, signal), [labelKey, loadLabel]);
  const { data, error, refresh } = useCadRead<CadLabelRead | null>(read, noPoll, onExpired, valid);
  const recheckOnConnection = canShowCached !== undefined;
  useEffect(() => {
    if (!valid || !recheckOnConnection) return;
    const recheck = () => refresh(null);
    window.addEventListener('focus', recheck);
    window.addEventListener('online', recheck);
    return () => {
      window.removeEventListener('focus', recheck);
      window.removeEventListener('online', recheck);
    };
  }, [valid, recheckOnConnection, refresh]);
  const cacheUnavailable = data?.fromCache && !canShowCached?.(data.result);
  const result = error || cacheUnavailable ? undefined : data?.result;
  const label = result?.label;
  const size = label?.sizeMm?.map(value => quantity(value)).join(' × ');

  return <main className="pero-access-layout">
    <Card component="section" withBorder className="pero-access-card" aria-label="Бирка PERO CAD">
      <Title order={1}>{label?.kind === 'part' ? `Деталь № ${label.number}` : label ? `Остаток № ${label.number}` : 'Бирка PERO CAD'}</Title>
      {!valid ? <Alert color="yellow" role="alert">Адрес бирки не распознан.</Alert>
        : error || cacheUnavailable ? <Alert color="red" role="alert">{error || 'Редакция больше недоступна на устройстве.'}</Alert>
          : !result || !label ? <Group role="status" gap="xs"><Loader size="sm" /><Text size="sm">Открываем бирку…</Text></Group>
            : <Stack gap="xs">
              <Text fw={650}>{label.kind === 'part' ? label.name : label.materialName}</Text>
              <Text size="sm">Редакция {revisionNumber(result.revisionNumber)}</Text>
              {size && <Text size="sm">Размер {size} мм</Text>}
              {label.kind === 'part' ? label.groupName && <Text size="sm">Блок · {label.groupName}</Text> : <>
                <Text size="sm">{label.stockLabel} · карта {label.cuttingVersion}</Text>
                <Text size="sm">{grainText[label.grain]}</Text>
              </>}
              <Button type="button" leftSection={<Box size={16} aria-hidden="true" />} onClick={() => onOpen(result)}>
                {label.kind === 'part' ? 'Открыть деталь в 3D' : 'Открыть модель'}
              </Button>
            </Stack>}
      <Button type="button" variant="default" leftSection={<Undo2 size={16} aria-hidden="true" />} onClick={onHome}>На главную</Button>
    </Card>
  </main>;
}
