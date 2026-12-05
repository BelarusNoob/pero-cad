import { Alert, Button, Loader, Text } from '@mantine/core';
import { Download } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ApiError, errorText } from './api';
import { revisionNumber } from './format';
import { plannerApi } from './planner-api';
import type { PlannerProject } from './planner-api';
import type { SessionExpired } from './use-cad-read';

function safeStem(value: string) {
  return value.trim().replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '-').replace(/^[. ]+|[. ]+$/g, '').slice(0, 120).trim();
}

function filename(disposition: string | null, project: string, revision: number) {
  const header = disposition ?? '';
  const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]*)/i.exec(header)?.[1];
  let extended: string | undefined;
  try {
    extended = encoded && decodeURIComponent(encoded.trim());
  } catch { /* Используем обычное имя или название проекта. */ }
  const ordinary = /(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(header);
  for (const candidate of [extended, ordinary?.[1] ?? ordinary?.[2]]) {
    if (!candidate?.trim().toLowerCase().endsWith('.b3d')) continue;
    const stem = safeStem(candidate.trim().slice(0, -4));
    if (stem && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)) return stem + '.b3d';
  }
  const name = safeStem(project.replace(/\.b3d$/i, '')) || 'Мебель';
  return `${name} — редакция ${revisionNumber(revision)}.b3d`;
}

export function PlannerDownload({ project, dirty, onExpired }: {
  project: PlannerProject;
  dirty: boolean;
  onExpired: SessionExpired;
}) {
  const [downloading, setDownloading] = useState<number>();
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  const { revision } = project;

  async function download() {
    if (pending.current || !revision.snapshot.blocks?.length) return;
    const controller = new AbortController();
    pending.current = controller;
    setError('');
    setDownloading(revision.number);
    try {
      const response = await fetch(plannerApi.b3d(project.id, revision.id), {
        signal: controller.signal, mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      });
      if (!response.ok) {
        const info = await response.json().catch(() => null);
        throw new ApiError(response.status, typeof info?.error === 'string' ? info.error : 'Не удалось скачать B3D.');
      }
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      if (!blob.size || /^(?:application\/json|text\/html)(?:;|$)/i.test(blob.type)) {
        throw new ApiError(502, 'Сервер не вернул файл B3D.');
      }
      const address = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = address;
      link.download = filename(response.headers.get('Content-Disposition'), project.name, revision.number);
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(address), 1000);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else setError(errorText(failure));
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setDownloading(undefined);
    }
  }

  if (!revision.snapshot.blocks?.length) return null;
  const number = revisionNumber(downloading ?? revision.number);
  return <div className="planner-download">
    <Button variant="default" size="compact-sm" type="button" aria-label="Скачать B3D" disabled={downloading !== undefined}
      leftSection={downloading !== undefined ? <Loader size={16} aria-hidden="true" /> : <Download size={16} aria-hidden="true" />}
      title={`Файл из сохранённой редакции ${number}`} onClick={() => void download()}>
      {downloading !== undefined ? 'Загружаем B3D…' : 'Скачать B3D'}
    </Button>
    {(dirty || downloading !== undefined) && <Text component="small" c="dimmed" size="xs">Файл из сохранённой редакции {number}</Text>}
    {error && <Alert color="red" role="alert">{error}</Alert>}
  </div>;
}
