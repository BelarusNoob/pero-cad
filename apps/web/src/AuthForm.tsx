import { Button, Card, PasswordInput, Stack, Text, TextInput, Title } from '@mantine/core';
import type { PasswordInputProps } from '@mantine/core';
import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError, errorText } from './api';

type AuthMode = 'email' | 'invitation' | 'registration';
export type Credentials = { email: string; password: string } | { token: string };

export const minAccountPasswordLength = 12;
const maxAccountPasswordLength = 128;
export const accountPasswordLengthError = 'Пароль должен содержать от 12 до 128 символов.';

export function validAccountPasswordLength(password: string) {
  return password.length >= minAccountPasswordLength && password.length <= maxAccountPasswordLength;
}

export function AccountPasswordInput(props: PasswordInputProps) {
  return <PasswordInput size="md" maxLength={maxAccountPasswordLength} required withAsterisk={false}
    visibilityToggleFocusable visibilityToggleButtonProps={{ 'aria-label': 'Показать пароль' }} {...props} />;
}

export function authError(failure: unknown, fallback: string) {
  if (!(failure instanceof ApiError)) return errorText(failure);
  if (failure.status === 429) return 'Слишком много попыток. Попробуйте позже.';
  if (failure.status >= 500 || failure.status < 400) return 'Сервис временно недоступен. Повторите попытку.';
  return fallback;
}

export function AuthForm({ busy, registrationAvailable, passwordChanged, onSignIn }: {
  busy: boolean;
  registrationAvailable: boolean;
  passwordChanged?: boolean;
  onSignIn: (credentials: Credentials) => Promise<void>;
}) {
  const [mode, setMode] = useState<AuthMode>('email');
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState('');
  const [accepted, setAccepted] = useState(false);
  const registration = mode === 'registration';
  const invitation = mode === 'invitation';
  const disabled = pending || busy;

  function choose(next: AuthMode) {
    setError('');
    setAccepted(false);
    setMode(next);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || submitting.current) return;
    const data = new FormData(event.currentTarget);
    submitting.current = true;
    setPending(true);
    setError('');
    setAccepted(false);
    try {
      if (invitation) {
        await onSignIn({ token: String(data.get('token') ?? '').trim() });
      } else {
        const email = String(data.get('email') ?? '').trim();
        if (registration) {
          await api.requestRegistration(email, String(data.get('organizationName') ?? '').trim());
          setAccepted(true);
        } else {
          await onSignIn({ email, password: String(data.get('password') ?? '') });
        }
      }
    } catch (failure) {
      const fallback = registration ? 'Проверьте адрес почты и название организации.'
        : invitation ? 'Ключ приглашения не распознан.'
          : 'Проверьте почту и пароль. Вход доступен после подтверждения почты.';
      setError(registration && failure instanceof ApiError && failure.status === 503
        ? 'Не удалось запросить письмо. Повторите через минуту.' : authError(failure, fallback));
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return <Stack gap={12}>
    {registration && <Title order={2} size="h4">Регистрация организации</Title>}
    {mode === 'email' && passwordChanged && <Text id="password-changed" role="status" size="sm">
      Пароль изменён. Войдите с новым паролем.
    </Text>}
    <form key={mode} method="post" className="pero-access-form" aria-busy={disabled} onSubmit={event => { void submit(event); }}>
      {invitation ? <TextInput autoFocus data-autofocus name="token" label="Код приглашения" type="password"
        size="md" autoComplete="one-time-code" maxLength={256} required withAsterisk={false} disabled={disabled} />
        : <>
          <TextInput autoFocus data-autofocus name="email" label="Электронная почта" type="email"
            size="md" autoComplete={registration ? 'email' : 'username'} maxLength={254} required withAsterisk={false}
            aria-describedby={mode === 'email' && passwordChanged ? 'password-changed' : undefined}
            disabled={disabled} onChange={() => { if (accepted) setAccepted(false); }} />
          {registration ? <TextInput name="organizationName" label="Название организации"
            size="md" autoComplete="organization" maxLength={120} required withAsterisk={false}
            disabled={disabled} onChange={() => { if (accepted) setAccepted(false); }} />
            : <AccountPasswordInput name="password" label="Пароль" autoComplete="current-password" disabled={disabled} />}
        </>}
      {error && <Text className="form-error" role="alert" size="sm">{error}</Text>}
      <Button type="submit" size="md" loading={pending} disabled={disabled}>
        {registration ? accepted ? 'Отправить письмо снова' : 'Отправить письмо' : 'Войти'}
      </Button>
      {registration && <Text className="pero-access-feedback" role="status" size="sm">
        {accepted && 'Если регистрацию можно продолжить, на указанный адрес придёт письмо с подтверждением.'}
      </Text>}
    </form>
    <Stack gap={4}>
      {mode === 'email' ? <>
        <Button type="button" variant="subtle" disabled={disabled} onClick={() => choose('invitation')}>Вход по приглашению</Button>
        {registrationAvailable && <Button type="button" variant="subtle" px="xs" disabled={disabled}
          onClick={() => choose('registration')}>Зарегистрировать организацию</Button>}
      </> : <Button type="button" variant="subtle" disabled={disabled} onClick={() => choose('email')}>Вход по почте</Button>}
    </Stack>
  </Stack>;
}

export function ConfirmEmail({ token, onHome, onSignIn }: { token: string; onHome: () => void; onSignIn: () => void }) {
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState('');
  const [confirmed, setConfirmed] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const data = new FormData(event.currentTarget);
    const password = String(data.get('password') ?? '');
    if (!validAccountPasswordLength(password)) {
      setError(accountPasswordLengthError);
      return;
    }
    submitting.current = true;
    setPending(true);
    setError('');
    try {
      await api.confirmRegistration(token, password);
      setConfirmed(true);
    } catch (failure) {
      setError(authError(failure, 'Ссылка недействительна или срок её действия истёк. Запросите новое письмо.'));
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return <main className="pero-access-layout">
    <Card component="section" className="pero-access-card" withBorder aria-labelledby="confirm-email-title">
      <Title order={1} id="confirm-email-title">Подтверждение почты</Title>
      {!token ? <Text role="alert" size="sm">Ссылка подтверждения неполная. Откройте ссылку из письма целиком.</Text>
        : confirmed ? <Stack gap={12}>
          <Text id="confirm-email-result" role="status" size="sm">Почта подтверждена. Войдите с новым паролем.</Text>
          <Button type="button" size="md" autoFocus aria-describedby="confirm-email-result" onClick={onSignIn}>Перейти ко входу</Button>
        </Stack> : <form method="post" className="pero-access-form" aria-busy={pending} onSubmit={event => { void submit(event); }}>
          <AccountPasswordInput autoFocus name="password" label="Новый пароль" description="Не менее 12 символов"
            autoComplete="new-password" minLength={minAccountPasswordLength} disabled={pending} />
          {error && <Text className="form-error" role="alert" size="sm">{error}</Text>}
          <Button type="submit" size="md" loading={pending} disabled={pending}>Подтвердить почту</Button>
        </form>}
      <Button type="button" variant="default" disabled={pending} onClick={onHome}>На главную</Button>
    </Card>
  </main>;
}
