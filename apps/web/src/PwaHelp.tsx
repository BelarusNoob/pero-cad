import { Alert, Button, Card, Group, SimpleGrid, Stack, Text, Title } from '@mantine/core';
import { ArrowLeft, Download, Laptop, Smartphone, Tablet } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { requestPwaInstall, usePwaInstall } from './pwa-install';
import './pwa-help.css';

const guides = [
  { platform: 'ios', title: 'iPhone и iPad', Icon: Tablet, steps: [
    'В Safari нажмите «Поделиться», затем На экран «Домой».',
    'Включите «Открыть как веб‑приложение», если есть такой переключатель.',
    'Нажмите «Добавить».',
  ] },
  { platform: 'android', title: 'Android', Icon: Smartphone, steps: [
    'В Chrome откройте меню ⋮.',
    'Выберите «Установить и создать ярлык», затем «Установить». В некоторых версиях пункт называется «Добавить на главный экран».',
  ] },
  { platform: 'desktop', title: 'Компьютер', Icon: Laptop, steps: [
    'В Chrome нажмите значок установки возле адресной строки.',
    'Если значка нет, откройте меню ⋮, затем «Транслировать, сохранить, поделиться» и «Установить страницу как приложение».',
  ] },
] as const;

const offlineStatus = {
  unavailable: 'Офлайн-запуск недоступен в этом браузере.',
  registering: 'Подготавливаем запуск без сети.',
  ready: 'Без сети открывается интерфейс приложения.',
  error: 'Не удалось подготовить запуск без сети.',
};

const installationStatus = {
  accepted: 'Откройте PERO CAD по значку после установки.',
  dismissed: 'Установку можно запустить позже.',
  unavailable: 'Чтобы установить приложение, воспользуйтесь инструкцией для вашего устройства.',
};

export function PwaHelp({ onHome }: { onHome: () => void }) {
  const { platform, installed, canPrompt, updateReady, worker } = usePwaInstall();
  const [installing, setInstalling] = useState(false);
  const [result, setResult] = useState<keyof typeof installationStatus>();
  const prompting = useRef(false);
  const mounted = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const preferred = guides.find(guide => guide.platform === platform);
  const instructions = preferred ? [preferred, ...guides.filter(guide => guide !== preferred)] : guides;

  useLayoutEffect(() => {
    mounted.current = true;
    heading.current?.focus({ preventScroll: true });
    return () => { mounted.current = false; };
  }, []);

  async function install() {
    if (!canPrompt || installed || prompting.current) return;
    prompting.current = true;
    setInstalling(true);
    setResult(undefined);
    try {
      const outcome = await requestPwaInstall();
      if (mounted.current) setResult(outcome);
    } catch {
      if (mounted.current) setResult('unavailable');
    } finally {
      prompting.current = false;
      if (mounted.current) setInstalling(false);
    }
  }

  function goHome(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onHome();
  }

  return <main className="pwa-help" aria-labelledby="pwa-help-title">
    <Stack gap="md" className="pwa-help-content">
      <Group gap="sm" justify="space-between" className="pwa-help-header">
        <Title order={1} id="pwa-help-title" ref={heading} tabIndex={-1}>Справка и установка</Title>
        <Button component="a" href="/" variant="default" leftSection={<ArrowLeft size={16} aria-hidden="true" />}
          onClick={goHome}>На главную</Button>
      </Group>
      <Stack gap="xs">
        {installed ? <Text role="status" fw={650}>PERO CAD уже установлено</Text>
          : (canPrompt || installing) && <Group>
            <Button type="button" loading={installing} leftSection={<Download size={16} aria-hidden="true" />}
              onClick={() => { void install(); }}>Установить PERO CAD</Button>
          </Group>}
        {!installed && result && <Text size="sm" role="status">{installationStatus[result]}</Text>}
        <Text size="sm" role="status">{offlineStatus[worker]}</Text>
        {updateReady && <Alert color="green" role="status">Обновление применится после закрытия открытых окон PERO CAD.</Alert>}
      </Stack>
      {!installed && <SimpleGrid cols={{ base: 1, sm: 3 }} spacing="sm">
        {instructions.map(({ platform: id, title, Icon, steps }) => <Card withBorder key={id} component="section"
          aria-labelledby={`pwa-help-${id}`} className="pwa-help-guide">
          <Group gap="xs" wrap="nowrap">
            <Icon size={20} aria-hidden="true" />
            <Title order={2} size="h4" id={`pwa-help-${id}`}>{title}</Title>
          </Group>
          <ol>{steps.map(step => <li key={step}>{step}</li>)}</ol>
        </Card>)}
      </SimpleGrid>}
    </Stack>
  </main>;
}
