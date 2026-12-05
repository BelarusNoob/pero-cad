import { Accordion, ActionIcon, Button, Checkbox, Drawer, Group as MantineGroup, Kbd, Loader, NativeSelect, SimpleGrid, Stack, Switch, Tabs, Text, TextInput, UnstyledButton, VisuallyHidden } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { BookOpen, Box, BrickWall, Camera, DoorClosed, DoorOpen, Download, Eye, EyeOff, Focus, Hash, Keyboard, Layers3, ListFilter, ListTree,
  LoaderCircle, Maximize, Menu as MenuIcon, Minimize, Minus, Mouse, Plus, RotateCcw, Ruler, Search, SlidersHorizontal, TriangleAlert, Wrench, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { DecorPanel } from './DecorPanel';
import { Dialog } from './Dialog';
import { api } from './api';
import { millimetres, count, quantity } from './format';
import { bounds, displayRoomWalls, floorY, groupHierarchy, partGroup, roomEnvironmentPartIds, sceneParts, views } from './geometry';
import type { View } from './geometry';
import { PartActions } from './PartActions';
import { PartTree } from './PartTree';
import { ModelToolTabs, useDesktopViewerTools } from './ModelWorkspaceLayout';
import type { ModelToolSection } from './ModelWorkspaceLayout';
import { fastenerPartIds } from './part-tree';
import type { PlacementEditor, PlacementHint } from './planner-placement-editor-types';
import { placementKey } from './planner-placement-overlay';
import type { WallEditor } from './planner-wall-editor-types';
import { sceneMotions } from './motions';
import type { ReviewCamera } from './review-camera';
import { editableReviewParts } from './review-materials';
import type { ReviewSurfaceTexture } from './review-materials';
import { createViewer, viewerDisplayDefaults } from './three-viewer';
import type { DisplayOptions, ViewerContext, ViewerDimensions, ViewerDisplayPreferences, ViewerPick, ViewerState } from './three-viewer';
import type { CameraAngle } from './three-assets';
import type { DecorItem, Motion, Part, Revision, Scene } from './types';
import { setMechanismOpen, type MotionTargets } from './viewer-motion';
import { hideGroupLabel, toggleHideGroup } from './viewer-hide-groups';
import { collectPanelAreas, summarizePanelArea } from './viewer-panel-area';
import { quickHideParts } from './viewer-quick-hide';
import { useViewerFullscreen } from './useViewerFullscreen';
import { useViewerSnapshot, ViewerTools } from './ViewerTools';
import type { NativeSourceRead, ViewerToolsSection } from './ViewerTools';
import { ViewerMeasurement } from './ViewerMeasurement';
import { motionGroups } from './viewer-tools';
import type { ViewerMeasurementPoint } from './viewer-measurements';
import { appendRulerPoint } from './viewer-ruler';
import { viewerShortcut, viewerShortcuts } from './viewer-shortcuts';
import { readWallLengthMm, wallCentimetres, wallLengthMm } from './wall-editor-overlay';
import './wall-editor.css';
import './planner-placement.css';
import './model-view-panels.css';

const groupNames = { board: 'Корпус', front: 'Фасады', back: 'Задние стенки', component: 'Комплектующие' };
const ArPlacementDialog = lazy(() => import('./ArPlacementDialog').then(module => ({ default: module.ArPlacementDialog })));
type Group = keyof typeof groupNames;
const allGroups = Object.keys(groupNames) as Group[];
const shown = { board: true, front: true, back: true, component: true };
const presentationSwitches = [
  ['shadows', 'Тени'],
  ['outlines', 'Контуры деталей'],
  ['grid', 'Сетка основания'],
  ['textures', 'Текстуры'],
  ['partNumbers', 'Номера деталей'],
] as const satisfies readonly [keyof ViewerDisplayPreferences, string][];
const panelTitles = { groups: 'Видимость групп', parts: 'Детали редакции', tools: 'Инструменты 3D' };
const viewerToolSections = ['ruler', 'view', 'motion'] as const;
const auxiliaryToolSections = ['view'] as const;
const roleToolSections = ['drawings', 'project', 'analysis'] as const;
const noFastenerHighlight: readonly string[] = [];
const noRulerPoints: readonly ViewerMeasurementPoint[] = [];
const noMarkedParts: ReadonlySet<string> = new Set();
type Menu = keyof typeof panelTitles | (ViewerPick & { opener?: HTMLElement | null });
type HideSelection = { kind: 'parts' | 'groups'; ids: Set<string> };
type PanelAreaTotal = ReturnType<typeof summarizePanelArea>;
type PlacementStatus = Pick<PlacementHint, 'valid' | 'wallId'> & { label: string };
type RulerScope = { revisionId: string; pose: MotionTargets };
const emptyRoom: Scene = { name: 'Помещение', units: 'mm', panels: [], modules: [], materials: [],
  referenceView: { direction: [1.05, 2.2, -1.4], flipDepth: false } };

const centimetreInput = (lengthMm: number) => String(Math.round(lengthMm * 10) / 100).replace('.', ',');
const squareMetres = (areaMm2: number) => `${quantity(areaMm2 / 1_000_000)} м²`;
const panelAreaText = ({ count, areaMm2 }: PanelAreaTotal) => `${squareMetres(areaMm2)} · панелей: ${count}`;

function reveal(previous: Set<string>, ids: readonly string[]): Set<string> {
  if (!ids.some(id => previous.has(id))) return previous;
  const visible = new Set(previous);
  for (const id of ids) visible.delete(id);
  return visible;
}

export type CompactWorkspaceActions = Partial<Record<'drawings' | 'project' | 'analysis',
  (close: () => void, menuTrigger: () => HTMLButtonElement | null) => ReactNode>>;

export default function ModelView({
  revision, dark, onExport, onAngle, allowLegacyMaterials = true, preloadedGlb, reviewAppearance, reviewComment,
  nativeMotionRead, nativeCameraRead, showOverallDimensions = true, wallEditor, placementEditor, plannerPartSettings, onPartPick, onReady,
  roomVisibilityMode = 'environment', allowEmptyScene = false, initialView = 'iso', focusPartId, focusPartKey, compactWorkspace = false,
  initialDimensions = true, viewportActions, fallbackActions, compactActions,
}: {
  revision: Revision; dark: boolean; onExport?: () => void; onAngle?: (id: string, angle: CameraAngle) => void;
  allowLegacyMaterials?: boolean;
  preloadedGlb?: ArrayBuffer;
  showOverallDimensions?: boolean;
  initialDimensions?: boolean;
  reviewAppearance?: { textures: ReadonlyMap<string, ReviewSurfaceTexture>;
    onEdit?: (part: Part, focusAfterClose: () => HTMLElement | null) => void };
  reviewComment?: { onCreate?: (part: Part, view: ReviewCamera) => void; active?: { key: string; partId: string; view: ReviewCamera } };
  nativeMotionRead?: NativeSourceRead;
  nativeCameraRead?: NativeSourceRead;
  onPartPick?: (part: Part | undefined) => void;
  onReady?: () => void;
  allowEmptyScene?: boolean;
  initialView?: 'iso' | 'perspective';
  focusPartId?: string;
  focusPartKey?: number;
  plannerPartSettings?: { isEditable(part: Part): boolean; onEdit(part: Part): void };
  wallEditor?: WallEditor;
  placementEditor?: PlacementEditor;
  roomVisibilityMode?: 'environment' | 'walls';
  compactWorkspace?: boolean;
  viewportActions?: ReactNode;
  fallbackActions?: ReactNode;
  compactActions?: CompactWorkspaceActions;
}) {
  const glbUrl = revision.glb?.url;
  const desktopTools = useDesktopViewerTools();
  const [presentation, setPresentation] = useState<ViewerDisplayPreferences>(viewerDisplayDefaults);
  const fullscreen = useViewerFullscreen();
  const [shortcutHelp, setShortcutHelp] = useState(false);
  const [hideSelection, setHideSelection] = useState<HideSelection>();
  const [showGroupChoices, setShowGroupChoices] = useState(false);
  const [backThickness, setBackThickness] = useState('5');
  const [areaSelection, setAreaSelection] = useState<Set<string>>();
  const [lastArea, setLastArea] = useState<PanelAreaTotal>();
  const [areaListId, setAreaListId] = useState<string>();
  const areaActive = areaSelection !== undefined;
  const hasScene = Boolean(revision.scene);
  const canDrawWalls = Boolean(wallEditor);
  const canShowEmpty = canDrawWalls || allowEmptyScene;
  const wallActive = wallEditor?.active === true;
  const replaceRoom = wallEditor?.replaceWalls === true;
  const placementMode = !wallActive && placementEditor ? placementEditor.catalog ? 'catalog' : 'move' : undefined;
  const plannerEditing = wallActive || placementMode !== undefined;
  // A published revision is immutable. Chat polling may deserialize the same scene repeatedly.
  const savedScene = useMemo(() => revision.scene, [revision.id, glbUrl, hasScene]);
  const scene = savedScene ?? (canDrawWalls ? emptyRoom : undefined);
  const parts = useMemo(() => scene ? sceneParts(scene) : [], [scene]);
  const hasParts = parts.length > 0;
  const hasAuxiliaryObjects = !!scene?.auxiliaryObjects?.length;
  const auxiliaryOnly = hasAuxiliaryObjects && !hasParts;
  const hasSceneObjects = hasParts || hasAuxiliaryObjects;
  const canShowScene = hasSceneObjects || canShowEmpty;
  const [view, setView] = useState<View | undefined>(wallActive ? 'top' : initialView);
  const [wallLengthInput, setWallLengthInput] = useState<string>();
  const [placementStatus, setPlacementStatus] = useState<PlacementStatus>();
  const [creditsOpen, setCreditsOpen] = useState(false);
  const [arRevision, setArRevision] = useState<string>();
  if (arRevision && arRevision !== revision.id) setArRevision(undefined);
  const editingWallLength = wallLengthInput !== undefined;
  const draft = wallActive && view === 'top' ? wallEditor?.draft : undefined;
  const draftLength = draft && wallLengthMm(draft.start, draft.end);
  const manualLength = wallLengthInput !== undefined ? readWallLengthMm(wallLengthInput) : undefined;
  const [dimensions, setDimensions] = useState(initialDimensions);
  const [xray, setXray] = useState(false);
  const panelStyle = xray ? 'xray' : 'color';
  const [groups, setGroups] = useState(shown);
  const [hiddenGroups, setHiddenGroups] = useState(new Set<string>());
  const [selected, setSelected] = useState<string>();
  const appliedPartFocus = useRef<string | undefined>(undefined);
  const [hidden, setHidden] = useState(new Set<string>());
  const [fastenersVisible, setFastenersVisible] = useState(true);
  const [highlightFasteners, setHighlightFasteners] = useState(false);
  const [explosion, setExplosion] = useState(0);
  const currentExplosion = useRef(0);
  const [rulerEnabled, setRulerEnabled] = useState(false);
  const [authoredShown, setAuthoredShown] = useState(false);
  const [measurement, setMeasurement] = useState<{ scope: RulerScope; points: readonly ViewerMeasurementPoint[] }>();
  const [wallVisibility, setWallVisibility] = useState<{ revisionId: string; visible: boolean }>();
  const [environmentVisibility, setEnvironmentVisibility] = useState<{ revisionId: string; visible: boolean }>();
  const [auxiliaryVisibility, setAuxiliaryVisibility] = useState<{ revisionId: string; visible: boolean }>();
  const [menu, setMenu] = useState<Menu>();
  const [desktopHideOpen, setDesktopHideOpen] = useState(false);
  const [desktopTreeChoice, setDesktopTreeChoice] = useState<boolean>();
  const [toolsTab, setToolsTab] = useState<ModelToolSection>('view');
  const roleTab = roleToolSections.find(section => section === toolsTab);
  const removedToolsTab = roleTab && (!compactWorkspace || !compactActions?.[roleTab]) ||
    auxiliaryOnly && (toolsTab === 'ruler' || toolsTab === 'motion');
  const narrow = useMediaQuery('(max-width: 47.99375em)');
  const shortTouchLandscape = useMediaQuery('(pointer: coarse) and (orientation: landscape) and (max-height: 480px)',
    undefined, { getInitialValueInEffect: false });
  const compact = compactWorkspace || narrow;
  const wideDesktop = useMediaQuery('(min-width: 1024px)', undefined, { getInitialValueInEffect: false });
  const desktopChrome = !compact && Boolean(desktopTools?.hosts.view);
  const fullscreenToolTabs = desktopChrome && fullscreen.active;
  const desktopTreeOpen = desktopChrome && hasParts && (desktopTreeChoice ?? wideDesktop);
  const sharedDesktopTools = desktopChrome && !fullscreen.active;
  const canBatchHide = (compactWorkspace || desktopChrome) && !plannerEditing;
  const canHideGroups = canBatchHide && Boolean(scene?.groups?.length);
  const canDockHide = hasParts && sharedDesktopTools && canBatchHide;
  const desktopHideVisible = desktopHideOpen && canDockHide && desktopTools?.section === 'view';
  const panel = typeof menu === 'string' && !(menu === 'parts' && desktopChrome) && !(menu === 'groups' && canDockHide) &&
    (menu !== 'tools' || !plannerEditing && !sharedDesktopTools) ? menu : undefined;
  const hideControlsVisible = desktopHideVisible || panel === 'groups';
  const wideHideControls = canBatchHide && !compact;
  const panelTitle = panel === 'groups' && canBatchHide ? 'Скрыть' : panel && panelTitles[panel];
  const panelId = useId();
  const desktopHideId = useId();
  const desktopTreeId = useId();
  // В истории обзоров панель открывается внутри диалога Mantine. Escape обрабатывает верхняя панель.
  const drawerEscape = compact ? { 'data-mantine-stop-propagation': 'true' } : undefined;
  const [decorTarget, setDecorTarget] = useState<string>();
  const legacyDecorFocus = useRef<() => HTMLElement | null>(undefined);
  const [pending, setPending] = useState<Map<string, DecorItem>>(() => new Map());
  const [motionTargets, setMotionTargets] = useState<MotionTargets>(() => new Map());
  const [poseDimensions, setPoseDimensions] = useState<ViewerDimensions>();
  const [viewer, setViewer] = useState<ViewerState>({ phase: 'loading', parts: 0 });
  const unavailable = viewer.phase === 'unavailable' || viewer.phase === 'failed';
  const cameraHost = useRef<HTMLDivElement>(null);
  const dimensionsOverlay = useRef<HTMLCanvasElement>(null);
  const detailsButton = useRef<HTMLButtonElement>(null);
  const desktopTreePanel = useRef<HTMLDivElement>(null);
  const attachDesktopTree = useCallback((panel: HTMLDivElement | null) => {
    desktopTreePanel.current = panel;
    if (!panel) return;
    return () => {
      desktopTreePanel.current = null;
      const doc = panel.ownerDocument;
      if (!panel.contains(doc.activeElement)) return;
      doc.defaultView?.requestAnimationFrame(() => {
        const trigger = detailsButton.current;
        if (doc.activeElement === doc.body && trigger?.getClientRects().length) trigger.focus({ preventScroll: true });
      });
    };
  }, []);
  const layersButton = useRef<HTMLButtonElement>(null);
  const choosePartsButton = useRef<HTMLButtonElement>(null);
  const attachDesktopHide = useCallback((section: HTMLElement | null) => {
    if (!section) return;
    return () => {
      const doc = section.ownerDocument;
      if (!section.contains(doc.activeElement)) return;
      doc.defaultView?.requestAnimationFrame(() => {
        const trigger = layersButton.current;
        if (doc.activeElement === doc.body && trigger?.getClientRects().length) trigger.focus({ preventScroll: true });
      });
    };
  }, []);
  const toolsButton = useRef<HTMLButtonElement>(null);
  const defaultToolsTab = useRef<HTMLButtonElement>(null);
  const arOrigin = useRef<HTMLButtonElement>(null);
  const getToolsTrigger = useCallback(() => toolsButton.current ?? fullscreen.triggerRef.current, [fullscreen.triggerRef]);
  const getArOrigin = useCallback(() => {
    const origin = arOrigin.current;
    return origin?.isConnected && origin.getClientRects().length ? origin : getToolsTrigger();
  }, [getToolsTrigger]);
  useLayoutEffect(() => {
    if (panel === 'tools' && (compactWorkspace || fullscreenToolTabs) && removedToolsTab) {
      setToolsTab('view');
      defaultToolsTab.current?.focus({ preventScroll: true });
    }
  }, [compactWorkspace, fullscreenToolTabs, panel, removedToolsTab]);
  useLayoutEffect(() => {
    if (canDockHide && menu === 'groups') {
      setMenu(undefined);
      const trigger = layersButton.current;
      if (trigger && trigger.ownerDocument.activeElement === trigger.ownerDocument.body) trigger.focus({ preventScroll: true });
    } else if (sharedDesktopTools && menu === 'tools' || desktopChrome && menu === 'parts') setMenu(undefined);
  }, [menu, sharedDesktopTools, desktopChrome, canDockHide]);
  useLayoutEffect(() => {
    if (desktopHideVisible) choosePartsButton.current?.focus();
    else if (desktopHideOpen) setDesktopHideOpen(false);
  }, [desktopHideOpen, desktopHideVisible]);
  const setPartsToolsHidden = desktopTools?.setPartsToolsHidden;
  useLayoutEffect(() => {
    if (!auxiliaryOnly || !setPartsToolsHidden) return;
    setPartsToolsHidden(true);
    return () => setPartsToolsHidden(false);
  }, [auxiliaryOnly, setPartsToolsHidden]);
  const rulerFeedback = useRef<HTMLElement>(null);
  const rulerOrigin = useRef<HTMLElement | null>(null);
  const panelPopover = useRef<HTMLDivElement>(null);
  const controller = useRef<ReturnType<typeof createViewer> | null>(null);
  const canCapture = !plannerEditing && (viewer.phase === 'ready' || viewer.phase === 'preview' || viewer.phase === 'limited');
  const { snapshot, saveSnapshot } = useViewerSnapshot(canCapture, captureView);
  const appliedComment = useRef<{ key: string; viewer: ReturnType<typeof createViewer> } | null>(null);
  const activeComment = reviewComment?.active;
  const reviewTextures = reviewAppearance?.textures;
  const arContext = useMemo(() => scene && glbUrl ? { scene, glbUrl, preloadedGlb, appearance: reviewTextures } : undefined,
    [scene, glbUrl, preloadedGlb, reviewTextures]);
  const currentReviewTextures = useRef(reviewTextures);
  currentReviewTextures.current = reviewTextures;
  const currentWallEditor = useRef(wallEditor);
  currentWallEditor.current = wallEditor;
  const currentPlacementEditor = useRef(placementEditor);
  currentPlacementEditor.current = placementEditor;
  const currentDraftLength = useRef(draftLength);
  currentDraftLength.current = draftLength;
  const auxiliaryObjectsVisible = hasAuxiliaryObjects && (auxiliaryVisibility?.revisionId === revision.id
    ? auxiliaryVisibility.visible : auxiliaryOnly);
  const canShowDimensions = showOverallDimensions && !wallActive && !replaceRoom && !auxiliaryOnly;
  const showDimensions = dimensions && canShowDimensions;
  const panelAreas = useMemo(() => collectPanelAreas(scene), [scene]);
  const areaPickIds = useMemo(() => areaActive ? new Set(panelAreas.keys()) : undefined, [areaActive, panelAreas]);
  const currentAreaPickIds = useRef(areaPickIds);
  currentAreaPickIds.current = areaPickIds;
  const areaTotal = useMemo(() => areaSelection && summarizePanelArea(areaSelection, panelAreas), [areaSelection, panelAreas]);
  const areaListVisible = sharedDesktopTools || panel === 'tools';
  const areaBaseOptions = useMemo(() => areaActive && areaListVisible ? [...panelAreas.values()].map(({ id, name, number, widthMm, heightMm }) => ({
    value: id,
    label: `№${number} · ${name} · ${millimetres(widthMm)} × ${millimetres(heightMm)} мм`,
  })) : [], [areaActive, areaListVisible, panelAreas]);
  const areaOptions = useMemo(() => areaSelection && areaListVisible ? areaBaseOptions.map(option =>
    areaSelection.has(option.value) ? { ...option, label: `✓ ${option.label}` } : option) : [],
  [areaSelection, areaListVisible, areaBaseOptions]);
  const listedPanel = areaListId && panelAreas.has(areaListId) ? areaListId : areaOptions[0]?.value;
  const hasAuthored = !!scene?.authoredDimensions?.length;
  const showAuthored = authoredShown && hasAuthored;
  const rulerAvailable = !plannerEditing && viewer.parts > 0 && viewer.phase === 'ready';
  const rulerExplanation = viewer.phase === 'limited' ? 'Точный замер доступен после загрузки полной 3D-модели.' : undefined;
  const rulerActive = rulerEnabled && rulerAvailable;
  const rulerScope = useMemo<RulerScope>(() => ({ revisionId: revision.id, pose: motionTargets }), [revision.id, motionTargets]);
  const rulerState = useRef({ active: rulerActive, scope: rulerScope });
  rulerState.current = { active: rulerActive, scope: rulerScope };
  const points = rulerActive && measurement?.scope === rulerScope ? measurement.points : noRulerPoints;
  const pickMeasurement = useCallback((point: ViewerMeasurementPoint) => {
    setMeasurement(previous => {
      if (!rulerState.current.active || rulerState.current.scope !== rulerScope) return previous;
      const current = previous?.scope === rulerScope ? previous.points : noRulerPoints;
      const next = appendRulerPoint(current, point);
      return next === current ? previous : { scope: rulerScope, points: next };
    });
  }, [rulerScope]);
  const measurementOptions = useMemo(() => ({ enabled: rulerActive, showAuthored, points, onPick: pickMeasurement }),
    [rulerActive, showAuthored, points, pickMeasurement]);
  const currentMeasurements = useRef(measurementOptions);
  currentMeasurements.current = measurementOptions;
  const fasteners = useMemo(() => fastenerPartIds(parts), [parts]);
  const highlightedFasteners = highlightFasteners ? fasteners : noFastenerHighlight;
  const currentFastenerHighlight = useRef(highlightedFasteners);
  currentFastenerHighlight.current = highlightedFasteners;
  const environmentIds = useMemo(() => roomEnvironmentPartIds(parts), [parts]);
  const canToggleEnvironment = roomVisibilityMode === 'environment' && !plannerEditing && !replaceRoom && environmentIds.size > 0;
  const environmentVisible = environmentVisibility?.revisionId !== revision.id || environmentVisibility.visible;
  const hiddenEnvironment = canToggleEnvironment && !environmentVisible ? environmentIds : undefined;
  const savedWalls = wallVisibility?.revisionId === revision.id ? wallVisibility.visible : undefined;
  const preferredWalls = roomVisibilityMode === 'walls' ? savedWalls : true;
  const { wallIds, wallsVisible, displayHidden: normalHidden } = useMemo(() => displayRoomWalls(parts, hidden, preferredWalls), [parts, hidden, preferredWalls]);
  const hiddenRoom = replaceRoom ? environmentIds : hiddenEnvironment;
  const roomHidden = useMemo(() => hiddenRoom?.size ? new Set([...normalHidden, ...hiddenRoom]) : normalHidden, [normalHidden, hiddenRoom]);
  const viewHidden = useMemo(() => fastenersVisible || plannerEditing || !fasteners.length
    ? roomHidden : new Set([...roomHidden, ...fasteners]), [roomHidden, fasteners, fastenersVisible, plannerEditing]);
  const displayHidden = useMemo(() => {
    if (!placementEditor?.pending.length) return viewHidden;
    const staged = new Set(placementEditor.pending.filter(hint => hint.valid).map(hint => placementKey(hint.target)));
    const hidden = new Set(viewHidden);
    for (const [partId, owner] of placementEditor.byPartId) if (staged.has(placementKey(owner))) hidden.add(partId);
    return hidden;
  }, [viewHidden, placementEditor?.byPartId, placementEditor?.pending]);
  const options: DisplayOptions = { groups, hiddenGroups, hidden: displayHidden, selected, dimensions: showDimensions, dark,
    panelStyle, motionTargets, presentation, auxiliaryObjectsVisible };
  const settings = useRef(options);
  settings.current = options;
  // Правый клик по модели: при открытой панели декоров просто меняем целевую деталь.
  const contextPick = useRef<(pick?: ViewerContext) => void>(() => undefined);
  contextPick.current = pick => {
    if (!pick || rulerActive || hideSelection || areaActive) return;
    if (decorTarget) {
      setDecorTarget(pick.id);
      setMenu(undefined);
      return;
    }
    setMenu({ id: pick.id, point: pick.point, touch: false, opener: cameraHost.current });
  };
  // Обычный клик. Пока открыта панель декоров, клик по детали тоже меняет цель:
  // подсветка выбранной детали скрыла бы предпросмотр текстуры.
  const selectPick = useRef<(pick?: ViewerPick) => boolean | void>(() => undefined);
  selectPick.current = pick => {
    if (rulerActive) return;
    if (areaActive) {
      if (pick) togglePanelArea(pick.id);
      return;
    }
    if (decorTarget) {
      if (pick) setDecorTarget(pick.id);
      return;
    }
    if (hideSelection) {
      if (pick) markForHiding(pick.id);
      return;
    }
    setSelected(pick?.id);
    const motion = pick && !plannerEditing && roomVisibilityMode === 'environment' && viewer.phase === 'ready'
      ? mechanismByPart.get(pick.id) : undefined;
    const doubleTap = motion && pick?.previousPartId && mechanismByPart.get(pick.previousPartId)?.id === motion.id;
    if (motion && doubleTap) toggle(motion);
    else setMenu(pick && { ...pick, opener: cameraHost.current });
    onPartPick?.(pick ? parts.find(part => part.id === pick.id) : undefined);
    return motion !== undefined && !doubleTap;
  };
  // Идентификатор проекта берём из адреса страницы: 3D-модель открыта только у активного проекта.
  const projectId = new URLSearchParams(window.location.search).get('project') ?? '';
  const editableParts = useMemo(() => scene ? editableReviewParts(scene) : new Set<string>(), [scene]);
  const motions = useMemo(() => scene ? sceneMotions(scene) : [], [scene]);
  const relatedMotions = useMemo(() => motionGroups(motions, parts, scene?.groups), [motions, parts, scene?.groups]);
  const mechanismByPart = useMemo(() => {
    const partMap = new Map<string, Motion>();
    for (const motion of motions) for (const track of motion.tracks) for (const id of track.partIds) partMap.set(id, motion);
    return partMap;
  }, [motions]);
  const warnings = useMemo(() => {
    const partIds = new Set(parts.map(item => item.id));
    return new Map((scene?.motionWarnings ?? []).filter(warning => warning.message && partIds.has(warning.againstId) &&
      mechanismByPart.get(warning.partId)?.id === warning.motionId && mechanismByPart.get(warning.againstId)?.id !== warning.motionId)
      .map(warning => [warning.motionId, warning.message]));
  }, [scene, parts, mechanismByPart]);
  const activeWarnings = motions.filter(motion => motionTargets.has(motion.id) && motionTargets.get(motion.id) !== motion.base && warnings.has(motion.id));
  const isOpen = (motion: Motion) => (motionTargets.get(motion.id) ?? motion.base) === 1;
  const openCount = motions.filter(isOpen).length;
  const allOpen = openCount === motions.length;
  const groupParents = useMemo(() => new Map(scene?.groups?.map(group => [group.id, group.parentId])), [scene]);
  const groupNamesById = useMemo(() => new Map(scene?.groups?.map(group => [group.id, group.name])), [scene]);
  const groupChoices = useMemo(() => showGroupChoices ? [...groupNamesById.keys()].map(value => ({
    value, label: hideGroupLabel(value, groupParents, groupNamesById),
  })) : [], [showGroupChoices, groupParents, groupNamesById]);
  const classification = useMemo(() => new Map(scene && parts.map(item => [
    item.id, { category: partGroup(item, scene), hierarchy: groupHierarchy(groupParents, item.groupId) },
  ])), [scene, parts, groupParents]);
  const visibleParts = useMemo(() => new Set([...classification].flatMap(([id, layer]) =>
    groups[layer.category] && !displayHidden.has(id) && !layer.hierarchy.some(group => hiddenGroups.has(group)) ? [id] : [])),
  [classification, groups, displayHidden, hiddenGroups]);
  const backLimit = backThickness === '' ? undefined : Number(backThickness);
  const quickHide = useMemo(() => canBatchHide && hideControlsVisible ? quickHideParts(scene, visibleParts, backLimit) : undefined,
    [canBatchHide, hideControlsVisible, scene, visibleParts, backLimit]);
  const markedParts = useMemo(() => {
    if (areaSelection) return areaSelection;
    if (!hideSelection) return noMarkedParts;
    if (hideSelection.kind === 'parts') return hideSelection.ids;
    return new Set([...visibleParts].filter(id => classification.get(id)?.hierarchy.some(group => hideSelection.ids.has(group))));
  }, [areaSelection, hideSelection, visibleParts, classification]);
  const selectedGroupPaths = hideSelection?.kind === 'groups'
    ? [...hideSelection.ids].map(id => hideGroupLabel(id, groupParents, groupNamesById)).join('; ') : '';
  const hiddenCount = hidden.size + (canHideGroups ? hiddenGroups.size : 0);
  const part = selected && visibleParts.has(selected) ? parts.find(item => item.id === selected) : undefined;
  const mechanism = part ? mechanismByPart.get(part.id) : undefined;
  // Деталь под контекстным меню: правый клик не выбирает деталь, чтобы подсветка не прятала предпросмотр декора.
  const menuPart = typeof menu === 'object' && visibleParts.has(menu.id) ? parts.find(item => item.id === menu.id) : undefined;
  const mayEditMaterial = menuPart && (reviewAppearance
    ? !!reviewAppearance.onEdit && editableParts.has(menuPart.id)
    : allowLegacyMaterials);
  const mayEditBlock = menuPart && plannerPartSettings?.isEditable(menuPart);
  const credits = scene?.groups?.filter(group => group.id.startsWith('room-context/catalog/') && group.properties?.catalogItemId) ?? [];
  const menuMechanism = menuPart ? mechanismByPart.get(menuPart.id) : undefined;
  const decorPart = decorTarget ? parts.find(item => item.id === decorTarget) : undefined;
  const material = scene?.materials.find(item => item.id === part?.materialId);
  const module = scene?.modules.find(item => item.id === part?.moduleId);
  const groupName = scene?.groups?.find(item => item.id === part?.groupId)?.name;
  const presentGroups = allGroups.filter(group => [...classification.values()].some(item => item.category === group));
  const limits = useMemo(() => scene && bounds(scene), [scene]);
  const size = poseDimensions?.size ?? limits?.size;
  const suspension = scene && limits ? (poseDimensions?.bottom ?? limits.min[1]) - floorY(scene, limits.min[1]) : 0;

  useEffect(() => {
    const host = cameraHost.current;
    const overlay = dimensionsOverlay.current;
    if (!host || !overlay || !scene || !canShowScene || unavailable) return;
    try {
      setPlacementStatus(undefined);
      const instance = createViewer(host, overlay, scene, glbUrl, motions, settings.current,
        pick => selectPick.current?.(pick), setPoseDimensions, setViewer, pick => contextPick.current?.(pick), preloadedGlb,
        currentWallEditor.current, currentPlacementEditor.current, hint => {
          const label = hint && (hint.valid ? 'Объект помещается.' : hint.reason || 'Положение недоступно.');
          setPlacementStatus(previous => previous?.valid === hint?.valid && previous?.wallId === hint?.wallId && previous?.label === label
            ? previous : hint && label ? { valid: hint.valid, wallId: hint.wallId, label } : undefined);
        }, allowEmptyScene, initialView);
      controller.current = instance;
      setView(currentWallEditor.current?.active ? 'top' : initialView);
      instance.setReviewAppearance(currentReviewTextures.current);
      instance.setFastenerHighlight(currentFastenerHighlight.current);
      instance.setExplosion(currentExplosion.current / 100);
      instance.setMeasurementOptions(currentMeasurements.current);
      instance.setPickFilter(currentAreaPickIds.current);
      return () => {
        onAngle?.(revision.id, instance.angle());
        controller.current = null;
        if (appliedComment.current?.viewer === instance) appliedComment.current = null;
        instance.close();
      };
    } catch {
      setViewer({ phase: 'unavailable', parts: 0 });
    }
  }, [scene, parts.length, motions, revision.id, glbUrl, unavailable, onAngle, preloadedGlb, canShowScene, canShowEmpty, allowEmptyScene, initialView]);

  useEffect(() => { controller.current?.setReviewAppearance(reviewTextures); }, [reviewTextures]);
  useEffect(() => { controller.current?.setFastenerHighlight(highlightedFasteners); }, [highlightedFasteners]);
  useEffect(() => { controller.current?.setMeasurementOptions(measurementOptions); }, [measurementOptions]);
  useEffect(() => { controller.current?.setMarkedParts(markedParts); }, [markedParts]);
  useEffect(() => { controller.current?.setPickFilter(areaPickIds); }, [areaPickIds]);
  useEffect(() => {
    if (areaTotal && sharedDesktopTools && desktopTools?.section !== 'view') {
      setLastArea(areaTotal);
      setAreaSelection(undefined);
    }
  }, [areaTotal, sharedDesktopTools, desktopTools?.section]);
  useEffect(() => {
    setHideSelection(undefined);
    setAreaSelection(undefined);
    setLastArea(undefined);
    setAreaListId(undefined);
  }, [revision.id]);
  useEffect(() => {
    if (unavailable && fullscreen.active) fullscreen.exit();
  }, [unavailable, fullscreen.active, fullscreen.exit]);
  useLayoutEffect(() => {
    if (!rulerEnabled || rulerAvailable) return;
    setRulerEnabled(false);
    setMeasurement(undefined);
  }, [rulerEnabled, rulerAvailable]);
  useLayoutEffect(() => {
    setMeasurement(previous => previous?.scope === rulerScope ? previous : undefined);
  }, [rulerScope]);
  useLayoutEffect(() => {
    if (!rulerActive) return;
    const frame = window.requestAnimationFrame(() => rulerFeedback.current?.focus({ preventScroll: true }));
    return () => window.cancelAnimationFrame(frame);
  }, [rulerActive]);
  useLayoutEffect(() => {
    if (!plannerEditing) return;
    resetExplosion(controller.current);
    setMenu(previous => previous === 'tools' ? undefined : previous);
  }, [plannerEditing]);

  useEffect(() => { if (viewer.phase === 'ready') onReady?.(); }, [viewer.phase, onReady]);

  useEffect(() => { controller.current?.setWallEditor(wallEditor, editingWallLength); }, [wallEditor, editingWallLength]);
  useEffect(() => { controller.current?.setPlacementEditor(placementEditor); }, [placementEditor]);

  useEffect(() => {
    if (!wallActive) {
      setWallLengthInput(undefined);
      return;
    }
    setView('top');
    setMenu(undefined);
    setSelected(undefined);
    controller.current?.setView('top');
    const handleWallKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]'))) return;
      if (event.key === 'Escape') currentWallEditor.current?.onCancel();
      if (event.key === 'Enter' && currentDraftLength.current &&
          !(event.target instanceof Element && event.target.closest('button, a'))) {
        event.preventDefault();
        setWallLengthInput(centimetreInput(currentDraftLength.current));
      }
    };
    window.addEventListener('keydown', handleWallKey);
    return () => window.removeEventListener('keydown', handleWallKey);
  }, [wallActive]);

  useEffect(() => { controller.current?.setOptions(settings.current); },
    [groups, hiddenGroups, displayHidden, showDimensions, dark, panelStyle, motionTargets, presentation, auxiliaryObjectsVisible]);
  useEffect(() => { controller.current?.setSelected(selected); }, [selected]);

  useEffect(() => {
    if (!focusPartId) { appliedPartFocus.current = undefined; return; }
    const key = JSON.stringify([revision.id, focusPartId, focusPartKey]);
    const layer = classification.get(focusPartId);
    if (viewer.phase !== 'ready' || !layer || appliedPartFocus.current === key) return;
    appliedPartFocus.current = key;
    setSelected(focusPartId);
    if (fasteners.includes(focusPartId)) setFastenersVisible(true);
    if (canToggleEnvironment && environmentIds.has(focusPartId)) setEnvironmentVisibility({ revisionId: revision.id, visible: true });
    setGroups(previous => previous[layer.category] ? previous : { ...previous, [layer.category]: true });
    setHidden(previous => reveal(previous, [focusPartId]));
    setHiddenGroups(previous => reveal(previous, layer.hierarchy));
  }, [focusPartId, focusPartKey, revision.id, classification, viewer.phase, fasteners, canToggleEnvironment, environmentIds]);

  useEffect(() => {
    const instance = controller.current;
    const layer = activeComment && classification.get(activeComment.partId);
    if (!activeComment || !instance || !layer) return;
    if (appliedComment.current?.viewer === instance && appliedComment.current.key === activeComment.key) return;
    const open = activeComment.view.openMotionIds;
    const openedIds = Array.isArray(open) ? new Set(open) : undefined;
    const targets = openedIds && new Map(motions.map(motion => [motion.id, openedIds.has(motion.id) ? 1 : 0] as const));
    if (targets && rulerState.current.active) {
      setMeasurement(undefined);
      instance.setMeasurementOptions({ ...currentMeasurements.current, points: noRulerPoints });
    }
    resetExplosion(instance);
    const focused = instance.setReviewCamera(activeComment.view, activeComment.partId, targets);
    if (!focused) return;
    appliedComment.current = { key: activeComment.key, viewer: instance };
    if (targets) setMotionTargets(targets);
    setView(focused === 'iso' ? 'iso' : activeComment.view.projection);
    setMenu(undefined);
    setSelected(activeComment.partId);
    if (fasteners.includes(activeComment.partId)) setFastenersVisible(true);
    setGroups(previous => previous[layer.category] ? previous : { ...previous, [layer.category]: true });
    setHidden(previous => reveal(previous, [activeComment.partId]));
    setHiddenGroups(previous => reveal(previous, layer.hierarchy));
    if (canToggleEnvironment && environmentIds.has(activeComment.partId)) setEnvironmentVisibility({ revisionId: revision.id, visible: true });
    else if (wallIds.has(activeComment.partId)) setWallVisibility({ revisionId: revision.id, visible: true });
  }, [activeComment, classification, motions, viewer, wallIds, revision.id, fasteners, canToggleEnvironment, environmentIds]);

  useEffect(() => {
    const popover = panelPopover.current;
    if (!panel || compact || !popover) return;
    const activeTab = panel === 'tools' && fullscreenToolTabs
      ? popover.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') : undefined;
    const target = activeTab ?? popover.querySelector<HTMLElement>('[role="slider"], input:not([type="hidden"]), button:not(:disabled)');
    target?.focus({ preventScroll: true });
  }, [panel, compact, fullscreenToolTabs]);

  useEffect(() => {
    if (!menu || (panel && compact)) return;
    function close(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      closeMenuOnEscape();
    }
    function outside(event: PointerEvent) {
      if (!(event.target instanceof Element) ||
        !event.target.closest('.viewer-popover, .part-context, .viewport-toolbar, .view-segment, .viewer-compact-actions, .viewer-quick-actions, .details-button')) setMenu(undefined);
    }
    window.addEventListener('keydown', close);
    window.addEventListener('pointerdown', outside, true);
    return () => { window.removeEventListener('keydown', close); window.removeEventListener('pointerdown', outside, true); };
  }, [menu, panel, compact]);

  useEffect(() => {
    if (!rulerActive || menu || creditsOpen || decorTarget) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      const modelDialog = cameraHost.current?.closest('[role="dialog"]');
      if (event.composedPath().some(node => node instanceof Element && node !== modelDialog &&
        node.matches('[role="dialog"], [role="menu"]'))) return;
      event.preventDefault();
      closeRuler();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [rulerActive, menu, creditsOpen, decorTarget]);

  // Закрытие панели декоров: предпросмотр и черновые замены сбрасываются.
  function closeDecor() {
    const focusAfterClose = legacyDecorFocus.current;
    legacyDecorFocus.current = undefined;
    controller.current?.clearPartPreviews();
    setPending(new Map());
    setDecorTarget(undefined);
    if (focusAfterClose) window.requestAnimationFrame(() => {
      const target = focusAfterClose();
      if (!target?.isConnected || !target.getClientRects().length || target.closest('[inert], [aria-hidden="true"]')) return;
      const doc = target.ownerDocument;
      if (doc.activeElement === doc.body || doc.activeElement === doc.documentElement) {
        target.focus({ preventScroll: true });
      }
    });
  }

  // Отделка собирается в отдельной задаче: дожидаемся новой редакции и просим
  // приложение перечитать проект, чтобы модель перестроилась на серверных текстурах.
  // Превью при этом НЕ сбрасываем: текстура остаётся на деталях до прихода новой
  // редакции, поэтому замена не мигает. Базовый идентификатор известен до отправки,
  // поэтому быстрая сборка не сбивает детектор; на стенде сборка идёт пару минут —
  // окно ожидания десять минут.
  function commitDecor() {
    const baseRevisionId = revision.id;
    legacyDecorFocus.current = undefined;
    setPending(new Map());
    setDecorTarget(undefined);
    if (!projectId || !baseRevisionId) return;
    const timer = window.setInterval(async () => {
      try {
        const { project } = await api.project(projectId);
        const appeared = (project.revisions ?? []).some(item => item.id !== baseRevisionId);
        if (appeared) {
          window.clearInterval(timer);
          window.dispatchEvent(new CustomEvent('pero-project-refresh'));
        }
      } catch { /* сбой сети пережидаем следующим тиком */ }
    }, 4000);
    window.setTimeout(() => window.clearInterval(timer), 600000);
  }

  useEffect(() => {
    if (!decorTarget) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeDecor();
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [decorTarget]);

  function changeView(next: View) {
    dismissMenu();
    if (next !== 'top') setWallLengthInput(undefined);
    setView(next);
    controller.current?.setView(next);
  }

  function fitView() {
    dismissMenu();
    controller.current?.fitView();
  }

  function toggleXray() {
    setXray(enabled => !enabled);
  }

  function toggleFasteners() {
    setHighlightFasteners(previous => !previous);
  }

  function escapeDesktopTree(event: ReactKeyboardEvent) {
    if (!desktopTreeOpen || menu || event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    setDesktopTreeChoice(false);
    detailsButton.current?.focus({ preventScroll: true });
  }

  function closePanel() {
    setMenu(undefined);
    const trigger = panel === 'groups' ? layersButton : panel === 'tools' ? toolsButton : detailsButton;
    trigger.current?.focus({ preventScroll: true });
  }

  function closeMenuOnEscape() {
    setMenu(undefined);
    if (menu === 'groups') layersButton.current?.focus({ preventScroll: true });
    if (menu === 'tools') toolsButton.current?.focus({ preventScroll: true });
    if (menu === 'parts') detailsButton.current?.focus({ preventScroll: true });
    if (typeof menu === 'object' && !menu.touch) {
      (menu.opener?.isConnected ? menu.opener : cameraHost.current)?.focus({ preventScroll: true });
    }
  }

  function closeDesktopHide() {
    setDesktopHideOpen(false);
    layersButton.current?.focus({ preventScroll: true });
  }

  function escapeDesktopHide(event: ReactKeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    closeDesktopHide();
  }

  function toggleHideControls() {
    if (!canDockHide || !desktopTools) {
      setMenu(panel === 'groups' ? undefined : 'groups');
      return;
    }
    if (desktopHideVisible) {
      closeDesktopHide();
      return;
    }
    setMenu(undefined);
    desktopTools.setSection('view');
    setDesktopHideOpen(true);
  }

  function toggleTools() {
    if (sharedDesktopTools && desktopTools) {
      setMenu(undefined);
      desktopTools.setSection('view');
      desktopTools.hosts.view?.closest('.model-workspace')
        ?.querySelector<HTMLButtonElement>('[role="tab"][data-model-tool-section="view"]')?.focus({ preventScroll: true });
      return;
    }
    setToolsTab('view');
    setMenu(panel === 'tools' ? undefined : 'tools');
  }

  function dismissMenu() {
    if (compactWorkspace && panel === 'tools') closePanel();
    else setMenu(undefined);
  }

  function resetExplosion(instance: typeof controller.current) {
    currentExplosion.current = 0;
    setExplosion(0);
    instance?.setExplosion(0);
  }

  function spreadParts(value: number) {
    if (plannerEditing || rulerActive) return;
    currentExplosion.current = value;
    setExplosion(value);
    controller.current?.setExplosion(value / 100);
  }

  function closeRuler() {
    rulerState.current = { ...rulerState.current, active: false };
    setRulerEnabled(false);
    setMeasurement(undefined);
    setMenu(undefined);
    const origin = rulerOrigin.current;
    rulerOrigin.current = null;
    const focusTarget = origin?.isConnected && origin.getClientRects().length ? origin : toolsButton.current ?? cameraHost.current;
    focusTarget?.focus({ preventScroll: true });
  }

  function toggleRuler(origin: HTMLElement | null = toolsButton.current) {
    if (rulerActive) { closeRuler(); return; }
    if (!rulerAvailable) return;
    if (sharedDesktopTools) desktopTools?.setSection('ruler');
    rulerOrigin.current = origin;
    resetExplosion(controller.current);
    setMenu(undefined);
    setSelected(undefined);
    setHideSelection(undefined);
    finishPanelArea();
    setMeasurement(undefined);
    setRulerEnabled(true);
  }

  async function captureView(signal: AbortSignal) {
    const instance = controller.current;
    if (!instance || signal.aborted || plannerEditing) return undefined;
    const png = await instance.capturePng();
    return signal.aborted || controller.current !== instance ? undefined : png;
  }

  function moveBlocks(ids: readonly string[], open: boolean) {
    setMotionTargets(previous => ids.reduce((next, id) => setMechanismOpen(motions, next, id, open ? 1 : 0), previous));
  }

  function toggleAllMotions() {
    setMotionTargets(new Map(motions.map(motion => [motion.id, allOpen ? 0 : 1])));
    dismissMenu();
  }

  function hidePart(id: string) {
    setHidden(previous => new Set([...previous, id]));
    setSelected(undefined);
    setMenu(undefined);
  }

  function hideQuickParts(ids: readonly string[], preventScroll: boolean) {
    choosePartsButton.current?.focus({ preventScroll });
    finishPanelArea();
    setHideSelection(undefined);
    setSelected(undefined);
    setHidden(previous => new Set([...previous, ...ids]));
  }

  function focusViewport() {
    cameraHost.current?.focus({ preventScroll: true });
  }

  function markForHiding(id: string) {
    setHideSelection(previous => {
      if (!previous) return previous;
      if (previous.kind === 'groups') {
        const group = classification.get(id)?.hierarchy[0];
        if (!group || !groupParents.has(group)) return previous;
        return { kind: 'groups', ids: toggleHideGroup(previous.ids, group, groupParents) };
      }
      const ids = new Set(previous.ids);
      if (!ids.delete(id)) ids.add(id);
      return { kind: 'parts', ids };
    });
  }

  function confirmHideSelection() {
    if (hideSelection?.ids.size) {
      const { ids, kind } = hideSelection;
      const setVisibility = kind === 'groups' ? setHiddenGroups : setHidden;
      setVisibility(previous => new Set([...previous, ...ids]));
    }
    cancelHideSelection();
  }

  function startHideSelection(kind: HideSelection['kind'] = 'parts', groupId?: string) {
    if (rulerActive) closeRuler();
    setSelected(undefined);
    setMenu(undefined);
    finishPanelArea();
    setHideSelection(previous => {
      const ids = previous?.kind === kind ? previous.ids : new Set<string>();
      return { kind, ids: groupId && !ids.has(groupId) ? toggleHideGroup(ids, groupId, groupParents) : ids };
    });
    focusViewport();
  }

  function cancelHideSelection() {
    setHideSelection(undefined);
    focusViewport();
  }

  function startPanelArea() {
    if (rulerActive) closeRuler();
    setSelected(undefined);
    setMenu(undefined);
    setHideSelection(undefined);
    setAreaListId(undefined);
    setAreaSelection(new Set());
    focusViewport();
  }

  function togglePanelArea(id: string) {
    if (!panelAreas.has(id)) return;
    setAreaSelection(previous => {
      if (!previous) return previous;
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function resetPanelArea() {
    focusViewport();
    setAreaSelection(new Set());
  }

  function finishPanelArea() {
    if (areaTotal) setLastArea(areaTotal);
    setAreaSelection(undefined);
  }

  function handleViewerKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    const { target } = event;
    if (event.defaultPrevented || event.nativeEvent.isComposing ||
        !(target instanceof HTMLElement) || !event.currentTarget.contains(target) ||
        target.isContentEditable || target.closest('input, textarea, select')) return;
    if (event.key === 'Escape' && fullscreen.active && (menu || rulerActive || decorTarget)) {
      event.preventDefault();
      if (menu) closeMenuOnEscape();
      else if (decorTarget) closeDecor();
      else closeRuler();
      return;
    }
    if (event.key === 'Escape' && !menu && !rulerActive && !creditsOpen && !decorTarget && !shortcutHelp) {
      if (areaActive) {
        event.preventDefault();
        finishPanelArea();
        focusViewport();
      } else if (hideSelection) {
        event.preventDefault();
        cancelHideSelection();
      } else if (desktopHideVisible) {
        event.preventDefault();
        closeDesktopHide();
      } else if (fullscreen.active) {
        event.preventDefault();
        fullscreen.exit();
      }
      return;
    }
    if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || !hasParts || plannerEditing || decorTarget ||
        (target !== cameraHost.current && target !== rulerFeedback.current)) return;
    const action = viewerShortcut(event);
    if (!action) return;
    event.preventDefault();
    switch (action) {
      case 'xray': toggleXray(); break;
      case 'ruler': if (!rulerActive) toggleRuler(cameraHost.current); break;
      case 'hide':
        if (hideSelection) confirmHideSelection();
        else startHideSelection();
        break;
      case 'fronts': showCategory('front', false); break;
      case 'backs': showCategory('back', false); break;
      case 'restore':
        restoreHidden();
        setGroups(shown);
        setHiddenGroups(new Set());
        break;
      case 'fasteners': if (fasteners.length) toggleFasteners(); break;
      case 'motions': if (motions.length) toggleAllMotions(); break;
    }
  }

  function showCategory(category: Group, shown: boolean) {
    setGroups(previous => ({ ...previous, [category]: shown }));
    if (!shown && selected && classification.get(selected)?.category === category) setSelected(undefined);
  }

  function showGroup(id: string, shown: boolean) {
    setHiddenGroups(previous => shown ? reveal(previous, [id]) : new Set([...previous, id]));
    if (!shown && selected && classification.get(selected)?.hierarchy.includes(id)) setSelected(undefined);
  }

  function showPart(id: string, shown: boolean) {
    setHidden(previous => shown ? reveal(previous, [id]) : new Set([...previous, id]));
    if (!shown && selected === id) setSelected(undefined);
  }

  function showFasteners(shown: boolean) {
    setFastenersVisible(shown);
    if (shown) return;
    if (selected && fasteners.includes(selected)) setSelected(undefined);
    setMenu(previous => typeof previous === 'object' && fasteners.includes(previous.id) ? undefined : previous);
  }

  function showEnvironment(shown: boolean) {
    setEnvironmentVisibility({ revisionId: revision.id, visible: shown });
    if (shown) return;
    if (selected && environmentIds.has(selected)) setSelected(undefined);
    setMenu(previous => typeof previous === 'object' && environmentIds.has(previous.id) ? undefined : previous);
  }

  function selectTreePart(item: Part, opener: HTMLButtonElement) {
    if (!visibleParts.has(item.id)) return;
    if (areaActive) { togglePanelArea(item.id); return; }
    if (hideSelection) { markForHiding(item.id); return; }
    setSelected(item.id);
    onPartPick?.(item);
    const viewport = cameraHost.current;
    const tree = desktopTreePanel.current;
    const bounds = viewport?.getBoundingClientRect();
    const row = tree && opener.getBoundingClientRect();
    setMenu({ id: item.id, touch: false, opener: tree ? opener : detailsButton.current, point: row && bounds
      ? [row.right - bounds.left, row.top + row.height / 2 - bounds.top]
      : [12, (viewport?.clientHeight ?? 200) - 22] });
  }

  function toggleWalls() {
    setWallVisibility({ revisionId: revision.id, visible: !wallsVisible });
    if (wallsVisible && selected && wallIds.has(selected)) setSelected(undefined);
    dismissMenu();
  }

  function editMaterial(target: Part) {
    const opener = typeof menu === 'object' ? menu.opener : undefined;
    const focusAfterClose = () => opener?.isConnected && opener.getClientRects().length &&
      !opener.closest('[inert], [aria-hidden="true"]') ? opener : cameraHost.current;
    setMenu(undefined);
    if (reviewAppearance) {
      if (fullscreen.active && reviewAppearance.onEdit) fullscreen.exit();
      setSelected(target.id);
      reviewAppearance.onEdit?.(target, focusAfterClose);
    } else {
      legacyDecorFocus.current = focusAfterClose;
      setDecorTarget(target.id);
    }
  }

  function commentOnPart(target: Part) {
    const instance = controller.current;
    if (!instance) return;
    resetExplosion(instance);
    const camera = instance.reviewCamera();
    if (fullscreen.active) fullscreen.exit();
    setMenu(undefined);
    setSelected(target.id);
    reviewComment?.onCreate?.(target, camera);
  }

  // Черновая замена декора: перекрашиваем деталь сразу и запоминаем замену до «Готово».
  function pickDecor(partId: string, item: DecorItem) {
    setPending(previous => new Map(previous).set(partId, item));
    controller.current?.setPartPreview(partId, { url: item.textureUrl, thumbUrl: item.thumbUrl });
  }

  function toggle(motion: Motion) {
    setMotionTargets(previous => setMechanismOpen(motions, previous, motion.id, (previous.get(motion.id) ?? motion.base) === 1 ? 0 : 1));
    setMenu(undefined);
  }

  if (!scene || !canShowScene) return <div className="empty-state">
    <Box size={32} /><h2>Модель ещё не создана</h2><p>Опишите изделие в переписке, чтобы собрать первую редакцию.</p>
    {viewportActions && <MantineGroup gap="xs">{viewportActions}</MantineGroup>}
    {fallbackActions}
  </div>;
  if (unavailable) return <div className="empty-state"><Box size={29} /><h2>{viewer.phase === 'failed' ? '3D-модель не загрузилась' : '3D недоступно в браузере'}</h2>
    {size && <p>Габариты Ш × В × Г {size.map(millimetres).join(' × ')} мм</p>}
    {onExport && revision.bazis?.status === 'ready' && <Button variant="default" type="button"
      leftSection={<Download size={16} aria-hidden="true" />} onClick={onExport}>В Базис</Button>}
    {viewportActions && <MantineGroup gap="xs">{viewportActions}</MantineGroup>}
    {fallbackActions}
  </div>;

  const canOpenAr = viewer.phase === 'ready' && !!arContext && parts.some(item => item.moduleId !== 'room-context' &&
    !('primitive' in item && item.primitive === 'lines'));
  const canToggleWalls = roomVisibilityMode === 'walls' && !replaceRoom && wallIds.size > 0;
  const motionStatus = motions.length > 0 && <span className="sr-only" role="status" aria-live="polite">
    Открыто {openCount} из {motions.length}
  </span>;
  function restoreHidden() {
    setHidden(new Set());
    if (compactWorkspace && panel === 'parts') closePanel();
  }

  function restoreHideTools() {
    restoreHidden();
    if (canHideGroups) setHiddenGroups(new Set());
  }
  const modelDimensions = <>
    {suspension > 1 && <span className="floor-level">Низ от пола {millimetres(suspension)} мм</span>}
    {showOverallDimensions && size && <div className="model-size" aria-label={`Ширина ${millimetres(size[0])}, высота ${millimetres(size[1])}, глубина ${millimetres(size[2])} миллиметров`}>
      <span><i>Ш</i>{millimetres(size[0])}</span><span><i>В</i>{millimetres(size[1])}</span><span><i>Г</i>{millimetres(size[2])}</span><small>мм</small>
    </div>}
  </>;
  const snapshotButtonProps = {
    'aria-label': 'Сохранить снимок PNG',
    'aria-disabled': !canCapture || snapshot === 'capturing',
    'aria-busy': snapshot === 'capturing',
    onClick: (event: ReactMouseEvent<HTMLButtonElement>) => { void saveSnapshot(event.currentTarget); },
  };
  const snapshotIcon = snapshot === 'capturing' ? <Loader size="xs" aria-hidden="true" /> : <Camera size={16} aria-hidden="true" />;
  const renderTools = (section?: ViewerToolsSection, host?: HTMLElement) => <ViewerTools section={section} explosion={explosion} onExplosion={spreadParts}
    motions={motions} groups={relatedMotions} targets={motionTargets} onMotion={moveBlocks} nativeMotionRead={nativeMotionRead} nativeCameraRead={nativeCameraRead}
    rulerEnabled={rulerActive} rulerAvailable={rulerAvailable} rulerExplanation={rulerExplanation}
    onRuler={() => toggleRuler(host?.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? toolsButton.current)} authored={showAuthored}
    authoredDimensions={scene.authoredDimensions} onAuthored={hasAuthored ? setAuthoredShown : undefined}
    onAr={canOpenAr ? () => {
      arOrigin.current = host?.querySelector<HTMLButtonElement>('.viewer-tools-panel button[aria-haspopup="dialog"]') ?? null;
      setMenu(undefined);
      setArRevision(revision.id);
    } : undefined} />;
  const cameraInToolbar = !desktopChrome && (canDrawWalls || placementEditor !== undefined);
  const cameraPresets = !compactWorkspace && <MantineGroup gap={3} justify="center" className="view-segment"
    role="group" aria-label="Ракурсы модели" data-viewport-obstacle>
    {views.map(option => <UnstyledButton key={option.id} type="button" aria-label={option.label} aria-pressed={view === option.id}
      onClick={() => changeView(option.id)}>{option.id === 'perspective' ? '3D' : option.label}</UnstyledButton>)}
    <MantineGroup gap={3} wrap="nowrap">
      <ActionIcon type="button" variant="subtle" className="fit-view" title="Вписать модель" aria-label="Вписать модель"
        onClick={fitView}><Focus size={16} aria-hidden="true" /></ActionIcon>
      <ActionIcon type="button" variant="subtle" size={29} p={0} title="Сохранить снимок PNG" {...snapshotButtonProps}>
        {snapshotIcon}
      </ActionIcon>
    </MantineGroup>
  </MantineGroup>;
  const presentationControls = <Stack component="section" gap={4} className="viewer-presentation"
    aria-labelledby={`${panelId}-presentation`}>
    <Text component="h2" size="sm" fw={650} id={`${panelId}-presentation`}>Отображение</Text>
    {hasParts && <Switch label="Рентген" labelPosition="left" checked={xray}
      onChange={event => setXray(event.currentTarget.checked)} />}
    {canToggleEnvironment && <Switch label="Окружение помещения" labelPosition="left" checked={environmentVisible}
      onChange={event => showEnvironment(event.currentTarget.checked)} />}
    {fasteners.length > 0 && !plannerEditing && <Switch label="Крепёж и фурнитура" labelPosition="left" checked={fastenersVisible}
      onChange={event => showFasteners(event.currentTarget.checked)} />}
    {hasAuxiliaryObjects && <Switch label="Вспомогательные объекты" labelPosition="left" checked={auxiliaryObjectsVisible}
      onChange={event => setAuxiliaryVisibility({ revisionId: revision.id, visible: event.currentTarget.checked })} />}
    {presentationSwitches.filter(([key]) => (!auxiliaryOnly || key === 'grid') && (key !== 'partNumbers' || !compactWorkspace && !desktopChrome))
      .map(([key, label]) => <Switch key={key} label={label} labelPosition="left" checked={presentation[key]}
      onChange={event => {
        const checked = event.currentTarget.checked;
        setPresentation(previous => ({ ...previous, [key]: checked }));
      }} />)}
    {canShowDimensions && <Switch label="Авторазмеры" labelPosition="left" checked={dimensions}
      onChange={event => setDimensions(event.currentTarget.checked)} />}
  </Stack>;
  const fullscreenLabel = fullscreen.active ? 'Выйти из полноэкранного режима' : 'На весь экран';
  const edgeSize = compactWorkspace ? 44 : 36;
  const fullscreenControl = <ActionIcon ref={fullscreen.triggerRef} type="button" className="viewer-fullscreen-trigger"
    size={compactWorkspace || desktopChrome ? edgeSize : 32} variant={compactWorkspace || desktopChrome ? 'default' : 'subtle'}
    title={fullscreenLabel} aria-label={fullscreenLabel} data-viewport-obstacle={compactWorkspace || undefined} onClick={fullscreen.toggle}>
    {fullscreen.active ? <Minimize size={17} aria-hidden="true" /> : <Maximize size={17} aria-hidden="true" />}
  </ActionIcon>;
  const xrayControl = hasParts && <ActionIcon type="button" size={edgeSize} variant={xray ? 'filled' : 'default'}
    aria-label="Рентген" title="Рентген" aria-pressed={xray}
    onClick={toggleXray}><Eye size={18} aria-hidden="true" /></ActionIcon>;
  const openShortcutHelp = () => {
    if (panel === 'tools') closePanel();
    else dismissMenu();
    setShortcutHelp(true);
  };
  const areaTools = panelAreas.size > 0 && !plannerEditing && <Stack component="section" gap={6}
    aria-labelledby={`${panelId}-panel-area`}>
    <Text component="h4" size="sm" fw={650} id={`${panelId}-panel-area`}>Площадь панелей</Text>
    {!areaActive && <Button type="button" variant="default" onClick={startPanelArea}>Расчёт площади панелей</Button>}
    <Text size="xs" c="dimmed">Площадь одной пласти равна ширине × высоте без вычета отверстий и вырезов.</Text>
    {areaActive && <>
      <Text size="xs" c="dimmed">Касайтесь панелей на модели, чтобы отметить их или снять отметку.</Text>
      <NativeSelect label="Выбрать панель из списка" data={areaOptions} value={listedPanel}
        onChange={event => setAreaListId(event.currentTarget.value)} />
      <Button type="button" variant="default" disabled={!listedPanel}
        onClick={() => { if (listedPanel) togglePanelArea(listedPanel); }}>Выбрать / снять выбор</Button>
    </>}
    {!areaActive && lastArea && <Text size="sm">Последний расчёт: {panelAreaText(lastArea)}</Text>}
  </Stack>;
  const renderViewTools = (host?: HTMLElement, fullscreenPanel = false) => <Stack gap="sm">
    {!host && !fullscreenPanel && <Stack component="section" gap={6} aria-labelledby={`${panelId}-views`}>
      <Text component="h4" size="sm" fw={650} id={`${panelId}-views`}>Ракурс</Text>
      <SimpleGrid cols={2} spacing={6} role="group" aria-label="Ракурсы модели">
        {views.map(option => <Button key={option.id} type="button" variant={view === option.id ? 'filled' : 'default'}
          aria-pressed={view === option.id} onClick={() => changeView(option.id)}>{option.label}</Button>)}
        <Button type="button" variant="default" leftSection={<Focus size={16} aria-hidden="true" />}
          onClick={fitView}>Вписать модель</Button>
        <Button type="button" variant="default" leftSection={snapshotIcon} {...snapshotButtonProps}>Сохранить снимок PNG</Button>
      </SimpleGrid>
    </Stack>}
    {presentationControls}
    {areaTools}
    {!fullscreenPanel && (canToggleWalls || fasteners.length > 0 || credits.length > 0) &&
      <Stack component="section" gap={6} aria-labelledby={`${panelId}-model`}>
        <Text component="h4" size="sm" fw={650} id={`${panelId}-model`}>Модель</Text>
        <MantineGroup gap={6}>
          {canToggleWalls && <Button type="button" variant="default" onClick={toggleWalls}>{wallsVisible ? 'Скрыть стены' : 'Показать стены'}</Button>}
          {fasteners.length > 0 && <Button type="button" className="fastener-highlight-button" variant={highlightFasteners ? 'filled' : 'default'}
            aria-pressed={highlightFasteners} onClick={toggleFasteners}>Подсветить крепёж</Button>}
          {credits.length > 0 && <Button type="button" variant="default" onClick={() => {
            if (!host) closePanel();
            setCreditsOpen(true);
          }}>Модели и лицензии</Button>}
        </MantineGroup>
      </Stack>}
    {(!fullscreenPanel || !auxiliaryOnly) && renderTools('view', host)}
    {!auxiliaryOnly && <Button type="button" variant="subtle" onClick={openShortcutHelp}>Все клавиши</Button>}
  </Stack>;
  const motionTools = <Stack gap="sm">
    {motions.length > 0 && <Button type="button" variant="default" onClick={toggleAllMotions}>{allOpen ? 'Закрыть всё' : 'Открыть всё'}</Button>}
    {renderTools('motion')}
  </Stack>;
  const activeToolsTab = removedToolsTab ? 'view' : toolsTab;
  const availableRoleTools = compactWorkspace ? roleToolSections.filter(section => compactActions?.[section]) : [];
  const partTreeContents = <div className="part-options scrollable">
    {(compactWorkspace || desktopChrome) && <Stack gap={4} mb="xs" className="viewer-compact-details">
      <Text size="sm" c="dimmed">{count(parts.length, 'деталь', 'детали', 'деталей')}</Text>
      {compactWorkspace && modelDimensions}
      {compactWorkspace && hidden.size > 0 && <Button type="button" variant="default" onClick={restoreHidden}>Вернуть скрытые ({hidden.size})</Button>}
    </Stack>}
    <PartTree scene={scene} compact={compact} selected={selected} visible={visibleParts} hiddenParts={hidden}
      hiddenGroups={hiddenGroups} hiddenEnvironment={hiddenEnvironment} onSelect={selectTreePart}
      onPartVisibility={showPart} onGroupVisibility={showGroup} />
  </div>;
  const layerControls = hideControlsVisible && <>
    {canBatchHide && <Stack gap={6} mb={6}>
      <SimpleGrid type={wideHideControls ? 'container' : 'media'}
        cols={canHideGroups ? wideHideControls ? { base: 1, '19.5rem': 2 } : 2 : 1} spacing={6}>
        <Button ref={choosePartsButton} type="button" variant="default" px={wideHideControls ? 8 : undefined}
          onClick={() => startHideSelection()}>Несколько деталей</Button>
        {canHideGroups && <Button type="button" variant={showGroupChoices ? 'filled' : 'default'}
          px={wideHideControls ? 8 : undefined}
          aria-pressed={showGroupChoices} onClick={() => setShowGroupChoices(value => !value)}>Блоки и группы</Button>}
      </SimpleGrid>
      {canHideGroups && showGroupChoices ? <>
        <NativeSelect label="Блок из модели" value=""
          data={[{ value: '', label: 'Выбрать по названию…', disabled: true }, ...groupChoices]}
          onChange={event => {
            const id = event.currentTarget.value;
            if (id) startHideSelection('groups', id);
          }} />
        <Button type="button" variant="default" onClick={() => startHideSelection('groups')}>Выбрать на модели</Button>
        <Text size="xs" c="dimmed">Касание выбирает ближайшую группу. Целый блок можно выбрать по названию.</Text>
      </> : <Text size="xs" c="dimmed">Касайтесь деталей на модели. Повторное касание снимает отметку.</Text>}
      {quickHide && <>
        <Button type="button" variant="default" disabled={!quickHide.facades.length}
          onClick={event => hideQuickParts(quickHide.facades, event.detail !== 0)}>
          Скрыть фасады{quickHide.facades.length > 0 && ` · ${quickHide.facades.length}`}
        </Button>
        <TextInput className="viewer-back-thickness" label="Задние стенки: толщина до" type="number"
          inputMode="decimal" min={0.1} max={100} step={0.1} value={backThickness}
          rightSection={<Text size="xs" c="dimmed">мм</Text>} rightSectionPointerEvents="none"
          onChange={event => setBackThickness(event.currentTarget.value)} />
        <Button type="button" variant="default" disabled={!quickHide.backs.length}
          onClick={event => hideQuickParts(quickHide.backs, event.detail !== 0)}>
          Скрыть задние стенки{quickHide.backs.length > 0 && ` · ${quickHide.backs.length}`}
        </Button>
        <Accordion className="viewer-hide-criteria" variant="contained">
          <Accordion.Item value="criteria">
            <Accordion.Control>Какие детали скрываются</Accordion.Control>
            <Accordion.Panel>
              <Text size="xs">Фасады и двери, включая рамочные профили, стёкла и заполнения фасадных блоков.</Text>
              <Text size="xs" mt={4}>Задние стенки, задники, ЗС, ХДФ и ДВП учитываются до указанной толщины включительно.</Text>
            </Accordion.Panel>
          </Accordion.Item>
        </Accordion>
      </>}
      <Button type="button" variant="default" disabled={!hiddenCount} onClick={event => {
        choosePartsButton.current?.focus({ preventScroll: event.detail !== 0 });
        restoreHideTools();
      }}>Показать скрытое</Button>
      {(canHideGroups || hidden.size > 0) && <Text size="xs" c="dimmed" role="status">
        Скрыто деталей: {hidden.size}{canHideGroups && ` · блоков и групп: ${hiddenGroups.size}`}
      </Text>}
    </Stack>}
    {presentGroups.map(group => <Checkbox key={group} className="layer-option" size={compact ? 'sm' : 'xs'}
      label={groupNames[group]} checked={groups[group]} {...drawerEscape} onChange={event => showCategory(group, event.currentTarget.checked)} />)}
    {!!scene.groups?.length && <div className="assembly-layers">{scene.groups.map(group => <Checkbox key={group.id}
      className="layer-option" size={compact ? 'sm' : 'xs'} label={group.name} checked={!hiddenGroups.has(group.id)}
      {...drawerEscape} onChange={event => showGroup(group.id, event.currentTarget.checked)} />)}</div>}
  </>;
  const desktopHideControls = desktopHideVisible && <Stack component="section" id={desktopHideId} aria-labelledby={desktopHideId + '-title'}
    gap={6} ref={attachDesktopHide} onKeyDown={escapeDesktopHide}>
    <MantineGroup justify="space-between" wrap="nowrap">
      <Text component="h3" size="sm" fw={650} id={desktopHideId + '-title'}>Скрыть</Text>
      <ActionIcon type="button" variant="subtle" aria-label="Закрыть настройки скрытия" title="Закрыть настройки скрытия"
        onClick={closeDesktopHide}><X size={16} aria-hidden="true" /></ActionIcon>
    </MantineGroup>
    {layerControls}
  </Stack>;
  const panelContents = panel === 'groups' ? <div className="layer-options scrollable">{layerControls}</div> :
    panel === 'parts' ? partTreeContents : panel === 'tools' ? compactWorkspace || fullscreenToolTabs ?
      <ModelToolTabs sections={[...(auxiliaryOnly ? auxiliaryToolSections : viewerToolSections), ...availableRoleTools]}
        value={activeToolsTab} viewTab={defaultToolsTab} surface={compactWorkspace ? 'drawer' : 'fullscreen'} onChange={value => {
          setToolsTab(value);
          if (value !== 'view') finishPanelArea();
        }}>
        {!auxiliaryOnly && <Tabs.Panel value="ruler" pt="sm">{renderTools('ruler')}</Tabs.Panel>}
        <Tabs.Panel value="view" pt="sm">{renderViewTools(undefined, fullscreenToolTabs)}</Tabs.Panel>
        {!auxiliaryOnly && <Tabs.Panel value="motion" pt="sm">{motionTools}</Tabs.Panel>}
        {availableRoleTools.map(section => <Tabs.Panel key={section} value={section} pt="sm">
          {compactActions?.[section]?.(closePanel, getToolsTrigger)}
        </Tabs.Panel>)}
      </ModelToolTabs> : <Stack gap="md">
    {!auxiliaryOnly && renderTools()}
    {presentationControls}
    {areaTools}
    {fullscreen.active && motions.length > 0 && <Button type="button" variant="default" onClick={toggleAllMotions}>
      {allOpen ? 'Закрыть всё' : 'Открыть всё'}
    </Button>}
  </Stack> : null;

  const selectedGroupLabels = selectedGroupPaths && <Text className="viewer-hide-group-path" size="xs" lineClamp={2}
    title={selectedGroupPaths} data-viewport-obstacle>{selectedGroupPaths}</Text>;
  const hideActions = hideSelection ? <Stack className="viewer-hide-selection" gap={6} role="group"
    aria-label={hideSelection.kind === 'groups' ? 'Выбор блоков и групп для скрытия' : 'Выбор деталей для скрытия'} data-viewport-obstacle>
    {!compactWorkspace && selectedGroupLabels}
    {!compactWorkspace && hideSelection.kind === 'parts' && <Text size="xs">Отметьте детали на модели. Повторное нажатие снимает отметку.</Text>}
    <MantineGroup gap={6} justify="space-between">
      <Text size="sm" role="status">{hideSelection.kind === 'groups' ? 'Групп' : 'Выбрано'}: {hideSelection.ids.size}</Text>
      <MantineGroup gap={6}>
        <Button type="button" size="sm" disabled={!hideSelection.ids.size} onClick={confirmHideSelection}>Скрыть</Button>
        <Button type="button" size="sm" variant="default" onClick={cancelHideSelection}>Отмена</Button>
      </MantineGroup>
    </MantineGroup>
  </Stack> : !areaActive && canBatchHide && hiddenCount > 0 ? <Button type="button" size="sm" variant="default" className="viewer-restore-hidden"
    data-viewport-obstacle onClick={() => { restoreHideTools(); focusViewport(); }}>
    Показать скрытое · {hiddenCount}
  </Button> : null;

  const areaActions = areaTotal && <MantineGroup className="viewer-panel-area-actions" gap={6} wrap="nowrap"
    role="group" aria-label="Расчёт площади панелей" data-viewport-obstacle>
    <Text size="sm" role="status">
      {squareMetres(areaTotal.areaMm2)}<span className="viewer-panel-area-separator"> · </span>
      <span className="viewer-panel-area-count">панелей: {areaTotal.count}</span>
    </Text>
    {compactWorkspace ? <ActionIcon type="button" size={44} variant="default" aria-label="Сбросить" title="Сбросить"
      disabled={!areaTotal.count} onClick={resetPanelArea}><RotateCcw size={17} aria-hidden="true" /></ActionIcon>
      : <Button type="button" size="sm" variant="default" disabled={!areaTotal.count} onClick={resetPanelArea}>Сбросить</Button>}
    <Button type="button" size="sm" onClick={() => { finishPanelArea(); focusViewport(); }}>Готово</Button>
  </MantineGroup>;
  const measurementFeedback = rulerActive && <ViewerMeasurement points={points} focusRef={rulerFeedback}
    onClear={() => setMeasurement(undefined)} onClose={closeRuler} />;
  const modelInfo = hasParts && (!desktopChrome || !sharedDesktopTools && hidden.size > 0 ||
    suspension > 1 || showOverallDimensions && size) && <div className="model-info" data-viewport-obstacle>
    <div className="model-stats">
      {!desktopChrome && <Button ref={detailsButton} className="details-button" variant="default" size="compact-sm"
        leftSection={<ListFilter size={15} aria-hidden="true" />} type="button" aria-expanded={panel === 'parts'}
        aria-controls={panel === 'parts' ? panelId : undefined} aria-haspopup={compact ? 'dialog' : undefined}
        onClick={() => setMenu(panel === 'parts' ? undefined : 'parts')}>
        {count(parts.length, 'деталь', 'детали', 'деталей')}
      </Button>}
      {!sharedDesktopTools && hidden.size > 0 &&
        <Button className="viewer-restore-hidden" variant="subtle" size="compact-sm" type="button"
          onClick={restoreHidden}>Вернуть скрытые ({hidden.size})</Button>}
      {modelDimensions}
    </div>
  </div>;
  const compactToolsIcon = <MenuIcon size={17} aria-hidden="true" />;
  const compactToolsIconOnly = areaActive || canBatchHide && hiddenCount > 0;

  return <div className={`model-body${compactWorkspace ? ' model-body-compact' : ''}${desktopChrome ? ' model-body-desktop-tools' : ''}${fullscreen.active ? ' model-body-fullscreen' : ''}`}
    onKeyDown={handleViewerKey}>
    {snapshot === 'capturing' && <VisuallyHidden role="status">Готовим снимок PNG…</VisuallyHidden>}
    {snapshot === 'ready' && <VisuallyHidden role="status">Снимок PNG готов.</VisuallyHidden>}
    {!auxiliaryOnly && sharedDesktopTools && desktopTools?.hosts.ruler && createPortal(renderTools('ruler', desktopTools.hosts.ruler), desktopTools.hosts.ruler)}
    {sharedDesktopTools && desktopTools?.hosts.view && createPortal(desktopHideControls || renderViewTools(desktopTools.hosts.view), desktopTools.hosts.view)}
    {!auxiliaryOnly && sharedDesktopTools && desktopTools?.hosts.motion && createPortal(motionTools, desktopTools.hosts.motion)}
    {!auxiliaryOnly && shortcutHelp && <Dialog title="Все клавиши" onClose={() => setShortcutHelp(false)}>
      <Stack gap="xs">
        {viewerShortcuts.map(({ action, key, russian, shift, label }) => <MantineGroup key={action} justify="space-between">
          <Text size="sm">{label}</Text>
          <Kbd>{shift ? 'Shift + ' : ''}{key.toUpperCase()} / {shift ? 'Shift + ' : ''}{russian.toUpperCase()}</Kbd>
        </MantineGroup>)}
      </Stack>
    </Dialog>}
    {arRevision === revision.id && arContext && <Suspense fallback={<div className="cad-status" role="status">Загружаем примерку AR…</div>}>
      <ArPlacementDialog key={revision.id} context={arContext}
        number={revision.number} onClose={() => setArRevision(undefined)} focusAfterClose={getArOrigin} />
    </Suspense>}
    {!compactWorkspace && !desktopChrome && hasParts && (canToggleWalls || motions.length > 0) && <div className="model-commands">
      {canToggleWalls && <Button variant="default" size="compact-sm" type="button"
        leftSection={<BrickWall size={16} aria-hidden="true" />} onClick={toggleWalls}>
        {wallsVisible ? 'Скрыть стены' : 'Показать стены'}
      </Button>}
      {motions.length > 0 && <Button className="motion-all" variant="default" size="compact-sm" type="button"
        leftSection={allOpen ? <DoorClosed size={16} aria-hidden="true" /> : <DoorOpen size={16} aria-hidden="true" />} onClick={toggleAllMotions}>
        {allOpen ? 'Закрыть всё' : 'Открыть всё'}
      </Button>}
    </div>}
    {motionStatus}
    <div className="viewport">
      <div className="viewport-host" ref={cameraHost} aria-label="Интерактивная 3D-модель" tabIndex={0} onPointerDown={focusViewport}
        data-model-phase={viewer.phase}
        data-model-revision={revision.id} data-rendered-parts={viewer.parts} data-selected-part={selected} data-camera-view={view}
        data-filter-visible-parts={visibleParts.size}
        data-explosion-percent={explosion}
        data-measurement-active={rulerActive}
        data-placement-tool={placementMode}
        data-wall-tool={canDrawWalls ? wallActive && view === 'top' ? 'drawing' : 'view' : undefined} />
      <canvas className="dimension-canvas" ref={dimensionsOverlay} aria-hidden="true" />
      {(viewer.phase === 'preview' || viewer.phase === 'loading') && <div className="viewport-load" role="status"><LoaderCircle size={14} className="spin" />Загружаем полную 3D-модель…</div>}
      {viewer.phase === 'limited' && <div className="viewport-load"><span role="status"><TriangleAlert size={14} />Упрощённая модель</span>
        {glbUrl && <Button type="button" size="compact-xs" variant="subtle"
          onClick={() => controller.current?.loadFullModel()}>Повторить загрузку</Button>}</div>}
      {!wallActive && placementStatus && <p className="viewer-placement-status" role="status"
        data-placement-valid={placementStatus.valid} data-placement-wall={placementStatus.wallId}>{placementStatus.label}</p>}
      {compactWorkspace && hasSceneObjects ? <MantineGroup className="viewer-compact-top-actions" gap={6} wrap="nowrap">
        {viewportActions}
        {fullscreenControl}
      </MantineGroup> : desktopChrome && hasSceneObjects ? <Stack className="viewer-desktop-top-actions" align="flex-end" gap={6}
        data-viewport-obstacle>
        {fullscreenControl}
        {viewportActions}
      </Stack> : viewportActions}
      {desktopChrome && hasParts && <Button ref={detailsButton} className="details-button viewer-structure-trigger"
        type="button" size="compact-sm" variant="default" aria-expanded={desktopTreeOpen}
        leftSection={<ListTree size={16} aria-hidden="true" />}
        aria-controls={desktopTreeOpen ? desktopTreeId : undefined} data-viewport-obstacle
        onClick={() => setDesktopTreeChoice(!desktopTreeOpen)} onKeyDown={escapeDesktopTree}>Структура модели</Button>}
      {desktopTreeOpen && <div ref={attachDesktopTree} id={desktopTreeId} role="group" aria-labelledby={desktopTreeId + '-title'}
        className="viewer-popover part-popover" data-viewport-obstacle onKeyDown={escapeDesktopTree}>
        <h3 id={desktopTreeId + '-title'}>{panelTitles.parts}</h3>
        {partTreeContents}
      </div>}
      {(compactWorkspace || desktopChrome) && hasSceneObjects && <ActionIcon.Group
        orientation={compactWorkspace && shortTouchLandscape ? 'horizontal' : 'vertical'}
        className={`viewer-quick-actions${desktopChrome ? ' viewport-toolbar viewer-desktop-actions' : ''}${desktopChrome && viewportActions ? ' viewer-desktop-actions-with-utilities' : ''}`}
        role="group" aria-label="Быстрые действия 3D" data-viewport-obstacle>
        <ActionIcon type="button" size={edgeSize} variant="default" aria-label="Приблизить" title="Приблизить"
          onClick={() => controller.current?.zoomBy(1.2)}><Plus size={18} aria-hidden="true" /></ActionIcon>
        <ActionIcon type="button" size={edgeSize} variant="default" aria-label="Отдалить" title="Отдалить"
          onClick={() => controller.current?.zoomBy(1 / 1.2)}><Minus size={18} aria-hidden="true" /></ActionIcon>
        {hasParts && motions.length > 0 && <ActionIcon type="button" size={edgeSize} variant="default"
          aria-label={allOpen ? 'Закрыть все блоки' : 'Открыть все блоки'} title={allOpen ? 'Закрыть все блоки' : 'Открыть все блоки'}
          onClick={toggleAllMotions}>{allOpen ? <DoorClosed size={18} aria-hidden="true" /> : <DoorOpen size={18} aria-hidden="true" />}</ActionIcon>}
        {hasParts && <ActionIcon type="button" size={edgeSize} variant={presentation.partNumbers ? 'filled' : 'default'}
          aria-label="Номера деталей" title="Номера деталей" aria-pressed={presentation.partNumbers}
          onClick={() => setPresentation(previous => ({ ...previous, partNumbers: !previous.partNumbers }))}>
          <Hash size={18} aria-hidden="true" />
        </ActionIcon>}
        {xrayControl}
        {compactWorkspace && hasParts && <ActionIcon ref={detailsButton} className="details-button" type="button" size={edgeSize} variant="default"
          aria-label="Детали редакции" title="Поиск детали" aria-haspopup="dialog" aria-expanded={panel === 'parts'}
          aria-controls={panel === 'parts' ? panelId : undefined}
          onClick={() => setMenu(panel === 'parts' ? undefined : 'parts')}><Search size={18} aria-hidden="true" /></ActionIcon>}
        {hasParts && <ActionIcon ref={layersButton} className="layers-button" type="button" size={edgeSize} variant={desktopHideVisible ? 'filled' : 'default'}
          aria-label={canBatchHide ? 'Скрыть' : 'Группы деталей'} title={canBatchHide ? 'Скрыть' : 'Видимость объектов'}
          aria-haspopup={compactWorkspace ? 'dialog' : undefined} aria-expanded={hideControlsVisible}
          aria-controls={desktopHideVisible ? desktopHideId : panel === 'groups' ? panelId : undefined}
          onClick={toggleHideControls}>
          {canBatchHide ? <EyeOff size={18} aria-hidden="true" /> : <Layers3 size={18} aria-hidden="true" />}
        </ActionIcon>}
        {desktopChrome && fullscreen.active && !plannerEditing && <ActionIcon ref={toolsButton} className="viewer-tools-trigger" type="button" size={edgeSize}
          variant={panel === 'tools' ? 'filled' : 'default'} aria-label="Инструменты 3D" title="Инструменты 3D"
          aria-expanded={panel === 'tools'} aria-controls={panel === 'tools' ? panelId : undefined}
          onClick={toggleTools}><SlidersHorizontal size={17} aria-hidden="true" /></ActionIcon>}
      </ActionIcon.Group>}
      {!compactWorkspace && !desktopChrome && <div className="viewport-toolbar">
        {cameraInToolbar && cameraPresets}
        {hasSceneObjects && <div className="view-tools">
          {xrayControl}
          {credits.length > 0 && <ActionIcon size={edgeSize} variant="subtle" type="button" aria-label="Модели и лицензии" title="Модели и лицензии"
            onClick={() => setCreditsOpen(true)}><BookOpen size={16} aria-hidden="true" /></ActionIcon>}
          {canShowDimensions && <ActionIcon size={edgeSize} variant={dimensions ? 'filled' : 'subtle'} type="button"
            aria-label="Размеры" aria-pressed={dimensions} title="Размеры" onClick={() => setDimensions(visible => !visible)}>
            <Ruler size={16} aria-hidden="true" />
          </ActionIcon>}
          {hasParts && <ActionIcon ref={layersButton} size={edgeSize} variant={panel === 'groups' ? 'filled' : 'subtle'}
            type="button" className="layers-button" aria-expanded={panel === 'groups'}
            aria-controls={panel === 'groups' ? panelId : undefined} aria-haspopup={compact ? 'dialog' : undefined}
            aria-label="Группы деталей" title="Группы деталей" onClick={() => setMenu(panel === 'groups' ? undefined : 'groups')}>
            <Layers3 size={16} aria-hidden="true" />
          </ActionIcon>}
          {fasteners.length > 0 && <ActionIcon size={edgeSize} variant={highlightFasteners ? 'filled' : 'subtle'}
            type="button" className="fastener-highlight-button" aria-pressed={highlightFasteners}
            aria-label="Подсветить крепёж" title="Подсветить крепёж" onClick={toggleFasteners}>
            <Wrench size={16} aria-hidden="true" />
          </ActionIcon>}
          {!plannerEditing && <ActionIcon ref={toolsButton} size={edgeSize} variant={panel === 'tools' ? 'filled' : 'subtle'}
            type="button" className="viewer-tools-trigger" aria-expanded={panel === 'tools'}
            aria-controls={panel === 'tools' ? panelId : undefined} aria-haspopup={compact ? 'dialog' : undefined}
            aria-label="Инструменты 3D" title="Инструменты 3D" onClick={toggleTools}>
            <SlidersHorizontal size={16} aria-hidden="true" />
          </ActionIcon>}
          {hasParts && <ActionIcon size={edgeSize} type="button" variant="subtle" title="Все клавиши" aria-label="Все клавиши"
            onClick={openShortcutHelp}><Keyboard size={16} aria-hidden="true" /></ActionIcon>}
          {fullscreenControl}
        </div>}
      </div>}
      {draftLength !== undefined && draftLength > 0 && <div className="wall-editor-length">
        {wallLengthInput !== undefined ? <form onSubmit={event => {
          event.preventDefault();
          if (manualLength === undefined) return;
          wallEditor?.onSetLength(manualLength);
          setWallLengthInput(undefined);
        }} onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault(); event.stopPropagation(); setWallLengthInput(undefined);
          }
        }}>
          <TextInput autoFocus size="xs" w={96} aria-label="Длина стены, см" inputMode="decimal" value={wallLengthInput}
            rightSection={<Text component="span" size="xs" c="dimmed" aria-hidden="true">см</Text>} rightSectionPointerEvents="none"
            onFocus={event => event.currentTarget.select()} onChange={event => setWallLengthInput(event.currentTarget.value)} />
          <Button type="submit" variant="default" size="compact-sm" disabled={manualLength === undefined}>Применить длину</Button>
        </form> : <Button type="button" variant="default" size="compact-sm" aria-label="Задать точную длину стены"
          leftSection={<Ruler size={15} aria-hidden="true" />}
          title="Задать точную длину стены (Enter)" onClick={() => setWallLengthInput(centimetreInput(draftLength))}>
          {wallCentimetres(draftLength)} см
        </Button>}
      </div>}
      {typeof menu === 'object' && menuPart && <PartActions part={menuPart} point={menu.point} touch={menu.touch} compact={compact} motion={menuMechanism}
        warning={menuMechanism && warnings.get(menuMechanism.id)} open={!!menuMechanism && isOpen(menuMechanism)} onHide={() => hidePart(menuPart.id)} onToggle={() => { if (menuMechanism) toggle(menuMechanism); }}
        onPlannerSettings={mayEditBlock ? () => { setMenu(undefined); setSelected(menuPart.id); plannerPartSettings?.onEdit(menuPart); } : undefined}
        onMaterial={mayEditMaterial ? () => editMaterial(menuPart) : undefined}
        onComment={reviewComment?.onCreate ? () => commentOnPart(menuPart) : undefined} />}
      {creditsOpen && <Dialog title="Модели и лицензии" onClose={() => setCreditsOpen(false)}>
        <div className="stack-form">
          <ul className="catalog-credit-list">
            {credits.map(group => <li key={group.id}>
              <strong>{group.name}</strong>
              <p>{group.properties?.author}</p>
              {group.properties?.licenseUrl?.startsWith('https://') && <a href={group.properties.licenseUrl} target="_blank" rel="noreferrer">{group.properties.license}</a>}
              {group.properties?.sourceUrl?.startsWith('https://') && <a href={group.properties.sourceUrl} target="_blank" rel="noreferrer">Исходная модель</a>}
            </li>)}
          </ul>
          <p className="muted">Конвертация в GLB выполнена PERO.</p>
        </div>
      </Dialog>}
      {!reviewAppearance && decorPart && <DecorPanel part={decorPart} material={scene?.materials.find(item => item.id === decorPart.materialId)}
        pending={pending} targetDecor={pending.get(decorPart.id)}
        projectId={projectId} baseRevisionId={revision.id} onPick={item => pickDecor(decorPart.id, item)}
        onDiscard={closeDecor} onSubmitted={commitDecor} />}
      {activeWarnings.length > 0 && <div className="movement-warnings scrollable" role="status">{activeWarnings.map(motion => <div className="movement-warning" key={motion.id}><TriangleAlert size={15} /><span>{warnings.get(motion.id)}</span></div>)}</div>}
      {panel && (compact ? <Drawer opened position="bottom" title={panelTitle} onClose={closePanel}
        closeOnEscape={false} returnFocus={false} closeButtonProps={{ 'aria-label': 'Закрыть', ...drawerEscape }}
        overlayProps={{ backgroundOpacity: .48 }}
        classNames={{ content: `viewer-panel-drawer scrollable${compactWorkspace ? ' viewer-compact-panel' : ''}` }}
        attributes={{ content: { id: panelId, ...drawerEscape } }} onKeyDown={event => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          closePanel();
        }}>
        {panelContents}
      </Drawer> : <div ref={panelPopover} id={panelId} role="group" aria-labelledby={`${panelId}-title`} data-viewport-obstacle={desktopChrome || undefined}
        className={`viewer-popover ${panel === 'parts' ? 'part-popover' : panel === 'tools' ? 'viewer-tools-popover scrollable' :
          canBatchHide ? 'viewer-hide-popover' : ''}`}>
        <h3 id={`${panelId}-title`}>{panelTitle}</h3>
        {panelContents}
      </div>)}
      <div className="viewport-footer">
        {snapshot === 'failed' && <Text size="xs" role="alert" className="form-error">Не удалось сохранить снимок PNG.</Text>}
        {sharedDesktopTools && measurementFeedback}
        {compactWorkspace && selectedGroupLabels}
        {!compactWorkspace && hideActions}
        {!compactWorkspace && areaActions}
        {!cameraInToolbar && cameraPresets}
        {part && <div className="selected-part" aria-live="polite">
          <div className="selected-label"><i style={{ background: material?.color }} /><div>
            <strong>{part.name}</strong><span>{[module?.name, groupName, material?.name].filter(Boolean).join(' · ')}</span>
          </div></div>
          <span className="part-measures">{part.max.map((value, index) => millimetres(value - part.min[index])).join(' × ')} мм</span>
          {mechanism && !plannerEditing && <Button type="button" size="compact-xs" variant="default"
            h={compact ? 44 : 30} miw={44} px={8} style={{ flexShrink: 0 }} onClick={() => {
              dismissMenu();
              toggle(mechanism);
            }}>{isOpen(mechanism) ? 'Закрыть' : 'Открыть'}</Button>}
          <ActionIcon size={30} variant="subtle" type="button" title="Скрыть деталь" aria-label="Скрыть деталь"
            onClick={() => hidePart(part.id)}><EyeOff size={17} aria-hidden="true" /></ActionIcon>
        </div>}
        <div className="viewport-help"><Mouse size={16} />{wallActive && view === 'top' ? <>
          <span>Щелчок — вершина · Колесо — масштаб</span><span className="touch-help">Касание — вершина · Перетаскивание — черновик</span>
        </> : placementMode === 'catalog' ? <>
          <span>Щелчок — разместить · Esc — отменить</span><span className="touch-help">Коснитесь пола, чтобы разместить</span>
        </> : placementMode === 'move' ? <>
          <span>Перетаскивание — перенос · Щелчок — деталь</span><span className="touch-help">Перетащите объект · Два пальца — камера</span>
        </> : auxiliaryOnly ? <><span>Колесо — масштаб</span><span className="touch-help">Перетаскивание — вращение</span></>
          : <><span>Щелчок — деталь · Колесо — масштаб</span><span className="touch-help">Касание — деталь · Перетаскивание — вращение</span></>}</div>
        {sharedDesktopTools && modelInfo}
      </div>
    </div>
    {!sharedDesktopTools && measurementFeedback}
    {hasSceneObjects && (compactWorkspace ? <div className="viewer-compact-actions">
      {hideActions}
      {areaActions}
      <Button ref={toolsButton} className="viewer-tools-trigger"
        type="button" size="sm" variant="default" leftSection={compactToolsIconOnly ? undefined : compactToolsIcon}
        aria-label="Меню инструментов 3D" aria-haspopup="dialog" disabled={plannerEditing}
        aria-expanded={panel === 'tools'} aria-controls={panel === 'tools' ? panelId : undefined}
        onClick={toggleTools}>{compactToolsIconOnly ? compactToolsIcon : 'Инструменты 3D'}</Button>
    </div> : !sharedDesktopTools && modelInfo)}
  </div>;
}
