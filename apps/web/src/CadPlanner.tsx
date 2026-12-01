import { ArrowLeft, Box, DoorClosed, FolderOpen, History, Layers3, LoaderCircle, Sparkles, SquareDashed, Trash2 } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { actionKey, ApiError, errorText, unconfirmedResponse } from './api';
import { dateLabel, millimetres, revisionNumber } from './format';
import { plannerApi } from './planner-api';
import { listPlannerTemplates, PlannerCatalog } from './PlannerCatalog';
import { PlannerBlockFields } from './PlannerBlockFields';
import { PlannerDownload } from './PlannerDownload';
import { CadShare } from './CadShare';
import { Dialog } from './Dialog';
import { PlannerReviewAppearance } from './PlannerReviewAppearance';
import { PlannerKitchenAssistant, validKitchenCandidate } from './PlannerKitchenAssistant';
import { PlannerResizeAssistant, validResizeCandidate } from './PlannerResizeAssistant';
import { useCommentFocus } from './review-comments';
import { OwnerReviewComments } from './ReviewComments';
import { blockFitsRoom, blockTemplate, maxPlannerBlocks, newBlock, readBlockDraft, toBlockDraft } from './planner-blocks';
import type { BlockDraft } from './planner-blocks';
import type { PlannerBlockInstance } from '../../../packages/web-model/src/planner-layout-types';
import type { PlannerCatalogChoice } from './PlannerCatalog';
import type { PlannerKitchenCandidate, PlannerProject, PlannerResizeCandidate, PlannerReviewSelection, PlannerRevisionInfo } from './planner-api';
import { defaultRoom, dimensionFields, newOpening, offsetOrigins, openingFields, openingLabels, readRoom, toRoomDraft, wallNames } from './planner-room-form';
import type { OpeningDraft, OpeningKind, RoomDraft, Wall } from './planner-room-form';
import { Brand } from './ProjectList';
import { RoomPlan } from './RoomPlan';
import { useCadRead } from './use-cad-read';
import type { SessionExpired } from './use-cad-read';
import { loadModelView } from './Workspace';

type View = 'plan' | 'model';
type AssistantTarget = { kind: 'resize'; revisionId: string; blockId: string } | { kind: 'kitchen'; revisionId: string };
const ModelView = lazy(loadModelView);
const noPoll = () => false;

function useSave(onExpired: SessionExpired) {
  const running = useRef<AbortController | null>(null);
  const last = useRef<{ payload: string; key: string } | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  useEffect(() => () => running.current?.abort(), []);

  async function save<T>(payload: unknown, send: (key: string, signal: AbortSignal) => Promise<T>) {
    if (running.current) return;
    const controller = new AbortController();
    const signature = JSON.stringify(payload);
    const key = last.current?.payload === signature ? last.current.key : actionKey();
    last.current = { payload: signature, key };
    running.current = controller;
    setBusy(true);
    try {
      const result = await send(key, controller.signal);
      if (controller.signal.aborted) return;
      last.current = undefined;
      return result;
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (!unconfirmedResponse(failure)) last.current = undefined;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else throw failure;
    } finally {
      running.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return { busy, save };
}

function RoomDimensions({ draft, onChange, disabled }: {
  draft: RoomDraft;
  onChange: (draft: RoomDraft) => void;
  disabled: boolean;
}) {
  return <div className="planner-dimension-fields">
    {dimensionFields.map(({ id, label, min, max }) => <label key={id}>{label}
      <input type="number" inputMode="decimal" step="any" min={min} max={max} value={draft[id]}
        disabled={disabled} required onChange={event => onChange({ ...draft, [id]: event.target.value })} />
    </label>)}
  </div>;
}

function fieldsError(parsed: ReturnType<typeof readRoom>) {
  if (parsed.success) return '';
  const issue = parsed.error.issues[0];
  return issue?.code === 'custom' ? issue.message : 'Проверьте размеры помещения и проёмов.';
}

function PlannerLoadError({ error, onRetry }: { error: string; onRetry: () => void }) {
  return <div className="cad-read-error">
    <p role="alert">{error}</p>
    <button className="button small secondary" type="button" onClick={onRetry}>Обновить</button>
  </div>;
}

function PlannerLibrary({ onProject, onExpired }: { onProject: (id: string) => void; onExpired: SessionExpired }) {
  const projects = useCadRead(plannerApi.list, noPoll, onExpired);
  const [name, setName] = useState('');
  const [draft, setDraft] = useState(() => toRoomDraft(defaultRoom));
  const [error, setError] = useState('');
  const mutation = useSave(onExpired);

  async function create(event: FormEvent) {
    event.preventDefault();
    const parsed = readRoom(draft);
    if (!name.trim() || !parsed.success) return;
    setError('');
    try {
      const payload = { name: name.trim(), room: parsed.data };
      const project = await mutation.save(payload, (key, signal) => plannerApi.create(payload, key, signal));
      if (project) onProject(project.id);
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  const parsed = readRoom(draft);
  return <main className="cad-library scrollable">
    <section className="cad-card" aria-labelledby="create-planner-title">
      <h1 id="create-planner-title">План помещения</h1>
      <form className="stack-form" onSubmit={create}>
        <label>Название помещения
          <input required value={name} onChange={event => setName(event.target.value)} maxLength={120} disabled={mutation.busy} />
        </label>
        <p className="muted planner-units">Внутренние размеры в миллиметрах</p>
        <RoomDimensions draft={draft} onChange={setDraft} disabled={mutation.busy} />
        {(!parsed.success || error) && <p className="form-error" role="alert">{error || fieldsError(parsed)}</p>}
        <button className="button primary" type="submit" disabled={!name.trim() || !parsed.success || mutation.busy}>
          {mutation.busy && <LoaderCircle size={16} className="spin" />}Создать помещение
        </button>
      </form>
    </section>
    <section className="cad-card" aria-labelledby="planner-library-title">
      <h2 id="planner-library-title">Сохранённые помещения</h2>
      {!projects.data && !projects.error && <p role="status" className="muted">Загружаем помещения…</p>}
      {projects.error && <PlannerLoadError error={projects.error} onRetry={() => projects.refresh()} />}
      {projects.data?.length === 0 && <p className="muted">Здесь появятся сохранённые помещения.</p>}
      <ul className="cad-project-list">
        {projects.data?.map(project => <li key={project.id}>
          <button type="button" className="project-item" onClick={() => onProject(project.id)}>
            <span className="project-item-icon"><Box size={17} /></span>
            <span className="project-item-content"><strong>{project.name}</strong><small>{dateLabel(project.updatedAt)}</small></span>
          </button>
        </li>)}
      </ul>
    </section>
  </main>;
}

function OpeningFields({ opening, name, selected, disabled, onChange, onRemove }: {
  opening: OpeningDraft;
  name: string;
  selected: boolean;
  disabled: boolean;
  onChange: (opening: OpeningDraft) => void;
  onRemove: () => void;
}) {
  return <fieldset className="planner-opening-fields" data-selected={selected} id={`opening-${opening.id}`} disabled={disabled}>
    <legend>{name}</legend>
    <label>Стена
      <select value={opening.wall} onChange={event => onChange({ ...opening, wall: event.target.value as Wall })}>
        {(Object.keys(wallNames) as Wall[]).map(wall => <option value={wall} key={wall}>{wallNames[wall]}</option>)}
      </select>
    </label>
    <p className="muted">{offsetOrigins[opening.wall]}</p>
    <div className="planner-dimension-fields">
      {openingFields.map(({ id, label, min }) => <label key={id}>{label}
        <input type="number" inputMode="decimal" step="any" min={min} required value={opening[id]}
          readOnly={opening.kind === 'door' && id === 'bottomMm'}
          onChange={event => onChange({ ...opening, [id]: event.target.value })} />
      </label>)}
    </div>
    <button className="button small secondary" type="button" aria-label={`Удалить проём ${name}`} onClick={onRemove}>
      <Trash2 size={15} />Удалить проём
    </button>
  </fieldset>;
}

function PlannerRevisionModel({ projectId, revision, dark, showComments, onExpired }: {
  projectId: string;
  revision: PlannerRevisionInfo;
  dark: boolean;
  showComments: boolean;
  onExpired: SessionExpired;
}) {
  const read = useCallback((signal: AbortSignal) => plannerApi.scene(projectId, revision.id, signal), [projectId, revision.id]);
  const model = useCadRead(read, noPoll, onExpired);
  const commentView = useCommentFocus();
  const loading = <div className="empty-state" role="status"><LoaderCircle size={27} className="spin" />Открываем 3D…</div>;
  return <>
    {showComments && <OwnerReviewComments projectId={projectId} revisionId={revision.id}
      onFocus={commentView.focus} onExpired={onExpired} />}
    {model.error ? <PlannerLoadError error={model.error} onRetry={() => model.refresh()} /> :
      model.data ? <Suspense fallback={loading}>
        <ModelView revision={{ id: revision.id, number: revision.number, createdAt: revision.createdAt,
          scene: model.data, glb: { url: plannerApi.glb(projectId, revision.id) } }} dark={dark} allowLegacyMaterials={false}
          showOverallDimensions={false} reviewComment={{ active: commentView.active }} />
      </Suspense> : loading}
  </>;
}

function PlannerModel({ project, dark, onExpired }: { project: PlannerProject; dark: boolean; onExpired: SessionExpired }) {
  const { id, revision } = project;
  const { widthMm, depthMm, heightMm } = revision.snapshot.room;
  return <>
    <p className="planner-interior" aria-label="Внутренние размеры помещения"
      data-room-width={widthMm} data-room-depth={depthMm} data-room-height={heightMm}>
      Внутренние размеры {millimetres(widthMm)} × {millimetres(depthMm)} × {millimetres(heightMm)} мм
    </p>
    <PlannerRevisionModel projectId={id} revision={revision} dark={dark} onExpired={onExpired} showComments={!!revision.snapshot.blocks?.length} />
  </>;
}

function PlannerReviewHistory({ projectId, revisions, error, dark, onRetry, onClose, onExpired }: {
  projectId: string;
  revisions?: PlannerRevisionInfo[];
  error: string;
  dark: boolean;
  onRetry: () => void;
  onClose: () => void;
  onExpired: SessionExpired;
}) {
  const [picked, setPicked] = useState<string>();
  const revision = revisions?.find(item => item.id === picked) ?? revisions?.[0];
  return <Dialog wide title="История обзоров" onClose={onClose}>
    <div className="planner-history">
      {error ? <PlannerLoadError error={error} onRetry={onRetry} /> :
        !revisions ? <div className="empty-state" role="status"><LoaderCircle size={25} className="spin" />Загружаем редакции…</div> :
        !revision ? <p className="empty-state">У проекта пока нет опубликованных редакций.</p> : <>
          <label className="planner-history-picker">Редакция обзора
            <select className="cad-revision" value={revision.id} onChange={event => setPicked(event.target.value)}>
              {revisions.map(item => <option key={item.id} value={item.id}>
                Редакция {revisionNumber(item.number)} · {dateLabel(item.createdAt)}
              </option>)}
            </select>
          </label>
          <div className="workspace-panel cad-review-view planner-history-view">
            <PlannerRevisionModel key={revision.id} projectId={projectId} revision={revision} dark={dark} showComments onExpired={onExpired} />
          </div>
        </>}
    </div>
  </Dialog>;
}

function PlannerConflict({ projectId, furniture, onResolve, onExpired }: {
  projectId: string;
  furniture: boolean;
  onResolve: (project: PlannerProject, keepDraft: boolean) => void;
  onExpired: SessionExpired;
}) {
  const read = useCallback((signal: AbortSignal) => plannerApi.project(projectId, signal), [projectId]);
  const latest = useCadRead(read, noPoll, onExpired);
  const current = latest.data;
  return <div className="planner-conflict">
    <p role="status">Помещение обновили в другой вкладке. {furniture ?
      'Планировка и блоки сохранены в черновике.' : 'Ваши размеры сохранены в черновике.'}</p>
    {latest.error && <PlannerLoadError error={latest.error} onRetry={() => latest.refresh()} />}
    {!current && !latest.error && <p className="muted">Загружаем последнюю редакцию…</p>}
    {current && <div className="cad-actions">
      <button className="button small secondary" type="button" onClick={() => onResolve(current, false)}>Загрузить последнюю редакцию</button>
      <button className="button small secondary" type="button" onClick={() => onResolve(current, true)}>
        {furniture ? 'Продолжить с моим черновиком' : 'Продолжить с моими размерами'}
      </button>
    </div>}
  </div>;
}

function PlannerEditor({ initial, dark, onExpired }: { initial: PlannerProject; dark: boolean; onExpired: SessionExpired }) {
  const [project, setProject] = useState(initial);
  const [draft, setDraft] = useState(() => toRoomDraft(initial.revision.snapshot.room));
  const [blockDrafts, setBlockDrafts] = useState(() => (initial.revision.snapshot.blocks ?? []).map(toBlockDraft));
  const [selectedBlock, setSelectedBlock] = useState<string>();
  const [assistantTarget, setAssistantTarget] = useState<AssistantTarget>();
  const [view, setView] = useState<View>('plan');
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [catalogChoice, setCatalogChoice] = useState<PlannerCatalogChoice>();
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [appearanceRevision, setAppearanceRevision] = useState<number>();
  const [conflict, setConflict] = useState(false);
  const mutation = useSave(onExpired);
  const readReviewed = useCallback((signal: AbortSignal) => plannerApi.reviewedRevisions(project.id, signal),
    [project.id, project.revision.id]);
  const reviewed = useCadRead(readReviewed, noPoll, onExpired);
  const catalogue = useCadRead(listPlannerTemplates, noPoll, onExpired, catalogOpen || assistantTarget?.kind === 'kitchen' || blockDrafts.length > 0);
  const parsed = useMemo(() => readRoom(draft), [draft]);
  const blocks = useMemo(() => blockDrafts.map(readBlockDraft), [blockDrafts]);
  const originalBlocks = useMemo(() => (project.revision.snapshot.blocks ?? []).map(block => readBlockDraft(toBlockDraft(block))),
    [project.revision]);
  const blockErrors = blocks.map(block => blockFitsRoom(parsed.success ? parsed.data : undefined, block, catalogue.data));
  const blocksValid = !blockErrors.some(Boolean);
  const parsedCurrent = useMemo(() => readRoom(toRoomDraft(project.revision.snapshot.room)), [project.revision]);
  const changed = !parsed.success || !parsedCurrent.success || JSON.stringify(parsed.data) !== JSON.stringify(parsedCurrent.data) ||
    JSON.stringify(blocks) !== JSON.stringify(originalBlocks);
  const savedChoice = project.revision.snapshot.blocks?.find(block => block.id === selectedBlock);
  const canAsk = !changed && !mutation.busy && !conflict;
  const activeAssistant = !!assistantTarget && !changed && !conflict && assistantTarget.revisionId === project.revision.id &&
    (assistantTarget.kind === 'kitchen' || assistantTarget.blockId === savedChoice?.id);
  const activeResize = activeAssistant && assistantTarget.kind === 'resize';
  const activeKitchen = activeAssistant && assistantTarget.kind === 'kitchen';

  useEffect(() => {
    if (assistantTarget && !activeAssistant) setAssistantTarget(undefined);
  }, [activeAssistant, assistantTarget]);

  function openResize() {
    if (!savedChoice || !canAsk) return;
    setAssistantTarget({ kind: 'resize', revisionId: project.revision.id, blockId: savedChoice.id });
  }

  function openKitchen() {
    if (!canAsk) return;
    setAssistantTarget({ kind: 'kitchen', revisionId: project.revision.id });
  }

  function change(next: RoomDraft) {
    setDraft(next);
    setSaved(false);
    setError('');
  }

  function addOpening(kind: OpeningKind) {
    if (draft.openings.length >= 64) return;
    const opening = newOpening(kind, draft);
    change({ ...draft, openings: [...draft.openings, opening] });
    setSelectedBlock(undefined);
    setSelected(opening.id);
    setView('plan');
  }

  function changeOpening(id: string, next?: OpeningDraft) {
    change({ ...draft, openings: draft.openings.flatMap(opening => opening.id === id ? next ? [next] : [] : [opening]) });
    if (!next && selected === id) setSelected(undefined);
  }

  function chooseOpening(id: string) {
    setSelectedBlock(undefined);
    setSelected(id);
    document.getElementById(`opening-${id}`)?.querySelector('select')?.focus();
  }

  function markBlock(id: string) {
    setSelected(undefined);
    setSelectedBlock(id);
  }

  function chooseBlock(id: string) {
    markBlock(id);
    document.getElementById(`block-${id}`)?.querySelector('select')?.focus();
  }

  function appendBlock(choice: PlannerCatalogChoice) {
    if (mutation.busy || blockDrafts.length >= maxPlannerBlocks || !catalogue.data) return;
    const block = newBlock(choice, catalogue.data, blocks, parsed.success ? parsed.data : undefined);
    setBlockDrafts(previous => [...previous, block]);
    markBlock(block.id);
    setSaved(false);
    setError('');
    setView('plan');
    setCatalogOpen(false);
  }

  function changeBlock(id: string, next?: BlockDraft) {
    setBlockDrafts(previous => previous.flatMap(block => block.id === id ? next ? [next] : [] : [block]));
    if (!next && selectedBlock === id) setSelectedBlock(undefined);
    setSaved(false);
    setError('');
  }

  function moveBlock(id: string, offsetMm: number) {
    setBlockDrafts(previous => previous.map(block => block.id === id ? { ...block, offsetMm: String(offsetMm) } : block));
    setSaved(false);
    setError('');
  }

  useEffect(() => {
    if (selectedBlock) document.getElementById(`block-${selectedBlock}`)?.scrollIntoView({ block: 'nearest' });
  }, [selectedBlock]);

  useEffect(() => {
    if (selected) document.getElementById(`opening-${selected}`)?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  function acceptPlan(result: PlannerProject) {
    setProject(result);
    setAppearanceRevision(undefined);
    setDraft(toRoomDraft(result.revision.snapshot.room));
    setBlockDrafts((result.revision.snapshot.blocks ?? []).map(toBlockDraft));
    setSaved(true);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (conflict || !changed || !parsed.success || !blocksValid) return;
    setError('');
    setSaved(false);
    try {
      const validBlocks = blocks.filter((block): block is PlannerBlockInstance => !!block);
      const payload = { baseRevisionId: project.revision.id, room: parsed.data, blocks: validBlocks };
      const result = await mutation.save(payload, (key, signal) => plannerApi.save(project.id, payload, key, signal));
      if (!result) return;
      acceptPlan(result);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) setConflict(true);
      else setError(errorText(failure));
    }
  }

  async function applySuggestedBlocks(nextBlocks: PlannerBlockInstance[]) {
    const payload = { baseRevisionId: project.revision.id, room: project.revision.snapshot.room, blocks: nextBlocks };
    const result = await mutation.save(payload, (key, signal) => plannerApi.save(project.id, payload, key, signal));
    if (!result) return false;
    acceptPlan(result);
    setAssistantTarget(undefined);
    return true;
  }

  async function applyResize(proposal: PlannerResizeCandidate) {
    if (!activeResize || !savedChoice || mutation.busy) return;
    if (!validResizeCandidate(proposal, project, savedChoice)) {
      throw new ApiError(409, 'Предложение устарело.');
    }
    await applySuggestedBlocks(proposal.blocks);
  }

  async function applyKitchen(proposal: PlannerKitchenCandidate) {
    if (!activeKitchen || mutation.busy) return;
    if (!validKitchenCandidate(proposal, project)) throw new ApiError(409, 'Предложение устарело.');
    if (await applySuggestedBlocks(proposal.blocks)) setSelectedBlock(undefined);
  }

  async function applyAppearance(selection: PlannerReviewSelection) {
    if (mutation.busy || conflict || selection.revisionId !== project.revision.id) return;
    const payload = {
      baseRevisionId: project.revision.id, reviewId: selection.reviewId, appearanceVersion: selection.appearanceVersion,
    };
    const result = await mutation.save(payload, (key, signal) => plannerApi.applyReviewAppearance(project.id, payload, key, signal));
    if (!result) return;
    setProject(result);
    setSaved(false);
    setError('');
    setAppearanceRevision(result.revision.number);
  }

  function resolveConflict(latest: PlannerProject, keepDraft: boolean) {
    setProject(latest);
    setAppearanceRevision(undefined);
    if (!keepDraft) {
      setDraft(toRoomDraft(latest.revision.snapshot.room));
      setBlockDrafts((latest.revision.snapshot.blocks ?? []).map(toBlockDraft));
      setSelected(undefined);
      setSelectedBlock(undefined);
    }
    setConflict(false);
    setError('');
  }

  const names = openingLabels(draft.openings);
  const plotted = blocks.flatMap((block, index) => block ? [{ block, number: index + 1, invalid: !!blockErrors[index] }] : []);
  return <main className="cad-workspace workspace">
    <div className="cad-project-heading">
      <div>
        <h1>{project.name}</h1>
        <p className="muted">Редакция {revisionNumber(project.revision.number)}{changed && ' · Есть несохранённые изменения'}</p>
      </div>
      <div className="cad-actions">
        <div className="cad-actions planner-view-toggle" role="tablist" aria-label="Вид помещения" onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const selector = event.key === 'Home' ? '#planner-tab-plan' :
            event.key === 'End' ? '#planner-tab-model' : '[aria-selected="false"]';
          const tab = event.currentTarget.querySelector<HTMLButtonElement>(selector);
          tab?.focus();
          tab?.click();
        }}>
          <button className="button secondary" type="button" role="tab" id="planner-tab-plan" tabIndex={view === 'plan' ? 0 : -1}
            aria-selected={view === 'plan'} aria-controls="planner-view" onClick={() => setView('plan')}>2D</button>
          <button className="button secondary" type="button" role="tab" id="planner-tab-model" tabIndex={view === 'model' ? 0 : -1}
            aria-selected={view === 'model'} aria-controls="planner-view" onClick={() => setView('model')}>3D</button>
        </div>
        <button className="button secondary" type="button" onClick={() => setCatalogOpen(true)}>
          <Layers3 size={16} />Каталог блоков
        </button>
        <button className="button secondary" type="button" disabled={!canAsk} onClick={openKitchen}
          title={changed ? 'Сохраните планировку, чтобы запросить предложение.' : undefined}>
          <Sparkles size={16} />Спроектировать кухню с ИИ
        </button>
        <PlannerDownload project={project} dirty={changed} onExpired={onExpired} />
        <button className="button primary" type="submit" form="planner-room-fields" disabled={!changed || !parsed.success || !blocksValid || mutation.busy || conflict}>
          {mutation.busy && <LoaderCircle size={16} className="spin" />}Сохранить помещение
        </button>
      </div>
    </div>
    <div className="planner-sharing">
      <CadShare projectId={project.id} revisionId={project.revision.id} onPublished={() => reviewed.refresh()}
        canPublish={!!project.revision.snapshot.blocks?.length} onExpired={onExpired} />
      {(!!project.revision.snapshot.blocks?.length || !!reviewed.data?.length || !!reviewed.error) &&
        <button className="button small secondary planner-history-button" type="button" onClick={() => {
          reviewed.refresh();
          setHistoryOpen(true);
        }}><History size={15} />История обзоров</button>}
    </div>
    {!!project.revision.snapshot.blocks?.length &&
      <PlannerReviewAppearance key={project.revision.id} project={project} disabled={mutation.busy || conflict}
        onApply={applyAppearance} onStaleBase={() => setConflict(true)} onExpired={onExpired} />}
    {(saved || appearanceRevision !== undefined || !parsed.success || error || conflict) && <div className="planner-messages">
      {saved && <p className="muted" role="status">Помещение сохранено.</p>}
      {appearanceRevision !== undefined && <p className="muted" role="status">Декоры применены к редакции {revisionNumber(appearanceRevision)}.</p>}
      {(!parsed.success || error) && <p className="form-error" role="alert">{error || fieldsError(parsed)}</p>}
      {conflict && <PlannerConflict projectId={project.id} furniture={blockDrafts.length > 0 || originalBlocks.length > 0}
        onResolve={resolveConflict} onExpired={onExpired} />}
    </div>}
    <div className="planner-editor">
      <form id="planner-room-fields" className="stack-form planner-fields scrollable" onSubmit={save} aria-label="Параметры помещения">
        <h2>Размеры, мм</h2>
        <RoomDimensions draft={draft} onChange={change} disabled={mutation.busy} />
        <h2>Проёмы</h2>
        <div className="cad-actions">
          <button className="button small secondary" type="button" disabled={mutation.busy || draft.openings.length >= 64} onClick={() => addOpening('door')}>
            <DoorClosed size={15} />Добавить дверь
          </button>
          <button className="button small secondary" type="button" disabled={mutation.busy || draft.openings.length >= 64} onClick={() => addOpening('window')}>
            <SquareDashed size={15} />Добавить окно
          </button>
        </div>
        {draft.openings.map(opening => <OpeningFields key={opening.id} opening={opening} name={names.get(opening.id) ?? ''}
          selected={selected === opening.id} disabled={mutation.busy}
          onChange={next => changeOpening(opening.id, next)} onRemove={() => changeOpening(opening.id)} />)}
        <h2>Мебель</h2>
        {!blockDrafts.length && <p className="muted planner-no-blocks">Добавьте блок из каталога.</p>}
        {blockDrafts.map((block, index) => <PlannerBlockFields key={block.id} block={block} number={index + 1}
          template={blockTemplate(block, catalogue.data)} error={blockErrors[index]} disabled={mutation.busy}
          selected={selectedBlock === block.id} onSelect={() => markBlock(block.id)}
          onChange={next => changeBlock(block.id, next)} onRemove={() => changeBlock(block.id)}
          onResize={savedChoice?.id === block.id ? openResize : undefined}
          canResize={canAsk} needsSave={changed} />)}
      </form>
      <section id="planner-view" className="workspace-panel planner-view cad-review-view" role="tabpanel" aria-labelledby={`planner-tab-${view}`}>
        {view === 'plan' ? parsed.success ? <RoomPlan room={parsed.data} selected={selected} onSelect={chooseOpening}
          blocks={plotted} selectedBlock={selectedBlock} onSelectBlock={chooseBlock} onMoveBlock={mutation.busy ? undefined : moveBlock} /> :
          <div className="empty-state"><p>{fieldsError(parsed)}</p></div> : <>
          {changed && <p className="cad-status">Показана сохранённая редакция. Сохраните изменения, чтобы обновить 3D.</p>}
          <PlannerModel key={project.revision.id} project={project} dark={dark} onExpired={onExpired} />
        </>}
      </section>
    </div>
    {catalogOpen && <PlannerCatalog templates={catalogue.data} error={catalogue.error} initial={catalogChoice} dark={dark}
      canAdd={!mutation.busy && blockDrafts.length < maxPlannerBlocks} onChoice={setCatalogChoice} onAdd={appendBlock}
      onClose={() => setCatalogOpen(false)} onRetry={() => catalogue.refresh()} onExpired={onExpired} />}
    {activeResize && savedChoice && <PlannerResizeAssistant project={project} block={savedChoice}
      label={[`Блок ${blockDrafts.findIndex(block => block.id === savedChoice.id) + 1}`, blockTemplate(savedChoice, catalogue.data)?.name]
        .filter(Boolean).join(' · ')}
      applying={mutation.busy} onApply={applyResize} onClose={() => setAssistantTarget(undefined)}
      onStale={() => { setAssistantTarget(undefined); setConflict(true); }} onExpired={onExpired} />}
    {activeKitchen && <PlannerKitchenAssistant project={project} templates={catalogue.data}
      applying={mutation.busy} onApply={applyKitchen} onClose={() => setAssistantTarget(undefined)}
      onStale={() => { setAssistantTarget(undefined); setConflict(true); }} onExpired={onExpired} />}
    {historyOpen && <PlannerReviewHistory projectId={project.id} revisions={reviewed.data} error={reviewed.error} dark={dark}
      onRetry={() => reviewed.refresh()} onClose={() => setHistoryOpen(false)} onExpired={onExpired} />}
  </main>;
}

function PlannerProjectView({ id, dark, onExpired }: { id: string; dark: boolean; onExpired: SessionExpired }) {
  const read = useCallback((signal: AbortSignal) => plannerApi.project(id, signal), [id]);
  const project = useCadRead(read, noPoll, onExpired);
  if (!project.data) return <main className="cad-workspace workspace">
    {project.error ? <PlannerLoadError error={project.error} onRetry={() => project.refresh()} /> :
      <div className="empty-state" role="status"><LoaderCircle size={27} className="spin" />Открываем помещение…</div>}
  </main>;
  return <PlannerEditor initial={project.data} dark={dark} onExpired={onExpired} />;
}

export function CadPlanner({ projectId, account, dark, onArchive, onLibrary, onProject, onExpired }: {
  projectId?: string;
  account: ReactNode;
  dark: boolean;
  onArchive: () => void;
  onLibrary: () => void;
  onProject: (id: string) => void;
  onExpired: SessionExpired;
}) {
  return <div className="app-shell cad-shell">
    <header className="cad-header">
      <Brand />
      <button className="button secondary" type="button" onClick={projectId ? onLibrary : onArchive}>
        {projectId ? <FolderOpen size={16} /> : <ArrowLeft size={16} />}{projectId ? 'Помещения' : 'К проектам'}
      </button>
      {account}
    </header>
    {projectId ? <PlannerProjectView key={projectId} id={projectId} dark={dark} onExpired={onExpired} /> :
      <PlannerLibrary onProject={onProject} onExpired={onExpired} />}
  </div>;
}
