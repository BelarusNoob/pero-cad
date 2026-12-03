import { Alert, Button, Card, Group, NativeSelect, SimpleGrid, Stack, Tabs, Text, Title } from '@mantine/core';
import { ArrowLeft, ArrowRight, FilePlus2, FileText } from 'lucide-react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { SketchCreate } from '../../../packages/web-model/src/approval-sketch-types.js';
import { ApiError, errorText } from './api';
import { ApprovalSketchEditor } from './ApprovalSketchEditor';
import { createApprovalSketch, readApprovalSketch, readApprovalSketches, readSketchModel, readSketchModels } from './approval-sketch-api';
import { DrawingLoading } from './DrawingDialog';
import { fullDate, revisionNumber } from './format';
import { useCadRead } from './use-cad-read';
import type { SessionExpired } from './use-cad-read';
import './approval-sketches.css';

export type ApprovalSketchesProps = {
  id?: string;
  sourceProjectId?: string;
  sourceRevisionId?: string;
  onOpen: (id: string) => void;
  onList: () => void;
  onExpired: SessionExpired;
  renderImport?: (args: { onReady: (projectId: string, revisionId: string) => void; onClose: () => void }) => ReactNode;
};

type SourceMode = 'blank' | 'model' | 'file';
type CreateSketch = (source: SketchCreate) => void;
const noPoll = () => false;

function SketchReadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <Alert color="red" role="alert">
    <Text size="sm">{message}</Text>
    <Button type="button" variant="subtle" size="sm" mt="xs" onClick={onRetry}>Повторить</Button>
  </Alert>;
}

function CreateButton({ onClick, busy, disabled }: { onClick: () => void; busy: boolean; disabled?: boolean }) {
  return <Group>
    <Button type="button" loading={busy} disabled={disabled} leftSection={<FilePlus2 size={16} aria-hidden="true" />}
      onClick={onClick}>Создать эскиз</Button>
  </Group>;
}

function RevisionPicker({ projectId, preferredRevision, busy, create, onExpired }: {
  projectId: string;
  preferredRevision?: string;
  busy: boolean;
  create: CreateSketch;
  onExpired: SessionExpired;
}) {
  const [picked, setPicked] = useState<string>();
  const load = useCallback((signal: AbortSignal) => readSketchModel(projectId, signal), [projectId]);
  const model = useCadRead(load, noPoll, onExpired);
  if (model.error) return <SketchReadError message={model.error} onRetry={() => model.refresh()} />;
  if (!model.data) return <DrawingLoading>Загружаем редакции…</DrawingLoading>;
  if (!model.data.revisions.length) return <Text size="sm">У модели пока нет готовых редакций.</Text>;
  const desired = picked ?? preferredRevision ?? model.data.revisions[0].id;
  const active = model.data.revisions.find(revision => revision.id === desired);
  const options = [{ value: '', label: 'Выберите редакцию', disabled: true }, ...model.data.revisions.map(revision => ({
    value: revision.id, label: `Редакция ${revisionNumber(revision.number)}`,
  }))];

  return <>
    <NativeSelect label="Редакция" data={options} value={active?.id ?? ''} disabled={busy}
      onChange={event => setPicked(event.currentTarget.value)} />
    {!active && preferredRevision && <Text size="sm" role="status">Указанная редакция недоступна.</Text>}
    <CreateButton busy={busy} disabled={!active} onClick={() => {
      if (active) create({ kind: 'model', projectId, revisionId: active.id });
    }} />
  </>;
}

function ModelPicker({ sourceProjectId, sourceRevisionId, busy, create, onExpired }: {
  sourceProjectId?: string;
  sourceRevisionId?: string;
  busy: boolean;
  create: CreateSketch;
  onExpired: SessionExpired;
}) {
  const [projectId, setProjectId] = useState(sourceProjectId ?? '');
  const models = useCadRead(readSketchModels, noPoll, onExpired);
  if (models.error) return <SketchReadError message={models.error} onRetry={() => models.refresh()} />;
  if (!models.data) return <DrawingLoading>Загружаем модели…</DrawingLoading>;
  if (!models.data.length) return <Text size="sm">Загруженных моделей пока нет.</Text>;
  const options = [{ value: '', label: 'Выберите модель', disabled: true },
    ...models.data.map(model => ({ value: model.id, label: model.name }))];

  return <Stack gap="sm" className="approval-sketch-source-fields">
    <NativeSelect label="Модель" data={options} value={projectId} disabled={busy}
      onChange={event => setProjectId(event.currentTarget.value)} />
    {models.data.some(model => model.id === projectId) && <RevisionPicker key={projectId} projectId={projectId}
      preferredRevision={projectId === sourceProjectId ? sourceRevisionId : undefined} busy={busy} create={create} onExpired={onExpired} />}
  </Stack>;
}

function SketchCreator({ sourceProjectId, sourceRevisionId, renderImport, onOpen, onExpired }: ApprovalSketchesProps) {
  const [mode, setMode] = useState<SourceMode>(sourceProjectId ? 'model' : 'blank');
  const currentMode = useRef(mode);
  const [fileSource, setFileSource] = useState<SketchCreate>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const alive = useRef(true);
  const sending = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; sending.current?.abort(); };
  }, []);

  function choose(next: string | null) {
    if (busy || (next !== 'blank' && next !== 'model' && next !== 'file')) return;
    if (next !== currentMode.current) setFileSource(undefined);
    currentMode.current = next;
    setMode(next);
    setError('');
  }

  async function create(source: SketchCreate) {
    if (!alive.current || sending.current) return;
    const abort = new AbortController();
    sending.current = abort;
    setBusy(true);
    setError('');
    try {
      const sketch = await createApprovalSketch(source, abort.signal);
      if (!abort.signal.aborted) onOpen(sketch.id);
    } catch (failure) {
      if (abort.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else setError(errorText(failure));
    } finally {
      if (sending.current === abort) {
        sending.current = null;
        if (!abort.signal.aborted) setBusy(false);
      }
    }
  }

  return <Card withBorder component="section" aria-labelledby="sketch-create-title" className="approval-sketch-card">
    <Stack gap="sm">
      <Title order={2} size="h3" id="sketch-create-title">Новый эскиз</Title>
      <Tabs value={mode} onChange={choose}>
        <Tabs.List>
          <Tabs.Tab value="blank" disabled={busy}>Пустой лист</Tabs.Tab>
          <Tabs.Tab value="model" disabled={busy}>Из модели</Tabs.Tab>
          {renderImport && <Tabs.Tab value="file" disabled={busy}>Из файла</Tabs.Tab>}
        </Tabs.List>
        {mode === 'blank' && <Tabs.Panel value="blank" pt="sm">
          <CreateButton busy={busy} onClick={() => { void create({ kind: 'blank' }); }} />
        </Tabs.Panel>}
        {mode === 'model' && <Tabs.Panel value="model" pt="sm">
          <ModelPicker sourceProjectId={sourceProjectId} sourceRevisionId={sourceRevisionId} busy={busy}
            create={source => { void create(source); }} onExpired={onExpired} />
        </Tabs.Panel>}
        {mode === 'file' && <Tabs.Panel value="file" pt="sm">
          {fileSource ? <CreateButton busy={busy} onClick={() => { void create(fileSource); }} /> : renderImport?.({
            onClose: () => choose('blank'),
            onReady: (projectId, revisionId) => {
              if (!alive.current || currentMode.current !== 'file' || sending.current) return;
              const next: SketchCreate = { kind: 'model', projectId, revisionId };
              setFileSource(next);
              void create(next);
            },
          })}
        </Tabs.Panel>}
      </Tabs>
      {error && <Alert color="red" role="alert">{error}</Alert>}
    </Stack>
  </Card>;
}

function SketchLibrary({ onOpen, onExpired }: Pick<ApprovalSketchesProps, 'onOpen' | 'onExpired'>) {
  const list = useCadRead(readApprovalSketches, noPoll, onExpired);
  return <Stack gap="sm" component="section" aria-labelledby="sketch-library-title">
    <Title order={2} size="h3" id="sketch-library-title">Черновики</Title>
    {list.error ? <SketchReadError message={list.error} onRetry={() => list.refresh()} />
      : !list.data ? <DrawingLoading>Загружаем эскизы…</DrawingLoading>
        : !list.data.length ? <Text size="sm">Эскизов пока нет.</Text>
          : <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
            {list.data.map(sketch => <Card withBorder key={sketch.id} className="approval-sketch-card">
              <Stack gap="xs">
                <Title order={3} size="h5">{sketch.title}</Title>
                <Text size="sm">{sketch.source.kind === 'model'
                  ? `${sketch.source.title} · Редакция ${revisionNumber(sketch.source.revisionNumber)}` : 'Пустой лист'}</Text>
                <Text size="sm" c="dimmed">{fullDate(sketch.updatedAt)}</Text>
                <Group><Button type="button" variant="default" aria-label={`Открыть эскиз «${sketch.title}»`}
                  rightSection={<ArrowRight size={16} aria-hidden="true" />} onClick={() => onOpen(sketch.id)}>Открыть</Button></Group>
              </Stack>
            </Card>)}
          </SimpleGrid>}
  </Stack>;
}

function SketchReader({ id, onList, onExpired, onReload }: {
  id: string;
  onList: () => void;
  onExpired: SessionExpired;
  onReload: () => void;
}) {
  const load = useCallback((signal: AbortSignal) => readApprovalSketch(id, signal), [id]);
  const reader = useCadRead(load, noPoll, onExpired);
  if (reader.error) return <Stack gap="sm">
    <Group><Button type="button" variant="default" onClick={onList} leftSection={<ArrowLeft size={16} aria-hidden="true" />}>
      К эскизам
    </Button></Group>
    <SketchReadError message={reader.error} onRetry={onReload} />
  </Stack>;
  if (!reader.data) return <DrawingLoading>Загружаем эскиз…</DrawingLoading>;
  return <ApprovalSketchEditor sketch={reader.data} onList={onList} onExpired={onExpired} onReload={onReload} />;
}

export function ApprovalSketches(props: ApprovalSketchesProps) {
  const { id, onList, onExpired } = props;
  const [reload, setReload] = useState(0);

  return <main className="workspace approval-sketch-page" aria-label="Эскизы согласования">
    {id && id !== 'new' ? <SketchReader key={`${id}:${reload}`} id={id} onList={onList} onExpired={onExpired}
      onReload={() => setReload(value => value + 1)} />
      : <Stack gap="md">
        <Group justify="space-between" gap="sm" className="approval-sketch-header">
          <Title order={1}><FileText size={23} aria-hidden="true" /> Эскизы согласования</Title>
          {id === 'new' && <Button type="button" variant="default" onClick={onList}
            leftSection={<ArrowLeft size={16} aria-hidden="true" />}>К эскизам</Button>}
        </Group>
        <SketchCreator key={JSON.stringify([id, props.sourceProjectId, props.sourceRevisionId])} {...props} />
        {!id && <SketchLibrary onOpen={props.onOpen} onExpired={onExpired} />}
      </Stack>}
  </main>;
}
