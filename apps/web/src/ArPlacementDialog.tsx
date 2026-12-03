import { Alert, Button, Group, NativeSelect, Stack, Text } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { Box, ScanLine } from 'lucide-react';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createArScopes, prepareArModel } from './ar-model';
import { renderArUsdZ, startArPlacement, supportsQuickLook, supportsWebXr } from './ar-platform';
import type { ArContext, ArModel, ArPlacementStatus, ArScope } from './ar-types';
import { DrawingDialog, DrawingLoading } from './DrawingDialog';
import { quantity } from './format';
import type { Vec3 } from './types';
import './ar-placement.css';

type Platform = 'checking' | 'quick-look' | 'webxr' | 'unavailable';
type PlacementState = Exclude<ArPlacementStatus, 'ended'> | 'starting';
type NativeAsset = { url: string; openedAt?: number };
type Prepared = { context: ArContext; scope: ArScope; platform: Platform } & (
  { phase: 'preparing' } | { phase: 'failed'; message: string } |
  { phase: 'ready'; model: ArModel; sizeMm: Vec3; native?: NativeAsset }
);
type PlacementRun = { controller: AbortController; stop?: () => void; ended?: boolean };

const quickLookLabel = 'Открыть AR на iPhone или iPad';
const quickLookIcon = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2"><path d="M12 2 3 7l9 5 9-5-9-5ZM3 7v10l9 5 9-5V7M12 12v10"/></svg>',
);
const placementMessages: Record<PlacementState, string> = {
  starting: 'Запускаем AR…',
  searching: 'Наведите камеру на пол.',
  'surface-ready': 'Поверхность найдена. Коснитесь экрана, чтобы разместить модель.',
  placed: 'Модель размещена в масштабе 1:1.',
};

export function arSizeMillimetres(sizeM: Vec3): Vec3 | undefined {
  if (!sizeM.every(value => Number.isFinite(value) && value >= 0)) return undefined;
  const toMm = (value: number) => Math.round(value * 1_000_000) / 1000;
  const size: Vec3 = [toMm(sizeM[0]), toMm(sizeM[1]), toMm(sizeM[2])];
  return size.every(Number.isFinite) && size.some(value => value > 0) ? size : undefined;
}

export function ArDimensions({ sizeMm }: { sizeMm: Vec3 }) {
  return <dl className="production-sheet-metrics" aria-label="Габариты для AR" data-ar-size-mm={JSON.stringify(sizeMm)}>
    {['Ширина', 'Высота', 'Глубина'].map((name, axis) =>
      <div key={name}><dt>{name}</dt><dd>{quantity(sizeMm[axis])} мм</dd></div>)}
  </dl>;
}

export function ArQuickLookLink({ url, opened }: { url: string; opened: () => void }) {
  return <a className="ar-quick-look-link" href={`${url}#allowsContentScaling=0`} rel="ar" aria-label={quickLookLabel}
    onClick={opened}><img src={quickLookIcon} alt="" width={16} height={16} /></a>;
}

function releaseNative(asset: NativeAsset) {
  const remaining = asset.openedAt === undefined ? 0 : asset.openedAt + 60_000 - Date.now();
  if (remaining > 0) {
    // Quick Look забирает USDZ после перехода в нативный экран.
    window.setTimeout(() => URL.revokeObjectURL(asset.url), remaining);
  } else {
    URL.revokeObjectURL(asset.url);
  }
}

function arError(failure: unknown, fallback: string) {
  if (failure instanceof DOMException && (failure.name === 'NotAllowedError' || failure.name === 'SecurityError')) {
    return 'Не удалось получить доступ к камере для AR.';
  }
  if (failure instanceof Error && /[А-Яа-яЁё]/u.test(failure.message)) return failure.message;
  return fallback;
}

export function ArPlacementDialog({ context, number, onClose, focusAfterClose }: {
  context: ArContext;
  number: number;
  onClose: () => void;
  focusAfterClose: () => HTMLButtonElement | null;
}) {
  const { scene, glbUrl, preloadedGlb, appearance } = context;
  const modelContext = useMemo(() => ({ scene, glbUrl, preloadedGlb, appearance }), [scene, glbUrl, preloadedGlb, appearance]);
  const scopes = useMemo(() => createArScopes(scene), [scene]);
  const [picked, setPicked] = useState(scopes[0]?.id);
  const scope = scopes.find(item => item.id === picked) ?? scopes[0];
  const [platform, setPlatform] = useState<Platform>('checking');
  const [prepared, setPrepared] = useState<Prepared>();
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<PlacementState>();
  const [launchError, setLaunchError] = useState('');
  const session = useRef<PlacementRun | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const startButton = useRef<HTMLButtonElement>(null);
  const compact = useMediaQuery('(max-width: 47.99375em)', undefined, { getInitialValueInEffect: false });
  const previousCompact = useRef(compact);
  const current = prepared?.context === modelContext && prepared.scope === scope && prepared.platform === platform ? prepared : undefined;
  const ready = current?.phase === 'ready' ? current : undefined;

  const releasePlacement = useCallback(() => {
    const active = session.current;
    session.current = null;
    if (!active) return false;
    active.stop?.();
    active.controller.abort();
    return true;
  }, []);

  useLayoutEffect(() => {
    let active = true;
    async function check() {
      try {
        const supported = supportsQuickLook() ? 'quick-look' : await supportsWebXr() ? 'webxr' : 'unavailable';
        if (active) setPlatform(supported);
      } catch {
        if (active) setPlatform('unavailable');
      }
    }
    void check();
    return () => { active = false; };
  }, []);

  useLayoutEffect(() => {
    const controller = new AbortController();
    let model: ArModel | undefined;
    let native: NativeAsset | undefined;
    setStatus(undefined);
    setLaunchError('');
    if (!scope || platform === 'checking' || platform === 'unavailable') return;
    const tag = { context: modelContext, scope, platform };
    setPrepared({ ...tag, phase: 'preparing' });

    function disposeModel() {
      model?.dispose();
      model = undefined;
    }

    async function prepare() {
      try {
        const result = await prepareArModel(modelContext, tag.scope, controller.signal);
        model = result;
        if (controller.signal.aborted) { disposeModel(); return; }
        const sizeMm = arSizeMillimetres(result.sizeM);
        if (!sizeMm) throw new Error('Не удалось подтвердить габариты для AR.');
        if (platform === 'quick-look') {
          const blob = await renderArUsdZ(result, controller.signal);
          if (controller.signal.aborted) return;
          if (!blob.size || blob.type !== 'model/vnd.usdz+zip') throw new Error('Не удалось подготовить файл для Quick Look.');
          native = { url: URL.createObjectURL(blob) };
        }
        setPrepared({ ...tag, phase: 'ready', model: result, sizeMm, native });
      } catch (failure) {
        disposeModel();
        if (!controller.signal.aborted) setPrepared({ ...tag, phase: 'failed', message: arError(failure, 'Не удалось подготовить модель для AR.') });
      }
    }
    void prepare();

    return () => {
      releasePlacement();
      controller.abort();
      disposeModel();
      if (native) releaseNative(native);
    };
  }, [scope, platform, modelContext, attempt, releasePlacement]);

  useLayoutEffect(() => {
    if (previousCompact.current === compact) return;
    previousCompact.current = compact;
    // Canvas и DOM-overlay прежней оболочки удаляются при переходе Drawer ↔ Modal.
    if (releasePlacement()) setStatus(undefined);
  }, [compact, releasePlacement]);

  function finish() {
    if (!releasePlacement()) return;
    setStatus(undefined);
    window.requestAnimationFrame(() => startButton.current?.focus({ preventScroll: true }));
  }

  function close() {
    releasePlacement();
    onClose();
  }

  function launch() {
    const target = host.current;
    if (!ready || platform !== 'webxr' || session.current || !target) return;
    const model = ready.model;
    const run: PlacementRun = { controller: new AbortController() };
    session.current = run;
    setStatus('starting');
    setLaunchError('');
    const onStatus = (next: ArPlacementStatus) => {
      if (session.current !== run) return;
      if (next !== 'ended') setStatus(next);
      else if (run.stop) finish();
      else run.ended = true;
    };
    async function start(node: HTMLElement) {
      try {
        // Запрос WebXR начинается в обработчике клика, пока разрешено пользовательское действие.
        const result = await startArPlacement(model, node, {
          signal: run.controller.signal, overlay: overlay.current ?? undefined, onStatus,
        });
        if (session.current === run) {
          run.stop = result.stop;
          if (run.ended) finish();
        } else result.stop();
      } catch (failure) {
        if (session.current !== run) return;
        finish();
        setLaunchError(arError(failure, 'Не удалось запустить AR.'));
      }
    }
    void start(target);
  }

  let content: ReactNode;
  if (!scope) {
    content = <Alert color="gray" role="status">В этой редакции нет объектов для AR.</Alert>;
  } else if (platform === 'checking') {
    content = <DrawingLoading>Проверяем доступность AR…</DrawingLoading>;
  } else if (platform === 'unavailable') {
    content = <Alert color="gray" role="status">AR недоступна на этом устройстве. Вернитесь к просмотру в 3D.</Alert>;
  } else if (current?.phase === 'failed') {
    content = <Alert color="red" role="alert">
      <Text size="sm">{current.message}</Text>
      <Button type="button" variant="subtle" size="sm" mt="xs" onClick={() => setAttempt(value => value + 1)}>
        Повторить подготовку
      </Button>
    </Alert>;
  } else if (ready) {
    const native = ready.native;
    content = <>
      <ArDimensions sizeMm={ready.sizeMm} />
      <Text size="sm">Масштаб 1:1</Text>
      {ready.model.note && <Text size="sm" c="dimmed">{ready.model.note}</Text>}
      <Group>{native ? <ArQuickLookLink url={native.url} opened={() => { native.openedAt = Date.now(); }} />
        : <Button type="button" ref={startButton} disabled={!!status} leftSection={<ScanLine size={16} aria-hidden="true" />}
          onClick={launch}>Запустить AR</Button>}</Group>
    </>;
  } else {
    content = <DrawingLoading>Подготавливаем модель для AR…</DrawingLoading>;
  }

  return <DrawingDialog title="Примерка в AR" closeLabel="Закрыть примерку AR" number={number} onClose={close}
    focusAfterClose={focusAfterClose} closeButton={closeButton}>
    <Stack gap="sm" className="ar-placement-dialog">
      {scope && (scopes.length > 1 ? <NativeSelect label="Объект AR" data={scopes.map(item => ({ value: item.id, label: item.label }))}
        value={scope.id} disabled={platform === 'unavailable'} onChange={event => {
          if (releasePlacement()) setStatus(undefined);
          setPicked(event.currentTarget.value);
        }} /> : <Text size="sm" fw={600}>{scope.label}</Text>)}
      {content}
      {launchError && <Alert color="red" role="alert">{launchError}</Alert>}
      <div ref={host} className="ar-placement-host" role="region" aria-label="Примерка изделия в натуральную величину"
        data-active={!!status || undefined} />
      <div ref={overlay} className="ar-placement-overlay">
        {status && <Stack gap="xs" className="ar-placement-controls">
          <Text size="sm" role="status">{placementMessages[status]}</Text>
          <Group><Button type="button" variant="default" leftSection={<Box size={16} aria-hidden="true" />}
            onClick={finish}>Завершить AR</Button></Group>
        </Stack>}
      </div>
    </Stack>
  </DrawingDialog>;
}
