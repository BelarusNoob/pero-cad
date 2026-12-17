import { ActionIcon, Alert, Button, Checkbox, Drawer, Fieldset, Loader, NativeSelect, Paper, Stack, Text, TextInput, Title } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { ArrowLeft, Box, BrickWall, DoorClosed, FolderOpen, History, Layers3, LoaderCircle, Save, Sparkles, SquareDashed, Trash2, Undo2, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { actionKey, ApiError, errorText } from './api';
import { dateLabel, millimetres, revisionNumber } from './format';
import { CadCollectionLayout, CadCollectionRows } from './CadCollection';
import { plannerApi } from './planner-api';
import { listPlannerTemplates, PlannerCatalog } from './PlannerCatalog';
import { PlannerBlockFields } from './PlannerBlockFields';
import { PlannerPlacementButton } from './PlannerPlacementButton';
import { PlannerDownload } from './PlannerDownload';
import { CadShare } from './CadShare';
import type { DecorChange } from './decor-assets';
import { useOwnerDecor } from './use-owner-decor';
import type { OwnerDecorActions } from './use-owner-decor';
import { Dialog } from './Dialog';
import { PlannerReviewAppearance } from './PlannerReviewAppearance';
import { PlannerAiPanel } from './PlannerAiPanel';
import { ProductStudio } from './ProductStudio';
import { readQuestionDraft, restoreSelection, saveQuestionDraft } from './question-draft';
import type { PlannerAiAttachmentState } from './PlannerAiAttachment';
import { PlannerAiSources } from './PlannerAiSources';
import { useCommentFocus } from './review-comments';
import { OwnerReviewComments } from './ReviewComments';
import { blockFitsRoom, blockTemplate, maxPlannerBlocks, newBlock, readBlockDraft, toBlockDraft } from './planner-blocks';
import type { BlockDraft } from './planner-blocks';
import type { PlannerBlockInstance } from '../../../packages/web-model/src/planner-layout-types';
import type { PlannerAiProposal } from '../../../packages/web-model/src/planner-ai-types';
import type { PlannerAiSourceKind } from '../../../packages/web-model/src/planner-ai-source-types';
import type { InteriorCatalogEntry, PlannerInteriorItem } from '../../../packages/web-model/src/interior-catalog-types';
import { plannerInteriorError } from '../../../packages/web-model/src/planner-interior';
import { plannerPlacementWalls } from '../../../packages/web-model/src/planner-spatial';
import { plannerWallGraphFromRectangle, plannerWallGraphMatchesRectangle } from '../../../packages/web-model/src/planner-wall-graph';
import type { PlannerWallSpan } from '../../../packages/web-model/src/planner-wall-graph';
import type { PlannerCatalogChoice } from './PlannerCatalog';
import type { PlannerDraft, PlannerProject, PlannerReviewSelection, PlannerRevisionInfo } from './planner-api';
import { defaultRoom, dimensionFields, newOpening, offsetOrigin, openingFields, openingLabels,
  readRoom, toOpeningDraft, toRoomDraft, wallOptions } from './planner-room-form';
import type { OpeningDraft, OpeningKind, RoomDraft, WallOption } from './planner-room-form';
import { attachedPlaceableWall, movePlannerObject, placeableKey, placementAt, placementHint, placementTarget, placementTargetKey,
  plannerObjects, plannerPartPlacementTargets, resolvePlannerPlacement } from './planner-placement';
import type { Placeable } from './planner-placement';
import type { PlacementEditor, PlacementHint, PlacementTarget } from './planner-placement-editor-types';
import type { WallEditor } from './planner-wall-editor-types';
import { Brand } from './ProjectList';
import type { Part } from './types';
import { useCadMutation } from './use-cad-mutation';
import { useCadRead } from './use-cad-read';
import type { SessionExpired } from './use-cad-read';
import { emptyWallGraph, usePlannerWalls } from './use-planner-walls';
import { loadModelView } from './Workspace';
import './planner-mantine.css';

type ContextPanel = 'room' | 'objects' | 'review';
const contextTitles: Record<ContextPanel, string> = {
  room: 'Параметры помещения',
  objects: 'Объекты',
  review: 'Согласование',
};
type PartSettings = { isEditable(part: Part): boolean; onEdit(part: Part): void };
type PlacementState = { editor: Omit<PlacementEditor, 'byPartId'>; objects: readonly Placeable[];
  spans: readonly PlannerWallSpan[]; onSelect(target: PlacementTarget): void;
  onPick(part: Part | undefined, target?: PlacementTarget): void };
const ModelView = lazy(loadModelView);
const noPoll = () => false;
const compactPlannerQuery = '(max-width: 47.99375em)';

function RoomDimensions({ draft, rectangular, onChange, disabled }: {
  draft: RoomDraft;
  rectangular: boolean;
  onChange: (draft: RoomDraft) => void;
  disabled: boolean;
}) {
  return <div className="planner-dimension-fields">
    {(rectangular ? dimensionFields : dimensionFields.slice(2)).map(({ id, label, min, max }) => <TextInput key={id} label={label}
      type="number" inputMode="decimal" step="any" min={min} max={max} value={draft[id]}
      disabled={disabled} required withAsterisk={false} onChange={event => onChange({ ...draft, [id]: event.target.value })} />)}
  </div>;
}

function fieldsError(parsed: ReturnType<typeof readRoom>) {
  if (parsed.success) return '';
  const issue = parsed.error.issues[0];
  return issue?.code === 'custom' ? issue.message : 'Проверьте размеры помещения и проёмов.';
}

function PlannerLoadError({ error, onRetry }: { error: string; onRetry: () => void }) {
  return <Alert color="red" role="alert"><Stack align="start" gap="xs">
    <Text size="sm">{error}</Text>
    <Button size="compact-sm" variant="subtle" type="button" onClick={onRetry}>Обновить</Button>
  </Stack></Alert>;
}

function PlannerLoading({ children }: { children: string }) {
  return <div className="empty-state" role="status">
    <Loader size="sm" aria-hidden="true" />
    <Text size="sm" c="dimmed">{children}</Text>
  </div>;
}

function PlannerLibrary({ onProject, onExpired, compact }: { onProject: (id: string) => void; onExpired: SessionExpired; compact: boolean }) {
  const projects = useCadRead(plannerApi.list, noPoll, onExpired);
  const [name, setName] = useState('');
  const [productName,setProductName]=useState('');
  const [onlyBuilt,setOnlyBuilt]=useState(false);
  const built=projects.data?.filter(p=>p.productInfo&&p.productInfo.status!=='empty')??[];
  const visible=onlyBuilt?built:projects.data??[];
  const [error, setError] = useState('');
  const mutation = useCadMutation(onExpired);

  async function create(event: FormEvent, product = false) {
    event.preventDefault();
    if (!product && !name.trim()) return;
    setError('');
    try {
      const payload = product ? {name:productName.trim() || 'Новое изделие',mode:'product' as const} :
        { name: name.trim(), room: { ...defaultRoom, wallGraph: emptyWallGraph } };
      const project = await mutation.save(payload, (key, signal) => plannerApi.create(payload, key, signal));
      if (project) onProject(project.id);
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  return <CadCollectionLayout
    creation={<Stack component="section" aria-labelledby="create-planner-title" gap="md">
      <Title order={1} size="h3" id="create-planner-title">Новое изделие</Title>
      <Text size="sm" c="dimmed">Начните с фото, чертежа или описания. Конструктор уточнит недостающие размеры.</Text>
      <TextInput label="Название изделия" value={productName} maxLength={120} disabled={mutation.busy}
        placeholder="Можно оставить пустым" onChange={event=>setProductName(event.currentTarget.value)} />
      <Button type="button" loading={mutation.busy} leftSection={<Sparkles size={16} />} onClick={event => void create(event, true)}>
        Открыть чат конструктора
      </Button>
      <Title order={2} size="h4">План помещения</Title>
      <Stack component="form" gap="sm" onSubmit={create}>
        <TextInput label="Название помещения" value={name} onChange={event => setName(event.target.value)}
          maxLength={120} required withAsterisk={false} disabled={mutation.busy} />
        {error && <Alert color="red" role="alert">{error}</Alert>}
        <Button type="submit" autoContrast loading={mutation.busy} disabled={!name.trim()}>Создать помещение</Button>
      </Stack>
    </Stack>}
    content={<Stack component="section" aria-labelledby="planner-library-title" gap="md">
      <Title order={2} size="h3" id="planner-library-title">Сохранённые проекты</Title>
      {!!projects.data?.length&&<Checkbox label={'Только изделия с 3D-моделью · '+built.length} checked={onlyBuilt}
        onChange={event=>setOnlyBuilt(event.currentTarget.checked)} />}
      {!projects.data && !projects.error && <Text role="status" c="dimmed" size="sm">Загружаем проекты…</Text>}
      {projects.error && <PlannerLoadError error={projects.error} onRetry={() => projects.refresh()} />}
      {projects.data&&visible.length===0&&<Text c="dimmed" size="sm">{onlyBuilt?'Изделий с сохранённой моделью пока нет.':'Здесь появятся сохранённые проекты.'}</Text>}
      {!!visible.length && <CadCollectionRows compact={compact} icon={<Box size={18} aria-hidden="true" />}
        rows={visible.map(({id,name,updatedAt,productInfo:info})=>({id,name,updated:dateLabel(updatedAt)??'',
          detail:!info?'Помещение':info.status==='empty'?'Пока без модели':
            ['3D',info.panels===undefined?undefined:'Панелей '+info.panels,
              info.status==='checked'?'Конструкция проверена':'Нужна проверка'].filter(Boolean).join(' · ')}))}
        onOpen={onProject} />}
    </Stack>} />;
}

function OpeningFields({ opening, name, walls, selected, disabled, onChange, onRemove }: {
  opening: OpeningDraft;
  name: string;
  walls: readonly WallOption[];
  selected: boolean;
  disabled: boolean;
  onChange: (opening: OpeningDraft) => void;
  onRemove: () => void;
}) {
  return <Fieldset legend={name} className="planner-opening-fields" data-selected={selected} id={`opening-${opening.id}`} disabled={disabled}>
    <NativeSelect label="Стена" data={walls.map(wall => ({ value: wall.id, label: wall.label }))}
      value={opening.wall} onChange={event => onChange({ ...opening, wall: event.target.value })} />
    <Text c="dimmed" size="sm">{offsetOrigin(opening.wall)}</Text>
    <div className="planner-dimension-fields">
      {openingFields.map(({ id, label, min }) => <TextInput key={id} label={label} type="number" inputMode="decimal" step="any"
        min={min} required withAsterisk={false} value={opening[id]} readOnly={opening.kind === 'door' && id === 'bottomMm'}
        onChange={event => onChange({ ...opening, [id]: event.target.value })} />)}
    </div>
    <Button variant="default" size="compact-sm" type="button" aria-label={`Удалить проём ${name}`} onClick={onRemove}
      leftSection={<Trash2 size={15} aria-hidden="true" />}>Удалить проём</Button>
  </Fieldset>;
}

function PlannerRevisionModel({ projectId, revision, preview, dark, showComments, appearance, wallEditor, partSettings, placement,
  onReady, onPreviewMissing, onExpired }: {
  projectId: string;
  revision: PlannerRevisionInfo;
  preview?: PlannerAiProposal;
  dark: boolean;
  showComments: boolean;
  appearance?: OwnerDecorActions;
  wallEditor?: WallEditor;
  partSettings?: PartSettings;
  placement?: PlacementState;
  onReady?: () => void;
  onPreviewMissing?: () => void;
  onExpired: SessionExpired;
}) {
  const missing = useRef(onPreviewMissing);
  missing.current = onPreviewMissing;
  const read = useCallback(async (signal: AbortSignal) => {
    if (!preview) return plannerApi.scene(projectId, revision.id, signal);
    try { return await plannerApi.proposalScene(projectId, preview.id, signal); }
    catch (failure) {
      if (!signal.aborted && failure instanceof ApiError && [404, 410].includes(failure.status)) missing.current?.();
      throw failure;
    }
  }, [projectId, revision.id, preview]);
  const model = useCadRead(read, noPoll, onExpired);
  const commentView = useCommentFocus();
  const editor = useOwnerDecor(appearance, onExpired);
  const placementEditor = useMemo(() => placement && model.data ? {
    ...placement.editor, byPartId: plannerPartPlacementTargets(model.data, placement.objects, placement.spans),
  } : undefined, [model.data, placement]);
  const settings = placementEditor && placement ? {
    isEditable: (part: Part) => placementEditor.byPartId.has(part.id) || !!partSettings?.isEditable(part),
    onEdit: (part: Part) => {
      const target = placementEditor.byPartId.get(part.id);
      if (target) placement.onSelect(target);
      else partSettings?.onEdit(part);
    },
  } : partSettings;
  const loading = <PlannerLoading>Открываем 3D…</PlannerLoading>;
  return <>
    {showComments && <OwnerReviewComments projectId={projectId} revisionId={revision.id}
      onFocus={commentView.focus} onExpired={onExpired} />}
    {model.error ? <PlannerLoadError error={model.error} onRetry={() => model.refresh()} /> :
      model.data ? <Suspense fallback={loading}>
        <ModelView revision={{ id: preview?.id ?? revision.id, number: revision.number, createdAt: revision.createdAt,
          scene: model.data, glb: { url: preview ? plannerApi.proposalGlb(projectId, preview.id) : plannerApi.glb(projectId, revision.id) } }}
          dark={dark} allowLegacyMaterials={false} allowEmptyScene={!!preview} roomVisibilityMode="walls"
          showOverallDimensions={false} reviewAppearance={editor.reviewAppearance} reviewComment={{ active: commentView.active }}
          wallEditor={wallEditor} placementEditor={placementEditor} plannerPartSettings={settings}
          onPartPick={placement && (part => placement.onPick(part, part && placementEditor?.byPartId.get(part.id)))} onReady={onReady} />
      </Suspense> : loading}
    {editor.panel}
  </>;
}

function PlannerReviewHistory({ projectId, revisions, error, dark, onRetry, onClose, onExpired }: {
  projectId: string;
  revisions?: PlannerRevisionInfo[];
  error: string;
  dark: boolean;
  onRetry: () => void;
  onClose: () => void;
  onExpired: SessionExpired;
}) {
  const [picked, setPicked] = useState<string>();
  const revision = revisions?.find(item => item.id === picked) ?? revisions?.[0];
  return <Dialog wide title="История обзоров" onClose={onClose}>
    <div className="planner-history">
      {error ? <PlannerLoadError error={error} onRetry={onRetry} /> :
        !revisions ? <PlannerLoading>Загружаем редакции…</PlannerLoading> :
        !revision ? <Text size="sm" c="dimmed" className="empty-state">У проекта пока нет опубликованных редакций.</Text> : <>
          <NativeSelect className="planner-history-picker" label="Редакция обзора" value={revision.id}
            data={revisions.map(item => ({ value: item.id, label: `Редакция ${revisionNumber(item.number)} · ${dateLabel(item.createdAt)}` }))}
            onChange={event => setPicked(event.target.value)} />
          <div className="workspace-panel cad-review-view planner-history-view">
            <PlannerRevisionModel key={revision.id} projectId={projectId} revision={revision} dark={dark} showComments onExpired={onExpired} />
          </div>
        </>}
    </div>
  </Dialog>;
}

function PlannerConflict({ projectId, furniture, onResolve, onExpired }: {
  projectId: string;
  furniture: boolean;
  onResolve: (project: PlannerProject, keepDraft: boolean) => void;
  onExpired: SessionExpired;
}) {
  const read = useCallback((signal: AbortSignal) => plannerApi.project(projectId, signal), [projectId]);
  const latest = useCadRead(read, noPoll, onExpired);
  const current = latest.data;
  return <div className="planner-conflict">
    <Text size="sm" role="status">Помещение обновили в другой вкладке. {furniture ?
      'Планировка и блоки сохранены в черновике.' : 'Стены и параметры сохранены в черновике.'}</Text>
    {latest.error && <PlannerLoadError error={latest.error} onRetry={() => latest.refresh()} />}
    {!current && !latest.error && <Text size="sm" c="dimmed">Загружаем последнюю редакцию…</Text>}
    {current && <div className="cad-actions">
      <Button variant="default" size="compact-sm" type="button" onClick={() => onResolve(current, false)}>Загрузить последнюю редакцию</Button>
      <Button variant="default" size="compact-sm" type="button" onClick={() => onResolve(current, true)}>
        Продолжить с моим черновиком
      </Button>
    </div>}
  </div>;
}

function PlannerSettings({ context, historyOpen, onClose, children }: {
  context?: ContextPanel;
  historyOpen: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const compact = useMediaQuery(compactPlannerQuery, undefined, { getInitialValueInEffect: false });
  const title = context && contextTitles[context];
  if (!compact) return title && <Dialog title={title} onClose={onClose} wide={context !== 'room'}>{children}</Dialog>;

  return <Drawer opened={!!title && !historyOpen} title={title} position="bottom" radius="lg" onClose={onClose}
    keepMounted={historyOpen} overlayProps={{ backgroundOpacity: .48 }} transitionProps={{ duration: 0 }}
    closeButtonProps={{ 'aria-label': 'Закрыть' }} classNames={{
      content: 'planner-context-drawer', header: 'planner-context-header', title: 'planner-context-title', body: 'planner-context-body',
    }}>
    {children}
  </Drawer>;
}

type ReviewRequestTracker = (signal: AbortSignal) => () => boolean;

function PlannerEditor({ initial, dark, navigation, onExpired, trackReviewRequest }: {
  initial: PlannerProject;
  dark: boolean;
  navigation?: ReactNode;
  onExpired: SessionExpired;
  trackReviewRequest: ReviewRequestTracker;
}) {
  const [project, setProject] = useState(initial);
  const [draft, setDraft] = useState(() => toRoomDraft(initial.revision.snapshot.room));
  const [blockDrafts, setBlockDrafts] = useState(() => (initial.revision.snapshot.blocks ?? []).map(toBlockDraft));
  const [interiors, setInteriors] = useState(() => initial.revision.snapshot.catalogItems ?? []);
  const [selectedInterior, setSelectedInterior] = useState<string>();
  const [savedTarget] = useState(() => {
    const snapshot = initial.revision.snapshot;
    return restoreSelection(readQuestionDraft<{ selection?: Parameters<typeof restoreSelection>[0] }>(
      'planner:' + initial.revision.id)?.selection, (snapshot.blocks ?? []).map(b => b.id), snapshot.room.openings.map(o => o.id));
  });
  const [selectedBlock, setSelectedBlock] = useState(savedTarget.blockId);
  const [selectedPart, setSelectedPart] = useState(savedTarget.partId);
  const [assistantOpen, setAssistantOpen] = useState(false);
  type AttachmentDraft = Partial<Record<PlannerAiSourceKind, PlannerAiAttachmentState>>;
  const [attachments, setAttachments] = useState<AttachmentDraft>(() =>
    readQuestionDraft<AttachmentDraft>('attachments:' + initial.revision.id) ?? {});
  useEffect(() => {
    const ready = Object.entries(attachments).filter(([, entry]) => entry.stage === 'ready');
    saveQuestionDraft('attachments:' + project.revision.id, ready.length ? Object.fromEntries(ready) : undefined);
  }, [attachments, project.revision.id]);
  const [aiPreview, setAiPreview] = useState<PlannerAiProposal>();
  const [readyPreviewId, setReadyPreviewId] = useState<string>();
  const previewRef = useRef<PlannerAiProposal | undefined>(undefined);
  useEffect(() => () => {
    const pending = previewRef.current;
    if (pending) void plannerApi.discardProposal(initial.id, pending.id).catch(() => undefined);
  }, [initial.id]);
  const [context, setContext] = useState<ContextPanel>();
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [openingsOpen, setOpeningsOpen] = useState(false);
  const [armedObject, setArmedObject] = useState<Placeable>();
  const [history, setHistory] = useState<'closed' | 'open' | 'restoreFocus'>('closed');
  const historyOpen = history === 'open';
  const [catalogChoice, setCatalogChoice] = useState<PlannerCatalogChoice>();
  const [selected, setSelected] = useState(savedTarget.openingId);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [appearanceRevision, setAppearanceRevision] = useState<number>();
  const [conflict, setConflict] = useState(false);
  const mutation = useCadMutation(onExpired);
  const readReviewed = useCallback((signal: AbortSignal) => plannerApi.reviewedRevisions(project.id, signal),
    [project.id, project.revision.id]);
  const reviewed = useCadRead(readReviewed, noPoll, onExpired);
  const catalogue = useCadRead(listPlannerTemplates, noPoll, onExpired, catalogOpen || assistantOpen || blockDrafts.length > 0);
  const readSources = useCallback((signal: AbortSignal) => plannerApi.listSources(project.id, signal), [project.id]);
  const sourceList = useCadRead(readSources, noPoll, onExpired, assistantOpen);
  const parsed = useMemo(() => readRoom(draft), [draft]);
  const blocks = useMemo(() => blockDrafts.map(readBlockDraft), [blockDrafts]);
  const validBlocks = useMemo(() => blocks.filter((block): block is PlannerBlockInstance => !!block), [blocks]);
  const originalBlocks = useMemo(() => (project.revision.snapshot.blocks ?? []).map(block => readBlockDraft(toBlockDraft(block)))
    .filter((block): block is PlannerBlockInstance => !!block), [project.revision]);
  const originalInteriors = useMemo(() => project.revision.snapshot.catalogItems ?? [], [project.revision]);
  const blockErrors = useMemo(() => blocks.map(block => blockFitsRoom(parsed.success ? parsed.data : undefined,
    block, catalogue.data, validBlocks)), [parsed, blocks, catalogue.data, validBlocks]);
  const blocksValid = !blockErrors.some(Boolean);
  const parsedCurrent = useMemo(() => readRoom(toRoomDraft(project.revision.snapshot.room)), [project.revision]);
  const changed = !parsed.success || !parsedCurrent.success || JSON.stringify(parsed.data) !== JSON.stringify(parsedCurrent.data) ||
    JSON.stringify(blocks) !== JSON.stringify(originalBlocks) || JSON.stringify(interiors) !== JSON.stringify(originalInteriors);
  const room = parsed.success ? parsed.data : project.revision.snapshot.room;
  const aiContext = useRef('');
  const selectedSources = [attachments['room-plan'], attachments['furniture-diagram'], attachments.reference];
  const selectedRenditions = selectedSources.flatMap(item => item?.rendition ? [item.rendition.id] : []);
  aiContext.current = JSON.stringify([project.revision.id, parsed.success ? parsed.data : draft, blocks, interiors,
    selectedBlock, selected, selectedPart, selectedRenditions]);
  const interiorError = useMemo(() => parsed.success ? interiors.map(item => plannerInteriorError(room, validBlocks, item, interiors)).find(Boolean) :
    undefined, [parsed, room, validBlocks, interiors]);
  const spans = useMemo(() => plannerPlacementWalls(room), [room]);
  const wallChoices = useMemo(() => wallOptions(spans), [spans]);
  const savedRoom = parsedCurrent.success ? parsedCurrent.data : project.revision.snapshot.room;
  const savedObjects = useMemo(() => plannerObjects(savedRoom, originalBlocks, originalInteriors), [savedRoom, originalBlocks, originalInteriors]);
  const savedSpans = useMemo(() => plannerPlacementWalls(savedRoom), [savedRoom]);
  const objects = useMemo(() => plannerObjects(room, validBlocks, interiors), [room, validBlocks, interiors]);
  const rectangular = useMemo(() => parsed.success && plannerWallGraphMatchesRectangle(parsed.data), [parsed]);
  const canEditRectangle = useMemo(() => {
    const graph = draft.wallGraph;
    return !graph || plannerWallGraphMatchesRectangle({ wallGraph: graph,
      widthMm: Math.max(0, ...graph.vertices.map(vertex => vertex.xMm)),
      depthMm: Math.max(0, ...graph.vertices.map(vertex => vertex.zMm)) });
  }, [draft.wallGraph]);
  const attachedWallIds = new Set([...draft.openings, ...blockDrafts].map(item => item.wall));
  for (const item of interiors) if (item.anchor.kind === 'wall') attachedWallIds.add(item.anchor.wallId);
  const walls = usePlannerWalls({ value: draft.wallGraph, saved: project.revision.snapshot.room.wallGraph, room,
    blocked: mutation.busy || conflict || !!aiPreview, attachedWallIds, onChange: wallGraph => change({ ...draft, wallGraph }) });
  const selectedCabinet = validBlocks.find(block => block.id === selectedBlock);
  const canAsk = parsed.success && blocksValid && !interiorError && !mutation.busy && !conflict;
  const needsPage = selectedSources.some(item => item && item.stage !== 'ready');

  function openAssistant() {
    if (walls.active && !aiPreview) walls.toggle();
    setArmedObject(undefined);
    setContext(undefined);
    setCatalogOpen(false);
    setOpeningsOpen(false);
    setAssistantOpen(true);
  }

  function showAiPreview(next: PlannerAiProposal | undefined) {
    const previous = previewRef.current;
    previewRef.current = next;
    setAiPreview(next);
    if (previous?.id !== next?.id) setReadyPreviewId(undefined);
    if (previous && previous.id !== next?.id) void plannerApi.discardProposal(project.id, previous.id).catch(() => undefined);
    if (!next) return;
    if (walls.active) walls.toggle();
    setArmedObject(undefined);
    setContext(undefined);
    setCatalogOpen(false);
    setOpeningsOpen(false);
  }

  function changeAttachment(kind: PlannerAiSourceKind, value: PlannerAiAttachmentState | undefined) {
    setAttachments(previous => ({ ...previous, [kind]: value }));
    if (previewRef.current) showAiPreview(undefined);
  }

  async function requestAi(instruction: string, signal: AbortSignal, profile: import('../../../packages/web-model/src/cad-profile').CadProfile) {
    if (!canAsk || !parsed.success || needsPage) throw new ApiError(422, 'Исправьте черновик или подготовьте вложения.');
    const identity = aiContext.current;
    const content: PlannerDraft | undefined = changed ? { room: parsed.data, blocks: validBlocks,
      catalogItems: interiors.length || project.revision.snapshot.catalogItems !== undefined ? interiors : undefined } : undefined;
    const result = await plannerApi.commandProposal(project.id, { baseRevisionId: project.revision.id, instruction, profile, draft: content,
      selection: { blockId: selectedBlock, openingId: selected, partId: selectedPart },
      renditions: selectedRenditions.length ? selectedRenditions : undefined }, signal);
    if (identity !== aiContext.current || signal.aborted) {
      if (result.kind === 'proposal') void plannerApi.discardProposal(project.id, result.id).catch(() => undefined);
      throw new ApiError(422, 'Черновик изменился во время запроса. Получите предложение снова.');
    }
    return result;
  }

  async function applyAi(proposal: PlannerAiProposal) {
    if (previewRef.current?.id !== proposal.id || readyPreviewId !== proposal.id ||
        proposal.baseRevisionId !== project.revision.id || mutation.busy || conflict) return false;
    const result = await mutation.save({ proposal: proposal.id }, (key, signal) => plannerApi.applyProposal(project.id, proposal.id, key, signal));
    if (!result) return false;
    acceptPlan(result);
    setAttachments({});
    showAiPreview(undefined);
    return true;
  }

  function change(next: RoomDraft) {
    setDraft(next);
    setSaved(false);
    setError('');
  }

  function changeDimensions(next: RoomDraft) {
    const widthMm = Number(next.widthMm), depthMm = Number(next.depthMm);
    if (next.wallGraph && canEditRectangle && (next.widthMm !== draft.widthMm || next.depthMm !== draft.depthMm) &&
        [widthMm, depthMm].every(value => value >= 100 && value <= 100_000)) {
      change({ ...next, wallGraph: plannerWallGraphFromRectangle({ widthMm, depthMm }) });
    } else change(next);
  }

  function addOpening(kind: OpeningKind) {
    if (mutation.busy || !parsed.success || draft.openings.length >= 64) return;
    const span = spans.find(item => item.id === (kind === 'window' ? 'back' : 'front')) ?? spans[0];
    if (!span) return;
    const opening = newOpening(kind, draft, span);
    change({ ...draft, openings: [...draft.openings, opening] });
    chooseOpening(opening.id);
  }

  function changeOpening(id: string, next?: OpeningDraft) {
    change({ ...draft, openings: draft.openings.flatMap(opening => opening.id === id ? next ? [next] : [] : [opening]) });
    if (!next && selected === id) setSelected(undefined);
    if (!next) setInteriors(previous => previous.filter(item => item.anchor.kind !== 'opening' || item.anchor.openingId !== id));
  }

  function chooseOpening(id: string) {
    setSelectedBlock(undefined);
    setSelectedInterior(undefined);
    setSelectedPart(undefined);
    setSelected(id);
    setContext('objects');
  }

  function markBlock(id: string) {
    setSelected(undefined);
    setSelectedInterior(undefined);
    setSelectedPart(undefined);
    setSelectedBlock(id);
  }

  function chooseBlock(id: string) {
    markBlock(id);
    setContext('objects');
  }

  function chooseInterior(id: string, showFields = true) {
    setSelected(undefined);
    setSelectedBlock(undefined);
    setSelectedPart(undefined);
    setSelectedInterior(id);
    if (showFields) setContext('objects');
  }

  function appendBlock(choice: PlannerCatalogChoice) {
    if (mutation.busy || !parsed.success || blockDrafts.length >= maxPlannerBlocks || !catalogue.data) return;
    if (!rectangular) { placeBlock(choice, false); return; }
    const block = newBlock(choice, catalogue.data, blocks, parsed.success ? parsed.data : undefined);
    setBlockDrafts(previous => [...previous, block]);
    chooseBlock(block.id);
    setSaved(false);
    setError('');
    setCatalogOpen(false);
  }

  function armPlacement(item: Placeable, dragging: boolean) {
    if (!parsed.success || !spans.length || mutation.busy || conflict) return;
    if (walls.active) walls.toggle();
    setArmedObject(item);
    setContext(undefined);
    if (!dragging) { setCatalogOpen(false); setOpeningsOpen(false); }
    return item.value.id;
  }

  function placeBlock(choice: PlannerCatalogChoice, dragging: boolean) {
    if (!catalogue.data || blockDrafts.length >= maxPlannerBlocks) return;
    const block = readBlockDraft(newBlock(choice, catalogue.data, blocks, room));
    return block && armPlacement({ kind: 'block', value: block }, dragging);
  }

  function placeOpening(kind: OpeningKind, dragging: boolean) {
    if (draft.openings.length >= 64 || !spans.length) return;
    const opening = newOpening(kind, draft, spans.reduce((longest, span) => span.lengthMm > longest.lengthMm ? span : longest));
    const value = { id: opening.id, kind, wall: opening.wall, offsetMm: Number(opening.offsetMm),
      bottomMm: Number(opening.bottomMm), widthMm: Number(opening.widthMm), heightMm: Number(opening.heightMm) };
    return armPlacement({ kind: 'opening', value }, dragging);
  }

  function placeInterior(asset: InteriorCatalogEntry, dragging: boolean) {
    if (interiors.length >= 24) return;
    const id = 'i-' + actionKey().slice(0, 20);
    if (asset.kind === 'object') return armPlacement({ kind: 'interior', value: { id, asset,
      anchor: { kind: 'floor', xMm: 0, zMm: 0, yawDegrees: 0, elevationMm: asset.defaultElevationMm ?? 0 } } }, dragging);
    if (draft.openings.length >= 64) return;
    const openingId = 'opening-' + id;
    const value = { id: openingId, kind: asset.kind, wall: spans[0]?.id ?? '', offsetMm: 0,
      widthMm: asset.dimensions.widthMm, heightMm: asset.dimensions.heightMm,
      bottomMm: asset.kind === 'door' ? 0 : Math.max(1, asset.defaultElevationMm ?? 900) };
    return armPlacement({ kind: 'opening', value, interior: { id, asset, anchor: { kind: 'opening', openingId } } }, dragging);
  }

  function cancelSourcePlacement(id: string) {
    setArmedObject(previous => previous?.value.id === id ? undefined : previous);
  }

  function changeBlock(id: string, next?: BlockDraft) {
    setBlockDrafts(previous => previous.flatMap(block => block.id === id ? next ? [next] : [] : [block]));
    if (!next && selectedBlock === id) setSelectedBlock(undefined);
    setSaved(false);
    setError('');
  }

  function acceptPlan(result: PlannerProject) {
    setProject(result);
    setAppearanceRevision(undefined);
    setDraft(toRoomDraft(result.revision.snapshot.room));
    setBlockDrafts((result.revision.snapshot.blocks ?? []).map(toBlockDraft));
    setInteriors(result.revision.snapshot.catalogItems ?? []);
    setSelectedPart(undefined);
    walls.reset();
    setArmedObject(undefined);
    setSaved(true);
  }

  async function save() {
    if (mutation.busy || conflict || !!aiPreview || !changed || !parsed.success || !blocksValid || interiorError) return;
    setError('');
    setSaved(false);
    try {
      const payload = { baseRevisionId: project.revision.id, room: parsed.data, blocks: validBlocks,
        catalogItems: interiors.length || project.revision.snapshot.catalogItems !== undefined ? interiors : undefined };
      const result = await mutation.save(payload, (key, signal) => plannerApi.save(project.id, payload, key, signal));
      if (!result) return;
      acceptPlan(result);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) setConflict(true);
      else setError(errorText(failure));
    }
  }

  async function saveOwnerDecor(changes: DecorChange[]) {
    if (changed || mutation.busy || conflict) return false;
    const payload = { baseRevisionId: project.revision.id, changes };
    const result = await mutation.save(payload, (key, signal) => plannerApi.applyOwnerAppearance(project.id, payload, key, signal));
    if (!result) return false;
    setProject(result);
    setSaved(false);
    setError('');
    setAppearanceRevision(result.revision.number);
    return true;
  }

  async function applyAppearance(selection: PlannerReviewSelection) {
    if (mutation.busy || conflict || selection.revisionId !== project.revision.id) return;
    const payload = {
      baseRevisionId: project.revision.id, reviewId: selection.reviewId, appearanceVersion: selection.appearanceVersion,
    };
    const result = await mutation.save(payload, (key, signal) => plannerApi.applyReviewAppearance(project.id, payload, key, signal));
    if (!result) return;
    setProject(result);
    setSaved(false);
    setError('');
    setAppearanceRevision(result.revision.number);
  }

  function resolveConflict(latest: PlannerProject, keepDraft: boolean) {
    setProject(latest);
    setAppearanceRevision(undefined);
    showAiPreview(undefined);
    if (!keepDraft) {
      setDraft(toRoomDraft(latest.revision.snapshot.room));
      setBlockDrafts((latest.revision.snapshot.blocks ?? []).map(toBlockDraft));
      setInteriors(latest.revision.snapshot.catalogItems ?? []);
      setSelected(undefined);
      setSelectedBlock(undefined);
      setSelectedInterior(undefined);
      setArmedObject(undefined);
      walls.reset();
    }
    setConflict(false);
    setError('');
  }

  const names = openingLabels(draft.openings);
  const opening = draft.openings.find(item => item.id === selected);
  const furnitureInteriors = interiors.filter(item => item.anchor.kind !== 'opening');
  const interior = furnitureInteriors.find(item => item.id === selectedInterior);
  const blockIndex = blockDrafts.findIndex(item => item.id === selectedBlock);
  const selectedDraft = blockDrafts[blockIndex];
  const invalid = !parsed.success ? fieldsError(parsed) : blockErrors.find(Boolean) ?? interiorError;
  const canPlace = parsed.success && spans.length > 0 && !mutation.busy && !conflict && !aiPreview;
  const canPublish = originalBlocks.length > 0 || originalInteriors.length > 0;
  const objectsById = new Map(objects.map(item => [placeableKey(item), item]));
  const savedById = new Map(savedObjects.map(item => [placeableKey(item), item]));
  const previousWalls = new Map(savedSpans.map(span => [span.id, span]));
  const changedWalls = new Set(spans.filter(span => {
    const old = previousWalls.get(span.id);
    return !old || span.start.xMm !== old.start.xMm || span.start.zMm !== old.start.zMm ||
      span.tangent[0] !== old.tangent[0] || span.tangent[1] !== old.tangent[1];
  }).map(span => span.id));
  const pending: PlacementHint[] = parsed.success ? [
    ...savedObjects.filter(item => !objectsById.has(placeableKey(item)))
      .map(item => ({ target: placementTarget(item, savedSpans), valid: true })),
    ...objects.filter(item => changedWalls.has(attachedPlaceableWall(item) ?? '') ||
      item.kind === 'opening' && room.wallThicknessMm !== savedRoom.wallThicknessMm ||
      JSON.stringify(savedById.get(placeableKey(item))) !== JSON.stringify(item))
      .map(item => placementHint(room, spans, item, placementTarget(item, spans))),
  ] : [];
  const savedBlockHints = objects.filter(item => item.kind === 'block' && savedById.has(placeableKey(item)))
    .map(item => placementHint(room, spans, item, placementTarget(item, spans)));

  function findTarget(target: PlacementTarget) {
    if (target.kind === 'catalog') return armedObject?.value.id === target.id ? armedObject : undefined;
    return objectsById.get(placementTargetKey(target));
  }

  function commitPlacement(hint: PlacementHint) {
    const item = findTarget(hint.target);
    if (!canPlace || !item || !hint.valid) return;
    const newItem = hint.target.kind === 'catalog';
    if (item.kind === 'interior') {
      if (!hint.interiorAnchor) return;
      const next = { ...item.value, anchor: hint.interiorAnchor };
      setInteriors(previous => newItem ? [...previous, next] : previous.map(other => other.id === next.id ? next : other));
      chooseInterior(next.id, false);
    } else {
      if (!hint.wallId || hint.offsetMm === undefined) return;
      const next = movePlannerObject(item, hint.wallId, hint.offsetMm);
      if (next.kind === 'block') {
        const block = toBlockDraft(next.value);
        if (newItem) setBlockDrafts(previous => [...previous, block]);
        else changeBlock(block.id, block);
        markBlock(block.id);
      } else {
        const openingDraft = toOpeningDraft(next.value);
        if (newItem) {
          change({ ...draft, openings: [...draft.openings, openingDraft] });
          const asset = next.interior;
          if (asset) setInteriors(previous => [...previous, asset]);
        } else changeOpening(openingDraft.id, openingDraft);
        setSelectedBlock(undefined);
        setSelectedInterior(undefined);
        setSelected(openingDraft.id);
      }
    }
    setArmedObject(undefined);
    setCatalogOpen(false);
    setOpeningsOpen(false);
    setSaved(false);
    setError('');
  }

  const placement: PlacementState = {
    objects: savedObjects, spans: savedSpans,
    editor: {
      catalog: armedObject && canPlace ? placementTarget(armedObject, spans, true) : undefined,
      pending,
      draftAt: (point, tolerance) => canPlace ? placementAt(pending, point, tolerance) ??
        placementAt(savedBlockHints, point, tolerance) : undefined,
      resolve: (target, point, tolerance) => {
        const item = findTarget(target);
        return canPlace && item ? resolvePlannerPlacement(room, spans, validBlocks, item, target, point, tolerance, interiors) :
          { target, valid: false, reason: 'Объект недоступен для перемещения.' };
      },
      commit: commitPlacement,
      cancel: () => setArmedObject(undefined),
    },
    onSelect: target => {
      if (target.kind === 'block') chooseBlock(target.id);
      else if (target.kind === 'interior') chooseInterior(target.id);
      else chooseOpening(target.id);
    },
    onPick: (part, target) => {
      setSelected(target?.kind === 'door' || target?.kind === 'window' ? target.id : undefined);
      setSelectedBlock(target?.kind === 'block' ? target.id : undefined);
      setSelectedInterior(target?.kind === 'interior' ? target.id : undefined);
      setSelectedPart(part?.id);
    },
  };
  const closeContext = () => {
    setHistory('closed');
    setContext(undefined);
  };
  return <main className="cad-workspace workspace planner-workspace">
    <div className="planner-project-strip">
      <div className="planner-project-heading">
        <div>
          <Title order={1} size="h3">{project.name}</Title>
          <Text c="dimmed" size="sm">Редакция {revisionNumber(project.revision.number)}{changed && ' · Есть несохранённые изменения'}</Text>
        </div>
        {navigation}
      </div>
      <div className="cad-actions planner-context-actions">
        {(Object.keys(contextTitles) as ContextPanel[]).map(panel => <Button key={panel} type="button" variant="default" size="compact-sm"
          aria-haspopup="dialog" disabled={!!aiPreview} onClick={() => setContext(panel)}>{contextTitles[panel]}</Button>)}
        {!aiPreview && <PlannerDownload project={project} dirty={changed} onExpired={onExpired} />}
      </div>
    </div>
    <div className="planner-toolbar" role="toolbar" aria-label="Инструменты конструктора">
      <Button variant="default" type="button" leftSection={<BrickWall size={16} aria-hidden="true" />}
        aria-pressed={walls.active} disabled={mutation.busy || conflict || !!aiPreview}
        onClick={() => { setOpeningsOpen(false); setCatalogOpen(false); setArmedObject(undefined); walls.toggle(); }}>
        Стены
      </Button>
      <Button variant="default" type="button" leftSection={<DoorClosed size={16} aria-hidden="true" />}
        aria-pressed={openingsOpen} disabled={!canPlace}
        onClick={() => { setCatalogOpen(false); setOpeningsOpen(!openingsOpen); }}>Проёмы</Button>
      <Button variant="default" type="button" leftSection={<Layers3 size={16} aria-hidden="true" />}
        aria-pressed={catalogOpen} disabled={!!aiPreview}
        onClick={() => { setOpeningsOpen(false); setCatalogOpen(!catalogOpen); }}>Каталог</Button>
      <Button variant="default" type="button" leftSection={<Sparkles size={16} aria-hidden="true" />}
        aria-pressed={assistantOpen} disabled={mutation.busy && !!aiPreview} onClick={() => {
          if (assistantOpen) { setAssistantOpen(false); showAiPreview(undefined); }
          else openAssistant();
        }}>ИИ</Button>
      <Button className="planner-save" type="button" autoContrast
        leftSection={mutation.busy ? <LoaderCircle size={16} className="spin" aria-hidden="true" /> : <Save size={16} aria-hidden="true" />}
        disabled={!changed || !parsed.success || !blocksValid || !!interiorError || mutation.busy || conflict || !!aiPreview}
        onClick={() => void save()}>Сохранить</Button>
    </div>
    {(saved || appearanceRevision !== undefined || invalid || error || conflict) && <div className="planner-messages">
      {saved && <Text size="sm" c="dimmed" role="status">Помещение сохранено.</Text>}
      {appearanceRevision !== undefined && <Text size="sm" c="dimmed" role="status">Декоры применены к редакции {revisionNumber(appearanceRevision)}.</Text>}
      {(invalid || error) && <Alert color="red" role="alert">{error || invalid}</Alert>}
      {conflict && <PlannerConflict projectId={project.id} furniture={blockDrafts.length > 0 || originalBlocks.length > 0}
        onResolve={resolveConflict} onExpired={onExpired} />}
    </div>}
    <section className="workspace-panel planner-stage cad-review-view" aria-label="3D-конструктор"
      data-wall-count={walls.graph.walls.length} data-wall-vertex-count={walls.graph.vertices.length}
      data-wall-closed={walls.closed} data-wall-drafting={!!walls.start} data-ai-preview={aiPreview?.id}>
      {walls.active && <div className="planner-wall-actions">
        <Text size="sm" role="status">{walls.guide}</Text>
        <Button variant="default" size="compact-sm" type="button" aria-label="Отменить последнее изменение стен"
          leftSection={<Undo2 size={15} aria-hidden="true" />} disabled={!walls.canUndo || mutation.busy || conflict} onClick={walls.undo}>
          Отменить
        </Button>
      </div>}
      {walls.error && <p className="planner-wall-error form-error" role="alert">{walls.error}</p>}
      <PlannerRevisionModel key={aiPreview?.id ?? project.revision.id} projectId={project.id} revision={project.revision} preview={aiPreview}
        onReady={aiPreview && (() => setReadyPreviewId(aiPreview.id))} onPreviewMissing={() => {
          showAiPreview(undefined);
          setError('Срок предпросмотра истёк. Получите предложение снова.');
        }}
        dark={dark} showComments={canPublish && !aiPreview} onExpired={onExpired}
        wallEditor={aiPreview ? undefined : walls.editor}
        placement={aiPreview ? undefined : placement}
        partSettings={aiPreview ? undefined : { isEditable: part => blockDrafts.some(block => block.id === part.moduleId),
          onEdit: part => chooseBlock(part.moduleId) }}
        appearance={aiPreview ? undefined : { editable: !changed && !conflict && !walls.active, busy: mutation.busy, mode: 'planner',
          saved: project.revision.snapshot.appearance ?? [], onSave: saveOwnerDecor, onStale: () => setConflict(true) }} />
      {walls.selected && <Paper component="aside" className="planner-wall-selection" radius="md" withBorder
        aria-label="Параметры стены" data-wall-id={walls.selected.id}>
        <Text size="sm">Длина стены {millimetres(walls.selected.lengthMm / 10)} см</Text>
        <Button variant="default" size="compact-sm" type="button" leftSection={<Trash2 size={15} aria-hidden="true" />}
          disabled={mutation.busy || conflict} onClick={walls.remove}>Удалить стену</Button>
      </Paper>}
      {openingsOpen && <aside className="planner-floating planner-opening-palette" role="dialog" aria-label="Разместить проём"
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setOpeningsOpen(false); } }}>
        <PlannerPlacementButton disabled={!canPlace || draft.openings.length >= 64} onArm={dragging => placeOpening('door', dragging)} onCancel={cancelSourcePlacement}>
          <DoorClosed size={16} />Дверь
        </PlannerPlacementButton>
        <PlannerPlacementButton disabled={!canPlace || draft.openings.length >= 64} onArm={dragging => placeOpening('window', dragging)} onCancel={cancelSourcePlacement}>
          <SquareDashed size={16} />Окно
        </PlannerPlacementButton>
        <ActionIcon variant="subtle" type="button" aria-label="Закрыть" onClick={() => setOpeningsOpen(false)}><X size={18} aria-hidden="true" /></ActionIcon>
      </aside>}
      {catalogOpen && <PlannerCatalog templates={catalogue.data} error={catalogue.error} initial={catalogChoice} dark={dark}
        canAdd={canPlace && blockDrafts.length < maxPlannerBlocks} onChoice={setCatalogChoice} onAdd={appendBlock} onPlace={placeBlock}
        canAddInterior={canPlace && interiors.length < 24} onPlaceInterior={placeInterior}
        onCancelPlacement={cancelSourcePlacement}
        onClose={() => setCatalogOpen(false)} onRetry={() => catalogue.refresh()} onExpired={onExpired} />}
      {assistantOpen && <PlannerAiPanel proposal={aiPreview} baseRevisionId={project.revision.id} contextKey={aiContext.current}
        selection={{ blockId: selectedBlock, partId: selectedPart, openingId: selected }}
        previewReady={aiPreview?.id === readyPreviewId}
        selectedLabel={selectedCabinet ? blockTemplate(selectedCabinet, catalogue.data)?.name ?? 'Шкаф' : selected ? names.get(selected) : undefined}
        blockedReason={!canAsk && !mutation.busy ? invalid || 'Откройте актуальную редакцию проекта.' :
          needsPage ? 'Выберите страницы или уберите неподготовленные файлы.' : undefined}
        attachmentSlot={<>
          <PlannerAiSources values={attachments} onChange={changeAttachment} disabled={mutation.busy}
            upload={async (kind, file, signal) => {
              const added = await plannerApi.uploadSource(project.id, kind, file, signal);
              sourceList.refresh();
              return added;
            }} renderPage={(source, page, signal) => plannerApi.renderSource(project.id, source, page, signal)} onExpired={onExpired} />
          {!!sourceList.data?.length && <details className="planner-source-history">
            <summary>Исходники проекта</summary>
            <ul>{sourceList.data.map(source => <li key={source.id}><a href={source.originalUrl} download>{source.name}</a></li>)}</ul>
          </details>}
        </>}
        applying={mutation.busy} request={requestAi} onPreview={showAiPreview} onApply={applyAi}
        onClose={() => { setAssistantOpen(false); showAiPreview(undefined); }}
        onStale={() => { showAiPreview(undefined); setConflict(true); }} onExpired={onExpired} />}
    </section>
    {context !== 'review' && <PlannerSettings context={context} historyOpen={historyOpen} onClose={closeContext}>
      {context === 'room' && <div className="planner-context-panel">
        <Text size="sm" c="dimmed" className="planner-units">Размеры в миллиметрах</Text>
        <RoomDimensions draft={draft} rectangular={canEditRectangle} onChange={changeDimensions} disabled={mutation.busy} />
        {rectangular && <p className="planner-interior" aria-label="Внутренние размеры помещения"
          data-room-width={room.widthMm} data-room-depth={room.depthMm} data-room-height={room.heightMm}>
          Внутренние размеры {millimetres(room.widthMm)} × {millimetres(room.depthMm)} × {millimetres(room.heightMm)} мм
        </p>}
        {draft.wallGraph && !draft.wallGraph.walls.length && <Button variant="default" type="button" disabled={mutation.busy}
          onClick={() => {
            if (walls.active) walls.toggle();
            walls.reset();
            change({ ...draft, wallGraph: plannerWallGraphFromRectangle(room) });
          }}>Задать прямоугольник размерами</Button>}
        {!parsed.success && <Alert color="red" role="alert">{fieldsError(parsed)}</Alert>}
      </div>}
      {context === 'objects' && <div className="planner-context-panel">
        <div className="cad-actions">
          <Button variant="default" size="compact-sm" type="button" leftSection={<DoorClosed size={15} aria-hidden="true" />}
            disabled={!canPlace || draft.openings.length >= 64} onClick={() => addOpening('door')}>Добавить дверь</Button>
          <Button variant="default" size="compact-sm" type="button" leftSection={<SquareDashed size={15} aria-hidden="true" />}
            disabled={!canPlace || draft.openings.length >= 64} onClick={() => addOpening('window')}>Добавить окно</Button>
        </div>
        {!!(draft.openings.length + blockDrafts.length + furnitureInteriors.length) && <div className="planner-object-list scrollable" aria-label="Выбрать объект">
          {draft.openings.map(item => <Button variant="default" size="compact-sm" type="button" key={item.id}
            aria-pressed={selected === item.id} onClick={() => chooseOpening(item.id)}>{names.get(item.id)}</Button>)}
          {blockDrafts.map((block, index) => <Button variant="default" size="compact-sm" type="button" key={block.id}
            aria-pressed={selectedBlock === block.id} onClick={() => chooseBlock(block.id)}>Блок {index + 1}</Button>)}
          {furnitureInteriors.map(item => <Button variant="default" size="compact-sm" type="button" key={item.id}
            aria-pressed={selectedInterior === item.id} onClick={() => chooseInterior(item.id)}>{item.asset.name}</Button>)}
        </div>}
        {opening && <OpeningFields opening={opening} name={names.get(opening.id) ?? ''} walls={wallChoices} selected disabled={mutation.busy}
          onChange={next => changeOpening(opening.id, next)} onRemove={() => changeOpening(opening.id)} />}
        {selectedDraft && <PlannerBlockFields block={selectedDraft} number={blockIndex + 1}
          template={blockTemplate(selectedDraft, catalogue.data)} error={blockErrors[blockIndex]} walls={wallChoices} disabled={mutation.busy}
          selected onSelect={() => markBlock(selectedDraft.id)}
          onChange={next => changeBlock(selectedDraft.id, next)} onRemove={() => changeBlock(selectedDraft.id)}
          onAskAi={openAssistant} canAskAi={canAsk} />}
        {interior && <Fieldset legend={interior.asset.name} className="planner-opening-fields" disabled={mutation.busy}>
          <Text size="sm" c="dimmed">Для интерьера · {interior.asset.credit.author}</Text>
          {interior.anchor.kind === 'floor' && <Button variant="default" size="compact-sm" type="button" onClick={() => {
            const anchor = interior.anchor;
            if (anchor.kind !== 'floor') return;
            const yawDegrees = (anchor.yawDegrees + 195) % 360 - 180;
            const next: PlannerInteriorItem = { ...interior, anchor: { ...anchor, yawDegrees } };
            const reason = plannerInteriorError(room, validBlocks, next, interiors);
            if (reason) { setError(reason); return; }
            setInteriors(previous => previous.map(item => item.id === interior.id ? next : item));
            setSaved(false);
            setError('');
          }}>Повернуть на 15°</Button>}
          <Button variant="default" size="compact-sm" type="button" leftSection={<Trash2 size={15} aria-hidden="true" />} onClick={() => {
            setInteriors(previous => previous.filter(item => item.id !== interior.id));
            setSelectedInterior(undefined);
            setSaved(false);
            setError('');
          }}>Удалить модель</Button>
        </Fieldset>}
      </div>}
    </PlannerSettings>}
    {context === 'review' && <CadShare projectId={project.id} revisionId={project.revision.id} selectedRevisionNumber={project.revision.number}
      onPublished={() => reviewed.refresh()} canPublish={canPublish} onExpired={onExpired} trackReviewRequest={trackReviewRequest}
      renderContainer={share => <PlannerSettings context="review" historyOpen={historyOpen} onClose={closeContext}>
        <div className="planner-context-panel">
          <div className="planner-sharing">
            {share}
            {(canPublish || !!reviewed.data?.length || !!reviewed.error) &&
              <Button className="planner-history-button" variant="default" size="compact-sm" type="button" aria-haspopup="dialog"
                data-autofocus={history === 'restoreFocus' || undefined}
                leftSection={<History size={15} aria-hidden="true" />} onClick={() => {
                reviewed.refresh();
                setHistory('open');
              }}>История обзоров</Button>}
          </div>
          {!!project.revision.snapshot.blocks?.length &&
            <PlannerReviewAppearance key={project.revision.id} project={project} disabled={mutation.busy || conflict}
              onApply={applyAppearance} onStaleBase={() => setConflict(true)} onExpired={onExpired} />}
        </div>
      </PlannerSettings>} />}
    {historyOpen && <PlannerReviewHistory projectId={project.id} revisions={reviewed.data} error={reviewed.error} dark={dark}
      onRetry={() => reviewed.refresh()} onClose={() => setHistory('restoreFocus')} onExpired={onExpired} />}
  </main>;
}

function PlannerProjectView({ id, dark, navigation, onExpired, trackReviewRequest }: {
  id: string;
  dark: boolean;
  navigation?: ReactNode;
  onExpired: SessionExpired;
  trackReviewRequest: ReviewRequestTracker;
}) {
  const read = useCallback((signal: AbortSignal) => plannerApi.project(id, signal), [id]);
  const project = useCadRead(read, noPoll, onExpired);
  if (!project.data) return <main className="cad-workspace workspace">
    {navigation && <div className="planner-project-strip">{navigation}</div>}
    {project.error ? <PlannerLoadError error={project.error} onRetry={() => project.refresh()} /> :
      <PlannerLoading>Открываем помещение…</PlannerLoading>}
  </main>;
  if (project.data.revision.snapshot.product) return <ProductStudio initial={project.data} navigation={navigation} onExpired={onExpired}
    renderModel={(current, preview, ready, missing) => <PlannerRevisionModel key={preview?.id ?? current.revision.id}
      projectId={current.id} revision={current.revision} preview={preview} dark={dark} showComments={false}
      onExpired={onExpired} onReady={ready} onPreviewMissing={missing} />} />;
  return <PlannerEditor initial={project.data} dark={dark} navigation={navigation} onExpired={onExpired}
    trackReviewRequest={trackReviewRequest} />;
}

export function CadPlanner({ projectId, account, dark, onHome, onLibrary, onProject, onExpired, trackReviewRequest }: {
  projectId?: string;
  account: ReactNode;
  dark: boolean;
  onHome: () => void;
  onLibrary: () => void;
  onProject: (id: string) => void;
  onExpired: SessionExpired;
  trackReviewRequest: ReviewRequestTracker;
}) {
  const compact = useMediaQuery(compactPlannerQuery, undefined, { getInitialValueInEffect: false });
  const inlineNavigation = compact && !!projectId;
  const back = <Button variant="default" type="button" size="compact-sm" onClick={projectId ? onLibrary : onHome}
    leftSection={projectId ? <FolderOpen size={16} aria-hidden="true" /> : <ArrowLeft size={16} aria-hidden="true" />}>
    {projectId ? 'Помещения' : 'На главную'}
  </Button>;
  return <div className="app-shell cad-shell planner-shell">
    {!inlineNavigation && <header className="cad-header">
      <Brand />
      {back}
      {account}
    </header>}
    {projectId ? <PlannerProjectView key={projectId} id={projectId} dark={dark} onExpired={onExpired}
      trackReviewRequest={trackReviewRequest}
      navigation={inlineNavigation && <div className="planner-project-navigation">{back}{account}</div>} /> :
      <PlannerLibrary onProject={onProject} onExpired={onExpired} compact={compact} />}
  </div>;
}
