import { ArrowUp, Bot, CircleAlert, Clock3, LoaderCircle, Maximize2, MessageSquare, Paperclip, RotateCcw, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ClipboardEvent, DragEvent, FormEvent } from 'react';
import { actionKey, errorText } from './api';
import { Dialog } from './Dialog';
import { ClarificationDialog, type QuestionAnswer } from './ClarificationDialog';
import { saveQuestionDraft } from './question-draft';
import { DimensionChoiceCard, DimensionReviewCard } from './DimensionReview';
import { ChatModelPicker, useModelSelection } from './ChatModelPicker';
import { clockTime } from './format';
import { ProjectHeading } from './ProjectHeading';
import { WorkActivity } from './WorkActivity';
import type { ActivityStage, Attachment, ChatSubmission, ClarificationReference, DimensionReview, FailedTurn, Project, ReviewSubmission, Revision, TurnFailure, UnconfirmedSend } from './types';

const ACCEPTED = ['image/jpeg', 'image/png'];
const MAX_BYTES = 8 * 1024 * 1024;
type DraftAttachment = { id: number; file: File };
const reviewCommands = { confirm: 'Да, построить', decline: 'Нет, уточнить', prepare: 'Оценить по имеющимся фото', revise: 'Поправка к размерам' };
const affirmative = (text: string) => /^(?:да(?:\s*,?\s+(?:построить|подтверждаю))?|подтверждаю(?: размеры)?|(?:строй|построй) по этим размерам)[.!]*$/iu.test(text.trim().replace(/\s+/gu, ' '));
const reviewSubmission = (review: Pick<DimensionReview, 'id' | 'version'>, reviewAction: ReviewSubmission['reviewAction']): ReviewSubmission =>
  ({ reviewId: review.id, reviewVersion: review.version, reviewAction });

function AttachmentThumb({ file, onOpen }: { file: Attachment; onOpen: (file: Attachment) => void }) {
  return <button className="attachment-thumb" type="button" aria-label={`Открыть ${file.name}`} title={file.name} onClick={() => onOpen(file)}>
    <img src={file.url} alt={file.name} loading="lazy" decoding="async" fetchPriority="low" />
  </button>;
}

function ClarificationPhoto({ reference, expanded = false }: { reference: ClarificationReference; expanded?: boolean }) {
  const [left, top, right, bottom] = reference.bounds;
  const aspectRatio = reference.imageSize.width / reference.imageSize.height;
  return <span className={`clarification-photo${expanded ? ' clarification-photo-expanded' : ''}`} style={{
    aspectRatio, width: `min(100%, calc(${expanded ? '73vh' : '12rem'} * ${aspectRatio}))`,
  }}>
    <img src={reference.attachment.url} alt={`Исходное фото с отметкой «${reference.label}»`} decoding="async" />
    <span className="clarification-photo-frame" aria-hidden="true" style={{
      left: `${left * 100}%`, top: `${top * 100}%`, width: `${(right - left) * 100}%`, height: `${(bottom - top) * 100}%`,
    }} />
  </span>;
}

function LocalThumb({ id, file, disabled, onOpen, remove }: {
  id: string;
  file: File;
  disabled?: boolean;
  onOpen: (file: Attachment) => void;
  remove?: () => void;
}) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const imageUrl = URL.createObjectURL(file);
    setUrl(imageUrl);
    return () => URL.revokeObjectURL(imageUrl);
  }, [file]);
  return <div className="draft-thumb">
    {url && <AttachmentThumb file={{ id, name: file.name, url }} onOpen={onOpen} />}
    {remove && <button type="button" aria-label={`Удалить ${file.name}`} className="remove-image" disabled={disabled} onClick={remove}><X size={12} /></button>}
  </div>;
}

function RetryButton({ disabled, waiting, onClick }: { disabled: boolean; waiting: boolean; onClick: () => void }) {
  return <button type="button" className="button small secondary message-retry" disabled={disabled} onClick={onClick}>
    {waiting ? <LoaderCircle size={14} className="spin" /> : <RotateCcw size={14} />}
    {waiting ? 'Запускаем повтор…' : 'Повторить отправку'}
  </button>;
}

const statusText: Record<Project['status'], string> = {
  idle: 'Новый', pending: 'В работе', ready: 'Готово', answered: 'Ответ', clarify: 'Уточнение', error: 'Ошибка',
};
const failureStages: Record<ActivityStage, string> = {
  queue: 'Ожидание запуска', context: 'Загрузка проекта', reference: 'Чтение фото и чертежей', detail: 'Уточнение деталей',
  planning: 'Планирование', validation: 'Проверка конструкции', review: 'Сверка с референсом', compile: 'Сборка модели',
  export: 'Подготовка файла БАЗИС', save: 'Сохранение редакции',
};

function FailureDetails({ failure }: { failure?: TurnFailure }) {
  if (!failure || !failureStages[failure.stage]) return null;
  const completed = [...new Set(failure.completedStages?.filter(stage => stage !== failure.stage && stage !== 'queue') ?? [])]
    .map(stage => failureStages[stage]).filter(Boolean);
  return <div className="failure-details">
    <p>Этап сбоя — {failureStages[failure.stage].toLocaleLowerCase('ru')}.</p>
    {completed.length > 0 && <p>Завершённые этапы — {completed.join(', ').toLocaleLowerCase('ru')}.</p>}
  </div>;
}

export function Chat({ project, revision, readOnly, accountBusy, unconfirmed, reconnecting, onSignIn, onSend, onRetry, onRestoreDraft, onWorkDone, onSelectRevision, onRevision }: {
  project?: Project;
  revision?: Revision;
  readOnly: boolean;
  accountBusy: boolean;
  onSignIn?: () => void;
  unconfirmed?: UnconfirmedSend;
  reconnecting?: FailedTurn;
  onSend: (submission: ChatSubmission) => Promise<void>;
  onRetry: (turn: FailedTurn) => Promise<void>;
  onRestoreDraft: (submission: ChatSubmission) => void;
  onWorkDone: (projectId: string, turnId: string) => void;
  onSelectRevision: (id: string) => void;
  onRevision: (id: string) => void;
}) {
  const [value, setValue] = useState('');
  const [files, setFiles] = useState<DraftAttachment[]>([]);
  const [preview, setPreview] = useState<Attachment | ClarificationReference>();
  const [busy, setBusy] = useState(false);
  const [reviewBusy, setReviewBusy] = useState<ReviewSubmission['reviewAction']>();
  const [retrying, setRetrying] = useState<FailedTurn>();
  const [retryError, setRetryError] = useState<{ turn: FailedTurn; text: string }>();
  const [drop, setDrop] = useState(false);
  const [error, setError] = useState('');
  const modelNoticeId = useId();
  const draftKey = useRef<string | null>(null);
  const nextAttachmentId = useRef(0);
  const actionInFlight = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const declineFocus = useRef<{ id: string; version: number } | undefined>(undefined);
  const thread = useRef<HTMLDivElement>(null);
  const followingThread = useRef(true);
  const pending = project?.status === 'pending';
  const archived = revision && project?.activeRevisionId && revision.id !== project.activeRevisionId;
  const disabled = !project || readOnly || !!archived || busy || !!retrying || pending || accountBusy;
  const composerDisabled = disabled || !!unconfirmed;
  const canSend = value.trim().length > 0 || files.length > 0;
  const history = project?.messages ?? [];
  const activeReview = history.slice().reverse().find(message => message.dimensionReview?.state === 'pending' || message.dimensionReview?.state === 'declined')?.dimensionReview;
  const recoveryTurnId = !activeReview ? project?.dimensionReviewRecovery?.turnId : undefined;
  const promptMessage = project?.status === 'clarify' && !activeReview
    ? history.find(message => message.id === `${recoveryTurnId}-reply`) ??
      [...history].reverse().find(message => message.role === 'assistant') : undefined;
  const dimensionPrompt = promptMessage?.dimensionPrompt;
  const textReview = !!activeReview && files.length === 0;
  const textDimension = !!dimensionPrompt && files.length === 0;
  const confirmFromComposer = textReview && affirmative(value);
  const models = useModelSelection(project?.id, !!project && !readOnly);
  const modelProblem = !models.selected.available && !models.waiting
    ? textReview ? 'Модель временно недоступна.' : 'Модель временно недоступна. Выберите другую модель.' : '';
  const sendDisabled = composerDisabled || !canSend || !textReview && !textDimension && (models.waiting || !!modelProblem);
  const sampleReply = readOnly && project?.demo && revision
    ? history.findIndex(message => message.revisionId === revision.id) : -1;
  const messages = (sampleReply < 0 ? history : history.slice(Math.max(0, sampleReply - 1), sampleReply + 1)).filter(message =>
    message.text || message.images?.length || message.revisionId || message.dimensionReview || message.dimensionPrompt || message.retry || message.error ||
    recoveryTurnId && message.id === `${recoveryTurnId}-reply`);
  const reviewAnchors = new Map(messages.flatMap(message => message.dimensionReview
    ? [[`${message.dimensionReview.id}:${message.dimensionReview.version}`, message.id] as const] : []));
  const rejectedReview = unconfirmed?.rejected && unconfirmed.submission.review;
  const recoveryAction = unconfirmed?.submission.review?.reviewAction;
  const unconfirmedText = unconfirmed?.submission.text || (recoveryAction && reviewCommands[recoveryAction]);
  const lastMessageId = unconfirmed?.submission.key ?? messages.at(-1)?.id;
  const lastMessage = history.at(-1);
  const workStartedAt = project?.activeTurnStartedAt ?? (lastMessage?.role === 'user' ? lastMessage.createdAt : undefined);

  useLayoutEffect(() => {
    const container = thread.current;
    if (container && followingThread.current) container.scrollTop = container.scrollHeight;
  }, [lastMessageId, project?.status]);

  useLayoutEffect(() => {
    const focus = declineFocus.current;
    if (focus && !composerDisabled && activeReview?.state === 'declined' && activeReview.id === focus.id && activeReview.version === focus.version) {
      textarea.current?.focus();
      declineFocus.current = undefined;
    }
  }, [composerDisabled, activeReview]);

  useEffect(() => { draftKey.current = null; }, [activeReview?.id, activeReview?.version]);
  useEffect(() => { draftKey.current = null; }, [promptMessage?.id]);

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
    if (composerDisabled || incoming.length === 0) return;
    const accepted: DraftAttachment[] = [];
    let message = '';
    for (const file of incoming) {
      if (!ACCEPTED.includes(file.type)) {
        message = 'Прикрепляйте изображения JPEG или PNG.';
      } else if (file.size > MAX_BYTES || file.size === 0) {
        message = 'Допустимый размер изображения до 8 МиБ.';
      } else {
        accepted.push({ id: nextAttachmentId.current++, file });
      }
    }
    if (accepted.length > 0) {
      draftKey.current = null;
      setFiles(previous => [...previous, ...accepted]);
    }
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
    if (sendDisabled) return;
    draftKey.current ??= actionKey();
    await post({ text: confirmFromComposer ? '' : value.trim(), files: files.map(attachment => attachment.file), key: draftKey.current,
      modelId: confirmFromComposer || textDimension && !models.selected.available ? undefined : models.modelId, createdAt: new Date().toISOString(),
      review: activeReview && reviewSubmission(activeReview, confirmFromComposer ? 'confirm' : 'revise') }, true);
  }

  async function retry(turn: FailedTurn) {
    if (disabled || actionInFlight.current) return;
    actionInFlight.current = true;
    setRetrying(turn);
    setRetryError(undefined);
    try {
      await onRetry(turn);
    } catch (failure) {
      setRetryError({ turn, text: errorText(failure) });
    } finally {
      actionInFlight.current = false;
      setRetrying(undefined);
    }
  }

  function answerQuestions(answers: QuestionAnswer[]) {
    if (composerDisabled || actionInFlight.current || !dimensionPrompt && (models.waiting || modelProblem)) return;
    const text = answers.length === 1 ? answers[0].answer :
      answers.map(({ question, answer }) => question + ' — ' + answer).join('\n');
    void post({ text, key: actionKey(), createdAt: new Date().toISOString(), modelId: dimensionPrompt && !models.selected.available ? undefined : models.modelId,
      files: files.map(attachment => attachment.file) }, true);
  }

  async function post(submission: ChatSubmission, clearDraft = false) {
    if (disabled || actionInFlight.current) return;
    actionInFlight.current = true;
    setBusy(true);
    setReviewBusy(submission.review?.reviewAction);
    if (submission.review?.reviewAction === 'decline')
      declineFocus.current = { id: submission.review.reviewId, version: submission.review.reviewVersion };
    setError('');
    try {
      await onSend(submission);
      if (promptMessage) saveQuestionDraft('answers:' + promptMessage.id);
      if (clearDraft) { setValue(''); setFiles([]); draftKey.current = null; }
    } catch (failure) {
      declineFocus.current = undefined;
      setError(errorText(failure));
    } finally {
      actionInFlight.current = false;
      setBusy(false);
      setReviewBusy(undefined);
    }
  }

  function decide(review: ReviewSubmission) {
    if (composerDisabled || actionInFlight.current) return;
    const selected = review.reviewAction === 'prepare' && !models.waiting && models.selected.available ? models.modelId : undefined;
    void post({ key: actionKey(), text: '', files: [], modelId: selected, createdAt: new Date().toISOString(), review });
  }

  function restoreDraft(submission: ChatSubmission) {
    setValue(submission.text);
    setFiles(submission.files.map(file => ({ id: nextAttachmentId.current++, file })));
    if (submission.modelId && models.options.some(model => model.id === submission.modelId)) models.choose(submission.modelId);
    draftKey.current = null;
    setError('');
    onRestoreDraft(submission);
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
      {messages.length === 0 && !unconfirmed && <div className="chat-intro">
        <div className="assistant-icon"><Bot size={19} /></div>
        <h3>{project ? readOnly ? 'Сообщений пока нет' : 'Опишите мебель' : 'Выберите проект'}</h3>
        {(!project || !readOnly) && <p>{project ? 'Укажите габариты, материалы и наполнение. Фото или эскиз помогут уточнить конструкцию.' : 'Здесь появится переписка по проекту.'}</p>}
      </div>}
      {messages.map(message => {
        const linked = message.revisionId && project?.revisions.find(item => item.id === message.revisionId);
        const assistant = message.role === 'assistant';
        const failed = !assistant ? message.retry ?? (project?.retry?.turnId === message.id ? project.retry : undefined) : undefined;
        const sameAttempt = (attempt?: FailedTurn) => !!failed && attempt?.turnId === failed.turnId && attempt.generation === failed.generation;
        const nextError = sameAttempt(retryError?.turn) ? retryError?.text : undefined;
        const originalError = message.error ?? (project?.retry?.turnId === message.id ? project.error : undefined);
        const failure = message.failure ?? (project?.retry?.turnId === message.id ? project.failure : undefined);
        const modelName = message.modelName || (message.modelId && (models.catalog.models.find(model => model.id === message.modelId)?.name ?? message.modelId.split('/').at(-1)));
        const review = message.dimensionReview;
        const hasReview = review && reviewAnchors.get(`${review.id}:${review.version}`) === message.id;
        const reference = assistant ? message.clarificationReference : undefined;
        const canDecide = hasReview && activeReview === review && !readOnly && !archived;
        const canPrepare = recoveryTurnId && message.id === `${recoveryTurnId}-reply` && !readOnly && !archived;
        const needsDimension = !readOnly && message.id === promptMessage?.id && dimensionPrompt;
        return <article className={`chat-message ${assistant ? 'assistant-message' : 'user-message'}`} key={message.id}>
          <div className="message-heading">
            <span>{assistant && <span className="assistant-avatar"><Bot size={14} /></span>}
              {assistant ? <span className="assistant-model" title={modelName}>{modelName || 'Помощник PERO'}</span> : 'Вы'}</span>
            {message.createdAt && <time dateTime={message.createdAt}>{clockTime(message.createdAt)}</time>}
          </div>
          {message.text && !needsDimension && <p className="message-text">{message.text}</p>}
          {assistant && message.id === promptMessage?.id && !needsDimension && !readOnly && !archived &&
            !hasReview && !unconfirmed && !value.trim() && message.text &&
            <ClarificationDialog key={message.id} draftId={message.id} questions={message.questions ?? [{ question: message.text }]}
              disabled={composerDisabled || models.waiting || !!modelProblem} onAnswer={answerQuestions} />}
          {reference && <button type="button" className="clarification-photo-button"
            aria-label={`Увеличить фото с отметкой «${reference.label}»`} onClick={() => setPreview(reference)}>
            <ClarificationPhoto reference={reference} />
            <span><Maximize2 size={13} aria-hidden="true" /> Увеличить фото</span>
          </button>}
          {!!message.images?.length && <div className="message-attachments scrollable" role="group" aria-label="Вложения сообщения" tabIndex={0}>
            {message.images.map(file => <AttachmentThumb key={file.id} file={file} onOpen={setPreview} />)}
          </div>}
          {hasReview && <DimensionReviewCard review={review} disabled={composerDisabled} action={canDecide ? reviewBusy : undefined}
            onConfirm={canDecide ? () => decide(reviewSubmission(review, 'confirm')) : undefined}
            onDecline={canDecide && review.state === 'pending' ? () => decide(reviewSubmission(review, 'decline')) : undefined} />}
          {needsDimension && <DimensionChoiceCard prompt={needsDimension} message={message.text}
            disabled={composerDisabled || !!archived} estimating={reviewBusy === 'prepare'} draftId={message.id}
            onEnter={text => answerQuestions([{ question: message.text, answer: text }])}
            onAttach={!project?.activeRevisionId && !needsDimension.canEstimate ? () => fileInput.current?.click() : undefined}
            onEstimate={canPrepare && needsDimension.canEstimate ? () => decide({ reviewId: recoveryTurnId, reviewVersion: 0, reviewAction: 'prepare' }) : undefined} />}
          {canPrepare && !needsDimension && <button className="button small secondary dimension-review-prepare" type="button" disabled={composerDisabled}
            onClick={() => decide({ reviewId: recoveryTurnId, reviewVersion: 0, reviewAction: 'prepare' })}>
            {reviewBusy === 'prepare' && <LoaderCircle size={14} className="spin" aria-hidden="true" />}Оценить по имеющимся фото
          </button>}
          {failed && <div className="message-recovery">
            <p>{originalError ?? 'Работа по этому сообщению прервалась.'}</p>
            <FailureDetails failure={failure} />
            {nextError && <p role="status">{sameAttempt(reconnecting) ? 'Повтор пока не подтверждён. Проверяем состояние сообщения.' : nextError}</p>}
            {!readOnly && !archived && failure?.retryable !== false && <RetryButton disabled={disabled} waiting={sameAttempt(retrying)} onClick={() => { void retry(failed); }} />}
          </div>}
          {linked && <button type="button" className="revision-link" onClick={() => onRevision(linked.id)}><span>Редакция {linked.number}</span><span>{linked.id === revision?.id ? 'Открыта' : 'Открыть модель'}</span></button>}
        </article>;
      })}
      {unconfirmed && <article className="chat-message user-message unconfirmed-message" aria-label="Неподтверждённая отправка">
        <div className="message-heading"><span>Вы</span><time dateTime={unconfirmed.submission.createdAt}>{clockTime(unconfirmed.submission.createdAt)}</time></div>
        {unconfirmedText && <p className="message-text">{unconfirmedText}</p>}
        {!!unconfirmed.submission.files.length && <div className="message-attachments scrollable" role="group" aria-label="Вложения сообщения" tabIndex={0}>
          {unconfirmed.submission.files.map((file, index) => <LocalThumb key={index} id={`${unconfirmed.submission.key}-${index}`} file={file} onOpen={setPreview} />)}
        </div>}
        <div className="message-recovery">
          <p role="status">{unconfirmed.error ?? 'Сервер пока не подтвердил отправку.'}</p>
          {!unconfirmed.durable && <p>Эта отправка хранится до закрытия или перезагрузки страницы.</p>}
          {!readOnly && !archived && <div className="recovery-actions">
            {!rejectedReview && <RetryButton disabled={disabled} waiting={busy} onClick={() => { void post(unconfirmed.submission); }} />}
            {unconfirmed.rejected && <button className="button small secondary" type="button" disabled={disabled} onClick={() =>
              recoveryAction && recoveryAction !== 'revise' ? onRestoreDraft(unconfirmed.submission) : restoreDraft(unconfirmed.submission)}>
              {recoveryAction && recoveryAction !== 'revise' ? 'Закрыть' : 'Изменить черновик'}
            </button>}
          </div>}
        </div>
      </article>}
      {project?.status === 'clarify' && extraClarifications.length > 0 && <div className="chat-state" role="status"><CircleAlert size={17} /><ul>{extraClarifications.map(text => <li key={text}>{text}</li>)}</ul></div>}
      {project?.status === 'error' && !project.retry && !messages.some(message => message.retry && message.error === project.error) &&
        <div className="chat-state failure" role="alert"><CircleAlert size={17} /><div><strong>Редакция не собрана</strong>{project.error && <p>{project.error}</p>}
          <FailureDetails failure={project.failure} /></div></div>}
    </div>
    {project && pending && <WorkActivity key={project.activeTurnId ?? `${project.id}-pending`} projectId={project.id}
      turnId={project.activeTurnId} startedAt={workStartedAt} onDone={onWorkDone} />}
    {project && archived && <div className="chat-footer archive-footer">
      <span><Clock3 size={15} />Архивная редакция</span>
      <button type="button" className="button small secondary" onClick={() => onSelectRevision(project.activeRevisionId!)}>К текущей редакции</button>
    </div>}
    {project && !archived && readOnly && <div className="chat-footer archive-footer">
      <span>Только чтение</span>
      {onSignIn && <button className="button primary sign-in-small" type="button" disabled={accountBusy} onClick={onSignIn}>Войти</button>}
    </div>}
    {project && !archived && !readOnly && <div className="chat-footer">
      <form className={`composer${drop ? ' over-drop' : ''}`} onSubmit={send} onDrop={receiveDrop}
        onDragOver={event => { if (!composerDisabled && event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDrop(true); } }}
        onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDrop(false); }}>
        {!!files.length && <div className="draft-attachments scrollable" role="group" aria-label="Прикреплённые изображения" tabIndex={0}>
          {files.map(attachment => <LocalThumb key={attachment.id} id={`draft-${attachment.id}`} file={attachment.file} disabled={composerDisabled} onOpen={setPreview}
            remove={() => { setFiles(previous => previous.filter(item => item.id !== attachment.id)); draftKey.current = null; setError(''); }} />)}
        </div>}
        <textarea ref={textarea} aria-label={activeReview ? 'Напишите поправку' : 'Сообщение'}
          placeholder={activeReview ? 'Напишите поправку' : 'Опишите изделие или задайте правку…'} value={value}
          rows={2} maxLength={8000} disabled={composerDisabled} onPaste={paste} onChange={event => { setValue(event.target.value); setError(''); draftKey.current = null; }}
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
          <button className="icon-button attach-button" type="button" disabled={composerDisabled} title="Прикрепить фото JPEG или PNG" aria-label="Прикрепить фото" onClick={() => fileInput.current?.click()}><Paperclip size={17} /></button>
          <ChatModelPicker models={models.options}
            selected={models.selected} disabled={composerDisabled || models.waiting} descriptionId={modelProblem ? modelNoticeId : undefined} onChange={id => {
              models.choose(id);
              draftKey.current = null;
              setError('');
            }} />
          <button className="button primary send-button" type="submit" disabled={sendDisabled} aria-label="Отправить сообщение" aria-describedby={modelProblem && !textReview ? modelNoticeId : undefined} title="Отправить сообщение">{busy && !reviewBusy ? <LoaderCircle size={19} className="spin" /> : <ArrowUp size={19} />}</button>
        </div>
        {modelProblem && <p id={modelNoticeId} className="composer-model-notice" role="status"><CircleAlert size={14} />{modelProblem}</p>}
        {models.failed && <p className="composer-model-notice"><span>Список моделей недоступен.</span><button className="text-action" type="button" onClick={models.retry}>Повторить</button></p>}
      </form>
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>}
    {preview && <Dialog title={'attachment' in preview ? preview.label : preview.name} onClose={() => setPreview(undefined)} wide>
      {'attachment' in preview ? <ClarificationPhoto reference={preview} expanded /> : <img className="image-preview" src={preview.url} alt={preview.name} />}
    </Dialog>}
  </aside>;
}
