import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { actionKey, errorText, unconfirmedResponse } from './api';
import { reviewComments, reviewDenied } from './review-api';
import type { ReviewComment, ReviewComments } from './review-api';
import type { ReviewCamera } from './review-camera';

export type ReviewCommentDraft = { partId: string; partName: string; view: ReviewCamera; text: string; key?: string };
export type SetCommentDraft = Dispatch<SetStateAction<ReviewCommentDraft | undefined>>;

export function useReviewComments(token: string, enabled: boolean, version: number, draft: ReviewCommentDraft | undefined,
  setDraft: SetCommentDraft, onDenied: () => void) {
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
    let timer: number | undefined;
    async function refresh() {
      try {
        const next = await reviewComments(token, abort.signal);
        if (abort.signal.aborted) return;
        setError('');
        accept(next);
        if (next.version < version) timer = window.setTimeout(refresh, 1200);
      } catch (failure) {
        if (abort.signal.aborted) return;
        if (reviewDenied(failure)) onDenied();
        else {
          setError(errorText(failure));
          timer = window.setTimeout(refresh, 2400);
        }
      }
    }
    void refresh();
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [token, enabled, version, value, accept, onDenied]);

  useEffect(() => () => pending.current?.abort(), []);

  function start(part: { id: string; name: string }, view: ReviewCamera) {
    setTargetNotice('');
    if (draft && (draft.key || draft.text.trim())) {
      if (draft.partId !== part.id) setTargetNotice(`Сначала отправьте или отмените комментарий к детали «${draft.partName}».`);
      return;
    }
    setSubmitError('');
    setDraft({ partId: part.id, partName: part.name, text: '', view });
  }

  function cancel() {
    if (pending.current) return;
    setTargetNotice('');
    setSubmitError('');
    setDraft(undefined);
  }

  async function submit() {
    if (!enabled || !draft?.text.trim() || pending.current) return;
    const submission = {
      key: draft.key ?? actionKey(),
      body: { partId: draft.partId, text: draft.text.trim(), view: draft.view },
    };
    setDraft({ ...draft, key: submission.key });
    const abort = new AbortController();
    pending.current = abort;
    setSubmitting(true);
    setTargetNotice('');
    setSubmitError('');
    try {
      const result = await reviewComments(token, abort.signal, submission.body, submission.key);
      if (abort.signal.aborted) return;
      accept(result);
      setError('');
      setDraft(previous => previous?.key === submission.key ? undefined : previous);
    } catch (failure) {
      if (abort.signal.aborted) return;
      if (reviewDenied(failure)) onDenied();
      else if (unconfirmedResponse(failure)) {
        setSubmitError('Не удалось подтвердить отправку. Повторите отправку комментария.');
      } else {
        setSubmitError(errorText(failure));
        setDraft(previous => previous?.key === submission.key ? { ...previous, key: undefined } : previous);
      }
    } finally {
      if (!abort.signal.aborted) setSubmitting(false);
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
