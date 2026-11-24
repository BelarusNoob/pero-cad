import { ArrowUp, Bot, CircleAlert, Clock3, Images, LoaderCircle, MessageSquare, Paperclip, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ClipboardEvent, DragEvent, FormEvent } from 'react';
import { actionKey, errorText } from './api';
import { Dialog } from './Dialog';
import { ChatModelPicker, useModelSelection } from './ChatModelPicker';
import { clockTime } from './format';
import { ProjectHeading } from './ProjectHeading';
import { WorkActivity } from './WorkActivity';
import type { Attachment, FailedTurn, Project, Revision } from './types';

const ACCEPTED = ['image/jpeg', 'image/png'];
const MAX_FILES = 4;
const MAX_BYTES = 8 * 1024 * 1024;

function AttachmentThumb({ file, onOpen }: { file: Attachment; onOpen: (file: Attachment) => void }) {
  return <button className="attachment-thumb" type="button" aria-label={`Открыть ${file.name}`} onClick={() => onOpen(file)}>
    <img src={file.url} alt={file.name} loading="lazy" />
  </button>;
}

function DraftThumb({ file, remove }: { file: File; remove: () => void }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const imageUrl = URL.createObjectURL(file);
    setUrl(imageUrl);
    return () => URL.revokeObjectURL(imageUrl);
  }, [file]);
  return <div className="draft-thumb">
    {url && <img src={url} alt={file.name} title={file.name} />}
    <button type="button" aria-label={`Удалить ${file.name}`} className="remove-image" onClick={remove}><X size={12} /></button>
  </div>;
}

const statusText: Record<Project['status'], string> = {
  idle: 'Новый', pending: 'В работе', ready: 'Готово', clarify: 'Уточнение', error: 'Ошибка',
};

export function Chat({ project, revision, readOnly, accountBusy, onSignIn, onSend, onRetry, onWorkDone, onSelectRevision, onRevision }: {
  project?: Project;
  revision?: Revision;
  readOnly: boolean;
  accountBusy: boolean;
  onSignIn: () => void;
  onSend: (text: string, files: File[], key: string, modelId?: string) => Promise<void>;
  onRetry: (turn: FailedTurn) => Promise<void>;
  onWorkDone: (projectId: string, turnId: string) => void;
  onSelectRevision: (id: string) => void;
  onRevision: (id: string) => void;
}) {
  const [value, setValue] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [preview, setPreview] = useState<Attachment>();
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [drop, setDrop] = useState(false);
  const [error, setError] = useState('');
  const modelNoticeId = useId();
  const draftKey = useRef<string | null>(null);
  const retryInFlight = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const thread = useRef<HTMLDivElement>(null);
  const followingThread = useRef(true);
  const pending = project?.status === 'pending';
  const archived = revision && project?.activeRevisionId && revision.id !== project.activeRevisionId;
  const disabled = !project || readOnly || !!archived || busy || retrying || pending || accountBusy;
  const canSend = value.trim().length > 0 || files.length > 0;
  const history = project?.messages ?? [];
  const models = useModelSelection(project?.id, !!project && !readOnly);
  const modelProblem = !models.selected.available && !models.waiting ? 'Модель временно недоступна. Выберите другую модель.' : '';
  const sendDisabled = disabled || !canSend || models.waiting || !!modelProblem;
  const sampleReply = readOnly && project?.demo && revision
    ? history.findIndex(message => message.revisionId === revision.id) : -1;
  const messages = sampleReply < 0 ? history : history.slice(Math.max(0, sampleReply - 1), sampleReply + 1);
  const lastMessageId = messages.at(-1)?.id;
  const lastMessage = history.at(-1);
  const workStartedAt = project?.activeTurnStartedAt ?? (lastMessage?.role === 'user' ? lastMessage.createdAt : undefined);

  useLayoutEffect(() => {
    const container = thread.current;
    if (container && followingThread.current) container.scrollTop = container.scrollHeight;
  }, [lastMessageId, project?.status]);

  useEffect(() => {
    const container = thread.current;
    if (!container) return;
    const observer = new ResizeObserver(() => {
      if (followingThread.current) container.scrollTop = container.scrollHeight;
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  function addFiles(incoming: File[]) {
    if (disabled || incoming.length === 0) return;
    const accepted: File[] = [];
    let message = '';
    for (const file of incoming) {
      if (!ACCEPTED.includes(file.type)) {
        message = 'Прикрепляйте изображения JPEG или PNG.';
      } else if (file.size > MAX_BYTES || file.size === 0) {
        message = 'Допустимый размер изображения до 8 МиБ.';
      } else if (files.length + accepted.length === MAX_FILES) {
        message = 'К сообщению можно приложить до четырёх изображений.';
      } else {
        accepted.push(file);
      }
    }
    if (accepted.length > 0) draftKey.current = null;
    setFiles(previous => [...previous, ...accepted]);
    setError(message);
  }

  function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (event.clipboardData.files.length) addFiles(Array.from(event.clipboardData.files));
  }

  function receiveDrop(event: DragEvent<HTMLFormElement>) {
    event.preventDefault();
    setDrop(false);
    addFiles(Array.from(event.dataTransfer.files));
  }

  async function send(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (sendDisabled || retryInFlight.current) return;
    draftKey.current ??= actionKey();
    setBusy(true);
    setError('');
    try {
      await onSend(value.trim(), files, draftKey.current, models.modelId);
      setValue('');
      setFiles([]);
      draftKey.current = null;
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function retry() {
    if (disabled || retryInFlight.current || !project?.retry) return;
    retryInFlight.current = true;
    setRetrying(true);
    setError('');
    try {
      await onRetry(project.retry);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      retryInFlight.current = false;
      setRetrying(false);
    }
  }

  const lastAssistantText = [...messages].reverse().find(message => message.role === 'assistant')?.text;
  const extraClarifications = project?.clarifications?.filter(text => !lastAssistantText?.includes(text)) ?? [];
  return <aside className="chat-pane" aria-label="Переписка">
    <div className="chat-header">{project ? <ProjectHeading project={project} revision={revision} onRevision={onSelectRevision} status={statusText[project.status]} /> :
      <h2><MessageSquare size={17} />Переписка</h2>}</div>
    <div className="chat-thread scrollable" ref={thread} onScroll={event => {
      const container = event.currentTarget;
      followingThread.current = container.scrollHeight - container.scrollTop - container.clientHeight <= 64;
    }}>
      {messages.length === 0 && <div className="chat-intro">
        <div className="assistant-icon"><Bot size={19} /></div>
        <h3>{project ? 'Опишите мебель' : 'Выберите проект'}</h3>
        <p>{project ? 'Укажите габариты, материалы и наполнение. Фото или эскиз помогут уточнить конструкцию.' : 'Здесь появится переписка по проекту.'}</p>
      </div>}
      {messages.map(message => {
        const linked = message.revisionId && project?.revisions.find(item => item.id === message.revisionId);
        const assistant = message.role === 'assistant';
        const modelName = message.modelName || (message.modelId && (models.catalog.models.find(model => model.id === message.modelId)?.name ?? message.modelId.split('/').at(-1)));
        return <article className={`chat-message ${assistant ? 'assistant-message' : 'user-message'}`} key={message.id}>
          <div className="message-heading">
            <span>{assistant && <span className="assistant-avatar"><Bot size={14} /></span>}
              {assistant ? <span className="assistant-model" title={modelName}>{modelName || 'Помощник PERO'}</span> : 'Вы'}</span>
            {message.createdAt && <time dateTime={message.createdAt}>{clockTime(message.createdAt)}</time>}
          </div>
          {message.text && <p className="message-text">{message.text}</p>}
          {!!message.images?.length && <div className="message-attachments">{message.images.map(file => <AttachmentThumb key={file.id} file={file} onOpen={setPreview} />)}</div>}
          {linked && <button type="button" className="revision-link" onClick={() => onRevision(linked.id)}><span>Редакция {linked.number}</span><span>{linked.id === revision?.id ? 'Открыта' : 'Открыть модель'}</span></button>}
        </article>;
      })}
      {project?.status === 'clarify' && extraClarifications.length > 0 && <div className="chat-state" role="status"><CircleAlert size={17} /><ul>{extraClarifications.map(text => <li key={text}>{text}</li>)}</ul></div>}
      {project?.status === 'error' && <div className="chat-state failure" role="alert"><CircleAlert size={17} /><div><strong>Редакция не собрана</strong>{project.error && <p>{project.error}</p>}
        {project.retry && !readOnly && !archived && <button type="button" className="button small secondary" disabled={disabled}
          onClick={() => { void retry(); }}>{retrying ? 'Запускаю повтор…' : 'Повторить правку'}</button>}</div></div>}
    </div>
    {project && pending && <WorkActivity key={project.activeTurnId ?? `${project.id}-pending`} projectId={project.id}
      turnId={project.activeTurnId} startedAt={workStartedAt} onDone={onWorkDone} />}
    {project && archived && <div className="chat-footer archive-footer">
      <span><Clock3 size={15} />Архивная редакция</span>
      <button type="button" className="button small secondary" onClick={() => onSelectRevision(project.activeRevisionId!)}>К текущей редакции</button>
    </div>}
    {project && !archived && <div className="chat-footer">
      <form className={`composer${drop ? ' over-drop' : ''}`} onSubmit={send} onDrop={receiveDrop}
        onDragOver={event => { if (!disabled && event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDrop(true); } }}
        onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDrop(false); }}>
        {!!files.length && <div className="draft-attachments">{files.map((file, index) => <DraftThumb key={`${file.name}:${file.lastModified}:${index}`} file={file}
          remove={() => { setFiles(previous => previous.filter((_, item) => item !== index)); draftKey.current = null; setError(''); }} />)}</div>}
        <textarea aria-label="Сообщение" placeholder={readOnly ? 'Войдите, чтобы начать свой проект' : 'Опишите изделие или задайте правку…'} value={value}
          rows={2} maxLength={8000} disabled={disabled} onPaste={paste} onChange={event => { setValue(event.target.value); setError(''); draftKey.current = null; }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
          }} />
        <div className="composer-controls">
          <input type="file" ref={fileInput} accept="image/jpeg,image/png,.jpg,.jpeg,.png" multiple hidden aria-label="Выбрать изображения" onChange={event => {
            addFiles(Array.from(event.currentTarget.files ?? []));
            event.currentTarget.value = '';
          }} />
          <button className="icon-button attach-button" type="button" disabled={disabled || files.length >= MAX_FILES} title="Прикрепить фото JPEG или PNG" aria-label="Прикрепить фото" onClick={() => fileInput.current?.click()}><Paperclip size={17} /></button>
          {readOnly ? <span className="attachment-hint"><Images size={13} /> JPEG / PNG</span> : <ChatModelPicker models={models.options}
            selected={models.selected} disabled={disabled || models.waiting} descriptionId={modelProblem ? modelNoticeId : undefined} onChange={id => {
              models.choose(id);
              draftKey.current = null;
              setError('');
            }} />}
          {readOnly ? <button className="button primary sign-in-small" type="button" disabled={accountBusy} onClick={onSignIn}>Войти</button> : <button className="button primary send-button" type="submit" disabled={sendDisabled} aria-label="Отправить сообщение" aria-describedby={modelProblem ? modelNoticeId : undefined} title="Отправить сообщение">{busy ? <LoaderCircle size={19} className="spin" /> : <ArrowUp size={19} />}</button>}
        </div>
        {!readOnly && modelProblem && <p id={modelNoticeId} className="composer-model-notice" role="status"><CircleAlert size={14} />{modelProblem}</p>}
        {!readOnly && models.failed && <p className="composer-model-notice"><span>Список моделей недоступен.</span><button className="text-action" type="button" onClick={models.retry}>Повторить</button></p>}
      </form>
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>}
    {preview && <Dialog title={preview.name} onClose={() => setPreview(undefined)} wide><img className="image-preview" src={preview.url} alt={preview.name} /></Dialog>}
  </aside>;
}
