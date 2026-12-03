import { Alert, Button, FileInput, Group, Radio, Stack, Tabs, Text, TextInput } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { Box, Camera, Image, Keyboard, Search } from 'lucide-react';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { DrawingDialog, DrawingLoading } from './DrawingDialog';
import { quantity } from './format';
import type { PartLabelCandidate, PartLabelSearchResult } from './label-scan-types';
import { createPartLabelSearch } from './label-search';
import type { Scene } from './types';
import { useLabelReader } from './use-label-reader';
import './label-scan.css';

type ScanMode = 'camera' | 'photo' | 'manual';
type ScanState = PartLabelSearchResult | { status: 'searching' | 'lookup-error' };

type LabelScanDialogProps = {
  scene: Scene;
  projectId: string;
  revisionId: string;
  number: number;
  onPick: (candidate: PartLabelCandidate) => void;
  onClose: () => void;
  focusAfterClose: () => HTMLButtonElement | null;
};

const scanMessages = {
  'no-match': 'В этой редакции совпадений нет.',
  'different-revision': 'Бирка относится к другому проекту или редакции.',
  offcut: 'Это бирка остатка. Считайте бирку детали.',
  'unsupported-code': 'Этот формат бирки не распознан.',
  'lookup-error': 'Не удалось найти деталь. Повторите поиск.',
};

export function LabelScanResults({ state, selected, onSelect, onOpen }: {
  state?: ScanState;
  selected?: string;
  onSelect: (id: string) => void;
  onOpen: (candidate: PartLabelCandidate) => void;
}) {
  if (!state) return null;
  if (state.status === 'searching') return <DrawingLoading>Ищем деталь…</DrawingLoading>;
  if (state.status !== 'found') return <Alert color="yellow" role="status">{scanMessages[state.status]}</Alert>;

  const active = state.candidates.find(candidate => candidate.partId === selected);
  return <Stack gap="sm">
    <Radio.Group label="Найденные детали" value={selected ?? ''} onChange={onSelect}>
      <Stack gap="xs" mt="xs">
        {state.candidates.map(candidate => {
          const number = candidate.number ?? candidate.modelIndex;
          return <Radio key={candidate.partId} value={candidate.partId} className="label-scan-candidate" label={<>
            <strong>{number ? `№ ${number} · ` : ''}{candidate.name}</strong>
            {candidate.number && candidate.modelIndex !== undefined && state.candidates.length > 1 &&
              <span>Порядок в дереве · {candidate.modelIndex}</span>}
            {candidate.groupName && <span>{candidate.groupName}</span>}
            {candidate.sizeMm && <span>{candidate.sizeMm.map(quantity).join(' × ')} мм</span>}
            {!candidate.drawingAvailable && <span>Чертёж недоступен</span>}
          </>} />;
        })}
      </Stack>
    </Radio.Group>
    <Group>
      <Button type="button" disabled={!active} leftSection={<Box size={16} aria-hidden="true" />}
        onClick={() => { if (active) onOpen(active); }}>Открыть деталь</Button>
    </Group>
  </Stack>;
}

function LabelScanSession({ scene, projectId, revisionId, number, onPick, onClose, focusAfterClose }: LabelScanDialogProps) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const compact = useMediaQuery('(max-width: 47.99375em)', undefined, { getInitialValueInEffect: false });
  const previousCompact = useRef(compact);
  const [mode, setMode] = useState<ScanMode>('manual');
  const currentMode = useRef<ScanMode>('manual');
  const [input, setInput] = useState('');
  const [photo, setPhoto] = useState<File | null>(null);
  const [result, setResult] = useState<ScanState>();
  const [selected, setSelected] = useState<string>();
  const generation = useRef(0);
  const search = useMemo(() => createPartLabelSearch(scene, { projectId, revisionId,
    origin: typeof window === 'undefined' ? '' : window.location.origin,
  }), [scene, projectId, revisionId]);

  useLayoutEffect(() => () => { generation.current++; }, [search]);

  function resetResult() {
    generation.current++;
    setResult(undefined);
    setSelected(undefined);
  }

  const find = useCallback(async (value: string) => {
    const attempt = ++generation.current;
    setSelected(undefined);
    setResult({ status: 'searching' });
    try {
      const match = await search(value);
      if (attempt !== generation.current) return;
      setResult(match);
      if (match.status === 'found' && match.candidates.length === 1) setSelected(match.candidates[0].partId);
    } catch {
      if (attempt === generation.current) setResult({ status: 'lookup-error' });
    }
  }, [search]);

  const decoded = useCallback((value: string) => {
    if (currentMode.current !== 'manual') void find(value);
  }, [find]);
  const { videoRef, camera, busy, error, startCamera, stopCamera, readPhoto, clearError } = useLabelReader({ onDecoded: decoded });

  useLayoutEffect(() => {
    if (previousCompact.current === compact) return;
    previousCompact.current = compact;
    // При смене Drawer и Modal прежний элемент видео размонтируется.
    if (camera !== 'idle') stopCamera();
  }, [compact, camera, stopCamera]);

  function switchMode(next: string | null) {
    if ((next !== 'camera' && next !== 'photo' && next !== 'manual') || next === currentMode.current) return;
    currentMode.current = next;
    stopCamera();
    clearError();
    resetResult();
    setPhoto(null);
    setMode(next);
  }

  function selectPhoto(next: File | null) {
    stopCamera();
    clearError();
    resetResult();
    setPhoto(next);
    if (next) void readPhoto(next);
  }

  function submitInput(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (input.trim()) void find(input);
  }

  function close() {
    generation.current++;
    stopCamera();
    onClose();
  }

  function pick(candidate: PartLabelCandidate) {
    generation.current++;
    stopCamera();
    onPick(candidate);
  }

  return <DrawingDialog title="Считать бирку" closeLabel="Закрыть считывание" number={number} onClose={close}
    focusAfterClose={focusAfterClose} closeButton={closeButton}>
    <Stack gap="sm" className="label-scan">
      <Tabs value={mode} onChange={switchMode}>
        <Tabs.List className="label-scan-tabs">
          <Tabs.Tab value="camera" leftSection={<Camera size={16} aria-hidden="true" />}>Камера</Tabs.Tab>
          <Tabs.Tab value="photo" leftSection={<Image size={16} aria-hidden="true" />}>Фото</Tabs.Tab>
          <Tabs.Tab value="manual" leftSection={<Keyboard size={16} aria-hidden="true" />}>Ввод</Tabs.Tab>
        </Tabs.List>
        {mode === 'camera' && <Tabs.Panel value="camera" pt="sm">
          <Stack gap="xs">
            {camera === 'idle' ? <Group>
              <Button type="button" variant="default" leftSection={<Camera size={16} aria-hidden="true" />} onClick={() => {
                clearError();
                resetResult();
                void startCamera();
              }}>Включить камеру</Button>
            </Group> : <>
              <video ref={videoRef} className="label-scan-preview" aria-label="Предпросмотр с камеры" autoPlay playsInline muted />
              {camera === 'opening' ? <DrawingLoading>Запускаем камеру…</DrawingLoading>
                : <Text size="sm">Покажите камере QR-код или штрихкод Code 128.</Text>}
              <Group><Button type="button" variant="default" onClick={stopCamera}>Остановить камеру</Button></Group>
            </>}
          </Stack>
        </Tabs.Panel>}
        {mode === 'photo' && <Tabs.Panel value="photo" pt="sm">
          <Stack gap="xs">
            <FileInput label="Фото бирки" placeholder="Выберите фото" description="JPEG, PNG или WebP до 16 МиБ и 32 Мп"
              accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp" leftSection={<Image size={16} aria-hidden="true" />}
              value={photo} onChange={selectPhoto} clearable clearButtonProps={{ 'aria-label': 'Убрать фото' }} disabled={busy} />
            {busy && <DrawingLoading>Считываем бирку с фото…</DrawingLoading>}
          </Stack>
        </Tabs.Panel>}
        {mode === 'manual' && <Tabs.Panel value="manual" pt="sm">
          <form onSubmit={submitInput} className="label-scan-form">
            <TextInput label="Позиция или название" placeholder="01.02" autoComplete="off" spellCheck={false} value={input}
              onChange={event => { setInput(event.currentTarget.value); resetResult(); }} />
            <Button type="submit" disabled={!input.trim() || result?.status === 'searching'}
              leftSection={<Search size={16} aria-hidden="true" />}>Найти</Button>
          </form>
        </Tabs.Panel>}
      </Tabs>
      {mode !== 'manual' && error && <Alert color="red" role="alert">{error}</Alert>}
      <LabelScanResults state={result} selected={selected} onSelect={setSelected} onOpen={pick} />
    </Stack>
  </DrawingDialog>;
}

export function LabelScanDialog(props: LabelScanDialogProps) {
  return <LabelScanSession key={JSON.stringify([props.projectId, props.revisionId])} {...props} />;
}
