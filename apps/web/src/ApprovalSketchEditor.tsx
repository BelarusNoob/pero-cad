import { Accordion, Alert, Button, Card, Checkbox, Group, Menu, MultiSelect, NativeSelect, NumberInput,
  SimpleGrid, Stack, Table, Text, Textarea, TextInput, Title } from '@mantine/core';
import { ArrowDown, ArrowLeft, ArrowUp, Download, FilePlus2, MessageSquare, MoveHorizontal, MoveVertical, Save, Trash2 } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { formatSketchDimension } from '../../../packages/web-model/src/approval-sketch-svg.js';
import type { ApprovalSketch, SketchDraft, SketchMark, SketchPoint, SketchSheet, SketchView } from '../../../packages/web-model/src/approval-sketch-types.js';
import { actionKey, ApiError, errorText } from './api';
import { readApprovalSketchPdf, saveApprovalSketch } from './approval-sketch-api';
import { ApprovalSketchView, createSketchMark, maximumSketchOffset, validSketchPoint } from './ApprovalSketchView';
import type { SketchCoordinate, SketchMarkFields, SketchTool } from './ApprovalSketchView';
import { quantity, revisionNumber } from './format';
import type { SessionExpired } from './use-cad-read';

const tools = [
  { id: 'horizontal', name: 'Горизонтальный размер', Icon: MoveHorizontal },
  { id: 'vertical', name: 'Вертикальный размер', Icon: MoveVertical },
  { id: 'callout', name: 'Выноска', Icon: MessageSquare },
] as const;
const maxSheets = 12;
const maxMarks = 64;

function emptyFields(view: SketchView): SketchMarkFields {
  return { from: ['', ''], to: ['', ''], text: '', offsetMm: Math.min(maximumSketchOffset(view), Math.max(12, Math.max(view.widthMm, view.heightMm) * .025)) };
}

function markLabel(mark: SketchMark) {
  if (mark.kind === 'callout') return mark.text;
  return `${mark.axis === 'horizontal' ? 'Горизонтальный' : 'Вертикальный'} · ${formatSketchDimension(mark)}`;
}

function SketchSheetEditor({ sheet, view, busy, onMarks }: {
  sheet: SketchSheet;
  view: SketchView;
  busy: boolean;
  onMarks: (marks: SketchMark[]) => void;
}) {
  const [tool, setTool] = useState<SketchTool>();
  const [fields, setFields] = useState(() => emptyFields(view));
  const [editing, setEditing] = useState<string>();
  const [pendingId, setPendingId] = useState('');
  const from = validSketchPoint(view, fields.from), to = validSketchPoint(view, fields.to);
  const mark = tool && createSketchMark(view, tool, fields, editing ?? pendingId);
  const exactOffset = maximumSketchOffset(view);

  function chooseTool(next: SketchTool) {
    setTool(next);
    setEditing(undefined);
    setPendingId(actionKey());
    setFields(emptyFields(view));
  }

  function choosePoint(point: SketchPoint) {
    if (!tool || busy) return;
    setFields(current => validSketchPoint(view, current.from) && !validSketchPoint(view, current.to)
      ? { ...current, to: point } : { ...current, from: point, to: ['', ''] });
  }

  function coordinate(key: 'from' | 'to', axis: 0 | 1, value: SketchCoordinate) {
    setFields(current => {
      const point: SketchMarkFields['from'] = [...current[key]];
      point[axis] = value;
      return { ...current, [key]: point };
    });
  }

  function editMark(item: SketchMark) {
    setEditing(item.id);
    setTool(item.kind === 'dimension' ? item.axis : 'callout');
    setFields({ from: item.from, to: item.to, offsetMm: item.kind === 'dimension' ? item.offsetMm : 0,
      text: item.kind === 'callout' ? item.text : '' });
  }

  function storeMark() {
    if (!mark || busy || (!editing && sheet.marks.length >= maxMarks)) return;
    onMarks(editing ? sheet.marks.map(item => item.id === editing ? mark : item) : [...sheet.marks, mark]);
    setEditing(undefined);
    setPendingId(actionKey());
    setFields(emptyFields(view));
    if (!editing && sheet.marks.length + 1 >= maxMarks) setTool(undefined);
  }

  function removeMark(id: string) {
    onMarks(sheet.marks.filter(item => item.id !== id));
    if (editing === id) { setTool(undefined); setEditing(undefined); }
  }

  return <Stack gap="sm">
    <Group gap="xs" aria-label="Отметки на эскизе" className="approval-sketch-tools approval-sketch-mark-tools">
      {tools.map(({ id, name, Icon }) => <Button key={id} type="button" variant={tool === id ? 'light' : 'default'}
        aria-label={name} aria-pressed={tool === id} disabled={busy || sheet.marks.length >= maxMarks}
        leftSection={<Icon size={16} aria-hidden="true" />} onClick={() => chooseTool(id)}>
        {id === 'horizontal' ? 'Ширина' : id === 'vertical' ? 'Высота' : name}
      </Button>)}
    </Group>
    <div className="approval-sketch-workspace" data-editing={!!tool || undefined}>
      <div className="approval-sketch-art-paper">
        <ApprovalSketchView view={view} sheet={sheet} editable={!!tool && !busy} from={from} to={to} onPoint={choosePoint} />
      </div>
      {tool && <Card withBorder className="approval-sketch-card approval-sketch-mark-form">
        <Stack gap="xs">
          <Title order={3} size="h5">{editing ? 'Правка отметки' : tools.find(item => item.id === tool)?.name}</Title>
          {(!from || !to) && <Text size="sm">Выберите {!from ? 'первую' : 'вторую'} точку на листе или введите координаты.</Text>}
          <SimpleGrid cols={2} spacing="xs">
            <NumberInput label="X первой точки, мм" min={0} max={view.widthMm} value={fields.from[0]} disabled={busy}
              onChange={value => coordinate('from', 0, value)} />
            <NumberInput label="Y первой точки, мм" min={0} max={view.heightMm} value={fields.from[1]} disabled={busy}
              onChange={value => coordinate('from', 1, value)} />
            <NumberInput label="X второй точки, мм" min={0} max={view.widthMm} value={fields.to[0]} disabled={busy}
              onChange={value => coordinate('to', 0, value)} />
            <NumberInput label="Y второй точки, мм" min={0} max={view.heightMm} value={fields.to[1]} disabled={busy}
              onChange={value => coordinate('to', 1, value)} />
          </SimpleGrid>
          {tool === 'callout' ? <Textarea label="Текст выноски" maxLength={240} autosize minRows={2} maxRows={4} value={fields.text}
            disabled={busy} onChange={event => {
              const text = event.currentTarget.value;
              setFields(current => ({ ...current, text }));
            }} />
            : <NumberInput label="Отступ, мм" min={-exactOffset} max={exactOffset} value={fields.offsetMm} disabled={busy}
              onChange={offsetMm => setFields(current => ({ ...current, offsetMm }))} />}
          {from && to && tool !== 'callout' && <Text size="sm">
            {mark?.kind === 'dimension' ? formatSketchDimension(mark) : 'Укажите разнесённые точки для размера.'}
          </Text>}
          <Group gap="xs">
            <Button type="button" disabled={!mark || busy} onClick={storeMark}>{editing ? 'Сохранить отметку' : 'Добавить отметку'}</Button>
            <Button type="button" variant="subtle" disabled={busy} onClick={() => { setTool(undefined); setEditing(undefined); }}>Отмена</Button>
          </Group>
        </Stack>
      </Card>}
    </div>
    {view.note && <Text size="sm" c="dimmed">{view.note}</Text>}
    {!!sheet.marks.length && <Stack gap="xs" component="section" aria-label="Отметки листа">
      {sheet.marks.map((item, index) => <Group key={item.id} gap="xs" className="approval-sketch-mark-row" justify="space-between">
        <Text size="sm">{markLabel(item)}</Text>
        <Group gap="xs">
          <Button type="button" variant="subtle" size="xs" disabled={busy} aria-label={`Изменить отметку ${index + 1}`}
            onClick={() => editMark(item)}>Править</Button>
          <Button type="button" variant="subtle" size="xs" color="red" disabled={busy} aria-label={`Удалить отметку ${index + 1}`}
            onClick={() => removeMark(item.id)} leftSection={<Trash2 size={14} aria-hidden="true" />}>Удалить</Button>
        </Group>
      </Group>)}
    </Stack>}
  </Stack>;
}

function SketchMaterials({ rows }: { rows: ApprovalSketch['projection']['materials'] }) {
  if (!rows.length) return null;
  return <Accordion variant="separated">
    <Accordion.Item value="materials">
      <Accordion.Control>Материалы</Accordion.Control>
      <Accordion.Panel>
        <Table>
          <Table.Thead><Table.Tr><Table.Th scope="col">Материал</Table.Th><Table.Th scope="col">Детали</Table.Th></Table.Tr></Table.Thead>
          <Table.Tbody>{rows.map(row => <Table.Tr key={row.id}>
            <Table.Td>{row.name}</Table.Td><Table.Td>{quantity(row.count)}</Table.Td>
          </Table.Tr>)}</Table.Tbody>
        </Table>
      </Accordion.Panel>
    </Accordion.Item>
  </Accordion>;
}

export function ApprovalSketchEditor({ sketch, onList, onExpired, onReload }: {
  sketch: ApprovalSketch;
  onList: () => void;
  onExpired: SessionExpired;
  onReload: () => void;
}) {
  const [saved, setSaved] = useState(sketch);
  const [draft, setDraft] = useState<SketchDraft>(sketch.draft);
  const [selected, setSelected] = useState(sketch.draft.sheets[0]?.id ?? '');
  const [pdfSheets, setPdfSheets] = useState<string[]>([]);
  const [busy, setBusy] = useState<'save' | 'pdf'>();
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const running = useRef<AbortController | null>(null);
  const releasePdf = useRef<() => void>(undefined);
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved.draft);
  const views = sketch.projection.views;
  const sheet = draft.sheets.find(item => item.id === selected) ?? draft.sheets[0];
  const view = views.find(item => item.id === sheet?.viewId);
  const position = sheet ? draft.sheets.findIndex(item => item.id === sheet.id) : -1;
  const sheetOptions = draft.sheets.map((item, index) => ({ value: item.id,
    label: `${String(index + 1).padStart(2, '0')} · ${item.title.trim() || 'Лист'}` }));
  const activePrintSheets = saved.draft.sheets.filter(item => pdfSheets.includes(item.id)).map(item => item.id);
  const canSave = dirty && !busy && !conflict && !!draft.title.trim() && draft.sheets.every(item => item.title.trim());
  const canDownload = !dirty && !busy && !conflict;

  useLayoutEffect(() => () => { running.current?.abort(); releasePdf.current?.(); }, []);

  function edit(next: SketchDraft) {
    setDraft(next);
    if (!conflict) setError('');
  }

  function updateSheet(change: Partial<SketchSheet>) {
    if (!sheet) return;
    edit({ ...draft, sheets: draft.sheets.map(item => item.id === sheet.id ? { ...item, ...change } : item) });
  }

  function addSheet() {
    if (!view || draft.sheets.length >= maxSheets) return;
    const item: SketchSheet = { id: actionKey(), title: view.title, viewId: view.id, marks: [], showAuto: view.autoDimensions.length > 0 };
    edit({ ...draft, sheets: [...draft.sheets, item] });
    setSelected(item.id);
  }

  function moveSheet(direction: -1 | 1) {
    const place = position + direction;
    if (position < 0 || place < 0 || place >= draft.sheets.length) return;
    const next = [...draft.sheets];
    [next[position], next[place]] = [next[place], next[position]];
    edit({ ...draft, sheets: next });
  }

  function removeSheet() {
    if (!sheet || draft.sheets.length <= 1) return;
    const next = draft.sheets.filter(item => item.id !== sheet.id);
    edit({ ...draft, sheets: next });
    setPdfSheets(items => items.filter(id => id !== sheet.id));
    setSelected(next[Math.min(position, next.length - 1)].id);
  }

  function changeView(next: string) {
    const chosen = views.find(item => item.id === next);
    if (chosen && sheet && chosen.id !== sheet.viewId) {
      updateSheet({ viewId: chosen.id, marks: [], showAuto: chosen.autoDimensions.length > 0 });
    }
  }

  async function run(action: 'save' | 'pdf', request: (signal: AbortSignal) => Promise<void>) {
    if (running.current || conflict) return;
    const abort = new AbortController();
    running.current = abort;
    setBusy(action);
    setError('');
    try { await request(abort.signal); }
    catch (failure) {
      if (abort.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else if (failure instanceof ApiError && failure.status === 409) {
        setConflict(true);
        setError(dirty ? 'Сохранённая версия изменилась. Ваши правки ещё открыты в редакторе.' : 'Сохранённая версия изменилась.');
      } else setError(errorText(failure));
    } finally {
      if (running.current === abort) {
        running.current = null;
        if (!abort.signal.aborted) setBusy(undefined);
      }
    }
  }

  function save() {
    if (!canSave) return;
    void run('save', async signal => {
      const updated = await saveApprovalSketch(saved.id, saved.version, draft, signal);
      setSaved(updated);
      setDraft(updated.draft);
    });
  }

  function download(sheets?: string[]) {
    if (!canDownload) return;
    void run('pdf', async signal => {
      const { blob, filename } = await readApprovalSketchPdf(saved, sheets, signal);
      releasePdf.current?.();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      function release() {
        URL.revokeObjectURL(url);
        window.clearTimeout(timer);
        if (releasePdf.current === release) releasePdf.current = undefined;
      }
      const timer = window.setTimeout(release, 1000);
      releasePdf.current = release;
      try { anchor.click(); } catch (failure) { release(); throw failure; }
    });
  }

  return <Stack gap="md" className="approval-sketch-editor">
    <Group justify="space-between" gap="sm" className="approval-sketch-header">
      <Title order={1}>{draft.title.trim() || 'Эскиз согласования'}</Title>
      <Button type="button" variant="default" onClick={onList} leftSection={<ArrowLeft size={16} aria-hidden="true" />}>К эскизам</Button>
    </Group>
    <Text size="sm">{saved.source.kind === 'model'
      ? `${saved.source.title} · Редакция ${revisionNumber(saved.source.revisionNumber)}` : 'Пустой лист'}</Text>
    <Group gap="xs" className="approval-sketch-tools approval-sketch-primary">
      <Button type="button" loading={busy === 'save'} disabled={!canSave} leftSection={<Save size={16} aria-hidden="true" />}
        onClick={save}>Сохранить эскиз</Button>
      <Menu position="bottom-end" withinPortal classNames={{ item: 'approval-sketch-pdf-option' }}>
        <Menu.Target><Button type="button" variant="default" loading={busy === 'pdf'} disabled={!canDownload}
          leftSection={<Download size={16} aria-hidden="true" />}>Скачать PDF</Button></Menu.Target>
        <Menu.Dropdown>
          <Menu.Item disabled={!sheet} onClick={() => { if (sheet) download([sheet.id]); }}>Текущий лист</Menu.Item>
          <Menu.Item disabled={!activePrintSheets.length} onClick={() => download(activePrintSheets)}>Выбранные листы</Menu.Item>
          <Menu.Item onClick={() => download()}>Все листы</Menu.Item>
        </Menu.Dropdown>
      </Menu>
    </Group>
    <Text size="sm" role="status">{dirty ? 'Изменения не сохранены. Сохраните эскиз для выгрузки PDF.' : `Сохранена версия ${saved.version}`}</Text>
    {error && <Alert color={conflict ? 'yellow' : 'red'} role="alert">
      <Text size="sm">{error}</Text>
      {conflict && <Button type="button" variant="subtle" size="sm" mt="xs" onClick={onReload}>
        {dirty ? 'Загрузить сохранённую версию и отменить правки' : 'Загрузить сохранённую версию'}
      </Button>}
    </Alert>}
    <NativeSelect label="Лист" data={sheetOptions} value={sheet?.id ?? ''} disabled={!!busy}
      onChange={event => setSelected(event.currentTarget.value)} />
    {sheet && view && <SketchSheetEditor key={`${sheet.id}:${sheet.viewId}`} sheet={sheet} view={view} busy={!!busy}
      onMarks={marks => updateSheet({ marks })} />}
    <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
      <TextInput label="Название эскиза" value={draft.title} maxLength={160} disabled={!!busy}
        onChange={event => edit({ ...draft, title: event.currentTarget.value })} />
      <TextInput label="Номер заказа" value={draft.orderNumber} maxLength={80} disabled={!!busy}
        onChange={event => edit({ ...draft, orderNumber: event.currentTarget.value })} />
    </SimpleGrid>
    <Card withBorder className="approval-sketch-card">
      <Stack gap="sm">
        <MultiSelect label="Листы для PDF" data={sheetOptions} value={pdfSheets} onChange={setPdfSheets} clearable searchable
          nothingFoundMessage="Листы не найдены" disabled={!!busy} clearButtonProps={{ 'aria-label': 'Снять выбор листов для PDF' }} />
        <Group gap="xs" className="approval-sketch-tools" aria-label="Управление листами">
          <Button type="button" variant="default" leftSection={<FilePlus2 size={16} aria-hidden="true" />}
            disabled={!!busy || !view || draft.sheets.length >= maxSheets} onClick={addSheet}>Добавить лист</Button>
          <Button type="button" variant="default" aria-label="Переместить лист выше" leftSection={<ArrowUp size={16} aria-hidden="true" />}
            disabled={!!busy || position <= 0} onClick={() => moveSheet(-1)}>Выше</Button>
          <Button type="button" variant="default" aria-label="Переместить лист ниже" leftSection={<ArrowDown size={16} aria-hidden="true" />}
            disabled={!!busy || position < 0 || position >= draft.sheets.length - 1} onClick={() => moveSheet(1)}>Ниже</Button>
          <Button type="button" variant="subtle" color="red" leftSection={<Trash2 size={16} aria-hidden="true" />}
            disabled={!!busy || draft.sheets.length <= 1} onClick={removeSheet}>Удалить лист</Button>
        </Group>
        {sheet && view && <>
          <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
            <TextInput label="Название листа" maxLength={100} value={sheet.title} disabled={!!busy}
              onChange={event => updateSheet({ title: event.currentTarget.value })} />
            <NativeSelect label="Вид листа" data={views.map(item => ({ value: item.id, label: item.title }))} value={sheet.viewId}
              description={sheet.marks.length && views.length > 1 ? 'При смене вида отметки листа удаляются.' : undefined}
              disabled={!!busy || views.length <= 1} onChange={event => changeView(event.currentTarget.value)} />
          </SimpleGrid>
          {!!view.autoDimensions.length && <Checkbox label="Автоматические размеры" checked={sheet.showAuto} disabled={!!busy}
            onChange={event => updateSheet({ showAuto: event.currentTarget.checked })} />}
        </>}
      </Stack>
    </Card>
    <SketchMaterials rows={sketch.projection.materials} />
  </Stack>;
}
