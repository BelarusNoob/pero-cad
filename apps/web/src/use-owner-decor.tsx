import { useMemo, useRef, useState } from 'react';
import { ApiError, errorText } from './api';
import { ownerCatalogImage } from './decor-assets';
import type { DecorChange } from './decor-assets';
import { ReviewDecorPanel } from './ReviewDecorPanel';
import type { ReviewSurfaceTexture } from './review-materials';
import type { Part } from './types';
import type { SessionExpired } from './use-cad-read';
import { useDecorImages } from './use-decor-images';

export type OwnerDecorActions = {
  editable: boolean;
  busy: boolean;
  saved: readonly { partId: string; decorId: string }[];
  mode: 'import' | 'planner';
  onSave: (changes: DecorChange[]) => Promise<boolean>;
  onStale: () => void;
};

const maxChanges = 128;
const noSavedDecors: OwnerDecorActions['saved'] = [];
const noTextures: ReadonlyMap<string, ReviewSurfaceTexture> = new Map();
const catalogTexture = (decorId: string, signal: AbortSignal) => ownerCatalogImage(decorId, 'texture', signal);
const plannerCatalogTexture = (decorId: string, signal: AbortSignal) => ownerCatalogImage(decorId, 'texture', signal, true);

export function useOwnerDecor(actions: OwnerDecorActions | undefined, onExpired: SessionExpired, base = noTextures) {
  const [part, setPart] = useState<Part>();
  const [draft, setDraft] = useState(() => new Map<string, string | null>());
  const [error, setError] = useState('');
  const sending = useRef(false);
  const decorFocus = useRef<() => HTMLElement | null>(undefined);
  const saved = actions?.saved ?? noSavedDecors;
  const byPart = useMemo(() => new Map(saved.map(item => [item.partId, item.decorId])), [saved]);
  const editable = !!actions?.editable;
  const busy = !!actions?.busy;
  const ids = editable ? [...draft.values()].filter((id): id is string => id !== null) : [];
  const previews = useDecorImages(actions?.mode === 'planner' ? plannerCatalogTexture : catalogTexture, ids);
  const waiting = ids.some(id => !previews.images.get(id)?.texture);
  const textures = useMemo(() => {
    if (!editable || !draft.size) return base;
    const result = new Map(base);
    for (const [partId, decorId] of draft) {
      if (decorId === null) result.delete(partId);
      else {
        const texture = previews.images.get(decorId)?.texture;
        if (texture) result.set(partId, texture);
      }
    }
    return result;
  }, [base, draft, editable, previews.images]);

  function open(next: Part, focusAfterClose: () => HTMLElement | null) {
    if (!editable || busy) return;
    decorFocus.current = focusAfterClose;
    setError('');
    setPart(next);
  }

  function discard() {
    if (busy || sending.current) return;
    decorFocus.current = undefined;
    setPart(undefined);
    setDraft(new Map());
    setError('');
  }

  function pick(decorId: string | null) {
    if (!part || !editable || busy || sending.current) return;
    const original = byPart.get(part.id) ?? null;
    if (decorId !== original && draft.size >= maxChanges && !draft.has(part.id)) {
      setError('За один раз можно сохранить декоры не более чем на 128 деталях.');
      return;
    }
    setError('');
    setDraft(previous => {
      const next = new Map(previous);
      if (decorId === original) next.delete(part.id);
      else next.set(part.id, decorId);
      return next;
    });
  }

  async function save() {
    if (!actions || !editable || busy || waiting || !draft.size || sending.current) return;
    sending.current = true;
    setError('');
    try {
      const changes = [...draft].sort(([left], [right]) => left.localeCompare(right)).map(([partId, decorId]) => ({ partId, decorId }));
      if (await actions.onSave(changes)) {
        decorFocus.current = undefined;
        setPart(undefined);
        setDraft(new Map());
      }
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) actions.onStale();
      setError(errorText(failure));
    } finally {
      sending.current = false;
    }
  }

  const selected = part && (draft.has(part.id) ? draft.get(part.id) ?? undefined : byPart.get(part.id));
  const pendingPlannerReset = actions?.mode === 'planner' && [...draft.values()].includes(null);
  const panel = editable && part ? <ReviewDecorPanel part={part} selected={selected || undefined}
    editing={editable && !busy} applying={busy && sending.current} saveEnabled={!waiting && !!draft.size}
    notice={waiting && !previews.failed ? 'Загружаем предпросмотр декора…' :
      pendingPlannerReset ? 'Исходный материал появится после сохранения.' : undefined}
    saveError={error || (previews.failed ? 'Предпросмотр декора временно недоступен.' : undefined)}
    onPick={pick} onClose={discard} focusAfterClose={decorFocus.current} onDenied={onExpired} onSave={() => void save()}
    onRetryPreview={previews.failed ? previews.retry : undefined} /> : null;
  const reviewAppearance = textures.size || editable ? { textures, onEdit: editable && !busy ? open : undefined } : undefined;
  return { reviewAppearance, panel };
}
