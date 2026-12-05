import { ActionIcon, Alert, Box as MantineBox, Button, Divider, Drawer, FileButton, Group, Progress, Stack, Text, Title } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { ArrowLeft, Box, ClipboardCheck, ClipboardList, Download, FilePenLine, FolderOpen, Layers, LoaderCircle, QrCode, ScanLine, Scissors, Upload, Users } from 'lucide-react';
import { lazy, Suspense, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ApiError, errorText } from './api';
import { AssemblyDocumentsDialog } from './AssemblyDocumentsDialog';
import { CadCollectionLayout } from './CadCollection';
import { CadLibrary } from './CadLibrary';
import type { CadProjectSummary } from './cad-library-api';
import { CadUploadFileMismatch, createCadUploadAttempt, forgetCadUpload, legacyCadUploadSize, maxCadUploadSize,
  supportsResumableCadUpload, uploadCadFile } from './cad-resumable-upload';
import type { CadUploadAttempt, CadUploadProgress } from './cad-resumable-upload';
import { CadShare } from './CadShare';
import { CadFolderInputs, CadTextureFolder } from './CadTextureFolder';
import { readBazisFolder } from './cad-texture-folder';
import type { TextureFolder } from './cad-texture-folder';
import { Dialog } from './Dialog';
import { ownerArchivedImage } from './decor-assets';
import type { ArchivedAppearance, DecorChange } from './decor-assets';
import { useArchivedTextures } from './use-decor-images';
import { useOwnerDecor } from './use-owner-decor';
import type { OwnerDecorActions } from './use-owner-decor';
import { ImportMachiningNotice } from './ImportMachiningNotice';
import type { PartLabelCandidate } from './label-scan-types';
import { ModelAssignments } from './ModelAssignments';
import { ModelToolsAside, ModelWorkspaceLayout } from './ModelWorkspaceLayout';
import { MotionSettings } from './MotionSettings';
import type { ImportMotionSetting } from './MotionSettings';
import { useCommentFocus } from './review-comments';
import { OwnerReviewComments } from './ReviewComments';
import { PartDrawingDialog } from './PartDrawingDialog';
import type { PartDrawingTarget } from './part-drawing-api';
import { ProductionChecksDialog } from './ProductionChecksDialog';
import type { ProductionChecksControls } from './ProductionChecksDialog';
import { ProductionSheetDialog } from './ProductionSheetDialog';
import { revisionNumber } from './format';
import { Brand } from './ProjectList';
import type { Part, Scene } from './types';
import { loadModelView } from './Workspace';
import type { CompactWorkspaceActions } from './ModelView';
import type { NativeSourceRead } from './ViewerTools';
import { useCadMutation } from './use-cad-mutation';
import { useCadRead } from './use-cad-read';
import type { SessionExpired } from './use-cad-read';
import './cad-import-mantine.css';

const CuttingDialog = lazy(() => import('./CuttingDialog').then(module => ({ default: module.CuttingDialog })));
const CadLabelsDialog = lazy(() => import('./CadLabelsDialog').then(module => ({ default: module.CadLabelsDialog })));
const LabelScanDialog = lazy(() => import('./LabelScanDialog').then(module => ({ default: module.LabelScanDialog })));

type ImportStatus = CadProjectSummary['status'];
type CadRevision = { id: string; number: number; createdAt: string; sourceName: string; sourceFormat: 'b3d' | 'skp';
  nativeMotionsRead?: true; nativeCameraRead?: true };
type CadProject = CadProjectSummary & { error: string | null; revisions: CadRevision[] };
const nativeReadFlags = { 'native-motions': 'nativeMotionsRead', 'native-camera': 'nativeCameraRead' } as const;
type NativeReadKind = keyof typeof nativeReadFlags;
type CadRevisionEdit = { kind: 'appearance'; changes: DecorChange[] } |
  { kind: 'motions'; targetId: string; motion: ImportMotionSetting | null } | { kind: NativeReadKind };
type OwnerMotionActions = { editable: boolean; busy: boolean; nativeMotionRead?: NativeSourceRead;
  onSave: (targetId: string, setting: ImportMotionSetting | null) => Promise<boolean> };
type NativeReadStatus = { status: 'reading' | 'done' } | { status: 'error'; message: string };

const statusLabels: Record<ImportStatus, string> = {
  queued: 'Ожидает обработки',
  running: 'Готовим 3D-модель',
  ready: 'Модель готова',
  failed: 'Ошибка импорта',
};
const pending = ({ status }: CadProjectSummary) => status === 'queued' || status === 'running';
const ModelView = lazy(loadModelView);
const uploadStatus: Record<CadUploadProgress['phase'], string> = {
  starting: 'Подключаем загрузку…',
  verifying: 'Проверяем переданные данные…',
  transferring: 'Загружаем файл…',
  finalizing: 'Готовим импорт…',
  legacy: 'Загружаем файл…',
};
const uploadNumber = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const uploadSize = (bytes: number) => bytes >= 1024 * 1024 ? `${uploadNumber.format(bytes / (1024 * 1024))} МиБ`
  : bytes >= 1024 ? `${uploadNumber.format(bytes / 1024)} КиБ` : `${bytes} Б`;

function projectPath(id: string) {
  return `/projects/${encodeURIComponent(id)}`;
}

function assetPath(projectId: string, revisionId: string, asset: 'scene' | 'glb' | 'source' | 'appearance') {
  return `${projectPath(projectId)}/revisions/${encodeURIComponent(revisionId)}/${asset}`;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/web/cad${path}`, { cache: 'no-store', ...init });
  const result = await response.json().catch(() => null);
  if (!response.ok || result === null) {
    throw new ApiError(response.status, typeof result?.error === 'string' ? result.error : 'Сервис временно недоступен.');
  }
  return result as T;
}

type UploadSelection = { attempt: CadUploadAttempt; format: 'B3D' | 'SKP'; textures?: TextureFolder };
type CadRequestTracker = (signal: AbortSignal) => () => boolean;

function CadUpload({ project, bazis = false, trackRequest, onQueued, onExpired, onConflict, onCancel }: {
  project?: CadProject;
  bazis?: boolean;
  trackRequest: CadRequestTracker;
  onQueued: (project: CadProject, textures?: TextureFolder) => void;
  onExpired: SessionExpired;
  onConflict?: () => void;
  onCancel?: () => void;
}) {
  const [selection, setSelection] = useState<UploadSelection>();
  const [progress, setProgress] = useState<CadUploadProgress>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [canRestart, setCanRestart] = useState(false);
  const [readingFolder, setReadingFolder] = useState(false);
  const parsing = useRef<AbortController | null>(null);
  const sending = useRef<AbortController | null>(null);
  const resetFileInput = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => { sending.current?.abort(); parsing.current?.abort(); }, []);

  const baseRevisionId = project?.revisions[0]?.id;
  const projectBusy = !!project && pending(project);
  const resumable = supportsResumableCadUpload();
  const limit = resumable ? maxCadUploadSize : legacyCadUploadSize;
  const limitText = resumable ? '250 МиБ' : '32 МиБ';

  function chooseFile(file?: File, textures?: TextureFolder) {
    const message = file && (!/\.(?:b3d|skp)$/iu.test(file.name)
      ? 'Выберите файл с расширением .b3d или .skp.'
      : !file.size ? 'Файл пуст.' : file.size > limit ? `Выберите файл размером до ${limitText}.` : '');
    setError(message || '');
    setCanRestart(false);
    setProgress(undefined);
    setSelection(file && !message ? {
      attempt: createCadUploadAttempt(file, { projectId: project?.id, baseRevisionId }),
      format: file.name.toLowerCase().endsWith('.skp') ? 'SKP' : 'B3D',
      textures,
    } : undefined);
  }

  async function chooseFolder(files: File[]) {
    parsing.current?.abort();
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    if (!current()) return;
    parsing.current = abort;
    setReadingFolder(true);
    setSelection(undefined);
    setError('');
    setProgress(undefined);
    try {
      const pack = await readBazisFolder(files, abort.signal);
      if (current()) chooseFile(pack.model, pack.textures);
    } catch (failure) {
      if (current()) setError(errorText(failure));
    } finally {
      if (parsing.current === abort) parsing.current = null;
      if (!abort.signal.aborted) setReadingFolder(false);
    }
  }

  async function send({ attempt, textures }: UploadSelection) {
    if (sending.current || parsing.current || projectBusy) return;
    if (attempt.target.baseRevisionId !== baseRevisionId) {
      setError('Редакция проекта изменилась. Выберите файл повторно.');
      onConflict?.();
      return;
    }
    const controller = new AbortController();
    const current = trackRequest(controller.signal);
    sending.current = controller;
    setBusy(true);
    setError('');
    setCanRestart(false);
    try {
      const next = await uploadCadFile<CadProject>(attempt, controller.signal, value => {
        if (current()) setProgress(value);
      });
      if (!current()) return;
      onQueued(next, textures);
      forgetCadUpload(attempt);
    } catch (failure) {
      if (!current()) return;
      if (failure instanceof ApiError && failure.status === 401) {
        onExpired(failure);
        return;
      }
      if (failure instanceof ApiError && failure.status === 409) {
        onConflict?.();
        if (attempt.pending.protocol === 'legacy') setCanRestart(true);
      }
      if (failure instanceof CadUploadFileMismatch) setCanRestart(true);
      setError(errorText(failure));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      sending.current = null;
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (selection) void send(selection);
  }

  function restart() {
    if (!selection) return;
    const replacement = { ...selection,
      attempt: createCadUploadAttempt(selection.attempt.file, { projectId: project?.id, baseRevisionId }, true) };
    setSelection(replacement);
    setProgress(undefined);
    void send(replacement);
  }

  const disabled = busy || projectBusy || readingFolder;
  return <MantineBox component="form" className="cad-upload" onSubmit={submit}><Stack gap="sm">
    {bazis ? <>
      <CadFolderInputs bazis disabled={busy || projectBusy} onFiles={files => { void chooseFolder(files); }} />
      {readingFolder && <Text size="sm" c="dimmed" role="status">Проверяем папку экспорта…</Text>}
      {selection && <Text size="sm" c="dimmed">Выбран model.b3d · текстур {selection.textures?.images.length ?? 0}</Text>}
      {selection?.textures?.warnings.map(warning => <Alert key={warning} color="yellow"><Text size="sm">{warning}</Text></Alert>)}
    </> : <Stack gap={6}>
      <Text size="sm" fw={500}>Файл B3D или SKP</Text>
      <FileButton name="file" accept=".b3d,.skp" disabled={disabled} resetRef={resetFileInput}
        inputProps={{ 'aria-label': 'Файл B3D или SKP', 'aria-describedby': 'cad-upload-format', disabled }}
        onChange={file => { chooseFile(file ?? undefined); resetFileInput.current?.(); }}>
        {props => <Button {...props} type="button" variant="default" fullWidth justify="flex-start" disabled={disabled}
          leftSection={<FolderOpen size={16} aria-hidden="true" />}>Выбрать файл</Button>}
      </FileButton>
      {selection && <Text size="sm" className="cad-upload-file-name">{selection.attempt.file.name}</Text>}
    </Stack>}
    <Text id={bazis ? undefined : 'cad-upload-format'} size="xs" c="dimmed">
      {bazis ? 'Файл model.b3d' : 'БАЗИС-Мебельщик 10.6 или SketchUp'} · до {limitText}
    </Text>
    {!progress && selection?.attempt.resumed && <Text size="sm" c="dimmed" role="status">
      Найдена незавершённая загрузка этого файла.
    </Text>}
    {progress && (progress.phase !== 'legacy' || busy) && <Stack gap={5} className="cad-upload-progress">
      {progress.phase !== 'legacy' && <>
        <Progress aria-label="Передано серверу" value={Math.floor(progress.confirmed * 100 / progress.total)} />
        <Text size="sm" c="dimmed">Передано {uploadSize(progress.confirmed)} из {uploadSize(progress.total)}</Text>
      </>}
      {busy && <Text size="sm" c="dimmed" role="status">{uploadStatus[progress.phase]}</Text>}
    </Stack>}
    {error && <Text size="sm" c="var(--error)" role="alert">{error}</Text>}
    <Group gap="xs">
      {onCancel && <Button variant="default" type="button" disabled={busy} onClick={onCancel}>Отмена</Button>}
      {canRestart && <Button variant="default" type="button" disabled={disabled} onClick={restart}>Загрузить заново</Button>}
      <Button type="submit" autoContrast loading={busy} disabled={!selection || disabled || canRestart}
        leftSection={<Upload size={16} aria-hidden="true" />}>
        {busy ? 'Загружаем…' : selection ? `Загрузить ${selection.format}` : 'Загрузить файл'}
      </Button>
    </Group>
  </Stack></MantineBox>;
}

function CadReadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div className="cad-read-error">
    <p role="alert">{message}</p>
    <Button size="compact-sm" variant="default" type="button" onClick={onRetry}>Обновить</Button>
  </div>;
}

function CadProjects({ compact, onProject, onBazisImported, onExpired, trackRequest, onSketches }: {
  compact: boolean; onProject: (id: string) => void; onExpired: SessionExpired; trackRequest: CadRequestTracker;
  onSketches: () => void;
  onBazisImported: (id: string, textures?: TextureFolder) => void;
}) {
  const [bazisOpen, setBazisOpen] = useState(false);
  const closeBazis = () => setBazisOpen(false);
  const folderImport = <Stack gap={12}>
    <p className="muted">Запустите скрипт в БАЗИС-Мебельщике. Затем подготовьте экспорт упаковщиком в Node.js 22 или новее.</p>
    <div className="cad-actions">
      <Button component="a" variant="default" href="/api/web/cad/bazis/open-model-script" download
        leftSection={<Download size={16} aria-hidden="true" />}>Скачать скрипт для БАЗИС</Button>
      <Button component="a" variant="default" href="/api/web/cad/bazis/packager" download="cad-pack-bazis.mjs"
        leftSection={<Download size={16} aria-hidden="true" />}>Скачать упаковщик</Button>
    </div>
    <details>
      <summary>Команда упаковки</summary>
      <code className="cad-bazis-pack-command">
        <span>node cad-pack-bazis.mjs</span>{' '}
        <span>--capture …</span>{' '}
        <span>--texture-root …</span>{' '}
        <span>--output …</span>
      </code>
      <p className="muted">Укажите файл <code>pero-open-model.json</code>, папку исходных текстур и новый каталог для готового экспорта.</p>
    </details>
    <p className="muted">Готовая папка содержит <code>model.b3d</code>, <code>manifest.json</code> и изображения в <code>textures</code>.</p>
    <CadUpload bazis onExpired={onExpired} trackRequest={trackRequest} onQueued={(project, textures) => {
      closeBazis();
      onBazisImported(project.id, textures);
    }} />
  </Stack>;
  return <>
    <CadCollectionLayout creation={<Stack role="region" aria-labelledby="cad-upload-title" gap="md">
      <Title order={1} size="h3" id="cad-upload-title">Загрузить модель</Title>
      <CadUpload onQueued={project => onProject(project.id)} onExpired={onExpired} trackRequest={trackRequest} />
      <Divider color="var(--line)" />
      <Stack gap="xs">
        <Button type="button" variant="default" fullWidth justify="flex-start" onClick={() => setBazisOpen(true)}
          leftSection={<FolderOpen size={16} aria-hidden="true" />}>Модель из БАЗИС</Button>
        <Button type="button" variant="default" fullWidth justify="flex-start" onClick={onSketches}
          leftSection={<FilePenLine size={16} aria-hidden="true" />}>Эскизы согласования</Button>
      </Stack>
    </Stack>} content={<CadLibrary compact={compact} statusLabels={statusLabels} onProject={onProject}
      onExpired={onExpired} trackRequest={trackRequest} />} />
    {bazisOpen && (compact ? <Drawer opened onClose={closeBazis} title="Модель из БАЗИС" position="bottom" size="auto" radius="lg"
      classNames={{ content: 'cad-texture-drawer' }} closeButtonProps={{ 'aria-label': 'Закрыть' }}>{folderImport}</Drawer>
      : <Dialog title="Модель из БАЗИС" onClose={closeBazis}>{folderImport}</Dialog>)}
  </>;
}

export function CadImportForSketch({ onReady, onClose, trackRequest, onExpired }: {
  onReady: (projectId: string, revisionId: string) => void;
  onClose: () => void;
  trackRequest: CadRequestTracker;
  onExpired: SessionExpired;
}) {
  const [queued, setQueued] = useState<CadProject>();
  const delivered = useRef<string | undefined>(undefined);
  const queuedId = queued?.id;
  const read = useCallback(async (signal: AbortSignal) =>
    (await request<{ project: CadProject }>(projectPath(queuedId ?? ''), { signal })).project, [queuedId]);
  const info = useCadRead(read, pending, onExpired, !!queuedId);
  const project = info.data?.id === queuedId ? info.data : queued;
  const readyRevision = project?.status === 'ready' ? project.revisions[0]?.id : undefined;

  useLayoutEffect(() => {
    if (!queuedId || !readyRevision || delivered.current === readyRevision) return;
    delivered.current = readyRevision;
    onReady(queuedId, readyRevision);
  }, [onReady, queuedId, readyRevision]);

  if (!project) return <CadUpload trackRequest={trackRequest} onExpired={onExpired} onCancel={onClose} onQueued={setQueued} />;
  if (info.error) return <CadReadError message={info.error} onRetry={() => info.refresh()} />;
  return <Stack gap="sm">
    {project.status === 'failed' ? <>
      <Alert color="red" role="alert">{project.error || 'Не удалось подготовить модель.'}</Alert>
      <Button type="button" variant="default" onClick={() => setQueued(undefined)}>Выбрать другой файл</Button>
    </> : <div className="cad-status" role="status"><LoaderCircle size={16} className="spin" />Подготавливаем модель для эскиза…</div>}
    <Button type="button" variant="subtle" onClick={onClose}>Закрыть загрузку</Button>
  </Stack>;
}

type TextureEditor = {
  initialFolder?: TextureFolder;
  compact: boolean;
  trackRequest: CadRequestTracker;
  onClose: () => void;
  onSaved: (project: CadProject) => void;
  onConflict: () => void;
};

function CadRevisionView({ projectId, revision, dark, appearance, motions, nativeCameraRead, textureEditor, checks, onExpired, focusPartId,
  focusPartKey, scan, scanAction, compactWorkspace, compactActions, sidebarNotices, sidebarComments }: {
  projectId: string; revision: CadRevision; dark: boolean; onExpired: SessionExpired;
  compactWorkspace: boolean;
  compactActions?: CompactWorkspaceActions;
  sidebarNotices: HTMLDivElement | null;
  sidebarComments: HTMLDivElement | null;
  scanAction?: ReactNode;
  focusPartId?: string;
  focusPartKey?: number;
  scan?: { onPick: (part: PartLabelCandidate) => void; onClose: () => void; focusAfterClose: () => HTMLButtonElement | null };
  appearance?: Omit<OwnerDecorActions, 'mode' | 'saved'>;
  motions?: OwnerMotionActions;
  nativeCameraRead?: NativeSourceRead;
  textureEditor?: TextureEditor;
  checks?: ProductionChecksControls;
}) {
  const read = useCallback((signal: AbortSignal) => request<Scene>(assetPath(projectId, revision.id, 'scene'), { signal }), [projectId, revision.id]);
  const model = useCadRead(read, noPoll, onExpired);
  const basePath = assetPath(projectId, revision.id, 'appearance');
  const readBase = useCallback((signal: AbortSignal) => request<ArchivedAppearance>(basePath, { signal }), [basePath]);
  const archive = useCadRead(readBase, noPoll, onExpired);
  const readImage = useCallback((sha256: string, signal: AbortSignal) =>
    ownerArchivedImage(`/cad${basePath}/images/${encodeURIComponent(sha256)}`, signal), [basePath]);
  const base = useArchivedTextures(archive.data, readImage);
  const editor = useOwnerDecor(appearance && { ...appearance, editable: appearance.editable && !!archive.data && !archive.error,
    mode: 'import', saved: archive.data?.overrides ?? [] }, onExpired, base.textures);
  const [motionTarget, setMotionTarget] = useState<{ part: Part; motionId?: string }>();
  const commentView = useCommentFocus();
  const checksPanel = checks && <ProductionChecksDialog projectId={projectId} revision={revision}
    scene={model.data} onExpired={onExpired} {...checks} />;
  const loading = <div className="empty-state" role="status"><LoaderCircle size={26} className="spin" />Открываем 3D…</div>;
  if (model.error) return <>{checksPanel}<CadReadError message={model.error} onRetry={() => model.refresh()} /></>;
  if (!model.data) return <>{checksPanel}{loading}</>;
  const comments = <OwnerReviewComments projectId={projectId} revisionId={revision.id} onFocus={commentView.focus} onExpired={onExpired}
    compactTrigger={compactWorkspace} />;
  const notices = <ImportMachiningNotice scene={model.data} iconOnly={compactWorkspace} />;
  return <>
    {checksPanel}
    {!compactWorkspace && sidebarNotices && createPortal(notices, sidebarNotices)}
    {!compactWorkspace && sidebarComments && createPortal(comments, sidebarComments)}
    {archive.error && <CadReadError message={archive.error} onRetry={() => archive.refresh()} />}
    {base.failed && <CadReadError message="Не удалось показать сохранённые декоры." onRetry={base.retry} />}
    {scan && <Suspense fallback={<div className="cad-status" role="status">Загружаем считывание бирок…</div>}>
      <LabelScanDialog scene={model.data} projectId={projectId} revisionId={revision.id} number={revision.number} {...scan} />
    </Suspense>}
    <Suspense fallback={loading}>
      <ModelView revision={{ ...revision, scene: model.data, glb: { url: `/api/web/cad${assetPath(projectId, revision.id, 'glb')}` } }}
        dark={dark} allowLegacyMaterials={false} initialView="perspective" initialDimensions={false}
        reviewAppearance={editor.reviewAppearance} focusPartId={focusPartId}
        focusPartKey={focusPartKey} compactWorkspace={compactWorkspace} compactActions={compactActions}
        viewportActions={(compactWorkspace || scanAction) && <Group gap={6} className="cad-viewport-utilities" data-viewport-obstacle>
          {compactWorkspace && <>{comments}{notices}</>}{scanAction}
        </Group>}
        nativeMotionRead={motions?.nativeMotionRead} nativeCameraRead={model.data.referenceView ? undefined : nativeCameraRead}
        onMotionSettings={motions?.editable && !motions.busy && !editor.panel
          ? (part, motionId) => setMotionTarget({ part, motionId }) : undefined}
        reviewComment={{ active: commentView.active }} />
    </Suspense>
    {editor.panel}
    {motions?.editable && motionTarget && <MotionSettings {...motionTarget} scene={model.data}
      busy={motions.busy} onSave={motions.onSave} onClose={() => setMotionTarget(undefined)} />}
    {textureEditor && <CadTextureFolder<CadProject> projectId={projectId} baseRevisionId={revision.id} scene={model.data}
      onExpired={onExpired} {...textureEditor} />}
  </>;
}

function noPoll() { return false; }

function CadWorkspace({ id, revisionId, focusPartId, dark, compact, compactActions, assignmentsEnabled, trackAssignmentRequest, trackReviewRequest,
  account, incomingTextures, onTexturesClosed, onModels, onRevision, onExpired, onSketch }: {
  id: string; revisionId?: string; dark: boolean; compact: boolean; compactActions: boolean; assignmentsEnabled: boolean;
  account: ReactNode;
  focusPartId?: string;
  trackAssignmentRequest: (signal: AbortSignal) => () => boolean;
  trackReviewRequest: (signal: AbortSignal) => () => boolean;
  incomingTextures?: TextureFolder;
  onTexturesClosed: () => void;
  onModels: () => void;
  onRevision: (revisionId?: string) => void; onExpired: SessionExpired;
  onSketch: (revisionId: string) => void;
}) {
  const read = useCallback(async (signal: AbortSignal) =>
    (await request<{ project: CadProject }>(projectPath(id), { signal })).project, [id]);
  const info = useCadRead(read, pending, onExpired);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [sidebarNotices, setSidebarNotices] = useState<HTMLDivElement | null>(null);
  const [sidebarComments, setSidebarComments] = useState<HTMLDivElement | null>(null);
  const publicationHostRef = useRef<HTMLDivElement | null>(null);
  const [publicationHost, setPublicationHost] = useState<HTMLDivElement | null>(null);
  const placePublication = useCallback((slot: HTMLDivElement | null) => {
    if (!slot) return;
    // Один контейнер портала сохраняет поля, раскрытые секции и текущие запросы формы.
    const host = publicationHostRef.current ?? slot.ownerDocument.createElement('div');
    if (!publicationHostRef.current) {
      publicationHostRef.current = host;
      setPublicationHost(host);
    }
    slot.append(host);
    return () => { if (host.parentElement === slot) host.remove(); };
  }, []);
  const toolsTrigger = useRef<HTMLButtonElement>(null);
  const actionOrigin = useRef<(() => HTMLButtonElement | null) | null>(null);
  const focusAfterAction = useCallback((fallback: HTMLButtonElement | null) =>
    actionOrigin.current?.() ?? toolsTrigger.current ?? fallback, []);
  const [assignmentOpenFor, setAssignmentOpenFor] = useState<string>();
  const [sheetOpenFor, setSheetOpenFor] = useState<string>();
  const sheetTrigger = useRef<HTMLButtonElement>(null);
  const focusAfterSheet = useCallback(() => focusAfterAction(sheetTrigger.current), [focusAfterAction]);
  const [checksOpenFor, setChecksOpenFor] = useState<string>();
  const checksTrigger = useRef<HTMLButtonElement>(null);
  const focusAfterChecks = useCallback(() => focusAfterAction(checksTrigger.current), [focusAfterAction]);
  const [cuttingOpenFor, setCuttingOpenFor] = useState<string>();
  const cuttingTrigger = useRef<HTMLButtonElement>(null);
  const focusAfterCutting = useCallback(() => focusAfterAction(cuttingTrigger.current), [focusAfterAction]);
  const [labelsOpenFor, setLabelsOpenFor] = useState<string>();
  const labelsTrigger = useRef<HTMLButtonElement>(null);
  const focusAfterLabels = useCallback(() => focusAfterAction(labelsTrigger.current), [focusAfterAction]);
  const [scanOpenFor, setScanOpenFor] = useState<string>();
  const [scannedPart, setScannedPart] = useState<{ scope: string; partId: string; key: number }>();
  const scanKey = useRef(0);
  const scanTrigger = useRef<HTMLButtonElement>(null);
  const viewportScanTrigger = useRef<HTMLButtonElement>(null);
  const focusAfterScan = useCallback(() => focusAfterAction(scanTrigger.current), [focusAfterAction]);
  const [drawingOpen, setDrawingOpen] = useState<{ scope: string; kind: 'part' | 'assembly'; initialPartId?: string }>();
  const drawingTrigger = useRef<HTMLButtonElement>(null);
  const assemblyTrigger = useRef<HTMLButtonElement>(null);
  const focusAfterDrawing = useCallback(() => focusAfterAction(drawingTrigger.current), [focusAfterAction]);
  const focusAfterAssembly = useCallback(() => focusAfterAction(assemblyTrigger.current), [focusAfterAction]);
  const drawingFailure = useCallback((failure: ApiError) => { if (failure.status === 401) onExpired(failure); }, [onExpired]);
  const [textureScope, setTextureScope] = useState<{ revisionId: string; folder?: TextureFolder }>();
  const [savedRevision, setSavedRevision] = useState<{ kind: CadRevisionEdit['kind'] | 'texture-folder'; number: number }>();
  const [nativeReadStatus, setNativeReadStatus] = useState<Partial<Record<NativeReadKind, NativeReadStatus & { revisionId: string }>>>({});
  const mutation = useCadMutation(onExpired);
  const project = info.data;
  const latest = project?.revisions[0];
  const selectedRevision = revisionId === undefined ? latest : project?.revisions.find(item => item.id === revisionId);
  const drawingRevision = selectedRevision?.id;
  const drawingTarget = useMemo<PartDrawingTarget | undefined>(() => drawingRevision
    ? { kind: 'owner', projectId: id, revisionId: drawingRevision } : undefined, [id, drawingRevision]);
  const revision = selectedRevision ?? latest;
  const isCurrent = !!revision && revision.id === latest?.id;
  useLayoutEffect(() => {
    if (!incomingTextures || project?.status !== 'ready' || !isCurrent || !revision) return;
    setTextureScope({ revisionId: revision.id, folder: incomingTextures });
    onTexturesClosed();
  }, [incomingTextures, project?.status, isCurrent, revision, onTexturesClosed]);
  const assignmentRevision = assignmentsEnabled && project?.kind === 'import' ? selectedRevision : undefined;
  const assignmentScope = assignmentRevision && `${assignmentRevision.id}/${revisionId ?? ''}`;
  const reportScope = selectedRevision && `${selectedRevision.id}/${revisionId ?? ''}`;
  const currentReportScope = useRef(reportScope);
  useLayoutEffect(() => {
    currentReportScope.current = reportScope;
    return () => { currentReportScope.current = undefined; };
  }, [reportScope]);
  const cuttingScope = project?.kind === 'import' ? reportScope : undefined;
  if (assignmentOpenFor && assignmentOpenFor !== assignmentScope) setAssignmentOpenFor(undefined);
  if (sheetOpenFor && sheetOpenFor !== reportScope) setSheetOpenFor(undefined);
  if (checksOpenFor && checksOpenFor !== reportScope) setChecksOpenFor(undefined);
  if (cuttingOpenFor && cuttingOpenFor !== cuttingScope) setCuttingOpenFor(undefined);
  if (labelsOpenFor && labelsOpenFor !== reportScope) setLabelsOpenFor(undefined);
  if (scanOpenFor && scanOpenFor !== reportScope) setScanOpenFor(undefined);
  if (scannedPart && scannedPart.scope !== reportScope) setScannedPart(undefined);
  if (drawingOpen && drawingOpen.scope !== reportScope) setDrawingOpen(undefined);
  if (textureScope && textureScope.revisionId !== revision?.id) setTextureScope(undefined);
  if (!project) return <main className="cad-workspace workspace">
    {info.error ? <CadReadError message={info.error} onRetry={() => info.refresh()} /> :
      <div className="empty-state" role="status"><LoaderCircle className="spin" size={27} />Загружаем модель…</div>}
  </main>;
  if (revisionId !== undefined && !selectedRevision) return <main className="cad-workspace workspace">
    <Alert color="yellow" role="alert">Эта редакция недоступна.</Alert>
    <Button variant="default" onClick={onModels}>Загруженные модели</Button>
  </main>;
  const editable = isCurrent && !pending(project) && !uploadOpen;
  const texturesOpen = editable && !!textureScope && textureScope.revisionId === revision?.id;
  const canReadNative = editable && !texturesOpen && revision?.sourceFormat === 'b3d';
  const nativeMotionRead = nativeReadAction('native-motions');
  const nativeCameraRead = nativeReadAction('native-camera');
  const openScan = reportScope && scanOpenFor === reportScope ? {
    onPick(part: PartLabelCandidate) {
      setScannedPart({ scope: reportScope, partId: part.partId, key: ++scanKey.current });
      setScanOpenFor(undefined);
      if (part.drawingAvailable) setDrawingOpen({ scope: reportScope, kind: 'part', initialPartId: part.partId });
    },
    onClose: () => setScanOpenFor(undefined), focusAfterClose: focusAfterScan,
  } : undefined;
  const scanned = scannedPart?.scope === reportScope ? scannedPart : undefined;

  function closeTextures() {
    setTextureScope(undefined);
    onTexturesClosed();
    focusAfterAction(null)?.focus({ preventScroll: true });
  }

  function saveTextures(next: CadProject) {
    closeTextures();
    info.refresh(next);
    onRevision();
    const number = next.revisions[0]?.number;
    if (number !== undefined) setSavedRevision({ kind: 'texture-folder', number });
  }

  async function saveRevision({ kind, ...update }: CadRevisionEdit, beforeNoop?: () => void) {
    if (!editable || !revision || mutation.busy) return false;
    const payload = { baseRevisionId: revision.id, ...update };
    const nativeRead = kind === 'native-motions' || kind === 'native-camera' ? nativeReadFlags[kind] : undefined;
    const next = await mutation.save({ kind, ...payload }, async (key, signal) => {
      const sameProject = trackReviewRequest(signal);
      const sameRoute = trackAssignmentRequest(signal);
      const { project } = await request<{ project: CadProject }>(`${projectPath(id)}/${kind}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(!nativeRead && { 'Idempotency-Key': key }) },
        body: JSON.stringify(payload), signal,
      });
      return { project, sameProject, sameRoute };
    });
    if (!next?.sameProject()) return false;
    const head = next.project.revisions[0];
    if (nativeRead && !head?.[nativeRead]) throw new Error(kind === 'native-motions'
      ? 'Сервер не подтвердил чтение движений из БАЗИС.' : 'Сервер не подтвердил чтение ракурса из БАЗИС.');
    if (!next.sameRoute() || currentReportScope.current !== reportScope) {
      info.refresh();
      return true;
    }
    const sameRevision = nativeRead && head?.id === revision.id;
    if (sameRevision) beforeNoop?.();
    info.refresh(next.project);
    if (!sameRevision) {
      onRevision();
      if (head) setSavedRevision({ kind, number: head.number });
    }
    return true;
  }

  function nativeReadAction(kind: NativeReadKind): NativeSourceRead | undefined {
    if (!revision) return;
    const revisionId = revision.id;
    const previous = nativeReadStatus[kind];
    const status = previous?.revisionId === revisionId ? previous : undefined;
    if (revision[nativeReadFlags[kind]]) return status?.status === 'done' ? { status: 'done' } : undefined;
    if (!canReadNative) return;
    const reading = status?.status === 'reading';
    return {
      status: reading ? 'reading' : 'ready', disabled: mutation.busy,
      error: status?.status === 'error' ? status.message : undefined,
      async read(focusAfterNoop) {
        if (reading || mutation.busy) return;
        const setStatus = (next: NativeReadStatus) =>
          setNativeReadStatus(current => ({ ...current, [kind]: { ...next, revisionId } }));
        setSavedRevision(undefined);
        setStatus({ status: 'reading' });
        try {
          await saveRevision({ kind }, () => {
            focusAfterNoop();
            setStatus({ status: 'done' });
          });
        } catch (failure) {
          if (failure instanceof ApiError && failure.status === 409) info.refresh();
          setStatus({ status: 'error', message: errorText(failure) });
        } finally {
          setNativeReadStatus(current => current[kind]?.revisionId === revisionId && current[kind]?.status === 'reading'
            ? { ...current, [kind]: undefined } : current);
        }
      },
    };
  }

  async function saveMotion(targetId: string, motion: ImportMotionSetting | null) {
    try { return await saveRevision({ kind: 'motions', targetId, motion }); }
    catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) info.refresh();
      throw failure;
    }
  }
  function closeOwnerActions() {
    actionOrigin.current = null;
    setToolsOpen(false);
  }

  function closeFromModelMenu(close: () => void, menuTrigger: () => HTMLButtonElement | null) {
    return () => { actionOrigin.current = menuTrigger; close(); };
  }

  const revisionActions = (close: () => void) => <>
    {revision && <>
      <select className="cad-revision" aria-label="Редакция" disabled={mutation.busy} value={revision.id} onChange={event => {
        close();
        onRevision(event.target.value === latest?.id ? undefined : event.target.value);
      }}>
        {project.revisions.map(item => <option key={item.id} value={item.id}>Редакция {revisionNumber(item.number)}</option>)}
      </select>
      <a className="button secondary" href={`/api/web/cad${assetPath(id, revision.id, 'source')}`} download={revision.sourceName}>
        <Download size={16} />Скачать исходник
      </a>
    </>}
  </>;

  const productionActions = (close: () => void) => <>
    {reportScope && <Button ref={sheetTrigger} type="button" variant="default" className="production-sheet-trigger"
      aria-haspopup="dialog" leftSection={<ClipboardList size={16} aria-hidden="true" />} onClick={() => {
        close();
        setSheetOpenFor(reportScope);
      }}>Ведомость деталей</Button>}
    {reportScope && <Button ref={checksTrigger} type="button" variant="default" className="production-sheet-trigger"
      aria-haspopup="dialog" leftSection={<ClipboardCheck size={16} aria-hidden="true" />} onClick={() => {
        close();
        setChecksOpenFor(reportScope);
      }}>Проверки модели</Button>}
    {cuttingScope && <Button ref={cuttingTrigger} type="button" variant="default" className="production-sheet-trigger"
      aria-haspopup="dialog" leftSection={<Scissors size={16} aria-hidden="true" />} onClick={() => {
        close();
        setCuttingOpenFor(cuttingScope);
      }}>Раскрой</Button>}
  </>;

  const drawingActions = (close: () => void) => <>
    {reportScope && <Button ref={drawingTrigger} type="button" variant="default" className="production-sheet-trigger"
      aria-haspopup="dialog" leftSection={<FilePenLine size={16} aria-hidden="true" />} onClick={() => {
        close();
        setDrawingOpen({ scope: reportScope, kind: 'part' });
      }}>Чертежи деталей</Button>}
    {reportScope && <Button ref={assemblyTrigger} type="button" variant="default" className="production-sheet-trigger"
      aria-haspopup="dialog" leftSection={<Layers size={16} aria-hidden="true" />} onClick={() => {
        close();
        setDrawingOpen({ scope: reportScope, kind: 'assembly' });
      }}>Сборочные виды</Button>}
    {reportScope && <Button ref={labelsTrigger} type="button" variant="default" className="production-sheet-trigger"
      aria-haspopup="dialog" leftSection={<QrCode size={16} aria-hidden="true" />} onClick={() => {
        close();
        setLabelsOpenFor(reportScope);
      }}>Бирки</Button>}
    {reportScope && <Button ref={scanTrigger} type="button" variant="default" className="production-sheet-trigger"
      aria-haspopup="dialog" leftSection={<ScanLine size={16} aria-hidden="true" />} onClick={() => {
        close();
        setScanOpenFor(reportScope);
      }}>Считать бирку</Button>}
  </>;

  const projectActions = (close: () => void) => <>
    {selectedRevision && <Button type="button" variant="default" className="production-sheet-trigger"
      leftSection={<FilePenLine size={16} aria-hidden="true" />} onClick={() => { close(); onSketch(selectedRevision.id); }}>Создать эскиз</Button>}
    {!uploadOpen && <Button variant="default" type="button" disabled={pending(project) || mutation.busy}
      leftSection={<Upload size={16} aria-hidden="true" />} onClick={() => { close(); setUploadOpen(true); }}>
      Загрузить редакцию
    </Button>}
    {editable && revision && <Button type="button" variant="default" disabled={mutation.busy}
      leftSection={<FolderOpen size={16} aria-hidden="true" />} onClick={() => {
        close();
        setTextureScope({ revisionId: revision.id });
      }}>Текстуры из папки</Button>}
    {assignmentRevision && <Button variant="default" type="button" className="cad-assignment-open"
      leftSection={<Users size={16} aria-hidden="true" />} onClick={() => {
        close();
        setAssignmentOpenFor(assignmentScope);
      }}>Назначения сборщиков</Button>}
  </>;

  const actions = <div className="cad-actions">
    {revisionActions(closeOwnerActions)}
    {productionActions(closeOwnerActions)}
    {drawingActions(closeOwnerActions)}
    {projectActions(closeOwnerActions)}
  </div>;
  const compactModelActions: CompactWorkspaceActions = {
    drawings: (close, trigger) => <div className="cad-actions">{drawingActions(closeFromModelMenu(close, trigger))}</div>,
    project: (close, trigger) => <div className="cad-actions">
      {revisionActions(closeFromModelMenu(close, trigger))}
      <Button type="button" variant="default" onClick={() => { close(); setToolsOpen(true); }}>Публикация обзора</Button>
      {projectActions(closeFromModelMenu(close, trigger))}
    </div>,
    analysis: (close, trigger) => <div className="cad-actions">{productionActions(closeFromModelMenu(close, trigger))}</div>,
  };
  const mobileActions = (share: ReactNode) => <Drawer opened={toolsOpen} onClose={() => setToolsOpen(false)}
    title="Действия модели" position="bottom" keepMounted radius="lg"
    returnFocus={!sheetOpenFor && !checksOpenFor && !drawingOpen && !cuttingOpenFor && !labelsOpenFor && !scanOpenFor}
    classNames={{ content: 'cad-import-tools' }}
    closeButtonProps={{ 'aria-label': 'Закрыть' }}>
    {revision && <Text size="sm" c="dimmed" className="cad-import-source-name">{revision.sourceName}</Text>}
    {actions}
    {share}
    <Button variant="subtle" type="button" leftSection={<FolderOpen size={16} aria-hidden="true" />} onClick={onModels}>
      Загруженные модели
    </Button>
  </Drawer>;
  const noticeSlot = <div ref={setSidebarNotices} className="cad-import-sidebar-notices" />;
  const desktopActions = (share: ReactNode) => <ModelToolsAside
    drawings={reportScope && <div className="cad-actions">{drawingActions(closeOwnerActions)}</div>}
    analysis={reportScope && <Stack gap="md">
      <div className="cad-actions">{productionActions(closeOwnerActions)}</div>
      {noticeSlot}
    </Stack>}
    viewExtras={!reportScope && noticeSlot}
    project={<Stack gap="md">
      {revision && <div className="cad-actions">{revisionActions(closeOwnerActions)}</div>}
      <div className="cad-actions">{projectActions(closeOwnerActions)}</div>
      {share && <Stack component="section" gap={6}>
        <Text component="h2" size="sm" fw={650}>Публикация</Text>
        {share}
      </Stack>}
      <div ref={setSidebarComments} className="cad-import-sidebar-notices" />
    </Stack>} />;
  const renderActions = (share: ReactNode) => {
    const slot = share ? <div ref={placePublication} /> : null;
    return <>
      {compactActions ? mobileActions(slot) : desktopActions(slot)}
      {share && publicationHost && createPortal(share, publicationHost, 'cad-publication')}
    </>;
  };
  const backLabel = compactActions ? 'К загруженным моделям' : 'Загруженные модели';
  const viewportScanProps = {
    ref: viewportScanTrigger, type: 'button', variant: 'default', 'aria-haspopup': 'dialog',
    onClick: () => {
      actionOrigin.current = () => viewportScanTrigger.current;
      setScanOpenFor(reportScope);
    },
  } as const;
  const projectHeading = <div className={`cad-project-heading${compactActions ? ' cad-import-compact-heading' : ' cad-import-desktop-heading'}`}>
      <ActionIcon size={44} type="button" variant="default" aria-label={backLabel}
        title={backLabel} onClick={onModels}><ArrowLeft size={17} aria-hidden="true" /></ActionIcon>
      <Stack gap={compactActions ? 0 : 4} className="cad-import-project-title">
        <Title order={1} size="h3" title={project.name}>{project.name}</Title>
        {revision && <Text c="dimmed" size={compactActions ? 'xs' : 'sm'} title={compactActions ? undefined : revision.sourceName}>
          {compactActions ? `Редакция ${revisionNumber(revision.number)}` : revision.sourceName}
        </Text>}
      </Stack>
      {compactActions ? <Button ref={toolsTrigger} variant="default" size="sm" type="button" aria-label="Действия модели" onClick={() => setToolsOpen(true)}>
        Действия
      </Button> : account}
    </div>;
  return <main className="cad-workspace workspace">
    {compactActions && projectHeading}
    {selectedRevision && sheetOpenFor && sheetOpenFor === reportScope &&
      <ProductionSheetDialog key={reportScope} target={{ projectId: id, revisionId: selectedRevision.id }}
        number={selectedRevision.number} trackRequest={trackAssignmentRequest} onExpired={onExpired}
        onClose={() => setSheetOpenFor(undefined)} focusAfterClose={focusAfterSheet} />}
    {selectedRevision && cuttingOpenFor && cuttingOpenFor === cuttingScope &&
      <Suspense fallback={<div className="cad-status" role="status">Загружаем раскрой…</div>}>
        <CuttingDialog key={cuttingScope} opened projectId={id} revisionId={selectedRevision.id} revisionNumber={selectedRevision.number}
          trackRequest={trackAssignmentRequest} onExpired={onExpired} onClose={() => setCuttingOpenFor(undefined)}
          focusAfterClose={focusAfterCutting} />
      </Suspense>}
    {selectedRevision && labelsOpenFor && labelsOpenFor === reportScope &&
      <Suspense fallback={<div className="cad-status" role="status">Загружаем бирки…</div>}>
        <CadLabelsDialog key={reportScope} projectId={id} revisionId={selectedRevision.id} number={selectedRevision.number}
          trackRequest={trackAssignmentRequest} onAccessFailure={drawingFailure} onClose={() => setLabelsOpenFor(undefined)}
          focusAfterClose={focusAfterLabels} />
      </Suspense>}
    {selectedRevision && drawingTarget && drawingOpen?.kind === 'part' && drawingOpen.scope === reportScope &&
      <PartDrawingDialog key={reportScope} target={drawingTarget} number={selectedRevision.number}
        initialPartId={drawingOpen.initialPartId} trackRequest={trackAssignmentRequest} onAccessFailure={drawingFailure}
        onClose={() => setDrawingOpen(undefined)} focusAfterClose={drawingOpen.initialPartId ? focusAfterScan : focusAfterDrawing} />}
    {selectedRevision && drawingTarget && drawingOpen?.kind === 'assembly' && drawingOpen.scope === reportScope &&
      <AssemblyDocumentsDialog key={reportScope} target={drawingTarget} number={selectedRevision.number}
        trackRequest={trackAssignmentRequest} onAccessFailure={drawingFailure}
        onClose={() => setDrawingOpen(undefined)} focusAfterClose={focusAfterAssembly} />}
    {assignmentRevision && assignmentOpenFor === assignmentScope &&
      <ModelAssignments key={assignmentScope} projectId={id} revision={assignmentRevision} trackRequest={trackAssignmentRequest}
        onExpired={onExpired} onClose={() => {
          setAssignmentOpenFor(undefined);
          focusAfterAction(null)?.focus({ preventScroll: true });
        }} />}
    {pending(project) && <div className="cad-status" role="status"><LoaderCircle size={15} className="spin" />{statusLabels[project.status]}</div>}
    {project.status === 'failed' && <p className="cad-status cad-import-error" role="alert">{project.error || 'Не удалось подготовить 3D-модель.'}</p>}
    {savedRevision && revision?.number === savedRevision.number && <p className="cad-status" role="status">
      {savedRevision.kind === 'native-camera' ? 'Ракурс БАЗИС восстановлен' : savedRevision.kind === 'native-motions'
        ? 'Движения из БАЗИС добавлены' : savedRevision.kind === 'motions'
          ? 'Движение сохранено' : savedRevision.kind === 'texture-folder' ? 'Текстуры сохранены' : 'Декоры сохранены'}
      {' в редакции '}{revisionNumber(savedRevision.number)}.
    </p>}
    {info.error && <CadReadError message={info.error} onRetry={() => info.refresh()} />}
    {uploadOpen && <CadUpload project={project} onExpired={onExpired} trackRequest={trackReviewRequest}
      onCancel={() => setUploadOpen(false)} onConflict={() => info.refresh()}
      onQueued={next => { info.refresh(next); setUploadOpen(false); onRevision(); }} />}
    <ModelWorkspaceLayout compact={compactActions} className="cad-import-view"
      toolsSurface={revision ? <CadShare projectId={id} revisionId={revision.id} selectedRevisionNumber={revision.number} onExpired={onExpired}
        trackReviewRequest={trackReviewRequest} originalDownloadAvailable prefillLibraryPrice renderContainer={renderActions} /> : renderActions(null)}>
        {!compactActions && projectHeading}
        {revision ? <CadRevisionView key={revision.id} projectId={id} revision={revision} dark={dark} onExpired={onExpired}
          compactWorkspace={compactActions} compactActions={compactActions ? compactModelActions : undefined}
          sidebarNotices={sidebarNotices} sidebarComments={sidebarComments}
          scanAction={reportScope && (compactActions
            ? <ActionIcon {...viewportScanProps} size={44} title="Считать бирку" aria-label="Считать бирку">
              <ScanLine size={18} aria-hidden="true" />
            </ActionIcon>
            : <Button {...viewportScanProps} leftSection={<ScanLine size={17} aria-hidden="true" />}>
              Считать бирку
            </Button>)}
          focusPartId={scanned?.partId ?? (revisionId === revision.id ? focusPartId : undefined)} focusPartKey={scanned?.key} scan={openScan}
          checks={checksOpenFor && checksOpenFor === reportScope ? {
            trackRequest: trackAssignmentRequest, onClose: () => setChecksOpenFor(undefined), focusAfterClose: focusAfterChecks,
          } : undefined}
          appearance={isCurrent ? { editable: editable && !texturesOpen, busy: mutation.busy,
            onSave: changes => saveRevision({ kind: 'appearance', changes }), onStale: () => info.refresh() } : undefined}
          motions={isCurrent ? { editable: editable && !texturesOpen, busy: mutation.busy, onSave: saveMotion, nativeMotionRead } : undefined}
          nativeCameraRead={isCurrent ? nativeCameraRead : undefined}
          textureEditor={texturesOpen ? { initialFolder: textureScope.folder, compact, trackRequest: trackReviewRequest,
            onClose: closeTextures, onSaved: saveTextures, onConflict: () => info.refresh() } : undefined} /> :
          <div className="empty-state"><Box size={31} /><h2>{pending(project) ? 'Подготавливаем модель' : '3D-модель пока недоступна'}</h2></div>}
    </ModelWorkspaceLayout>
  </main>;
}

export function CadImport({ projectId, revisionId, focusPartId, account, dark, assignmentsEnabled, trackAssignmentRequest, trackReviewRequest,
  onHome, onModels, onProject, onRevision, onExpired, onSketches, onSketch }: {
  projectId?: string;
  revisionId?: string;
  focusPartId?: string;
  account: ReactNode;
  dark: boolean;
  assignmentsEnabled: boolean;
  trackAssignmentRequest: (signal: AbortSignal) => () => boolean;
  trackReviewRequest: (signal: AbortSignal) => () => boolean;
  onHome: () => void;
  onModels: () => void;
  onProject: (id: string) => void;
  onRevision: (id?: string) => void;
  onExpired: SessionExpired;
  onSketches: () => void;
  onSketch: (projectId: string, revisionId: string) => void;
}) {
  const compact = useMediaQuery('(max-width: 47.99375em)', undefined, { getInitialValueInEffect: false });
  const shortTouchLandscape = useMediaQuery('(pointer: coarse) and (orientation: landscape) and (max-height: 480px)',
    undefined, { getInitialValueInEffect: false });
  const compactActions = compact || shortTouchLandscape;
  const [incoming, setIncoming] = useState<{ projectId: string; textures: TextureFolder }>();
  const previousProject = useRef(projectId);
  useLayoutEffect(() => {
    if (incoming && previousProject.current === incoming.projectId && projectId !== incoming.projectId) setIncoming(undefined);
    previousProject.current = projectId;
  }, [incoming, projectId]);
  return <div className="app-shell cad-shell">
    {!projectId && <header className="cad-header">
      <Brand />
      <Button variant="default" type="button" size="compact-sm" onClick={onHome} leftSection={<ArrowLeft size={16} aria-hidden="true" />}>
        На главную
      </Button>
      {account}
    </header>}
    {projectId ? <CadWorkspace key={projectId} id={projectId} revisionId={revisionId} focusPartId={focusPartId} dark={dark} account={account}
      compact={compact} compactActions={compactActions}
      assignmentsEnabled={assignmentsEnabled} trackAssignmentRequest={trackAssignmentRequest} onModels={onModels}
      incomingTextures={incoming?.projectId === projectId ? incoming.textures : undefined} onTexturesClosed={() => {
        setIncoming(current => current?.projectId === projectId ? undefined : current);
      }}
      trackReviewRequest={trackReviewRequest} onRevision={onRevision} onExpired={onExpired} onSketch={id => onSketch(projectId, id)} /> :
      <CadProjects compact={compact} onProject={onProject} onExpired={onExpired} trackRequest={trackReviewRequest} onSketches={onSketches}
        onBazisImported={(id, textures) => {
          setIncoming(textures?.images.length ? { projectId: id, textures } : undefined);
          onProject(id);
        }} />}
  </div>;
}
