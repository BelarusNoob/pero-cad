import { Accordion, Button, Checkbox, Group, Stack, Text, Textarea, TextInput } from '@mantine/core';
import { Download, Link2, Printer, QrCode as QrIcon, RefreshCw, Unlink } from 'lucide-react';
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ApiError, errorText, json } from './api';
import { useCadLabelPrint } from './CadLabelPrint';
import { CadReviewStages } from './CadReviewStages';
import { revisionNumber } from './format';
import { QrCode, qrCodeSvg } from './QrCode';
import './review-sharing.css';

type DownloadPermissions = { allowOriginal: boolean; allowDrawings: boolean };
type OwnerReview = DownloadPermissions & {
  id: string; revisionId: string; number: number; publishedAt: string; allowAppearance: boolean; allowComments: boolean;
};
type OwnerReviewResponse = { review: OwnerReview | null };
type PublishedReview = { review: OwnerReview; token: string };
type IssuedReviewLink = { reviewId: string; url: string };
type ReviewEmbed = { id: string; createdAt: string };
type IssuedEmbedCode = { embedId: string; code: string };
type ReviewAction = 'create' | 'republish' | 'revoke' | 'permissions' | 'create-embed' | 'revoke-embed';

const trackMountedRequest = (signal: AbortSignal) => () => !signal.aborted;

async function request(path: string, init?: RequestInit) {
  const response = await fetch(path, { mode: 'same-origin', cache: 'no-store', ...init });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ApiError(response.status, typeof body?.error === 'string' ? body.error : 'Сервис временно недоступен.');
  }
  return response;
}

async function readReview(endpoint: string, signal: AbortSignal) {
  const response = await request(endpoint, { signal });
  const result: OwnerReviewResponse = await response.json();
  return result.review;
}

function reviewResource(endpoint: string, reviewId: string, resource: 'publish' | 'permissions' | 'embed') {
  return `${endpoint}/${encodeURIComponent(reviewId)}/${resource}`;
}

export async function republishReview(endpoint: string, reviewId: string, revisionId: string, signal: AbortSignal) {
  const response = await request(reviewResource(endpoint, reviewId, 'publish'), { ...json({ revisionId }), signal });
  const result: Pick<PublishedReview, 'review'> = await response.json();
  return result.review;
}

export function rebindReviewLink(issued: IssuedReviewLink | undefined, previousReviewId: string, reviewId: string) {
  return issued?.reviewId === previousReviewId ? { ...issued, reviewId } : undefined;
}

export const reviewAccessApi = {
  async setPermissions(endpoint: string, reviewId: string, { allowOriginal, allowDrawings }: DownloadPermissions, signal: AbortSignal) {
    const response = await request(reviewResource(endpoint, reviewId, 'permissions'), {
      ...json({ allowOriginal, allowDrawings }), signal,
    });
    const { review }: { review: OwnerReview } = await response.json();
    return review;
  },
  async readEmbed(endpoint: string, reviewId: string, signal: AbortSignal) {
    const response = await request(reviewResource(endpoint, reviewId, 'embed'), { signal });
    const { embed }: { embed: ReviewEmbed | null } = await response.json();
    return embed;
  },
  async createEmbed(endpoint: string, reviewId: string, signal: AbortSignal): Promise<{ embed: ReviewEmbed; token: string }> {
    return (await request(reviewResource(endpoint, reviewId, 'embed'), { method: 'POST', signal })).json();
  },
  async revokeEmbed(endpoint: string, reviewId: string, embedId: string, signal: AbortSignal) {
    await request(`${reviewResource(endpoint, reviewId, 'embed')}/${encodeURIComponent(embedId)}`, { method: 'DELETE', signal });
  },
};

export function reviewEmbedCode(token: unknown, site: string) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(token)) return undefined;
  const padded = token.replaceAll('-', '+').replaceAll('_', '/') + '=';
  if (btoa(atob(padded)) !== padded) return undefined;
  try {
    const base = new URL(site);
    if ((base.protocol !== 'https:' && base.protocol !== 'http:') || base.username || base.password) return undefined;
    const address = new URL('/api/web/embed', base.origin);
    address.hash = new URLSearchParams({ embed: token }).toString();
    return `<iframe src="${address.href}" title="3D-модель PERO CAD" width="640" height="480" loading="lazy" referrerpolicy="no-referrer" allowfullscreen></iframe>`;
  } catch {
    return undefined;
  }
}

export function confirmedEmbedCode(issued: IssuedEmbedCode | undefined, embed?: ReviewEmbed | null) {
  return issued?.embedId === embed?.id ? issued : undefined;
}

function ReviewQr({ link, disabled, onPrint }: { link: string; disabled: boolean; onPrint: () => boolean }) {
  const [shown, setShown] = useState(false);
  const [error, setError] = useState('');
  const controls = useId();
  const release = useRef<() => void>(undefined);

  useLayoutEffect(() => () => release.current?.(), []);

  function download() {
    setError('');
    release.current?.();
    const url = URL.createObjectURL(new Blob([qrCodeSvg(link)], { type: 'image/svg+xml;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'pero-cad-obzor.svg';
    const timer = window.setTimeout(dispose, 1000);
    function dispose() {
      URL.revokeObjectURL(url);
      window.clearTimeout(timer);
      if (release.current === dispose) release.current = undefined;
    }
    release.current = dispose;
    try { anchor.click(); } catch {
      dispose();
      setError('Не удалось скачать QR обзора.');
    }
  }

  function printCode() {
    setError(onPrint() ? '' : 'Не удалось открыть печать.');
  }

  return <div className="cad-review-qr">
    <Button type="button" variant="default" aria-expanded={shown} aria-controls={controls} disabled={disabled}
      leftSection={<QrIcon size={16} aria-hidden="true" />} onClick={() => setShown(value => !value)}>QR обзора</Button>
    <div id={controls} hidden={!shown} className="cad-review-qr-code">
      {shown && <>
        <QrCode label="QR обзора" value={link} />
        <Group gap="xs">
          <Button type="button" variant="default" disabled={disabled} onClick={printCode}
            leftSection={<Printer size={16} aria-hidden="true" />}>Печать QR обзора</Button>
          <Button type="button" variant="default" disabled={disabled} onClick={download}
            leftSection={<Download size={16} aria-hidden="true" />}>Скачать SVG</Button>
        </Group>
        {error && <p className="form-error" role="alert">{error}</p>}
      </>}
    </div>
  </div>;
}

type CadShareProps = {
  projectId: string;
  revisionId: string;
  selectedRevisionNumber: number;
  canPublish?: boolean;
  originalDownloadAvailable?: boolean;
  prefillLibraryPrice?: boolean;
  onPublished?: () => void;
  renderContainer?: (content: ReactNode) => ReactNode;
  onExpired: (error: ApiError) => void;
  trackReviewRequest?: (signal: AbortSignal) => () => boolean;
};

export function CadShare(props: CadShareProps) {
  return <ProjectShare key={props.projectId} {...props} />;
}

function ProjectShare({ projectId, revisionId, selectedRevisionNumber, canPublish = true, originalDownloadAvailable = false, prefillLibraryPrice = false,
  onExpired, onPublished, renderContainer, trackReviewRequest = trackMountedRequest }: CadShareProps) {
  const endpoint = `/api/web/cad/projects/${encodeURIComponent(projectId)}/review`;
  const [active, setActive] = useState<OwnerReview | null>();
  const [issued, setIssued] = useState<IssuedReviewLink>();
  const [actionStatus, setActionStatus] = useState('');
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [pendingAction, setPendingAction] = useState<ReviewAction>();
  const [allowAppearance, setAllowAppearance] = useState(false);
  const [allowComments, setAllowComments] = useState(false);
  const [permissionDraft, setPermissionDraft] = useState<{ reviewId: string; values: DownloadPermissions }>();
  const [embedState, setEmbedState] = useState<{ reviewId: string; embed: ReviewEmbed | null }>();
  const [embedError, setEmbedError] = useState('');
  const [issuedEmbed, setIssuedEmbed] = useState<IssuedEmbedCode>();
  const reading = useRef<AbortController | null>(null);
  const readingEmbed = useRef<AbortController | null>(null);
  const mutation = useRef<AbortController | null>(null);
  const copying = useRef<AbortController | null>(null);
  const linkField = useRef<HTMLInputElement>(null);
  const embedField = useRef<HTMLTextAreaElement>(null);
  const { print, clear: clearPrint, sheet: printSheet } = useCadLabelPrint();
  const activeId = active?.id;
  const link = issued?.reviewId === activeId ? issued?.url ?? '' : '';
  const embed = embedState?.reviewId === activeId ? embedState?.embed : undefined;
  const embedCode = confirmedEmbedCode(issuedEmbed, embed)?.code ?? '';
  const busy = pendingAction !== undefined;
  const canRepublish = canPublish && active != null && active.revisionId !== revisionId;
  const savedPermissions = {
    allowOriginal: originalDownloadAvailable && active?.allowOriginal === true,
    allowDrawings: active?.allowDrawings === true,
  };
  const permissions = permissionDraft?.reviewId === activeId ? permissionDraft?.values ?? savedPermissions : savedPermissions;
  const permissionsChanged = permissions.allowOriginal !== savedPermissions.allowOriginal || permissions.allowDrawings !== savedPermissions.allowDrawings;

  useLayoutEffect(() => {
    if (mutation.current) return;
    const abort = new AbortController();
    const isCurrent = trackReviewRequest(abort.signal);
    if (!isCurrent()) return;
    reading.current = abort;
    readReview(endpoint, abort.signal)
      .then(review => {
        if (!isCurrent()) return;
        setActive(review);
        setIssued(current => current?.reviewId === review?.id ? current : undefined);
        if (!review) setIssuedEmbed(undefined);
      })
      .catch(failure => {
        if (!isCurrent()) return;
        if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
        else setError(errorText(failure));
      });
    return () => {
      abort.abort();
      if (reading.current === abort) reading.current = null;
    };
  }, [endpoint, onExpired, refresh, trackReviewRequest]);

  useLayoutEffect(() => {
    if (!activeId) return;
    const abort = new AbortController();
    const isCurrent = trackReviewRequest(abort.signal);
    if (!isCurrent()) return;
    readingEmbed.current = abort;
    setEmbedError('');
    reviewAccessApi.readEmbed(endpoint, activeId, abort.signal).then(result => {
      if (!isCurrent()) return;
      setEmbedState({ reviewId: activeId, embed: result });
      setIssuedEmbed(current => confirmedEmbedCode(current, result));
    }).catch(failure => {
      if (!isCurrent()) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else setEmbedError(errorText(failure));
    });
    return () => {
      abort.abort();
      if (readingEmbed.current === abort) readingEmbed.current = null;
    };
  }, [endpoint, activeId, onExpired, trackReviewRequest]);

  useLayoutEffect(() => () => mutation.current?.abort(), []);
  useLayoutEffect(() => () => copying.current?.abort(), [link, embedCode]);
  useLayoutEffect(() => { clearPrint(); }, [link, clearPrint]);

  const refreshReview = useCallback(() => {
    setActive(undefined);
    setEmbedState(undefined);
    setRefresh(value => value + 1);
  }, []);

  async function perform<T>(action: ReviewAction, send: (signal: AbortSignal) => Promise<T>, apply: (result: T) => void) {
    if (mutation.current) return;
    const controller = new AbortController();
    const isCurrent = trackReviewRequest(controller.signal);
    if (!isCurrent()) return;
    mutation.current = controller;
    reading.current?.abort();
    if (action !== 'permissions') readingEmbed.current?.abort();
    copying.current?.abort();
    setPendingAction(action);
    setError('');
    setActionStatus('');
    try {
      const result = await send(controller.signal);
      if (isCurrent()) apply(result);
    } catch (failure) {
      if (!isCurrent()) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else {
        setError(errorText(failure));
        refreshReview();
      }
    } finally {
      if (mutation.current === controller) mutation.current = null;
      if (isCurrent()) setPendingAction(undefined);
    }
  }

  function changeReview(mode: 'toggle' | 'republish') {
    if (mode === 'republish') {
      if (!active || !canRepublish) return;
      void perform('republish', signal => republishReview(endpoint, active.id, revisionId, signal), review => {
        setActive(review);
        setIssued(current => rebindReviewLink(current, active.id, review.id));
        setActionStatus(`Редакция ${revisionNumber(review.number)} опубликована. Ссылка на обзор осталась прежней.`);
        onPublished?.();
      });
    } else if (active) {
      void perform('revoke', async signal => {
        try {
          await request(`${endpoint}/${encodeURIComponent(active.id)}`, { method: 'DELETE', signal });
        } catch (failure) {
          if (!(failure instanceof ApiError && failure.status === 404)) throw failure;
        }
        return readReview(endpoint, signal);
      }, review => {
        setActive(review);
        setIssued(undefined);
        setIssuedEmbed(undefined);
        setEmbedState(undefined);
        if (review && review.id !== active.id) setActionStatus('Появилась другая публикация. Проверьте её редакцию.');
      });
    } else if (active === null && canPublish) {
      void perform('create', async signal => {
        const response = await request(endpoint, { ...json({ revisionId, allowAppearance, allowComments }), signal });
        return response.json() as Promise<PublishedReview>;
      }, published => {
        const address = new URL('/', window.location.origin);
        address.hash = new URLSearchParams({ review: published.token }).toString();
        setActive(published.review);
        setIssued({ reviewId: published.review.id, url: address.href });
        onPublished?.();
      });
    }
  }

  function savePermissions(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!active || !permissionsChanged) return;
    void perform('permissions', signal => reviewAccessApi.setPermissions(endpoint, active.id, permissions, signal), review => {
      setActive(review);
      setPermissionDraft(undefined);
      setActionStatus('Права скачивания сохранены.');
    });
  }

  function createEmbed() {
    if (!active || embed !== null) return;
    void perform('create-embed', signal => reviewAccessApi.createEmbed(endpoint, active.id, signal), result => {
      const code = reviewEmbedCode(result.token, window.location.origin);
      setEmbedState({ reviewId: active.id, embed: result.embed });
      setIssuedEmbed(code ? { embedId: result.embed.id, code } : undefined);
      if (code) setActionStatus('Код встраивания создан.');
      else setError('Не удалось подготовить код встраивания.');
    });
  }

  function revokeEmbed() {
    if (!active || !embed) return;
    void perform('revoke-embed', signal => reviewAccessApi.revokeEmbed(endpoint, active.id, embed.id, signal), () => {
      setEmbedState({ reviewId: active.id, embed: null });
      setIssuedEmbed(undefined);
      setActionStatus('Встраивание отозвано.');
    });
  }

  async function copy(kind: 'link' | 'embed') {
    const text = kind === 'link' ? link : embedCode;
    if (!text || mutation.current) return;
    copying.current?.abort();
    const controller = new AbortController();
    const isCurrent = trackReviewRequest(controller.signal);
    if (!isCurrent()) return;
    copying.current = controller;
    try {
      await navigator.clipboard.writeText(text);
      if (isCurrent()) setActionStatus(kind === 'link' ? 'Ссылка скопирована.' : 'Код встраивания скопирован.');
    } catch {
      if (!isCurrent()) return;
      const field = kind === 'link' ? linkField.current : embedField.current;
      field?.focus();
      field?.select();
      setActionStatus(kind === 'link' ? 'Скопируйте выделенную ссылку.' : 'Скопируйте выделенный код.');
    } finally {
      if (copying.current === controller) copying.current = null;
    }
  }

  function printReview(number: number) {
    return print(<section className="cad-label-print-page">
      <article className="cad-printed-label">
        <QrCode label="QR обзора" value={link} />
        <div className="cad-printed-label-info"><strong>PERO CAD</strong><span>Обзор модели</span>
          <span>Редакция {revisionNumber(number)}</span></div>
      </article>
    </section>);
  }

  if (!canPublish && (active === null || active === undefined && !error)) return renderContainer?.(null) ?? null;
  const content = <Stack component="section" gap="xs" className="cad-share" aria-label="Обзор по ссылке">
    {active === undefined && (error ? <Group gap="xs">
      <Button variant="default" type="button" disabled={busy} onClick={() => { setError(''); refreshReview(); }}>
        Повторить проверку обзора
      </Button>
    </Group> : <Text size="sm" c="dimmed" role="status">Проверяем обзор…</Text>)}
    {(active || active === null && canPublish) && <>
      {active === null && <Stack gap={0}>
        <Checkbox className="cad-share-option" label="Разрешить менять декоры" checked={allowAppearance} disabled={busy}
          onChange={event => setAllowAppearance(event.currentTarget.checked)} />
        <Checkbox className="cad-share-option" label="Разрешить комментарии" checked={allowComments} disabled={busy}
          onChange={event => setAllowComments(event.currentTarget.checked)} />
      </Stack>}
      <Group gap="xs">
        {canRepublish && <Button type="button" disabled={busy} loading={pendingAction === 'republish'}
          leftSection={<RefreshCw size={16} aria-hidden="true" />} onClick={() => void changeReview('republish')}>
          Опубликовать редакцию {revisionNumber(selectedRevisionNumber)}
        </Button>}
        <Button type="button" variant={active ? 'default' : 'filled'} disabled={busy}
          loading={pendingAction === 'create' || pendingAction === 'revoke'}
          leftSection={active ? <Unlink size={16} aria-hidden="true" /> : <Link2 size={16} aria-hidden="true" />}
          onClick={() => void changeReview('toggle')}>
          {active ? 'Отключить обзор' : 'Опубликовать обзор'}
        </Button>
      </Group>
      {active && <Text size="sm" c="dimmed">Обзор открыт · Редакция {revisionNumber(active.number)}
        {active.allowAppearance && ' · Смена декоров разрешена'}
        {active.allowComments && ' · Комментарии разрешены'}</Text>}
    </>}
    {active && (link ? <>
      <Group gap="xs">
        <TextInput className="cad-share-link-field" ref={linkField} type="url" aria-label="Ссылка на обзор" value={link} readOnly
          onFocus={event => event.currentTarget.select()} />
        <Button variant="default" type="button" disabled={busy} onClick={() => void copy('link')}>Скопировать ссылку</Button>
      </Group>
      <ReviewQr key={link} link={link} disabled={busy} onPrint={() => printReview(active.number)} />
    </> : <Text size="sm" c="dimmed">Используйте сохранённую ссылку на этот обзор. Чтобы выдать новую, отключите обзор и опубликуйте его снова.</Text>)}
    {active && <Stack gap={0}>
      <Accordion className="cad-share-settings" multiple order={3} transitionDuration={0} keepMountedMode="display-none">
        <Accordion.Item value="documents">
          <Accordion.Control>Доступ к документам</Accordion.Control>
          <Accordion.Panel>
            <form method="post" onSubmit={savePermissions}>
              <Stack gap="xs">
                {originalDownloadAvailable && <Checkbox className="cad-share-option" label="Разрешить скачивать исходный файл"
                  checked={permissions.allowOriginal} disabled={busy} onChange={event => setPermissionDraft({
                    reviewId: active.id, values: { ...permissions, allowOriginal: event.currentTarget.checked },
                  })} />}
                <Checkbox className="cad-share-option" label="Разрешить скачивать чертежи"
                  checked={permissions.allowDrawings} disabled={busy} onChange={event => setPermissionDraft({
                    reviewId: active.id, values: { ...permissions, allowDrawings: event.currentTarget.checked },
                  })} />
                <Text size="sm" c="dimmed">Гость сможет скачать чертежи после их добавления к редакции.</Text>
                <Group gap="xs">
                  <Button type="submit" variant="default" disabled={busy || !permissionsChanged} loading={pendingAction === 'permissions'}>
                    Сохранить права скачивания
                  </Button>
                </Group>
              </Stack>
            </form>
          </Accordion.Panel>
        </Accordion.Item>
        <Accordion.Item value="embed">
          <Accordion.Control>Встраивание на сайт</Accordion.Control>
          <Accordion.Panel>
            <Stack gap="xs">
              {embed === undefined && (embedError ? <>
                <Text size="sm" className="form-error" role="alert">{embedError}</Text>
                <Group gap="xs">
                  <Button type="button" variant="default" disabled={busy} onClick={() => { setError(''); refreshReview(); }}>
                    Повторить проверку встраивания
                  </Button>
                </Group>
              </> : <Text size="sm" c="dimmed" role="status">Проверяем встраивание…</Text>)}
              {embed === null && <Group gap="xs">
                <Button type="button" variant="default" disabled={busy} loading={pendingAction === 'create-embed'} onClick={createEmbed}>
                  Создать код встраивания
                </Button>
              </Group>}
              {embed && <>
                {embedCode ? <Textarea label="Код встраивания" ref={embedField} readOnly spellCheck={false} value={embedCode} rows={3}
                  onFocus={event => event.currentTarget.select()} /> :
                  <Text size="sm" c="dimmed">Используйте ранее выданный код. Чтобы получить новый, отзовите встраивание и создайте его снова.</Text>}
                <Group gap="xs">
                  {embedCode && <Button type="button" variant="default" disabled={busy} onClick={() => void copy('embed')}>
                    Скопировать код
                  </Button>}
                  <Button type="button" variant="default" disabled={busy} loading={pendingAction === 'revoke-embed'} onClick={revokeEmbed}>
                    Отозвать встраивание
                  </Button>
                </Group>
              </>}
            </Stack>
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>
      <CadReviewStages key={active.id} projectId={projectId} reviewId={active.id} prefillLibraryPrice={prefillLibraryPrice}
        blocked={busy} trackRequest={trackReviewRequest} onExpired={onExpired} onStale={refreshReview} />
    </Stack>}
    {actionStatus && <Text size="sm" role="status">{actionStatus}</Text>}
    {error && <Text size="sm" className="form-error" role="alert">{error}</Text>}
  </Stack>;
  return <>{renderContainer ? renderContainer(content) : content}{link && printSheet}</>;
}
