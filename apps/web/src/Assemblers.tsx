import { Button, Card, Loader, Stack, Text, TextInput, Title } from '@mantine/core';
import { useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError } from './api';
import { AccountPasswordInput, accountPasswordLengthError, authError, minAccountPasswordLength, validAccountPasswordLength } from './AuthForm';
import { Dialog } from './Dialog';
import type { AssemblerSummary } from './types';

function TemporaryPasswordForm({ target, busy, error, onSave }: {
  target?: AssemblerSummary;
  busy: boolean;
  error: string;
  onSave: (event: FormEvent<HTMLFormElement>) => void;
}) {
  return <form method="post" className="pero-access-form" aria-busy={busy} onSubmit={onSave}>
    {target ? <Text size="sm" className="pero-assembler-email">{target.email}</Text>
      : <TextInput name="email" label="Электронная почта сборщика" type="email" size="md" autoComplete="off"
        maxLength={254} required withAsterisk={false} disabled={busy} />}
    <AccountPasswordInput autoFocus={!!target} data-autofocus={target ? true : undefined}
      name="temporaryPassword" label="Временный пароль" description="Не менее 12 символов"
      autoComplete="new-password" minLength={minAccountPasswordLength} disabled={busy}
      visibilityToggleButtonProps={{ 'aria-label': 'Показать временный пароль' }} />
    {error && <Text className="form-error" role="alert" size="sm">{error}</Text>}
    <Button type="submit" size="md" loading={busy} disabled={busy}>{target ? 'Сохранить пароль' : 'Добавить сборщика'}</Button>
  </form>;
}

export function Assemblers({ onExpired, trackRequest }: {
  onExpired: (failure: unknown) => void;
  trackRequest: (signal: AbortSignal) => () => boolean;
}) {
  const [assemblers, setAssemblers] = useState<AssemblerSummary[]>();
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  const [target, setTarget] = useState<AssemblerSummary>();
  const [busy, setBusy] = useState(false);
  const submitting = useRef<AbortController | undefined>(undefined);
  const [formError, setFormError] = useState('');
  const [notice, setNotice] = useState('');

  useLayoutEffect(() => () => submitting.current?.abort(), []);

  useLayoutEffect(() => {
    const abort = new AbortController();
    const isCurrent = trackRequest(abort.signal);
    api.assemblers(abort.signal).then(result => {
      if (isCurrent()) setAssemblers(result.assemblers);
    }).catch(failure => {
      if (!isCurrent()) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else setLoadError(authError(failure, 'Не удалось открыть список сборщиков.'));
    });
    return () => abort.abort();
  }, [onExpired, reload, trackRequest]);

  async function save(event: FormEvent<HTMLFormElement>, editing?: AssemblerSummary) {
    event.preventDefault();
    if (submitting.current) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const temporaryPassword = String(data.get('temporaryPassword') ?? '');
    if (!validAccountPasswordLength(temporaryPassword)) {
      setFormError(accountPasswordLengthError);
      return;
    }
    const abort = new AbortController();
    const isCurrent = trackRequest(abort.signal);
    submitting.current = abort;
    setBusy(true);
    setNotice('');
    setFormError('');
    try {
      const { assembler } = editing
        ? await api.setAssemblerTemporaryPassword(editing.id, temporaryPassword, abort.signal)
        : await api.createAssembler(String(data.get('email') ?? '').trim(), temporaryPassword, abort.signal);
      if (!isCurrent()) return;
      setAssemblers(previous => [...(previous ?? []).filter(item => item.id !== assembler.id), assembler]
        .sort((left, right) => left.email.localeCompare(right.email)));
      form.reset();
      if (editing) setTarget(undefined);
      setNotice(editing ? 'Временный пароль задан.' : 'Сборщик добавлен.');
    } catch (failure) {
      if (!isCurrent()) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else if (!editing && failure instanceof ApiError && failure.status === 409) {
        setFormError('Этот адрес нельзя использовать. Проверьте адрес и список сборщиков.');
      } else {
        setFormError(authError(failure, editing ? 'Не удалось задать временный пароль.' : 'Проверьте почту и временный пароль.'));
      }
    } finally {
      submitting.current = undefined;
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  function chooseAssembler(assembler: AssemblerSummary) {
    setNotice('');
    setFormError('');
    setTarget(assembler);
  }

  function closePasswordDialog() {
    if (submitting.current) return;
    setFormError('');
    setTarget(undefined);
  }

  return <main className="pero-assemblers" aria-labelledby="assemblers-title">
    <div className="pero-assemblers-content">
      <Title order={1} id="assemblers-title">Сборщики</Title>
      <Text className="pero-access-feedback" role="status" size="sm">{notice}</Text>
      {assemblers ? <div className="pero-assemblers-grid">
        <Card component="section" className="pero-assemblers-card" withBorder aria-labelledby="assemblers-list-title">
          <Title order={2} id="assemblers-list-title">Список сборщиков</Title>
          {assemblers.length === 0 ? <Text size="sm" className="pero-access-context">В организации пока нет сборщиков.</Text>
            : <ul className="pero-assembler-list" role="list">
              {assemblers.map(assembler => <li key={assembler.id} className="pero-assembler-row">
                <div className="pero-assembler-identity">
                  <Text fw={600} className="pero-assembler-email">{assembler.email}</Text>
                  <Text size="sm" className="pero-access-context">
                    {assembler.mustChangePassword ? 'Требуется смена пароля' : 'Пароль установлен'}
                  </Text>
                </div>
                <Button type="button" size="sm" px="xs" variant="default" disabled={busy}
                  aria-label={`Задать временный пароль для ${assembler.email}`}
                  onClick={() => chooseAssembler(assembler)}>Задать временный пароль</Button>
              </li>)}
            </ul>}
        </Card>
        <Card component="section" className="pero-assemblers-card" withBorder aria-labelledby="add-assembler-title">
          <Title order={2} id="add-assembler-title">Новый сборщик</Title>
          <TemporaryPasswordForm busy={busy} error={target ? '' : formError} onSave={event => { void save(event); }} />
        </Card>
      </div> : loadError ? <Stack align="start" gap={12}>
        <Text role="alert" size="sm" c="red">{loadError}</Text>
        <Button type="button" variant="default" onClick={() => { setLoadError(''); setReload(value => value + 1); }}>Повторить</Button>
      </Stack> : <div className="pero-access-loading" role="status"><Loader size="sm" /><Text size="sm">Загрузка сборщиков…</Text></div>}
    </div>
    {target && <Dialog title="Задать временный пароль" onClose={closePasswordDialog}>
      <TemporaryPasswordForm key={target.id} target={target} busy={busy} error={formError}
        onSave={event => { void save(event, target); }} />
    </Dialog>}
  </main>;
}
