import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { actionKey, errorText, unconfirmedResponse } from './api';
import { reviewComments, reviewDenied } from './review-api';
import type { ReviewComment, ReviewComments, ReviewPublication } from './review-api';
import type { ReviewCamera } from './review-camera';

export type ReviewCommentDraft = { reviewId: string; partId: string; partName: string; view: ReviewCamera; text: string; key?: string };
export type SetCommentDraft = Dispatch<SetStateAction<ReviewCommentDraft | undefined>>;

export function useReviewComments(publication: ReviewPublication, enabled: boolean, version: number, draft: ReviewCommentDraft | undefined,
  setDraft: SetCommentDraft) {
  const [value, setValue] = useState<ReviewComments>();
  const [error, setError] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [targetNotice, setTargetNotice] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const accept = useCallback((next: ReviewComments) => {
    setValue(previous => previous && previous.version >= next.version ? previous : next);
  }, []);

  useEffect(() => {
    if (!enabled || value && value.version >= version) return;
    const abort = new AbortController();
    const current = () => !abort.signal.aborted && !publication.signal.aborted;
    let timer: number | undefined;
    async function refresh() {
      try {
        const next = await reviewComments(publication, abort.signal);
        if (!current()) return;
        setError('');
        accept(next);
        if (next.version < version) timer = window.setTimeout(refresh, 1200);
      } catch (failure) {
        if (!current()) return;
        if (reviewDenied(failure)) publication.onAccessFailure(failure);
        else {
          setError(errorText(failure));
          timer = window.setTimeout(refresh, 2400);
        }
      }
    }
    void refresh();
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [publication, enabled, version, value, accept]);

  useEffect(() => () => pending.current?.abort(), []);

  function start(part: { id: string; name: string }, view: ReviewCamera) {
    if (publication.signal.aborted) return;
    setTargetNotice('');
    if (draft && (draft.key || draft.text.trim())) {
      if (draft.partId !== part.id) setTargetNotice(`Сначала отправьте или отмените комментарий к детали «${draft.partName}».`);
      return;
    }
    setSubmitError('');
    setDraft(previous => publication.signal.aborted ? previous : {
      reviewId: publication.reviewId, partId: part.id, partName: part.name, text: '', view,
    });
  }

  function cancel() {
    if (publication.signal.aborted || pending.current) return;
    setTargetNotice('');
    setSubmitError('');
    setDraft(previous => !publication.signal.aborted && previous?.reviewId === publication.reviewId ? undefined : previous);
  }

  async function submit() {
    if (publication.signal.aborted || !enabled || draft?.reviewId !== publication.reviewId || !draft.text.trim() || pending.current) return;
    const submission = {
      key: draft.key ?? actionKey(),
      body: { partId: draft.partId, text: draft.text.trim(), view: draft.view },
    };
    setDraft(previous => previous === draft ? { ...draft, key: submission.key } : previous);
    const abort = new AbortController();
    const current = () => !abort.signal.aborted && !publication.signal.aborted;
    pending.current = abort;
    setSubmitting(true);
    setTargetNotice('');
    setSubmitError('');
    try {
      const result = await reviewComments(publication, abort.signal, submission.body, submission.key);
      if (!current()) return;
      accept(result);
      setError('');
      setDraft(previous => current() && previous?.reviewId === publication.reviewId && previous.key === submission.key ? undefined : previous);
    } catch (failure) {
      if (!current()) return;
      if (reviewDenied(failure)) publication.onAccessFailure(failure);
      else if (unconfirmedResponse(failure)) {
        setSubmitError('Не удалось подтвердить отправку. Повторите отправку комментария.');
      } else {
        setSubmitError(errorText(failure));
        setDraft(previous => current() && previous?.reviewId === publication.reviewId && previous.key === submission.key
          ? { ...previous, key: undefined } : previous);
      }
    } finally {
      if (current()) setSubmitting(false);
      pending.current = null;
    }
  }

  return { comments: value?.comments, error, submitError, targetNotice, submitting, start, cancel, submit };
}

export function useCommentFocus() {
  const [active, setActive] = useState<{ key: string; partId: string; view: ReviewCamera }>();
  const focus = (comment: ReviewComment) => {
    setActive({ key: actionKey(), partId: comment.partId, view: comment.view });
  };
  return { active, focus };
}
