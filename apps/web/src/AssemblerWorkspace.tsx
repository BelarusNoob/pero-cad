import { Button, Card, Text, Title } from '@mantine/core';
import { useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { AccountPasswordInput, accountPasswordLengthError, authError, minAccountPasswordLength, validAccountPasswordLength } from './AuthForm';

export function ChangeTemporaryPassword({ busy, onChangePassword }: {
  busy: boolean;
  onChangePassword: (currentPassword: string, newPassword: string, signal: AbortSignal) => Promise<void>;
}) {
  const [error, setError] = useState('');
  const submitting = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => submitting.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || submitting.current) return;
    const data = new FormData(event.currentTarget);
    const currentPassword = String(data.get('currentPassword') ?? '');
    const newPassword = String(data.get('newPassword') ?? '');
    if (!validAccountPasswordLength(newPassword)) {
      setError(accountPasswordLengthError);
      return;
    }
    if (currentPassword === newPassword) {
      setError('Новый пароль должен отличаться от временного.');
      return;
    }
    const abort = new AbortController();
    submitting.current = abort;
    setError('');
    try {
      await onChangePassword(currentPassword, newPassword, abort.signal);
    } catch (failure) {
      if (!abort.signal.aborted) setError(authError(failure, 'Не удалось изменить пароль. Проверьте текущий пароль.'));
    } finally {
      submitting.current = undefined;
    }
  }

  return <main className="pero-access-layout">
    <Card component="section" className="pero-access-card" withBorder aria-labelledby="change-temporary-password-title">
      <Title order={1} id="change-temporary-password-title">Смена временного пароля</Title>
      <Text size="sm" className="pero-access-context">Установите новый пароль, чтобы открыть рабочее место.</Text>
      <form method="post" className="pero-access-form" aria-busy={busy} onSubmit={event => { void submit(event); }}>
        <AccountPasswordInput autoFocus name="currentPassword" label="Текущий пароль" autoComplete="current-password"
          disabled={busy} visibilityToggleButtonProps={{ 'aria-label': 'Показать текущий пароль' }} />
        <AccountPasswordInput name="newPassword" label="Новый пароль" description="Не менее 12 символов"
          autoComplete="new-password" minLength={minAccountPasswordLength}
          disabled={busy} visibilityToggleButtonProps={{ 'aria-label': 'Показать новый пароль' }} />
        {error && <Text className="form-error" role="alert" size="sm">{error}</Text>}
        <Button type="submit" size="md" loading={busy} disabled={busy}>Сменить пароль</Button>
      </form>
    </Card>
  </main>;
}

export function AssemblerWorkspace() {
  return <main className="pero-assemblers" aria-labelledby="assembler-workplace-title">
    <div className="pero-assemblers-content">
      <Title order={1} id="assembler-workplace-title">Рабочее место сборщика</Title>
      <Card component="section" className="pero-assemblers-card" withBorder aria-labelledby="assembler-assignments-title">
        <Title order={2} id="assembler-assignments-title">Назначения</Title>
        <Text size="sm" className="pero-access-context">Назначенных проектов пока нет.</Text>
      </Card>
    </div>
  </main>;
}
