import { ActionIcon, Alert, Button, Group, List, NativeSelect, Paper, Stack, Text, Textarea } from '@mantine/core';
import { cadModels, cadEfforts, defaultCadProfile, parseCadProfile, type CadProfile } from '../../../packages/web-model/src/cad-profile';
import { Sparkles, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { PlannerAiProposal, PlannerAiReply, PlannerAiSelection } from '../../../packages/web-model/src/planner-ai-types';
import { ApiError, errorText } from './api';
import { ClarificationDialog, continueInstruction } from './ClarificationDialog';
import { readQuestionDraft, saveQuestionDraft } from './question-draft';
import type { SessionExpired } from './use-cad-read';
import './planner-ai-panel.css';

export interface PlannerAiPanelProps {
  proposal?: PlannerAiProposal;
  baseRevisionId: string;
  contextKey?: string;
  selection?: PlannerAiSelection;
  request(instruction: string, signal: AbortSignal, profile: CadProfile): Promise<PlannerAiReply>;
  onPreview(proposal: PlannerAiProposal | undefined): void;
  onApply(proposal: PlannerAiProposal): Promise<boolean | void>;
  onClose(): void;
  onStale(): void;
  onExpired: SessionExpired;
  blockedReason?: string;
  selectedLabel?: string;
  applying?: boolean;
  previewReady?: boolean;
  attachmentSlot?: ReactNode;
  historySlot?: ReactNode;
  renderMatches?: (items: NonNullable<PlannerAiProposal['matches']>)=>ReactNode;
  product?: boolean;
  hasSources?: boolean;
  onInstruction?: (text:string)=>void;
}

const previewExpired = 'Срок предложения истёк. Запросите новое.';
const maxInstructionLength = 8000;
type Clarification = Extract<PlannerAiReply, { kind: 'clarify' }>;

function wellFormedProposal(proposal: PlannerAiProposal) {
  return typeof proposal.id === 'string' && !!proposal.id && typeof proposal.expiresAt === 'string' &&
    Number.isFinite(Date.parse(proposal.expiresAt)) && Array.isArray(proposal.summary) && proposal.summary.length > 0 &&
    proposal.summary.every(line => typeof line === 'string' && line.trim().length > 0);
}

function sameProposal(current: PlannerAiProposal | undefined, target: PlannerAiProposal) {
  return current?.id === target.id && current.baseRevisionId === target.baseRevisionId && current.expiresAt === target.expiresAt;
}

export function PlannerAiPanel(props: PlannerAiPanelProps) {
  const { proposal, baseRevisionId, request, onPreview, onApply, onClose, blockedReason, selectedLabel, applying,
    previewReady = true, attachmentSlot } = props;
  const titleId = useId(), instructionId = useId(), summaryId = useId();
  const draftId = 'planner:' + baseRevisionId;
  const [profile, setProfile] = useState<CadProfile>(() => {
    try { return parseCadProfile(readQuestionDraft('model')); }
    catch { return defaultCadProfile; }
  });
  function choose(values: Partial<Record<keyof CadProfile, string>>) {
    const next = parseCadProfile({ ...profile, ...values });
    saveQuestionDraft('model',next);
    setProfile(next);
  }
  const [saved] = useState(() => {
    const data = readQuestionDraft<{context?: string; instruction: string; question: Clarification}>(draftId);
    if (data && data.context === props.contextKey && data.question?.baseRevisionId === baseRevisionId) return data;
  });
  const [instruction, setInstruction] = useState(saved?.instruction ?? '');
  useEffect(()=>{ props.onInstruction?.(instruction); },[instruction,props.onInstruction]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [clarification, setClarification] = useState<Clarification | undefined>(saved?.question);
  const context = useRef(props.contextKey);
  const [error, setError] = useState('');
  const pending = useRef<{ controller: AbortController; baseRevisionId: string }>(undefined);
  const committing = useRef<PlannerAiProposal>(undefined);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const previousRevision = useRef(baseRevisionId);
  const latest = useRef(props);
  latest.current = props;
  const busy = applying || saving;
  const active = proposal?.baseRevisionId === baseRevisionId && wellFormedProposal(proposal) &&
    (busy || Date.parse(proposal.expiresAt) > Date.now()) ? proposal : undefined;

  function cancelRequest() {
    const request = pending.current;
    if (!request) return;
    pending.current = undefined;
    request.controller.abort();
    setLoading(false);
  }

  useEffect(() => () => {
    pending.current?.controller.abort();
    pending.current = undefined;
    committing.current = undefined;
  }, []);

  useEffect(() => {
    if (previousRevision.current === baseRevisionId) return;
    previousRevision.current = baseRevisionId;
    if (pending.current?.baseRevisionId !== baseRevisionId) cancelRequest();
    setClarification(undefined);
    setError('');
  }, [baseRevisionId]);

  useEffect(() => {
    if (context.current !== props.contextKey) {
      context.current = props.contextKey;
      setClarification(undefined);
      return;
    }
    if (clarification && clarification.baseRevisionId === baseRevisionId)
      saveQuestionDraft(draftId, { context: props.contextKey, selection: props.selection, instruction, question: clarification });
    else if (!loading) saveQuestionDraft(draftId);
  }, [props.contextKey, clarification, instruction, draftId, baseRevisionId, loading]);

  useEffect(() => {
    if (blockedReason) cancelRequest();
  }, [blockedReason]);

  useEffect(() => {
    if (loading) cancelButton.current?.focus({ preventScroll: true });
  }, [loading]);

  useEffect(() => {
    const current = latest.current;
    if (current.proposal && current.proposal.baseRevisionId !== baseRevisionId) current.onPreview(undefined);
  }, [proposal?.id, proposal?.baseRevisionId, baseRevisionId]);

  useEffect(() => {
    if (!proposal || proposal.baseRevisionId !== baseRevisionId || busy || !wellFormedProposal(proposal)) return;
    const watched = proposal;
    function expire() {
      const current = latest.current;
      if (current.applying || committing.current || pending.current || !sameProposal(current.proposal, watched)) return;
      current.onPreview(undefined);
      setError(previewExpired);
    }
    const delay = Date.parse(proposal.expiresAt) - Date.now();
    if (delay <= 0) { expire(); return; }
    if (delay > 2_147_483_647) return;
    const timer = window.setTimeout(expire, delay);
    return () => window.clearTimeout(timer);
  }, [proposal, baseRevisionId, busy]);

  function report(failure: unknown, applyingProposal = false) {
    const current = latest.current;
    if (failure instanceof ApiError && failure.status === 401) current.onExpired(failure);
    else if (failure instanceof ApiError && failure.status === 409) {
      current.onPreview(undefined);
      setError(failure.message);
      current.onStale();
    } else if (failure instanceof ApiError && (failure.status === 410 || applyingProposal && failure.status === 404)) {
      current.onPreview(undefined);
      setError(previewExpired);
    } else setError(errorText(failure));
  }

  async function ask(text: string) {
    if (text.length > maxInstructionLength) {
      setError('Задание с ответами превышает 8 000 символов. Сократите текст команды и повторите запрос.');
      return;
    }
    if ((!text && !props.hasSources) || pending.current || committing.current || blockedReason || applying) return;
    const flight = { controller: new AbortController(), baseRevisionId };
    pending.current = flight;
    setLoading(true);
    setError('');
    if(!active?.pendingQuestion)onPreview(undefined);
    try {
      const reply = await request(text, flight.controller.signal, profile);
      if (pending.current !== flight || flight.controller.signal.aborted || latest.current.baseRevisionId !== baseRevisionId ||
          latest.current.blockedReason || latest.current.applying) return;
      if (!reply || typeof reply !== 'object') throw new Error('ИИ вернул неполное предложение.');
      if (reply.baseRevisionId !== baseRevisionId) throw new ApiError(409, 'Предложение относится к другой редакции.');
      if (reply.kind === 'clarify' && typeof reply.message === 'string' && reply.message.trim()) {
        setInstruction(text || 'Спроектируй изделие по приложенным материалам.');
        setClarification(reply);
      }
      else if (reply.kind === 'proposal' && wellFormedProposal(reply)) {
        setInstruction(text || (reply.pendingQuestion?'Спроектируй изделие по приложенным материалам.':''));
        setClarification(reply.pendingQuestion?{...reply.pendingQuestion,baseRevisionId}:undefined);
        if (Date.parse(reply.expiresAt) <= Date.now()) setError(previewExpired);
        else latest.current.onPreview(reply);
      } else throw new Error('ИИ вернул неполное предложение.');
      saveQuestionDraft('answers:' + draftId);
    } catch (failure) {
      if (pending.current === flight && !flight.controller.signal.aborted && latest.current.baseRevisionId === baseRevisionId) report(failure);
    } finally {
      if (pending.current === flight) {
        pending.current = undefined;
        setLoading(false);
      }
    }
  }

  async function apply() {
    if (!active || active.pendingQuestion || !previewReady || pending.current || committing.current || applying || blockedReason) return;
    if (Date.parse(active.expiresAt) <= Date.now()) {
      onPreview(undefined);
      setError(previewExpired);
      return;
    }
    committing.current = active;
    setSaving(true);
    setError('');
    try {
      const applied = await onApply(active);
      if (applied !== false && committing.current === active && latest.current.baseRevisionId === baseRevisionId &&
          sameProposal(latest.current.proposal, active))
        latest.current.onPreview(undefined);
    } catch (failure) {
      if (committing.current === active && latest.current.baseRevisionId === baseRevisionId) report(failure, true);
    } finally {
      if (committing.current === active) {
        committing.current = undefined;
        setSaving(false);
      }
    }
  }

  function discard() {
    if (applying || committing.current) return;
    if(proposal?.pendingQuestion){
      cancelRequest();
      setClarification(undefined);
      saveQuestionDraft('answers:'+draftId);
      saveQuestionDraft(draftId);
    }
    onPreview(undefined);
    setError('');
  }

  function close() {
    if (applying || committing.current) return;
    cancelRequest();
    discard();
    onClose();
  }

  return <Paper component="aside" className={props.product ? 'product-chat planner-ai-panel scrollable' : 'planner-floating planner-ai-panel scrollable'} p="sm" aria-labelledby={titleId}
    data-ai-state={busy ? 'applying' : loading ? 'loading' : active ? 'preview' : clarification ? 'clarify' : 'idle'}
    onKeyDown={event => {
      if (!props.product && event.key === 'Escape' && !event.nativeEvent.isComposing && event.currentTarget.contains(event.target as Node)) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }}>
    <Group component="header" className="planner-ai-panel-heading" justify="space-between" wrap="nowrap" gap="xs">
      <Text component="h2" id={titleId} size="md" fw={650}><Sparkles size={17} aria-hidden="true" />{props.product ? 'Чат конструктора' : 'ИИ‑помощник'}</Text>
      {!props.product && <ActionIcon type="button" variant="subtle" aria-label="Закрыть ИИ‑помощник" disabled={busy} onClick={close}>
        <X size={19} aria-hidden="true" />
      </ActionIcon>}
    </Group>
    {props.historySlot}
    {selectedLabel && <Text size="sm" c="dimmed" className="planner-ai-note">Выбрано {selectedLabel}</Text>}
    {blockedReason && <Text size="sm" c="dimmed" className="planner-ai-note" role="status">{blockedReason}</Text>}
    <Stack gap="xs" renderRoot={props => <form {...props} method="post" onSubmit={event => {
      event.preventDefault();
      void ask(instruction.trim());
    }} />}>
      <Textarea id={instructionId} label="Команда для ИИ" rows={3} maxLength={maxInstructionLength} value={instruction} disabled={loading || busy}
        placeholder={props.product ? 'Опишите изделие или прикрепите фото, эскиз, PDF…' : 'Например, размести шкаф вдоль задней стены'}
        onChange={event => { setInstruction(event.currentTarget.value); setError(''); setClarification(undefined); }}
        onKeyDown={event => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }} />
      {props.product ? <fieldset className="product-files" disabled={loading || busy}>{attachmentSlot}</fieldset> : attachmentSlot}
      <div className="planner-model-controls">
        <NativeSelect label="Модель" size="xs" value={profile.model} disabled={loading || busy}
          data={Object.entries(cadModels).map(([value,label])=>({value,label}))}
          onChange={event=>choose({model:event.currentTarget.value})} />
        <NativeSelect label="Глубина рассуждения" size="xs" value={profile.effort} disabled={loading || busy}
          data={Object.entries(cadEfforts).map(([value,label])=>({value,label}))}
          onChange={event=>choose({effort:event.currentTarget.value})} />
      </div>
      <Group className="planner-ai-panel-actions" gap={6}>
        <Button type="submit" variant={props.product ? 'filled' : 'default'} aria-label={props.product ? 'Отправить задание' : 'Получить предложение'} loading={loading}
          disabled={(!instruction.trim() && !props.hasSources) || loading || busy || !!blockedReason} leftSection={<Sparkles size={16} aria-hidden="true" />}>
          {props.product ? 'Отправить задание' : 'Получить предложение'}
        </Button>
        {loading && <Button ref={cancelButton} type="button" variant="subtle" onClick={cancelRequest}>Отменить запрос</Button>}
      </Group>
      {loading && <Text size="sm" c="dimmed" role="status">Готовим предложение…</Text>}
    </Stack>
    {clarification && <Stack gap="xs" className="planner-ai-clarification">
      <Text size="sm" role="status">{clarification.message}</Text>
      <ClarificationDialog key={instruction} draftId={draftId} questions={clarification.questions ?? [{ question: clarification.message }]}
        disabled={loading || busy || !!blockedReason}
        onAnswer={answers => void ask(continueInstruction(instruction, answers))} />
    </Stack>}
    {error && <Alert color="red" role="alert">{error}</Alert>}
    {props.renderMatches?.(active?.matches??clarification?.matches??[])}
    {active && <Stack component="section" className="planner-ai-panel-proposal" aria-labelledby={summaryId} gap="xs">
      <Text component="h3" id={summaryId} size="sm" fw={650}>Предлагаемые изменения</Text>
      <List size="sm" spacing={5} aria-labelledby={summaryId}>
        {active.summary.map((line, index) => <List.Item key={`${active.id}-${index}`}>{line}</List.Item>)}
      </List>
      <Group className="planner-ai-panel-actions" gap={6}>
        {!active.pendingQuestion&&<Button type="button" loading={busy} disabled={busy || loading || !!blockedReason || !previewReady}
          title={!previewReady ? 'Дождитесь загрузки 3D' : undefined} onClick={() => void apply()}>
          Применить предложение
        </Button>}
        <Button type="button" variant="default" disabled={busy} onClick={discard}>Отменить предложение</Button>
      </Group>
    </Stack>}
  </Paper>;
}
