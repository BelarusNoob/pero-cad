import { Accordion, Alert, Button, FileInput, List, Stack, Text, Textarea, TextInput } from '@mantine/core';
import { useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { actionKey, ApiError, errorText, unconfirmedResponse } from './api';
import { cadLibraryApi, cadPriceByn, missingCadRoute } from './cad-library-api';
import { CadPriceInput } from './CadPriceInput';
import { cadReviewStagesApi, maxStagePhotoSize, stagePhotoTypes } from './cad-review-stages-api';
import type { CadReviewStagesSnapshot, CadStageDraft } from './cad-review-stages-api';
import { fullDate, money, revisionNumber } from './format';
import type { Decimal } from './types';
import type { SessionExpired } from './use-cad-read';
import './cad-library.css';

type Props = {
  projectId: string; reviewId: string; prefillLibraryPrice: boolean; blocked: boolean;
  trackRequest: (signal: AbortSignal) => () => boolean;
  onExpired: SessionExpired; onStale: () => void;
};

function sameDraft(previous: CadStageDraft, next: CadStageDraft) {
  return previous.label === next.label && previous.comment === next.comment && previous.priceByn === next.priceByn && previous.photo === next.photo;
}

export function CadReviewStages({ projectId, reviewId, prefillLibraryPrice, blocked, trackRequest, onExpired, onStale }: Props) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<CadReviewStagesSnapshot>();
  const [readError, setReadError] = useState('');
  const [writeError, setWriteError] = useState('');
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [label, setLabel] = useState('');
  const [comment, setComment] = useState('');
  const [price, setPrice] = useState('');
  const [photo, setPhoto] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const priceEdited = useRef(false);
  const libraryPrice = useRef('');
  const reading = useRef<AbortController | null>(null);
  const sending = useRef<AbortController | null>(null);
  const last = useRef<{ key: string; draft: CadStageDraft } | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    if (!current()) return;
    reading.current = abort;
    setReadError('');
    cadReviewStagesApi.list(projectId, reviewId, abort.signal).then(result => {
      if (current()) setSnapshot(previous => previous && previous.version > result.version ? previous : result);
    }).catch(failure => {
      if (!current()) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else if (failure instanceof ApiError && failure.status === 409) onStale();
      else setReadError(missingCadRoute(failure) ? 'На этом сервере этапы обзора недоступны.' : errorText(failure));
    });
    return () => {
      abort.abort();
      if (reading.current === abort) reading.current = null;
    };
  }, [open, projectId, reviewId, refresh, onExpired, onStale, trackRequest]);

  useLayoutEffect(() => {
    if (!open || !prefillLibraryPrice) return;
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    if (!current()) return;
    cadLibraryApi.project(projectId, abort.signal).then(project => {
      if (!current() || project.id !== projectId) return;
      libraryPrice.current = project.priceByn ?? '';
      if (!priceEdited.current) setPrice(libraryPrice.current);
    }).catch(failure => {
      if (current() && failure instanceof ApiError && failure.status === 401) onExpired(failure);
    });
    return () => abort.abort();
  }, [open, prefillLibraryPrice, projectId, onExpired, trackRequest]);
  useLayoutEffect(() => () => sending.current?.abort(), []);

  const photoError = photo && (photo.size === 0 || !stagePhotoTypes.some(type => type === photo.type)
    ? 'Выберите изображение PNG или JPEG.' : photo.size > maxStagePhotoSize ? 'Выберите фото размером до 8 МиБ.' : undefined);

  async function publish(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!snapshot || blocked || sending.current || !label.trim() || photoError) return;
    let draft: CadStageDraft;
    try {
      draft = { label: label.trim(), comment: comment.trim() || undefined, priceByn: cadPriceByn(price) ?? undefined, photo: photo ?? undefined };
    } catch (failure) {
      setWriteError(errorText(failure));
      return;
    }
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    if (!current()) return;
    const key = last.current && sameDraft(last.current.draft, draft) ? last.current.key : actionKey();
    last.current = { key, draft };
    sending.current = abort;
    reading.current?.abort();
    setBusy(true);
    setWriteError('');
    setNotice('');
    try {
      const result = await cadReviewStagesApi.publish(projectId, reviewId, draft, key, abort.signal);
      if (!current()) return;
      setSnapshot(previous => previous && previous.version > result.version ? previous : result);
      last.current = null;
      priceEdited.current = false;
      setLabel('');
      setComment('');
      setPrice(libraryPrice.current);
      setPhoto(null);
      setNotice('Этап опубликован по действующей ссылке.');
    } catch (failure) {
      if (!current()) return;
      const unconfirmed = unconfirmedResponse(failure);
      if (!unconfirmed) last.current = null;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else if (failure instanceof ApiError && failure.status === 409) onStale();
      else setWriteError(unconfirmed
        ? 'Не удалось подтвердить публикацию. Повторите отправку этапа.' : errorText(failure));
    } finally {
      if (sending.current === abort) sending.current = null;
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  const disabled = busy || blocked;
  return <Accordion className="cad-share-settings" order={3} transitionDuration={0} keepMountedMode="display-none"
    value={open ? 'stages' : null} onChange={value => setOpen(value === 'stages')}>
    <Accordion.Item value="stages">
      <Accordion.Control>Этапы проекта</Accordion.Control>
      <Accordion.Panel>
        <div className="cad-stage-settings">
          {open && !snapshot && !readError && <Text size="sm" c="dimmed" role="status">Загружаем этапы…</Text>}
          {readError && <Alert color="red" role="alert">
            <Text size="sm">{readError}</Text>
            <Button type="button" variant="subtle" disabled={disabled} onClick={() => setRefresh(value => value + 1)}>Обновить</Button>
          </Alert>}
          {snapshot && <>
            <form className="pero-access-form" method="post" onSubmit={event => { void publish(event); }}>
              <TextInput label="Название этапа" value={label} onChange={event => setLabel(event.target.value)} maxLength={120}
                required withAsterisk={false} disabled={disabled} />
              <Textarea label="Комментарий к этапу" value={comment} onChange={event => setComment(event.target.value)}
                maxLength={2000} autosize minRows={2} maxRows={6} disabled={disabled} />
              <CadPriceInput value={price} onChange={value => { priceEdited.current = true; setPrice(value); }} disabled={disabled} />
              <FileInput label="Фото этапа" placeholder="Выберите фото" description="PNG или JPEG до 8 МиБ" accept="image/png,image/jpeg,.png,.jpeg,.jpg"
                value={photo} onChange={setPhoto} disabled={disabled} error={photoError || undefined}
                clearable clearButtonProps={{ 'aria-label': 'Убрать фото' }} />
              {writeError && <Text size="sm" role="alert" className="form-error">{writeError}</Text>}
              <Button type="submit" loading={busy} disabled={disabled || !label.trim() || !!photoError}>Опубликовать этап</Button>
            </form>
            {notice && <Text size="sm" role="status">{notice}</Text>}
            <Stack gap="xs">
              <Text component="h3" fw={650}>Опубликованные этапы</Text>
              {snapshot.stages.length === 0 && <Text size="sm" c="dimmed">Опубликованных этапов пока нет.</Text>}
              {snapshot.stages.length > 0 && <List type="ordered" role="list" className="cad-stage-list" listStyleType="none">
                {[...snapshot.stages].sort((a, b) => b.sequence - a.sequence).map(item => <List.Item key={item.id}>
                  <Text component="span" display="block" fw={600}>{item.label}</Text>
                  <Text component="span" display="block" size="sm" c="dimmed">
                    Редакция {revisionNumber(item.revisionNumber)} · {fullDate(item.createdAt)}
                  </Text>
                  {item.priceByn !== null && <Text component="span" display="block" size="sm">{money(item.priceByn as Decimal)}</Text>}
                  {item.comment && <Text component="span" display="block" size="sm" className="cad-stage-comment">{item.comment}</Text>}
                  {item.photo && <img src={cadReviewStagesApi.photoUrl(projectId, reviewId, item.id)} loading="lazy"
                    alt={`Фото этапа «${item.label}»`} />}
                </List.Item>)}
              </List>}
            </Stack>
          </>}
        </div>
      </Accordion.Panel>
    </Accordion.Item>
  </Accordion>;
}
