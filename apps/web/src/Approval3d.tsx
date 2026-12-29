import { Switch } from '@mantine/core';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUp, Box, ChevronRight, FileJson, History, ImagePlus, LoaderCircle, MessageSquare, Plus, X } from 'lucide-react';
import { ApiError, errorText } from './api';
import { listApprovalProfiles, listModels, makeTurn, photoTypes, readModel, sendTurn } from './approval3d-api';
import type { ApprovalProfile, PhotoModel, PhotoRequirements, PhotoRevision } from './approval3d-api';
import { Inference, initialModel, ModelSettings, type ModelChoice } from './Approval3dModels';
import { usePwaInstall } from './pwa-install';
import { supportWarning } from './approval3d-support';
import { Approval3dEngineering } from './Approval3dEngineering';
import { Approval3dKnowledge } from './Approval3dKnowledge';
import { Approval3dProduction } from './Approval3dProduction';
import type { RunnerChoice } from './approval3d-runner-api';
import { Approval3dParameters, changedParameters, roundDraft, type ParameterView } from './Approval3dParameters';
import { Dialog } from './Dialog';
import { Approval3dShare } from './Approval3dShare';
import { Approval3dViewer } from './Approval3dViewer';
import { useCadRead } from './use-cad-read';
import type { SessionExpired } from './use-cad-read';
import { useCadMutation } from './use-cad-mutation';
import './approval3d.css';
import './approval3d-knowledge.css';
import './approval3d-sections.css';
import './approval3d-production.css';

const noPoll = () => false;
const quickLabel = 'Быстрый черновик';
type Draft = {
  text: string; files: File[]; quick: boolean; requirements: PhotoRequirements; choice?: ModelChoice;
};

function Projects({ onOpen, onClose, onExpired }: {
  onOpen: (id: string) => void; onClose: () => void; onExpired: SessionExpired;
}) {
  const { data, error, refresh } = useCadRead(listModels, noPoll, onExpired);
  return <Dialog title="Проекты по фото" onClose={onClose}>
    {error ? <div role="alert">{error} <button className="button secondary" onClick={() => refresh()}>Повторить</button></div>
      : !data ? <p role="status">Загружаем проекты…</p>
      : !data.projects.length ? <p>Здесь появятся сохранённые модели.</p>
      : data.projects.map(item => <button key={item.id} className="photo-project" onClick={() => onOpen(item.id)}>
        <Box size={19} aria-hidden="true" />
        <span>{item.name}<small>{new Date(item.updatedAt).toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'short' })}</small></span>
      </button>)}
  </Dialog>;
}

function Preview({ file, onRemove, disabled }: { file: File; onRemove: () => void; disabled: boolean }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return <div className="photo-file">
    <img src={url} alt={file.name} />
    <button type="button" disabled={disabled} aria-label={'Убрать ' + file.name} onClick={onRemove}><X size={15} /></button>
  </div>;
}

function Start({ onAdd, disabled }: { onAdd: () => void; disabled: boolean }) {
  return <section className="photo-start">
    <svg viewBox="0 0 360 202" aria-hidden="true" fill="none" stroke="currentColor" strokeLinejoin="round">
      <path d="M22 145 142 184 337 119 213 86Z" fill="#20493e" stroke="none" opacity=".09" />
      <path d="M48 143V53L129 80V173Z" fill="#a58968" />
      <path d="M129 80 307 28V120L129 173Z" fill="#eee7da" />
      <path d="M48 53 226 3 307 28 129 80Z" fill="#dfc5a3" />
      <path d="M52 62 126 86V160L52 135Z" fill="#bda37f" />
      <path d="M133 85 214 61V138L133 162Z" fill="#729083" />
      <path d="M218 60 303 35V112L218 137Z" fill="#e1c49f" />
      <path d="M218 85 303 60M218 111 303 86" />
      <path d="M202 81V97M247 59 274 51M247 84 274 76M247 110 274 102" strokeWidth="3" strokeLinecap="round" />
      <path d="M129 177V199M307 125V149M124 193 312 138M126 197l6-10M304 144l6-10M40 143 14 135M40 51 14 43M22 42v102M17 51l10-7M17 143l10-7" opacity=".55" />
    </svg>
    <h2>Покажите изделие</h2>
    <p>Подойдёт фотография, эскиз или чертёж. Можно добавить несколько ракурсов.</p>
    <button type="button" className="photo-primary" disabled={disabled} onClick={onAdd}>
      <ImagePlus size={19} />Добавить фото
    </button>
    <small>До 4 файлов JPEG, PNG или WebP по 5 МБ</small>
  </section>;
}

function Turn({ item, children }: { item: PhotoRevision; children?: ReactNode }) {
  return <article className="photo-turn">
    <p>{item.note}</p>
    <h3><Box size={16} />PERO <span>Редакция {item.number}</span></h3>
    <p>{item.answer}</p>
    <Inference inference={item.inference} reasoningEffort={item.reasoningEffort} />
    {children}
  </article>;
}

export default function Approval3d({ onExpired }: { onExpired: SessionExpired }) {
  const { updateReady } = usePwaInstall();
  const [project, setProject] = useState<PhotoModel>();
  const [history, setHistory] = useState(false);
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [modelFile, setModelFile] = useState<File>();
  const [quick, setQuick] = useState(false);
  const [choice, setChoice] = useState<ModelChoice>();
  const [limitsEpoch, setLimitsEpoch] = useState(0);
  const models = useCadRead<ApprovalProfile[] | null>(listApprovalProfiles, noPoll, onExpired);
  const drafts = useRef(new Map<string, Draft>());
  const [requirements, setRequirements] = useState<PhotoRequirements>({});
  const [parameterView, setParameterView] = useState<ParameterView>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [pane, setPane] = useState<'model' | 'chat'>('model');
  const picker = useRef<HTMLInputElement>(null);
  const importer = useRef<HTMLInputElement>(null);
  const chat = useRef<HTMLDivElement>(null);
  const message = useRef<HTMLTextAreaElement>(null);
  const read = useRef<AbortController | null>(null);
  const { busy, save, clearPending } = useCadMutation(onExpired, { keepUnconfirmed: true });
  const pending = busy || loading;
  const revision = project?.revision;
  const previous = revision?.inference?.profileId;
  // Явный выбор «По умолчанию» хранится как выбор без идентификатора модели.
  const current = choice ?? initialModel(models.data ?? [], revision);
  const { selected, reasoningEffort } = current;
  const warning = revision && supportWarning(revision);
  const earlier = project?.revisions.filter(item => item.number < project.revision.number)
    .map(item => <Turn key={item.id} item={item} />);
  useEffect(() => () => read.current?.abort(), []);
  useEffect(() => {
    if (chat.current) chat.current.scrollTop = chat.current.scrollHeight;
  }, [revision, pane, busy]);

  function reset(next?: PhotoModel, draft?: Draft) {
    setLimitsEpoch(epoch => epoch + 1);
    if (next?.id !== project?.id) {
      drafts.current.clear();
      clearPending();
    }
    setProject(next);
    setQuick(draft?.quick ?? (next?.revision.quick === true));
    setChoice(draft?.choice);
    setRequirements(draft?.requirements ?? next?.revision.requirements ?? {});
    setParameterView(undefined);
    setText(draft?.text ?? '');
    setFiles(draft?.files ?? []);
    setModelFile(undefined);
    setError('');
    setPane('model');
  }

  async function open(id: string, revisionId?: string) {
    if (pending || read.current) return;
    setHistory(false);
    setLoading(true);
    setError('');
    const controller = new AbortController();
    read.current = controller;
    try {
      const result = await readModel(id, revisionId, controller.signal);
      if (controller.signal.aborted) return;
      const next = result.project;
      // Несохранённые правки принадлежат своей редакции и живут только до выхода из проекта.
      if (revision && id === project?.id) {
        drafts.current.set(revision.id, { text, files, quick, requirements, choice: models.data ? current : choice });
      }
      reset(next, id === project?.id ? drafts.current.get(next.revision.id) : undefined);
      models.refresh(null);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else setError(errorText(failure));
    } finally {
      if (!controller.signal.aborted) {
        read.current = null;
        setLoading(false);
      }
    }
  }

  function add(filesToAdd: File[]) {
    if (pending || !filesToAdd.length) return;
    setError('');
    setPane('chat');
    if (files.length + filesToAdd.length > 4) return setError('Можно добавить не более четырёх изображений.');
    if (filesToAdd.some(f => !photoTypes.includes(f.type))) return setError('Выберите изображения JPEG, PNG или WebP.');
    if (filesToAdd.some(f => !f.size || f.size > 5 * 1024 ** 2)) return setError('Каждое фото должно быть непустым и весить до 5 МБ.');
    setFiles([...files, ...filesToAdd]);
  }

  const changes = changedParameters(requirements, revision?.requirements, revision?.sectionAxes);
  const draft = revision && parameterView === 'compare' ? roundDraft(revision, text, requirements) : undefined;
  const hasChanges = !!(files.length || modelFile || (project && (text.trim() || changes)));
  const profileId = models.data?.find(item => item.id === selected)?.id;
  // Без прежней модели сервер разрешит только локальное изменение этой редакции.
  const canSend = !!models.data && (!selected || !!profileId || !!previous);
  const ready = !pending && hasChanges && (!!modelFile || canSend);
  async function submit(runner?: RunnerChoice) {
    if (pending || read.current || (runner ? !project || hasChanges : !ready)) return;
    setError('');
    setLoading(true);
    const controller = new AbortController();
    read.current = controller;
    try {
      if (!modelFile && !runner) setChoice(current);
      const turn = runner && project ? await runner.preview.turn(project, runner.article, hasChanges)
        : await makeTurn(project, text, files, modelFile, quick, requirements, profileId,
          profileId ? reasoningEffort : undefined);
      if (controller.signal.aborted) return;
      const result = await save(turn, (key, signal) => sendTurn(turn, key, signal, previous, revision?.reasoningEffort));
      if (result && !controller.signal.aborted) {
        if (revision) drafts.current.delete(revision.id);
        reset(result.project);
        if (runner) {
          setQuick(quick);
          setChoice(choice);
        } else if (!modelFile) setChoice(current);
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (!runner && failure instanceof ApiError && (failure.status === 403 || (failure.status === 422 && selected))) {
        models.refresh(null);
      } else if (!runner && !modelFile && profileId && failure instanceof ApiError && failure.status === 503) {
        setLimitsEpoch(epoch => epoch + 1);
      }
      setError(errorText(failure));
    } finally {
      if (!controller.signal.aborted) {
        read.current = null;
        setLoading(false);
      }
    }
  }

  return <main className="photo-workspace" aria-label="Мебель по фото" data-pane={pane}
    onDragOver={event => event.preventDefault()} onDrop={event => {
      event.preventDefault();
      if (!modelFile && event.target instanceof Node && event.currentTarget.contains(event.target)) {
        add(Array.from(event.dataTransfer.files));
      }
    }}>
    <div className="photo-bar">
      <h1>Мебель по фото</h1>
      <button type="button" className="photo-history" aria-label="Проекты" title="Проекты" disabled={pending}
        onClick={() => setHistory(true)}><History size={17} /><span>Проекты</span></button>
      {project && <>
        <select aria-label="Редакция модели" disabled={pending} value={project.revision.id}
          onChange={event => void open(project.id, event.target.value)}>
          {project.revisions.map(item => <option key={item.id} value={item.id}>Редакция {item.number}</option>)}
        </select>
        <Approval3dShare key={project.id} project={project} disabled={pending} onExpired={onExpired} />
        <button type="button" aria-label="Новое изделие" title="Новое изделие" disabled={pending} onClick={() => reset()}>
          <Plus size={18} /><span>Новое изделие</span>
        </button>
      </>}
      <button className="photo-switch" type="button" onClick={() => setPane(pane === 'model' ? 'chat' : 'model')}>
        {pane === 'model' ? <><MessageSquare size={17} />Чат</> : <><Box size={17} />3D</>}
      </button>
      {project && <Approval3dProduction key={project.id + project.revision.id} project={project}
        hasChanges={hasChanges} disabled={pending} onExpired={onExpired} onApplyRunners={item => void submit(item)} />}
    </div>
    {updateReady && window.location.pathname === '/' && <div className="photo-update" role="status">
      <a href="/api/web/furniture?approval3d=1" target="_blank" rel="noopener noreferrer">Открыть обновлённую версию в новой вкладке</a>.
      Черновик останется здесь.
    </div>}
    {error && <div role="alert" className="photo-error">{error}
      <button type="button" aria-label="Закрыть сообщение" onClick={() => setError('')}><X size={18} /></button>
    </div>}
    {pane === 'model' && warning && <button className="photo-support-link" type="button" onClick={() => setPane('chat')}>
      {warning}<ChevronRight size={17} aria-hidden="true" />
    </button>}
    <div className="photo-body">
      {revision ? <Approval3dViewer scene={revision.scene} /> : <Start disabled={pending || !!modelFile} onAdd={() => picker.current?.click()} />}
      <aside className="photo-chat" aria-label="Чат по изделию">
        <div className="photo-chat-header">
          <h2><MessageSquare size={18} />{project ? 'Обсуждение' : 'Задание'}</h2>
          {project && <Approval3dEngineering key={project.id + project.revision.id} project={project} hasChanges={hasChanges}
            disabled={pending} onExpired={onExpired} />}
          <Approval3dParameters revision={revision} value={requirements} disabled={pending} onApply={setRequirements}
            onRound={draft ? () => {
              setParameterView(undefined);
              setText(draft);
              setPane('chat');
              requestAnimationFrame(() => message.current?.focus());
            } : undefined}
            view={parameterView} setView={setParameterView} />
        </div>
        <div className="photo-log scrollable" ref={chat} role="log">
          {!project && <div className="photo-guide">
            <h3>Какой предмет смоделировать?</h3>
            <p>Если в кадре несколько предметов, укажите нужный. Известные размеры внесите в «Параметры».</p>
            <p>По фото я подготовлю эскиз для согласования. Сверьте размеры, конструкцию и внутреннее наполнение.</p>
            {!files.length && !modelFile && <p>Есть готовый эскиз? Нажмите «Модель» и выберите файл spec.json или recipe.json.</p>}
          </div>}
          {revision?.deskSupport && earlier?.length ? <details key={revision.id} className="photo-past">
            <summary>Предыдущие сообщения</summary>{earlier}
          </details> : earlier}
          {revision && <Turn item={revision}>
            <Approval3dKnowledge key={revision.id} knowledge={revision.knowledge} actual={revision.actual}
              sources={revision.scene.dimensionSources} />
          </Turn>}
          {revision && warning && !revision.answer.includes(warning) &&
            <p className="photo-support-warning">{warning}</p>}
          {revision?.deskSupport && revision.deskSupport.status !== 'confirmed' &&
            <button type="button" className="button secondary photo-support-edit" disabled={pending} aria-haspopup="dialog"
              onClick={() => setParameterView('edit')}>Уточнить опору<ChevronRight size={16} aria-hidden="true" /></button>}
          {!!revision?.sectionAxes?.length &&
            <button type="button" className="button secondary photo-axis-edit" disabled={pending} aria-haspopup="dialog"
              onClick={() => setParameterView('edit')}>Уточнить разбивку<ChevronRight size={16} aria-hidden="true" /></button>}
          {pending && <p role="status" className="photo-wait"><LoaderCircle className="spin" size={18} />
            {busy ? 'Строим 3D-модель…' : 'Загрузка…'}</p>}
        </div>
        {!modelFile && <div className="photo-options">
          {models.error ? <div className="photo-ai" role="alert">
            Не удалось получить список моделей ИИ. <button type="button" onClick={() => models.refresh(null)}>Повторить</button>
          </div> : !models.data ? <small role="status">Загружаем модели ИИ…</small>
            : <ModelSettings key={limitsEpoch} profiles={models.data} {...current} previous={previous} disabled={pending} onExpired={onExpired}
              onChange={value => { setChoice(value); setError(''); }} />}
          <Switch className="photo-quick" label={quickLabel} aria-label={quickLabel} labelPosition="left"
            description={quick ? 'Сверьте конструкцию и размеры с исходником.' : undefined}
            checked={quick} disabled={pending} onChange={event => setQuick(event.currentTarget.checked)} />
        </div>}
        <form className="photo-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
          {project && project.currentId !== project.revision.id && <p>Правка создаст новую редакцию на основе выбранной.</p>}
          {changes && <p className="photo-parameters-pending"><strong>К отправке</strong>{changes}.</p>}
          <input ref={picker} type="file" hidden multiple accept={photoTypes.join(',')} aria-label="Фотографии изделия"
            disabled={pending || !!modelFile} onChange={event => { add(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
          {!project && <input ref={importer} type="file" hidden accept=".json,application/json" aria-label="Файл модели"
            disabled={pending || !!files.length} onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (!file) return;
              if (!file.size || file.size > 512 * 1024) return setError('Выберите непустой файл spec.json или recipe.json до 512 КБ.');
              setError('');
              setModelFile(file);
            }} />}
          {!!files.length && <div className="photo-files">
            {files.map((file, i) => <Preview key={i} file={file} disabled={pending}
              onRemove={() => { setFiles(files.filter((_, n) => n !== i)); setError(''); }} />)}
          </div>}
          {modelFile && <button type="button" className="photo-spec" disabled={pending} onClick={() => { setModelFile(undefined); setError(''); }}>
            <FileJson size={18} />{modelFile.name}<X size={16} />
          </button>}
          <textarea ref={message} aria-label="Сообщение" maxLength={8000} value={text} disabled={pending || !!modelFile}
            placeholder={modelFile ? 'Откройте готовую модель' : changes ? 'Комментарий по желанию' : project ? 'Что изменить в модели?' : 'Например, комод справа, ширина 1200 мм'}
            onChange={event => setText(event.target.value)} onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && ready) {
                event.preventDefault();
                void submit();
              }
            }} />
          <div className="photo-controls">
            <button type="button" aria-label="Прикрепить фото" title="Прикрепить фото" onClick={() => picker.current?.click()}
              disabled={pending || !!modelFile || files.length === 4}><ImagePlus size={19} />Фото</button>
            {!project && !files.length && !modelFile && <button type="button" title="Открыть файл spec.json или recipe.json" disabled={pending}
              onClick={() => importer.current?.click()}><FileJson size={17} />Модель</button>}
            <button type="submit" className="photo-primary" aria-label="Отправить" title="Отправить" disabled={!ready}>
              <ArrowUp size={21} />
            </button>
          </div>
        </form>
      </aside>
    </div>
    {history && <Projects onClose={() => setHistory(false)} onOpen={id => void open(id)} onExpired={onExpired} />}
  </main>;
}
