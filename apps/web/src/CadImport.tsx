import { Button, Drawer, Progress } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { ArrowLeft, Box, Download, FileBox, FolderOpen, LoaderCircle, Upload, Users } from 'lucide-react';
import { lazy, Suspense, useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ApiError, errorText } from './api';
import { CadUploadFileMismatch, createCadUploadAttempt, forgetCadUpload, legacyCadUploadSize, maxCadUploadSize,
  supportsResumableCadUpload, uploadCadFile } from './cad-resumable-upload';
import type { CadUploadAttempt, CadUploadProgress } from './cad-resumable-upload';
import { CadShare } from './CadShare';
import { ownerArchivedImage } from './decor-assets';
import type { ArchivedAppearance, DecorChange } from './decor-assets';
import { useArchivedTextures } from './use-decor-images';
import { useOwnerDecor } from './use-owner-decor';
import type { OwnerDecorActions } from './use-owner-decor';
import { ImportMachiningNotice } from './ImportMachiningNotice';
import { ModelAssignments } from './ModelAssignments';
import { MotionSettings } from './MotionSettings';
import type { ImportMotionSetting } from './MotionSettings';
import { useCommentFocus } from './review-comments';
import { OwnerReviewComments } from './ReviewComments';
import { dateLabel, revisionNumber } from './format';
import { Brand } from './ProjectList';
import type { Part, Scene } from './types';
import { loadModelView } from './Workspace';
import { useCadMutation } from './use-cad-mutation';
import { useCadRead } from './use-cad-read';
import type { SessionExpired } from './use-cad-read';
import './cad-import-mantine.css';

type ImportStatus = 'queued' | 'running' | 'ready' | 'failed';
type CadProjectSummary = { id: string; kind: 'import'; name: string; updatedAt: string; status: ImportStatus };
type CadRevision = { id: string; number: number; createdAt: string; sourceName: string; sourceFormat: 'b3d' | 'skp' };
type CadProject = CadProjectSummary & { error: string | null; revisions: CadRevision[] };
type CadRevisionEdit = { kind: 'appearance'; changes: DecorChange[] } |
  { kind: 'motions'; targetId: string; motion: ImportMotionSetting | null };
type OwnerMotionActions = { editable: boolean; busy: boolean;
  onSave: (targetId: string, setting: ImportMotionSetting | null) => Promise<boolean> };

const statusLabels: Record<ImportStatus, string> = {
  queued: 'Ожидает обработки',
  running: 'Готовим 3D-модель',
  ready: 'Модель готова',
  failed: 'Ошибка импорта',
};
const pending = ({ status }: CadProjectSummary) => status === 'queued' || status === 'running';
const hasPending = (projects: CadProjectSummary[]) => projects.some(pending);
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

async function list(signal: AbortSignal) {
  return (await request<{ projects: CadProjectSummary[] }>('/projects', { signal })).projects;
}

type UploadSelection = { attempt: CadUploadAttempt; format: 'B3D' | 'SKP' };
type CadRequestTracker = (signal: AbortSignal) => () => boolean;

function CadUpload({ project, trackRequest, onQueued, onExpired, onConflict, onCancel }: {
  project?: CadProject;
  trackRequest: CadRequestTracker;
  onQueued: (project: CadProject) => void;
  onExpired: SessionExpired;
  onConflict?: () => void;
  onCancel?: () => void;
}) {
  const [selection, setSelection] = useState<UploadSelection>();
  const [progress, setProgress] = useState<CadUploadProgress>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [canRestart, setCanRestart] = useState(false);
  const sending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => sending.current?.abort(), []);

  const baseRevisionId = project?.revisions[0]?.id;
  const projectBusy = !!project && pending(project);
  const resumable = supportsResumableCadUpload();
  const limit = resumable ? maxCadUploadSize : legacyCadUploadSize;
  const limitText = resumable ? '250 МиБ' : '32 МиБ';

  async function send({ attempt }: UploadSelection) {
    if (sending.current || projectBusy) return;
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
      onQueued(next);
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

  const disabled = busy || projectBusy;
  return <form className="stack-form cad-upload" onSubmit={submit}>
    <label>Файл B3D или SKP
      <input type="file" name="file" accept=".b3d,.skp" required disabled={disabled}
        aria-describedby="cad-upload-format" onChange={event => {
          const file = event.target.files?.[0];
          const message = file && (!/\.(?:b3d|skp)$/i.test(file.name)
            ? 'Выберите файл с расширением .b3d или .skp.'
            : !file.size ? 'Файл пуст.' : file.size > limit ? `Выберите файл размером до ${limitText}.` : '');
          setError(message || '');
          setCanRestart(false);
          setProgress(undefined);
          setSelection(file && !message ? {
            attempt: createCadUploadAttempt(file, { projectId: project?.id, baseRevisionId }),
            format: file.name.toLowerCase().endsWith('.skp') ? 'SKP' : 'B3D',
          } : undefined);
        }} />
    </label>
    <p id="cad-upload-format" className="cad-upload-format">БАЗИС-Мебельщик 10.6 или SketchUp · до {limitText}</p>
    {!progress && selection?.attempt.resumed && <p className="cad-upload-format" role="status">
      Найдена незавершённая загрузка этого файла.
    </p>}
    {progress && (progress.phase !== 'legacy' || busy) && <div className="cad-upload-progress">
      {progress.phase !== 'legacy' && <>
        <Progress aria-label="Передано серверу" value={Math.floor(progress.confirmed * 100 / progress.total)} />
        <p className="cad-upload-format">Передано {uploadSize(progress.confirmed)} из {uploadSize(progress.total)}</p>
      </>}
      {busy && <p className="cad-upload-format" role="status">{uploadStatus[progress.phase]}</p>}
    </div>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="cad-actions">
      {onCancel && <button className="button secondary" type="button" disabled={busy} onClick={onCancel}>Отмена</button>}
      {canRestart && <button className="button secondary" type="button" disabled={disabled} onClick={restart}>Загрузить заново</button>}
      <button className="button primary" type="submit" disabled={!selection || disabled || canRestart}>
        {busy ? <LoaderCircle size={16} className="spin" /> : <Upload size={16} />}
        {busy ? 'Загружаем…' : selection ? `Загрузить ${selection.format}` : 'Загрузить файл'}
      </button>
    </div>
  </form>;
}

function CadReadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div className="cad-read-error">
    <p role="alert">{message}</p>
    <button className="button small secondary" type="button" onClick={onRetry}>Обновить</button>
  </div>;
}

function CadProjects({ onProject, onExpired, trackRequest }: {
  onProject: (id: string) => void; onExpired: SessionExpired; trackRequest: CadRequestTracker;
}) {
  const projects = useCadRead(list, hasPending, onExpired);
  return <main className="cad-library scrollable">
    <section className="cad-card" aria-labelledby="cad-upload-title">
      <h1 id="cad-upload-title">Загрузить модель</h1>
      <CadUpload onQueued={project => onProject(project.id)} onExpired={onExpired} trackRequest={trackRequest} />
    </section>
    <section className="cad-card" aria-labelledby="cad-models-title">
      <h2 id="cad-models-title">Загруженные модели</h2>
      {!projects.data && !projects.error && <p className="muted" role="status">Загружаем список…</p>}
      {projects.error && <CadReadError message={projects.error} onRetry={() => projects.refresh()} />}
      {projects.data?.length === 0 && <p className="muted">Здесь появятся загруженные модели.</p>}
      {!!projects.data?.length && <ul className="cad-project-list">
        {projects.data.map(project => <li key={project.id}>
          <button type="button" className="project-item" onClick={() => onProject(project.id)}>
            <span className="project-item-icon"><FileBox size={17} /></span>
            <span className="project-item-content"><strong>{project.name}</strong>
              <small>{statusLabels[project.status]} · {dateLabel(project.updatedAt)}</small>
            </span>
          </button>
        </li>)}
      </ul>}
    </section>
  </main>;
}

function CadRevisionView({ projectId, revision, dark, appearance, motions, onExpired }: {
  projectId: string; revision: CadRevision; dark: boolean; onExpired: SessionExpired;
  appearance?: Omit<OwnerDecorActions, 'mode' | 'saved'>;
  motions?: OwnerMotionActions;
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
  const [motionPart, setMotionPart] = useState<Part>();
  const commentView = useCommentFocus();
  const loading = <div className="empty-state" role="status"><LoaderCircle size={26} className="spin" />Открываем 3D…</div>;
  if (model.error) return <CadReadError message={model.error} onRetry={() => model.refresh()} />;
  if (!model.data) return loading;
  return <>
    <OwnerReviewComments projectId={projectId} revisionId={revision.id} onFocus={commentView.focus} onExpired={onExpired} />
    <ImportMachiningNotice scene={model.data} />
    {archive.error && <CadReadError message={archive.error} onRetry={() => archive.refresh()} />}
    {base.failed && <CadReadError message="Не удалось показать сохранённые декоры." onRetry={base.retry} />}
    {model.data.materials.some(material => material.appearanceEstimate) &&
      <p className="cad-status" role="status">Материалы без исходных данных о цвете или текстуре показаны в приблизительных цветах.</p>}
    <Suspense fallback={loading}>
      <ModelView revision={{ ...revision, scene: model.data, glb: { url: `/api/web/cad${assetPath(projectId, revision.id, 'glb')}` } }}
        dark={dark} allowLegacyMaterials={false} reviewAppearance={editor.reviewAppearance}
        onMotionSettings={motions?.editable && !motions.busy && !editor.panel ? setMotionPart : undefined}
        reviewComment={{ active: commentView.active }} />
    </Suspense>
    {editor.panel}
    {motions?.editable && motionPart && <MotionSettings part={motionPart} scene={model.data}
      busy={motions.busy} onSave={motions.onSave} onClose={() => setMotionPart(undefined)} />}
  </>;
}

function noPoll() { return false; }

function CadWorkspace({ id, revisionId, dark, compact, assignmentsEnabled, trackAssignmentRequest, trackReviewRequest, onModels, onRevision, onExpired }: {
  id: string; revisionId?: string; dark: boolean; compact: boolean; assignmentsEnabled: boolean;
  trackAssignmentRequest: (signal: AbortSignal) => () => boolean;
  trackReviewRequest: (signal: AbortSignal) => () => boolean;
  onModels: () => void;
  onRevision: (revisionId?: string) => void; onExpired: SessionExpired;
}) {
  const read = useCallback(async (signal: AbortSignal) =>
    (await request<{ project: CadProject }>(projectPath(id), { signal })).project, [id]);
  const info = useCadRead(read, pending, onExpired);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsTrigger = useRef<HTMLButtonElement>(null);
  const [assignmentOpenFor, setAssignmentOpenFor] = useState<string>();
  const [savedRevision, setSavedRevision] = useState<{ kind: CadRevisionEdit['kind']; number: number }>();
  const mutation = useCadMutation(onExpired);
  const project = info.data;
  const latest = project?.revisions[0];
  const selectedRevision = revisionId === undefined ? latest : project?.revisions.find(item => item.id === revisionId);
  const assignmentRevision = assignmentsEnabled && project?.kind === 'import' ? selectedRevision : undefined;
  const assignmentScope = assignmentRevision && `${assignmentRevision.id}/${revisionId ?? ''}`;
  if (assignmentOpenFor && assignmentOpenFor !== assignmentScope) setAssignmentOpenFor(undefined);
  if (!project) return <main className="cad-workspace workspace">
    {info.error ? <CadReadError message={info.error} onRetry={() => info.refresh()} /> :
      <div className="empty-state" role="status"><LoaderCircle className="spin" size={27} />Загружаем модель…</div>}
  </main>;
  const revision = selectedRevision ?? latest;
  const isCurrent = !!revision && revision.id === latest?.id;
  const editable = isCurrent && !pending(project) && !uploadOpen;

  async function saveRevision({ kind, ...update }: CadRevisionEdit) {
    if (!editable || !revision || mutation.busy) return false;
    const payload = { baseRevisionId: revision.id, ...update };
    const next = await mutation.save(payload, (key, signal) => request<{ project: CadProject }>(`${projectPath(id)}/${kind}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(payload), signal,
    }));
    if (!next) return false;
    info.refresh(next.project);
    onRevision();
    const number = next.project.revisions[0]?.number;
    if (number !== undefined) setSavedRevision({ kind, number });
    return true;
  }

  async function saveMotion(targetId: string, motion: ImportMotionSetting | null) {
    try { return await saveRevision({ kind: 'motions', targetId, motion }); }
    catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) info.refresh();
      throw failure;
    }
  }
  const actions = <div className="cad-actions">
    {revision && <>
      <select className="cad-revision" aria-label="Редакция" disabled={mutation.busy} value={revision.id} onChange={event => {
        setToolsOpen(false);
        onRevision(event.target.value === latest?.id ? undefined : event.target.value);
      }}>
        {project.revisions.map(item => <option key={item.id} value={item.id}>Редакция {revisionNumber(item.number)}</option>)}
      </select>
      <a className="button secondary" href={`/api/web/cad${assetPath(id, revision.id, 'source')}`} download={revision.sourceName}>
        <Download size={16} />Скачать исходник
      </a>
    </>}
    {!uploadOpen && <button className="button secondary" type="button" disabled={pending(project) || mutation.busy}
      onClick={() => { setToolsOpen(false); setUploadOpen(true); }}><Upload size={16} />Загрузить редакцию</button>}
    {assignmentRevision && <Button variant="default" type="button" className="cad-assignment-open"
      leftSection={<Users size={16} aria-hidden="true" />} onClick={() => {
        setToolsOpen(false);
        setAssignmentOpenFor(assignmentScope);
      }}>Назначения сборщиков</Button>}
  </div>;
  const mobileActions = (share: ReactNode) => <Drawer opened={toolsOpen} onClose={() => setToolsOpen(false)}
    title="Действия модели" position="bottom" keepMounted radius="lg" classNames={{ content: 'cad-import-tools' }}
    closeButtonProps={{ 'aria-label': 'Закрыть' }}>
    {actions}
    {share}
    <Button variant="subtle" type="button" leftSection={<FolderOpen size={16} aria-hidden="true" />} onClick={onModels}>
      Загруженные модели
    </Button>
  </Drawer>;
  return <main className="cad-workspace workspace">
    <div className={compact ? 'cad-project-heading cad-import-compact-heading' : 'cad-project-heading'}>
      <div>
        <h1>{project.name}</h1>
        {revision && <p className="muted">{revision.sourceName}</p>}
      </div>
      {compact ? <Button ref={toolsTrigger} variant="default" size="sm" type="button" aria-label="Действия модели" onClick={() => setToolsOpen(true)}>
        Действия
      </Button> : actions}
    </div>
    {revision ? <CadShare projectId={id} revisionId={revision.id} selectedRevisionNumber={revision.number} onExpired={onExpired}
      trackReviewRequest={trackReviewRequest} originalDownloadAvailable
      renderContainer={compact ? mobileActions : undefined} /> : compact && mobileActions(null)}
    {assignmentRevision && assignmentOpenFor === assignmentScope &&
      <ModelAssignments key={assignmentScope} projectId={id} revision={assignmentRevision} trackRequest={trackAssignmentRequest}
        onExpired={onExpired} onClose={() => {
          setAssignmentOpenFor(undefined);
          toolsTrigger.current?.focus({ preventScroll: true });
        }} />}
    {pending(project) && <div className="cad-status" role="status"><LoaderCircle size={15} className="spin" />{statusLabels[project.status]}</div>}
    {project.status === 'failed' && <p className="cad-status cad-import-error" role="alert">{project.error || 'Не удалось подготовить 3D-модель.'}</p>}
    {savedRevision && revision?.number === savedRevision.number && <p className="cad-status" role="status">
      {savedRevision.kind === 'motions' ? 'Движение сохранено' : 'Декоры сохранены'} в редакции {revisionNumber(savedRevision.number)}.
    </p>}
    {info.error && <CadReadError message={info.error} onRetry={() => info.refresh()} />}
    {uploadOpen && <CadUpload project={project} onExpired={onExpired} trackRequest={trackReviewRequest}
      onCancel={() => setUploadOpen(false)} onConflict={() => info.refresh()}
      onQueued={next => { info.refresh(next); setUploadOpen(false); onRevision(); }} />}
    <section className="workspace-panel cad-review-view" aria-label="Просмотр модели">
      {revision ? <CadRevisionView key={revision.id} projectId={id} revision={revision} dark={dark} onExpired={onExpired}
        appearance={isCurrent ? { editable, busy: mutation.busy,
          onSave: changes => saveRevision({ kind: 'appearance', changes }), onStale: () => info.refresh() } : undefined}
        motions={isCurrent ? { editable, busy: mutation.busy, onSave: saveMotion } : undefined} /> :
        <div className="empty-state"><Box size={31} /><h2>{pending(project) ? 'Подготавливаем модель' : '3D-модель пока недоступна'}</h2></div>}
    </section>
  </main>;
}

export function CadImport({ projectId, revisionId, account, dark, assignmentsEnabled, trackAssignmentRequest, trackReviewRequest,
  onHome, onModels, onProject, onRevision, onExpired }: {
  projectId?: string;
  revisionId?: string;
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
}) {
  const compact = useMediaQuery('(max-width: 47.99375em)', undefined, { getInitialValueInEffect: false });
  return <div className="app-shell cad-shell">
    {(!compact || !projectId) && <header className="cad-header">
      <Brand />
      <button className="button secondary" type="button" onClick={projectId ? onModels : onHome}>
        {projectId ? <FolderOpen size={16} /> : <ArrowLeft size={16} />}{projectId ? 'Загруженные модели' : 'На главную'}
      </button>
      {account}
    </header>}
    {projectId ? <CadWorkspace key={projectId} id={projectId} revisionId={revisionId} dark={dark} compact={compact}
      assignmentsEnabled={assignmentsEnabled} trackAssignmentRequest={trackAssignmentRequest} onModels={onModels}
      trackReviewRequest={trackReviewRequest} onRevision={onRevision} onExpired={onExpired} /> :
      <CadProjects onProject={onProject} onExpired={onExpired} trackRequest={trackReviewRequest} />}
  </div>;
}
