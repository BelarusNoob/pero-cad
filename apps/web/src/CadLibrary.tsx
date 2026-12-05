import { ActionIcon, Alert, Button, Drawer, Group, Loader, Select, Stack, Text, TextInput, Title, Tree, useTree } from '@mantine/core';
import type { TreeNodeData } from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { ChevronRight, Ellipsis, FileBox, Folder, FolderOpen, FolderPlus, Search } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, errorText } from './api';
import { cadLibraryApi, cadPriceByn } from './cad-library-api';
import type { CadLibraryFolder, CadLibraryProject, CadLibraryProjectFields, CadProjectSummary } from './cad-library-api';
import { CadCollectionRows } from './CadCollection';
import { CadPriceInput } from './CadPriceInput';
import { Dialog } from './Dialog';
import { dateLabel, money } from './format';
import type { Decimal } from './types';
import type { SessionExpired } from './use-cad-read';

const all = 'all';
const unfiled = 'unfiled';
const root = 'root';
const emptyFolders: CadLibraryFolder[] = [];
type Editor = { kind: 'new-folder'; parentId: string | null } | { kind: 'folder'; folder: CadLibraryFolder } | { kind: 'project'; id: string };
type RequestTracker = (signal: AbortSignal) => () => boolean;

function folderTree(folders: CadLibraryFolder[]) {
  const nodes = new Map<string, TreeNodeData>(folders.map(folder => [folder.id, { value: folder.id, label: folder.name, children: [] }]));
  const roots: TreeNodeData[] = [{ value: all, label: 'Все модели' }, { value: unfiled, label: 'Без папки' }];
  for (const folder of folders) {
    const node = nodes.get(folder.id)!;
    const parent = folder.parentId && nodes.get(folder.parentId);
    if (parent) parent.children!.push(node);
    else roots.push(node);
  }
  return roots;
}

function placementOptions(folders: CadLibraryFolder[], editor: Editor) {
  const byId = new Map(folders.map(folder => [folder.id, folder]));
  const forbidden = editor.kind === 'folder' ? editor.folder.id : null;
  const options = [{ value: root, label: editor.kind === 'project' ? 'Без папки' : 'В корне' }];
  for (const folder of folders) {
    const names: string[] = [];
    let node: CadLibraryFolder | undefined = folder;
    while (node && node.id !== forbidden && names.length <= folders.length) {
      names.push(node.name);
      node = node.parentId ? byId.get(node.parentId) : undefined;
    }
    if (!node) options.push({ value: folder.id, label: names.reverse().join(' / ') });
  }
  return options;
}

function LibraryEditor({ editor, folders, compact, onClose, onSaved, onExpired, trackRequest }: {
  editor: Editor; folders: CadLibraryFolder[]; compact: boolean; onClose: () => void;
  onSaved: () => void; onExpired: SessionExpired; trackRequest: RequestTracker;
}) {
  const projectId = editor.kind === 'project' ? editor.id : undefined;
  const title = projectId ? 'Данные заказа' : editor.kind === 'folder' ? 'Настроить папку' : 'Новая папка';
  const [name, setName] = useState(editor.kind === 'folder' ? editor.folder.name : '');
  const [placement, setPlacement] = useState((editor.kind === 'folder' ? editor.folder.parentId
    : editor.kind === 'new-folder' ? editor.parentId : undefined) ?? root);
  const [order, setOrder] = useState('');
  const [price, setPrice] = useState('');
  const [original, setOriginal] = useState<CadLibraryProject>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef<AbortController | null>(null);
  const options = useMemo(() => placementOptions(folders, editor), [folders, editor]);
  const loaded = !projectId || !!original;

  useLayoutEffect(() => {
    if (!projectId) return;
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    if (!current()) return;
    cadLibraryApi.project(projectId, abort.signal).then(project => {
      if (!current()) return;
      setPlacement(project.folderId ?? root);
      setOrder(project.orderNumber ?? '');
      setPrice(project.priceByn ?? '');
      setOriginal(project);
    }).catch(failure => {
      if (!current()) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else setError(errorText(failure));
    });
    return () => abort.abort();
  }, [projectId, onExpired, trackRequest]);
  useLayoutEffect(() => () => sending.current?.abort(), []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!loaded || sending.current || !projectId && !name.trim()) return;
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    if (!current()) return;
    sending.current = abort;
    setBusy(true);
    setError('');
    try {
      const location = placement === root ? null : placement;
      if (projectId && original) {
        const orderNumber = order.trim() || null;
        const priceByn = cadPriceByn(price);
        const values: Partial<CadLibraryProjectFields> = {
          ...(original.folderId !== location && { folderId: location }),
          ...(original.orderNumber !== orderNumber && { orderNumber }),
          ...(original.priceByn !== priceByn && { priceByn }),
        };
        if (Object.keys(values).length) await cadLibraryApi.updateProject(projectId, values, abort.signal);
      } else {
        const values = { name: name.trim(), parentId: location };
        if (editor.kind === 'folder') {
          const changes = {
            ...(editor.folder.name !== values.name && { name: values.name }),
            ...(editor.folder.parentId !== values.parentId && { parentId: values.parentId }),
          };
          if (Object.keys(changes).length) await cadLibraryApi.updateFolder(editor.folder.id, changes, abort.signal);
        } else if (editor.kind === 'new-folder') await cadLibraryApi.createFolder(values, abort.signal);
      }
      if (current()) onSaved();
    } catch (failure) {
      if (!current()) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else setError(errorText(failure));
    } finally {
      if (sending.current === abort) sending.current = null;
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  const close = () => { if (!sending.current) onClose(); };
  const content = <>
    {!loaded && !error && <Text size="sm" role="status">Загружаем данные заказа…</Text>}
    {loaded && <Stack className="cad-library-editor" gap="sm" aria-busy={busy}
      renderRoot={props => <form {...props} method="post" onSubmit={event => { void save(event); }} />}>
      {projectId ? <>
        <Text fw={600} className="cad-library-name">{original?.name}</Text>
        <TextInput label="Номер заказа" value={order} onChange={event => setOrder(event.target.value)} maxLength={120} disabled={busy} />
        <CadPriceInput value={price} onChange={setPrice} disabled={busy} />
      </> : <TextInput autoFocus data-autofocus label="Название папки" value={name} onChange={event => setName(event.target.value)}
        maxLength={120} required withAsterisk={false} disabled={busy} />}
      <Select label={projectId ? 'Папка' : 'Родительская папка'} data={options} value={placement} searchable allowDeselect={false}
        comboboxProps={{ withinPortal: false }} onChange={value => { if (value) setPlacement(value); }} disabled={busy} />
      <Button type="submit" loading={busy} disabled={busy || !projectId && !name.trim()}>{editor.kind === 'new-folder' ? 'Создать папку' : 'Сохранить'}</Button>
    </Stack>}
    {error && <Text role="alert" size="sm" className="form-error">{error}</Text>}
  </>;
  return compact ? <Drawer opened onClose={close} title={title} position="bottom" size="auto" radius="lg"
    classNames={{ content: 'cad-library-drawer' }} closeButtonProps={{ 'aria-label': 'Закрыть' }}>{content}</Drawer>
    : <Dialog title={title} onClose={close}>{content}</Dialog>;
}

export function CadLibrary({ compact, statusLabels, onProject, onExpired, trackRequest }: {
  compact: boolean;
  statusLabels: Record<CadProjectSummary['status'], string>;
  onProject: (id: string) => void; onExpired: SessionExpired; trackRequest: RequestTracker;
}) {
  const [input, setInput] = useState('');
  const [query] = useDebouncedValue(input.trim(), 180);
  const [folder, setFolder] = useState(all);
  const [available, setAvailable] = useState(false);
  const [folders, setFolders] = useState(emptyFolders);
  const [read, setRead] = useState<{ key: string; projects: CadLibraryProject[] }>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [editor, setEditor] = useState<Editor>();
  const selectedFolder = folders.find(item => item.id === folder);
  const treeData = useMemo(() => folderTree(folders), [folders]);
  const treeSelection = useMemo(() => [folder], [folder]);
  const tree = useTree({ selectedState: treeSelection, onSelectedStateChange: next => setFolder(next[0] ?? all) });
  const key = JSON.stringify([folder, query]);
  const projects = read?.key === key ? read.projects : undefined;

  useLayoutEffect(() => {
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    let timer: number | undefined;
    async function readLibrary() {
      if (!current()) return;
      try {
        const library = await cadLibraryApi.list({ q: query, folder: folder === all ? undefined : folder }, abort.signal);
        if (!current()) return;
        setError('');
        setAvailable(library.available);
        setFolders(library.folders);
        setRead({ key, projects: library.projects });
        if (library.projects.some(project => project.status === 'queued' || project.status === 'running')) {
          timer = window.setTimeout(readLibrary, 1250);
        }
      } catch (failure) {
        if (!current()) return;
        if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
        else setError(errorText(failure));
      }
    }
    setError('');
    void readLibrary();
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [query, folder, key, retry, onExpired, trackRequest]);

  return <Stack role="region" aria-labelledby="cad-models-title" gap="md">
    <Title order={2} size="h3" id="cad-models-title">Загруженные модели</Title>
    <Group gap="xs">
      <TextInput className="cad-library-search" aria-label="Поиск по названию или номеру заказа" placeholder="Название модели или номер заказа"
        value={input} onChange={event => setInput(event.target.value)} maxLength={120}
        leftSection={<Search size={16} aria-hidden="true" />} />
      {available && <Group gap="xs">
        <Button type="button" variant="default" size="sm" leftSection={<FolderPlus size={16} aria-hidden="true" />}
          onClick={() => setEditor({ kind: 'new-folder', parentId: selectedFolder?.id ?? null })}>
          Новая папка
        </Button>
        {selectedFolder && <Button type="button" variant="default" size="sm" onClick={() => setEditor({ kind: 'folder', folder: selectedFolder })}>
          Настроить папку
        </Button>}
      </Group>}
    </Group>
    <div className={available ? 'cad-library-grid' : undefined}>
      {available && <Tree aria-label="Папки моделей" data={treeData} tree={tree} selectOnClick expandOnSpace={false}
        allowRangeSelection={false} levelOffset="sm" className="cad-folder-tree" onKeyDown={event => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          const value = (event.target as HTMLElement).closest<HTMLElement>('[role="treeitem"]')?.dataset.value;
          if (value) { event.preventDefault(); tree.select(value); }
        }} renderNode={({ node, selected, expanded, hasChildren, elementProps }) =>
          <Group {...elementProps} gap={8} wrap="nowrap" data-open={expanded || undefined}>
            {hasChildren ? <ChevronRight className="cad-folder-chevron" size={14} aria-hidden="true" />
              : selected ? <FolderOpen size={16} aria-hidden="true" /> : <Folder size={16} aria-hidden="true" />}
            <Text component="span" size="sm" truncate className="cad-folder-label-text"
              title={typeof node.label === 'string' ? node.label : undefined}>{node.label}</Text>
          </Group>} />}
      <div className="cad-library-results">
        {!projects && !error && <div className="pero-access-loading" role="status"><Loader size="sm" /><Text size="sm">Загружаем список…</Text></div>}
        {error && <Alert color="red" role="alert"><Stack gap={6}>
          <Text size="sm">{error}</Text>
          <Button type="button" variant="subtle" onClick={() => setRetry(value => value + 1)}>Обновить</Button>
        </Stack></Alert>}
        {projects?.length === 0 && <Text size="sm" c="dimmed">{query ? 'Модели не найдены.' : 'Здесь появятся загруженные модели.'}</Text>}
        {!!projects?.length && <CadCollectionRows compact={compact} icon={<FileBox size={18} />} dataLabel="Модель" onOpen={onProject}
          rows={projects.map(project => ({
            id: project.id,
            name: project.name,
            updated: dateLabel(project.updatedAt) ?? '',
            detail: <Text size="xs" component="span" c={project.status === 'failed' ? 'var(--error)' : 'dimmed'}>
              {statusLabels[project.status]}
              {project.orderNumber && <> · Заказ {project.orderNumber}</>}
              {project.priceByn !== null && <> · {money(project.priceByn as Decimal)}</>}
            </Text>,
            action: available ? <ActionIcon type="button" variant="subtle" size={compact ? 44 : 36}
              aria-label="Данные заказа" title="Данные заказа" onClick={() => setEditor({ kind: 'project', id: project.id })}>
              <Ellipsis size={19} aria-hidden="true" />
            </ActionIcon> : undefined,
          }))} />}
      </div>
    </div>
    {editor && <LibraryEditor editor={editor} folders={folders} compact={compact} trackRequest={trackRequest} onExpired={onExpired}
      onClose={() => setEditor(undefined)} onSaved={() => { setEditor(undefined); setRetry(value => value + 1); }} />}
  </Stack>;
}
