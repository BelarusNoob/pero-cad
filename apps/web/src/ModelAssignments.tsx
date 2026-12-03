import { Alert, Button, Group, Loader, Paper, Select, Stack, Text, TextInput, Title } from '@mantine/core';
import { Copy } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError, errorText, json, request, unconfirmedResponse } from './api';
import { AssemblyFeedbackSection } from './AssemblyFeedbackSection';
import { Dialog } from './Dialog';
import { revisionNumber } from './format';
import type { AssemblerSummary } from './types';
import type { SessionExpired } from './use-cad-read';

type AssignmentRevision = { id: string; number: number };
type ModelAssignment = {
  id: string;
  projectId: string;
  projectName: string;
  revision: AssignmentRevision;
  assignedAt: string;
  assembler: Pick<AssemblerSummary, 'id' | 'email'>;
};
type NewAssignment = { assemblerId: string; revisionId: string };
type AssignmentData = { assemblers: AssemblerSummary[]; assignments: ModelAssignment[] };

const assignmentPath = (projectId: string) => `/cad/projects/${encodeURIComponent(projectId)}/assignments`;

export const ownerAssignmentApi = {
  async list(projectId: string, signal: AbortSignal) {
    return (await request<{ assignments: ModelAssignment[] }>(assignmentPath(projectId), { signal })).assignments;
  },
  async assign(projectId: string, payload: NewAssignment, signal: AbortSignal) {
    return (await request<{ assignment: ModelAssignment }>(assignmentPath(projectId), { ...json(payload), signal })).assignment;
  },
  async revoke(projectId: string, assignmentId: string, signal: AbortSignal) {
    const response = await fetch(`/api/web${assignmentPath(projectId)}/${encodeURIComponent(assignmentId)}`, {
      method: 'DELETE', cache: 'no-store', signal,
    });
    if (response.ok) return;
    const result = await response.json().catch(() => null);
    throw new ApiError(response.status, typeof result?.error === 'string' ? result.error : 'Не удалось отозвать назначение.');
  },
};

export function assignmentLink(assignmentId: string, page: string): string {
  const address = new URL('/', page);
  address.searchParams.set('assignment', assignmentId);
  return address.href;
}

export function ModelAssignments({ projectId, revision, onClose, onExpired, trackRequest }: {
  projectId: string;
  revision: AssignmentRevision;
  onClose: () => void;
  onExpired: SessionExpired;
  trackRequest: (signal: AbortSignal) => () => boolean;
}) {
  const [data, setData] = useState<AssignmentData>();
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  const [assemblerId, setAssemblerId] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<string>();
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [copyFallback, setCopyFallback] = useState<{ id: string; link: string }>();
  const running = useRef<AbortController | null>(null);
  const linkField = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => () => running.current?.abort(), []);
  useLayoutEffect(() => {
    const controller = new AbortController();
    const isCurrent = trackRequest(controller.signal);
    if (!isCurrent()) return;
    Promise.all([api.assemblers(controller.signal), ownerAssignmentApi.list(projectId, controller.signal)])
      .then(([{ assemblers }, assignments]) => {
        if (isCurrent()) setData({ assemblers, assignments });
      }).catch(failure => {
        if (!isCurrent()) return;
        if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
        else setLoadError(errorText(failure));
        controller.abort();
      });
    return () => controller.abort();
  }, [projectId, reload, onExpired, trackRequest]);

  useLayoutEffect(() => {
    if (!copyFallback) return;
    linkField.current?.focus();
    linkField.current?.select();
  }, [copyFallback]);

  function refresh() {
    setData(undefined);
    setLoadError('');
    setReload(current => current + 1);
  }

  async function perform(action: string, run: (controller: AbortController, isCurrent: () => boolean) => Promise<void>) {
    if (running.current || !data) return;
    const controller = new AbortController();
    const isCurrent = trackRequest(controller.signal);
    if (!isCurrent()) return;
    running.current = controller;
    setPendingAction(action);
    setNotice('');
    setActionError('');
    setCopyFallback(undefined);
    try {
      await run(controller, isCurrent);
    } catch (failure) {
      if (!isCurrent()) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else {
        setActionError(errorText(failure));
        if (unconfirmedResponse(failure) || failure instanceof ApiError && [404, 409].includes(failure.status)) refresh();
      }
    } finally {
      if (running.current === controller) {
        running.current = null;
        if (isCurrent()) setPendingAction(undefined);
      }
    }
  }

  const assignmentsByAssembler = new Map(data?.assignments.map(item => [item.assembler.id, item]));
  const options = data?.assemblers.filter(assembler => assignmentsByAssembler.get(assembler.id)?.revision.id !== revision.id)
    .map(assembler => ({ value: assembler.id, label: assembler.email })) ?? [];
  const canAssign = options.some(option => option.value === assemblerId);
  const previousAssignment = assemblerId ? assignmentsByAssembler.get(assemblerId) : undefined;

  function assign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!assemblerId || !canAssign) return;
    void perform('assign', async (controller, isCurrent) => {
      const assignment = await ownerAssignmentApi.assign(projectId, { assemblerId, revisionId: revision.id }, controller.signal);
      if (!isCurrent()) return;
      setData(current => current && { ...current, assignments: [assignment, ...current.assignments.filter(
        item => item.assembler.id !== assignment.assembler.id,
      )] });
      setAssemblerId(null);
      setNotice('Назначение сохранено.');
    });
  }

  function revoke(assignment: ModelAssignment) {
    void perform(`revoke-${assignment.id}`, async (controller, isCurrent) => {
      await ownerAssignmentApi.revoke(projectId, assignment.id, controller.signal);
      if (!isCurrent()) return;
      setData(current => current && { ...current, assignments: current.assignments.filter(item => item.id !== assignment.id) });
      setNotice('Назначение отозвано.');
    });
  }

  function copy(assignment: ModelAssignment) {
    void perform(`copy-${assignment.id}`, async (_controller, isCurrent) => {
      const link = assignmentLink(assignment.id, window.location.origin);
      try {
        await navigator.clipboard.writeText(link);
        if (isCurrent()) setNotice('Ссылка скопирована.');
      } catch {
        if (isCurrent()) {
          setCopyFallback({ id: assignment.id, link });
          setNotice('Скопируйте выделенную ссылку.');
        }
      }
    });
  }

  return <Dialog wide title="Назначения сборщиков" onClose={onClose}>
    <Stack gap="md" className="cad-assignment-dialog">
      <Text size="sm">Для назначения выбрана редакция {revisionNumber(revision.number)}.</Text>
      {data && <>
        {options.length > 0 ? <form method="post" onSubmit={assign} aria-busy={pendingAction === 'assign'}>
          <Stack gap="xs">
            <Select label="Сборщик" placeholder="Выберите сборщика" data={options} value={assemblerId}
              name="assemblerId" searchable nothingFoundMessage="Сборщики не найдены" disabled={!!pendingAction}
              comboboxProps={{ withinPortal: false }} onChange={setAssemblerId} />
            {previousAssignment && canAssign && <Text size="sm" c="dimmed">
              Текущее назначение этого сборщика связано с редакцией {revisionNumber(previousAssignment.revision.number)}.
            </Text>}
            <Group>
              <Button type="submit" disabled={!canAssign || !!pendingAction} loading={pendingAction === 'assign'}>
                {previousAssignment && canAssign ? 'Обновить назначение' : 'Назначить сборщика'}
              </Button>
            </Group>
          </Stack>
        </form> : <Text size="sm" c="dimmed">
          {data.assemblers.length ? 'Все сборщики уже назначены на эту редакцию.' : 'В организации пока нет сборщиков.'}
        </Text>}
        <Stack gap="xs">
          <Title order={2} size="h5">Действующие назначения</Title>
          {data.assignments.length ? <Stack component="ul" role="list" gap="xs" className="cad-assignment-list">
            {data.assignments.map(assignment => <Paper component="li" key={assignment.id} withBorder p="sm">
              <Stack gap="xs">
                <Group justify="space-between" align="start" gap="xs">
                  <div className="cad-assignment-person">
                    <Text fw={600} size="sm">{assignment.assembler.email}</Text>
                    <Text size="sm" c="dimmed">Редакция {revisionNumber(assignment.revision.number)}</Text>
                  </div>
                  <Group gap={6}>
                    <Button type="button" size="xs" variant="default" leftSection={<Copy size={14} aria-hidden="true" />}
                      aria-label={`Скопировать ссылку для ${assignment.assembler.email}`} disabled={!!pendingAction}
                      loading={pendingAction === `copy-${assignment.id}`} onClick={() => copy(assignment)}>Скопировать ссылку</Button>
                    <Button type="button" size="xs" variant="subtle" color="red" disabled={!!pendingAction}
                      aria-label={`Отозвать назначение для ${assignment.assembler.email}`}
                      loading={pendingAction === `revoke-${assignment.id}`} onClick={() => revoke(assignment)}>Отозвать</Button>
                  </Group>
                </Group>
                {copyFallback?.id === assignment.id && <TextInput ref={linkField} type="url" label="Ссылка на назначение"
                  value={copyFallback.link} readOnly onFocus={event => event.currentTarget.select()} />}
              </Stack>
            </Paper>)}
          </Stack> : <Text size="sm" c="dimmed">Действующих назначений пока нет.</Text>}
        </Stack>
      </>}
      {!data && (loadError ? <Stack gap="xs" align="start">
        <Alert color="red" role="alert">{loadError}</Alert>
        <Button type="button" variant="default" onClick={refresh}>Повторить загрузку</Button>
      </Stack> : <Group role="status" gap="xs"><Loader size="sm" /><Text size="sm">Загружаем назначения…</Text></Group>)}
      <AssemblyFeedbackSection projectId={projectId} revisionId={revision.id} activeAssignments={data?.assignments}
        trackRequest={trackRequest} onExpired={onExpired} />
      {actionError && <Alert color="red" role="alert">{actionError}</Alert>}
      {notice && <Text size="sm" role="status">{notice}</Text>}
    </Stack>
  </Dialog>;
}
