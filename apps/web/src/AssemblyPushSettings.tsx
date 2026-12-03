import { Alert, Button, Card, Group, Text, Title } from '@mantine/core';
import { Bell } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ApiError, errorText } from './api';
import { activeAssemblyPushBinding, disableAssemblyPush, enableAssemblyPush, readAssemblyPushBinding, readAssemblyPushConfig } from './pwa-assembly-push';
import { usePwaInstall } from './pwa-install';
import type { SessionExpired } from './use-cad-read';

type Target = { registration: ServiceWorkerRegistration; subscription: PushSubscription | null; publicKey?: string };

export function AssemblyPushSettings({ accountKey, offline, onExpired }: { accountKey: string; offline: boolean; onExpired: SessionExpired }) {
  const { platform, installed, worker } = usePwaInstall();
  const [target, setTarget] = useState<Target>();
  const [subscribed, setSubscribed] = useState(() => !!readAssemblyPushBinding(accountKey));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const operation = useRef<AbortController | undefined>(undefined);
  const needsInstallation = platform === 'ios' && !installed;
  const pushAvailable = typeof Notification !== 'undefined' && typeof PushManager !== 'undefined';

  useEffect(() => {
    setTarget(undefined);
    if (offline || needsInstallation || !pushAvailable || worker !== 'ready') return;
    const abort = new AbortController();
    let read = 0;
    const check = () => {
      const request = ++read;
      const before = readAssemblyPushBinding(accountKey);
      void Promise.all([navigator.serviceWorker.getRegistration('/'), readAssemblyPushConfig(abort.signal), activeAssemblyPushBinding(accountKey, abort.signal)])
        .then(async ([registration, publicKey, stored]) => {
          if (!registration || abort.signal.aborted) return;
          const subscription = await registration.pushManager.getSubscription();
          if (abort.signal.aborted || request !== read || operation.current) return;
          const current = readAssemblyPushBinding(accountKey);
          if (current && current !== before) return;
          setSubscribed(stored);
          setTarget({ registration, subscription, publicKey });
          setError('');
        }).catch(failure => {
          if (abort.signal.aborted || request !== read) return;
          if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
          else setError(errorText(failure));
        });
    };
    check();
    window.addEventListener('focus', check);
    window.addEventListener('storage', check);
    return () => { abort.abort(); window.removeEventListener('focus', check); window.removeEventListener('storage', check); };
  }, [accountKey, offline, needsInstallation, pushAvailable, worker, onExpired]);

  useEffect(() => () => operation.current?.abort(), [accountKey, offline]);

  async function toggle() {
    if (!target || offline || operation.current) return;
    const abort = new AbortController();
    operation.current = abort;
    setBusy(true);
    setError('');
    try {
      if (subscribed) {
        await disableAssemblyPush(accountKey, target.registration, abort.signal);
        if (!abort.signal.aborted) { setSubscribed(false); setTarget({ ...target, subscription: null }); }
      } else if (target.publicKey) {
        await enableAssemblyPush(accountKey, target.registration, target.publicKey, abort.signal, target.subscription);
        const subscription = await target.registration.pushManager.getSubscription().catch(() => null);
        if (!abort.signal.aborted) { setSubscribed(true); setTarget({ ...target, subscription }); }
      }
    } catch (failure) {
      if (abort.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else {
        setError(failure instanceof Error ? failure.message : errorText(failure));
        const subscription = await target.registration.pushManager.getSubscription().catch(() => null);
        if (!abort.signal.aborted) setTarget({ ...target, subscription });
      }
    } finally {
      if (operation.current === abort) operation.current = undefined;
      setBusy(false);
    }
  }

  if (!needsInstallation && !target?.publicKey && !subscribed && !error) return null;
  return <Card component="section" className="pero-assemblers-card" withBorder aria-labelledby="assembly-push-title">
    <Title order={2} id="assembly-push-title">Уведомления о назначениях</Title>
    {needsInstallation && <Text size="sm">На iPhone установите PERO CAD на экран «Домой» и откройте приложение оттуда.</Text>}
    {subscribed && <Text size="sm" role="status">{target && (!target.subscription || Notification.permission !== 'granted')
      ? 'Подписка требует повторного включения.' : 'Уведомления включены на этом устройстве.'}</Text>}
    {offline && <Text size="sm" c="dimmed">Настройки уведомлений доступны при подключении.</Text>}
    {target && (subscribed || target.publicKey) && <Group><Button type="button" variant="default" loading={busy} disabled={offline}
      leftSection={<Bell size={16} aria-hidden="true" />} onClick={() => { void toggle(); }}>
      {subscribed ? 'Отключить уведомления' : 'Включить уведомления'}
    </Button></Group>}
    {error && <Alert color="red" role="alert">{error}</Alert>}
  </Card>;
}
