import { ArrowLeft, Box, DoorClosed, FolderOpen, Layers3, LoaderCircle, SquareDashed, Trash2 } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { actionKey, ApiError, errorText, unconfirmedResponse } from './api';
import { dateLabel, millimetres, revisionNumber } from './format';
import { plannerApi } from './planner-api';
import { PlannerCatalog } from './PlannerCatalog';
import type { PlannerCatalogChoice } from './PlannerCatalog';
import type { PlannerProject } from './planner-api';
import { defaultRoom, dimensionFields, newOpening, offsetOrigins, openingFields, openingLabels, readRoom, toRoomDraft, wallNames } from './planner-room-form';
import type { OpeningDraft, OpeningKind, RoomDraft, Wall } from './planner-room-form';
import { Brand } from './ProjectList';
import { RoomPlan } from './RoomPlan';
import { useCadRead } from './use-cad-read';
import type { SessionExpired } from './use-cad-read';
import { loadModelView } from './Workspace';

type View = 'plan' | 'model';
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

function PlannerModel({ project, dark, onExpired }: { project: PlannerProject; dark: boolean; onExpired: SessionExpired }) {
  const { id, revision } = project;
  const read = useCallback((signal: AbortSignal) => plannerApi.scene(id, revision.id, signal), [id, revision.id]);
  const model = useCadRead(read, noPoll, onExpired);
  const loading = <div className="empty-state" role="status"><LoaderCircle size={27} className="spin" />Открываем 3D…</div>;
  const { widthMm, depthMm, heightMm } = revision.snapshot.room;
  return <>
    <p className="planner-interior" aria-label="Внутренние размеры помещения"
      data-room-width={widthMm} data-room-depth={depthMm} data-room-height={heightMm}>
      Внутренние размеры {millimetres(widthMm)} × {millimetres(depthMm)} × {millimetres(heightMm)} мм
    </p>
    {model.error ? <PlannerLoadError error={model.error} onRetry={() => model.refresh()} /> :
      model.data ? <Suspense fallback={loading}>
        <ModelView revision={{ id: revision.id, number: revision.number, createdAt: revision.createdAt,
          scene: model.data, glb: { url: plannerApi.glb(id, revision.id) } }} dark={dark} allowLegacyMaterials={false} showOverallDimensions={false} />
      </Suspense> : loading}
  </>;
}

function PlannerConflict({ projectId, onResolve, onExpired }: {
  projectId: string;
  onResolve: (project: PlannerProject, keepDraft: boolean) => void;
  onExpired: SessionExpired;
}) {
  const read = useCallback((signal: AbortSignal) => plannerApi.project(projectId, signal), [projectId]);
  const latest = useCadRead(read, noPoll, onExpired);
  const current = latest.data;
  return <div className="planner-conflict">
    <p role="status">Помещение обновили в другой вкладке. Ваши размеры сохранены в черновике.</p>
    {latest.error && <PlannerLoadError error={latest.error} onRetry={() => latest.refresh()} />}
    {!current && !latest.error && <p className="muted">Загружаем последнюю редакцию…</p>}
    {current && <div className="cad-actions">
      <button className="button small secondary" type="button" onClick={() => onResolve(current, false)}>Загрузить последнюю редакцию</button>
      <button className="button small secondary" type="button" onClick={() => onResolve(current, true)}>Продолжить с моими размерами</button>
    </div>}
  </div>;
}

function PlannerEditor({ initial, dark, onExpired }: { initial: PlannerProject; dark: boolean; onExpired: SessionExpired }) {
  const [project, setProject] = useState(initial);
  const [draft, setDraft] = useState(() => toRoomDraft(initial.revision.snapshot.room));
  const [view, setView] = useState<View>('plan');
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogChoice, setCatalogChoice] = useState<PlannerCatalogChoice>();
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [conflict, setConflict] = useState(false);
  const mutation = useSave(onExpired);
  const parsed = useMemo(() => readRoom(draft), [draft]);
  const parsedCurrent = useMemo(() => readRoom(toRoomDraft(project.revision.snapshot.room)), [project.revision]);
  const changed = !parsed.success || !parsedCurrent.success || JSON.stringify(parsed.data) !== JSON.stringify(parsedCurrent.data);

  function change(next: RoomDraft) {
    setDraft(next);
    setSaved(false);
    setError('');
  }

  function addOpening(kind: OpeningKind) {
    if (draft.openings.length >= 64) return;
    const opening = newOpening(kind, draft);
    change({ ...draft, openings: [...draft.openings, opening] });
    setSelected(opening.id);
    setView('plan');
  }

  function changeOpening(id: string, next?: OpeningDraft) {
    change({ ...draft, openings: draft.openings.flatMap(opening => opening.id === id ? next ? [next] : [] : [opening]) });
    if (!next && selected === id) setSelected(undefined);
  }

  function chooseOpening(id: string) {
    setSelected(id);
    document.getElementById(`opening-${id}`)?.querySelector('select')?.focus();
  }

  useEffect(() => {
    if (selected) document.getElementById(`opening-${selected}`)?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (conflict || !changed || !parsed.success) return;
    setError('');
    setSaved(false);
    try {
      const payload = { baseRevisionId: project.revision.id, room: parsed.data };
      const result = await mutation.save(payload, (key, signal) => plannerApi.save(project.id, payload, key, signal));
      if (!result) return;
      setProject(result);
      setDraft(toRoomDraft(result.revision.snapshot.room));
      setSaved(true);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) setConflict(true);
      else setError(errorText(failure));
    }
  }

  function resolveConflict(latest: PlannerProject, keepDraft: boolean) {
    setProject(latest);
    if (!keepDraft) {
      setDraft(toRoomDraft(latest.revision.snapshot.room));
      setSelected(undefined);
    }
    setConflict(false);
    setError('');
  }

  const names = openingLabels(draft.openings);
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
        <button className="button primary" type="submit" form="planner-room-fields" disabled={!changed || !parsed.success || mutation.busy || conflict}>
          {mutation.busy && <LoaderCircle size={16} className="spin" />}Сохранить помещение
        </button>
      </div>
    </div>
    {(saved || !parsed.success || error || conflict) && <div className="planner-messages">
      {saved && <p className="muted" role="status">Помещение сохранено.</p>}
      {(!parsed.success || error) && <p className="form-error" role="alert">{error || fieldsError(parsed)}</p>}
      {conflict && <PlannerConflict projectId={project.id} onResolve={resolveConflict} onExpired={onExpired} />}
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
      </form>
      <section id="planner-view" className="workspace-panel planner-view" role="tabpanel" aria-labelledby={`planner-tab-${view}`}>
        {view === 'plan' ? parsed.success ? <RoomPlan room={parsed.data} selected={selected} onSelect={chooseOpening} /> :
          <div className="empty-state"><p>{fieldsError(parsed)}</p></div> : <>
          {changed && <p className="cad-status">Показана сохранённая редакция. Сохраните изменения, чтобы обновить 3D.</p>}
          <PlannerModel key={project.revision.id} project={project} dark={dark} onExpired={onExpired} />
        </>}
      </section>
    </div>
    {catalogOpen && <PlannerCatalog initial={catalogChoice} dark={dark} onChoice={setCatalogChoice}
      onClose={() => setCatalogOpen(false)} onExpired={onExpired} />}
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
