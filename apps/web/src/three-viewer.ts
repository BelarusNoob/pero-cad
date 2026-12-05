import * as T from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { millimetres } from './format';
import { bounds, cameraDirection, floorY, groupHierarchy, partGroup, sceneParts, viewerDepthSign } from './geometry';
import type { View } from './geometry';
import { displayPartNumber, fastenerPartIds } from './part-tree';
import { pero, selectionColors } from './pero-colors';
import { plannerCatalogDragType } from './planner-placement-editor-types';
import type { PlacementEditor, PlacementHint } from './planner-placement-editor-types';
import { createPlacementGesture } from './planner-placement-gesture';
import { createPlacementOverlay, placementKey } from './planner-placement-overlay';
import type { WallEditor } from './planner-wall-editor-types';
import { effectiveReviewZoom, frameHalfHeight, restoreReviewFraming, reviewCameraFitsModel, reviewPerspectiveFov } from './review-camera';
import type { ProjectionFrame, ReviewCamera } from './review-camera';
import { createReviewMaterials, editableReviewParts, meshTextureSpace, panelTextureSpace } from './review-materials';
import type { ReviewMesh, ReviewSurfaceTexture } from './review-materials';
import { createScenePreview } from './scene-preview';
import type { Motion, Part, Scene, Vec2, Vec3 } from './types';
import { createViewerAuxiliary } from './viewer-auxiliary';
import { bindExplosion, planExplosion } from './viewer-explosion';
import { drawViewerMeasurements, nearestLabelCenter } from './viewer-measurement-overlay';
import type { ScreenRect, ScreenSegment } from './viewer-measurement-overlay';
import { perspectiveLinePoint, snapLineMeasurement, snapMeasurement } from './viewer-measurements';
import type { ViewerMeasurementOptions } from './viewer-measurements';
import { MotionPlayer } from './viewer-motion';
import type { MotionTargets } from './viewer-motion';
import { packedModelBounds } from './viewer-motion-bounds';
import { createViewerOpaqueBatches, opaqueBatchSourceLayer } from './viewer-opaque-batches';
import type { ViewerOpaqueBatches } from './viewer-opaque-batches';
import { createViewerOutlineBatches } from './viewer-outline-batches';
import type { ViewerOutlineBatches } from './viewer-outline-batches';
import { createViewerNumberOcclusion } from './viewer-number-occlusion';
import { drawViewerPartNumbers, numberFitsViewport } from './viewer-part-numbers';
import type { ViewerPartNumberCandidate } from './viewer-part-numbers';
import { createViewerRayCandidates } from './viewer-ray-candidates';
import { createViewerSection } from './viewer-section';
import { createViewerShadows } from './viewer-shadows';
import { createViewerSurfaceTextures } from './viewer-surface-textures';
import { disposeScene, isPrimaryGlbPrimitive, loadLocalGlb, loadReviewTexture, readGlbNativeEdges } from './three-assets';
import type { CameraAngle, GlbNativeEdges } from './three-assets';
import { createWallEditorOverlay, floorPointAt, wallCentimetres, wallLengthMm } from './wall-editor-overlay';

export type { ViewerMeasurementOptions, ViewerMeasurementPoint } from './viewer-measurements';

type Group = ReturnType<typeof partGroup>;
export type PanelStyle = 'wire' | 'white' | 'color' | 'xray';

export interface ViewerDisplayPreferences {
  outlines: boolean;
  grid: boolean;
  textures: boolean;
  shadows: boolean;
  partNumbers: boolean;
}

export const viewerDisplayDefaults: Readonly<ViewerDisplayPreferences> = {
  outlines: true, grid: true, textures: true, shadows: false, partNumbers: false,
};

export interface DisplayOptions {
  groups: Record<Group, boolean>;
  hiddenGroups: Set<string>;
  hidden: Set<string>;
  selected?: string;
  dimensions: boolean;
  dark: boolean;
  panelStyle: PanelStyle;
  motionTargets: MotionTargets;
  presentation?: ViewerDisplayPreferences;
  auxiliaryObjectsVisible?: boolean;
}

interface PartMesh extends ReviewMesh {
  anchor: T.Object3D;
  edges?: T.LineSegments<T.BufferGeometry, T.LineBasicMaterial>;
  nativeOutline?: T.BufferGeometry | null;
  fastenerWireframe?: T.Mesh;
}

interface PartLine {
  id: string;
  anchor: T.Object3D;
  line: T.LineSegments;
  original: T.Material | T.Material[];
}

type NumberAnchor = {
  object: T.Mesh | T.LineSegments;
  center: T.Vector3;
  label: ViewerPartNumberCandidate;
};
type NumberLayer = { context: CanvasRenderingContext2D; obstacles: ScreenRect[] };
type NumberOcclusionPass = {
  hidden: Set<string>;
  tested: Set<string>;
  partialDrawn: boolean;
  nextClipped: number;
  clippedBounds?: ScreenRect;
  nextSample: number;
  clippedLabels: ViewerPartNumberCandidate[];
  clippedObstacles: readonly ScreenRect[];
};

export interface ViewerPick {
  id: string;
  point: Vec2;
  touch: boolean;
  previousPartId?: string;
}

// Позиция контекстного меню: та же система координат, что у ViewerPick.
export interface ViewerContext {
  id: string;
  point: Vec2;
}

// Параметры мгновенной подмены текстуры детали до сохранения новой редакции.
export interface PartPreviewTexture {
  url: string;
  /** Миниатюра декора: грузится мгновенно и показывает замену до прихода полной текстуры. */
  thumbUrl?: string;
  repeatX?: number;
  repeatY?: number;
  rotationDeg?: number;
}

export interface ViewerDimensions {
  size: Vec3;
  bottom: number;
}

export type ViewerPhase = 'loading' | 'preview' | 'ready' | 'limited' | 'failed' | 'unavailable';
export interface ViewerState { phase: ViewerPhase; parts: number }
type FixedMeasurements = { captions: { text: string; box: ScreenRect }[]; strokes: ScreenSegment[]; obstacles: ScreenRect[] };
const noPendingPlacements: readonly PlacementHint[] = [];
const maxFixedLabelOffset = 48;
const tapPairWindowMs = 350;
const tapDistancePx = 8;
const minRayCandidateMeshes = 128;
const opaqueSourceMask = 1 << opaqueBatchSourceLayer;
const numberOcclusionBudgetMs = 1.5;
const maxNumberRaysPerFrame = 24;
const maxClippedBoundsPerFrame = 32;
const maxCachedMotionPoses = 8;
const clippedNumberSamples = [[.5, .5], [.22, .22], [.78, .22], [.22, .78], [.78, .78]] as const;
const xrayOpacity = .22;

function staticModelNode(node: T.Object3D) {
  const { constructor } = node;
  const base = T.Object3D.prototype;
  return (constructor === T.Object3D || constructor === T.Group || constructor === T.Mesh ||
      constructor === T.Line || constructor === T.LineSegments || constructor === T.LineLoop || constructor === T.Points) &&
    !node.animations.length && node.onBeforeRender === base.onBeforeRender && node.onAfterRender === base.onAfterRender &&
    node.updateMatrix === base.updateMatrix && node.updateMatrixWorld === base.updateMatrixWorld &&
    node.updateWorldMatrix === base.updateWorldMatrix;
}

function fixLocalMatrix(node: T.Object3D) {
  node.updateMatrix();
  node.matrixAutoUpdate = false;
}

function releaseViewerContext(context: WebGL2RenderingContext) {
  if (context.isContextLost()) return;
  const extension = context.getExtension('WEBGL_lose_context');
  if (!extension) return;
  // Очистка отсоединённого холста даёт WebKit кадр, для которого он сигнализирует завершение команд.
  context.clear(context.COLOR_BUFFER_BIT);
  const fence = context.fenceSync(context.SYNC_GPU_COMMANDS_COMPLETE, 0);
  if (!fence) return;

  // Сброс контекста в SwiftShader может синхронно ждать уже отправленные кадры.
  context.flush();
  const deadline = performance.now() + 12_000;
  const check = () => {
    const status = context.clientWaitSync(fence, 0, 0);
    if (status === context.TIMEOUT_EXPIRED && performance.now() < deadline) {
      setTimeout(check, 50);
      return;
    }
    context.deleteSync(fence);
    if (status === context.ALREADY_SIGNALED || status === context.CONDITION_SATISFIED) extension.loseContext();
  };
  setTimeout(check, 0);
}

export function createViewer(host: HTMLDivElement, overlay: HTMLCanvasElement, scene: Scene, url: string | undefined,
  motions: Motion[], initial: DisplayOptions, onSelect: (pick?: ViewerPick) => boolean | void,
  onDimensions: (dimensions: ViewerDimensions) => void, onState: (state: ViewerState) => void,
  onContext?: (pick?: ViewerContext) => void, preloadedGlb?: ArrayBuffer, initialWallEditor?: WallEditor,
  initialPlacementEditor?: PlacementEditor, onPlacementPreview?: (hint: PlacementHint | undefined) => void,
  allowEmptyScene = false, initialView: View = 'iso') {
  const abort = new AbortController();
  let frameRequest: number | undefined;
  const renderer = new T.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.domElement.setAttribute('aria-hidden', 'true');
  host.append(renderer.domElement);
  const minimumPerspectiveNear = .001;
  const orthographicCamera = new T.OrthographicCamera(-1, 1, 1, -1, .001, 100);
  const perspectiveCamera = new T.PerspectiveCamera(reviewPerspectiveFov, 1, minimumPerspectiveNear, 100);
  let camera: T.OrthographicCamera | T.PerspectiveCamera = orthographicCamera;
  const controls = new OrbitControls(camera, renderer.domElement);
  const coarsePointer = window.matchMedia('(pointer: coarse)').matches;
  controls.enableDamping = !coarsePointer;
  controls.dampingFactor = .1;
  controls.minZoom = .3;
  controls.maxZoom = 4;
  controls.rotateSpeed = .68;
  const world = new T.Scene();
  let reflection: T.WebGLRenderTarget | undefined;
  if (scene.materials.some(material => (material.baseMaterialId ?? material.id) === 'front-mirror-silver-4')) {
    const room = new RoomEnvironment();
    const generator = new T.PMREMGenerator(renderer);
    try {
      reflection = generator.fromScene(room);
      world.environment = reflection.texture;
    } finally {
      room.dispose();
      generator.dispose();
    }
  }
  const modelFrame = new T.Group();
  const depthSign = viewerDepthSign(scene);
  modelFrame.scale.z = depthSign;
  world.add(modelFrame);

  const sourceParts = sceneParts(scene);
  const opaqueFasteners = new Set(fastenerPartIds(sourceParts));
  const explosionPlan = planExplosion(sourceParts);
  const savedRoomWalls = sourceParts.some(part => part.moduleId === 'room-context' && part.role === 'room-wall');
  const sceneBounds = bounds(scene);
  const auxiliaryObjects = scene.auxiliaryObjects;
  const auxiliaryOnly = !sourceParts.length && Boolean(auxiliaryObjects?.length);
  const emptyRoom = !sourceParts.length && !auxiliaryOnly && (Boolean(initialWallEditor) || allowEmptyScene);
  const hasRoomBounds = sceneBounds.size[0] > 0 && sceneBounds.size[2] > 0 &&
    [...sceneBounds.min, ...sceneBounds.max].every(Number.isFinite);
  const { min, max, size } = emptyRoom && !hasRoomBounds ? {
    min: [-2000, 0, -2000] as Vec3, max: [2000, 2800, 2000] as Vec3, size: [4000, 2800, 4000] as Vec3,
  } : sceneBounds;
  const motionPlayer = new MotionPlayer(motions, initial.motionTargets);
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const cadBox = new T.Box3(new T.Vector3(...min).multiplyScalar(.001), new T.Vector3(...max).multiplyScalar(.001));
  const viewerBox = (value: T.Box3) => depthSign === 1 ? value.clone() :
    new T.Box3(new T.Vector3(value.min.x, value.min.y, -value.max.z),
      new T.Vector3(value.max.x, value.max.y, -value.min.z));
  const savedBox = viewerBox(cadBox);
  const cachedMotionBounds = new Map<string, T.Box3>();
  let box = savedBox;
  let dimensions = size;
  const fitBox = viewerBox(motionPlayer.envelope(cadBox, sourceParts));
  const floor = floorY(scene, min[1]) * .001;
  if (auxiliaryOnly) {
    // Вспомогательные объекты задают только опорные точки, включая вырожденный габарит.
    const minimumFrameSize = .5;
    for (const axis of ['x', 'y', 'z'] as const) {
      const padding = Math.max(0, minimumFrameSize - (fitBox.max[axis] - fitBox.min[axis])) / 2;
      fitBox.min[axis] -= padding;
      fitBox.max[axis] += padding;
    }
  } else fitBox.min.y = Math.min(fitBox.min.y, floor);
  const center = fitBox.getCenter(new T.Vector3());
  const fitDiagonal = fitBox.getSize(new T.Vector3()).length();
  // Пять поз шарнира дают дуги до 90°. Их максимальное отклонение от хорды не превышает этот запас.
  const hingeArcPadding = motions.some(motion => motion.tracks.some(track => track.type === 'hinge'))
    ? fitDiagonal * (Math.SQRT2 - 1) / 2 : 0;
  const diameter = Math.max(...size) * .001;
  const gridSize = Math.max(.4, diameter * 1.7);
  const grid = new T.GridHelper(gridSize, 48);
  grid.position.set(center.x, floor - .003, center.z);
  const gridHalf = gridSize / 2;
  const depthBounds = fitBox.clone()
    .expandByPoint(new T.Vector3(center.x - gridHalf, grid.position.y, center.z - gridHalf))
    .expandByPoint(new T.Vector3(center.x + gridHalf, grid.position.y, center.z + gridHalf));
  const depthCenter = depthBounds.getCenter(new T.Vector3());
  const depthHalfSize = depthBounds.getSize(new T.Vector3()).multiplyScalar(.5);
  const cameraForward = new T.Vector3();
  const gridPaint = grid.material as T.LineBasicMaterial;
  gridPaint.transparent = true;
  gridPaint.opacity = .18;
  gridPaint.depthWrite = false;
  world.add(grid);

  const hemisphere = new T.HemisphereLight(0xf3f6ff, 0xbab2a3, 1.83);
  const key = new T.DirectionalLight(0xfff3e7, 2.2);
  const rim = new T.DirectionalLight(0xd8e7ff, .85);
  const fill = new T.DirectionalLight(0xe6edf7, .72);
  key.position.set(-3, 7, 5);
  rim.position.set(4, 1, -3);
  fill.position.set(4, 2, 5);
  world.add(hemisphere, key, rim, fill);
  for (const node of [world, modelFrame, grid, hemisphere, key, rim, fill]) fixLocalMatrix(node);
  const shadowRadius = Math.max(.05, fitDiagonal / 2 + explosionPlan.reach);
  const shadows = createViewerShadows(renderer, world, key, center, floor, shadowRadius, coarsePointer);
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const parents = new Map(scene.groups?.map(group => [group.id, group.parentId]));
  const parts = new Map(sourceParts.map(part => [part.id, { category: partGroup(part, scene), hierarchy: groupHierarchy(parents, part.groupId),
    lines: 'primitive' in part && part.primitive === 'lines' }]));
  const groupPlanes = scene.groupSectionPlanes;
  const section = scene.sectionPlane || groupPlanes?.length
    ? createViewerSection(scene.sectionPlane, modelFrame, world, visibleObject,
      groupPlanes?.length ? { planes: groupPlanes, ancestors: partId => parts.get(partId)?.hierarchy ?? [] } : undefined, requestFrame)
    : undefined;
  if (section) renderer.localClippingEnabled = true;
  const standardEdge = new T.LineBasicMaterial({ color: 0x322e29, transparent: true, opacity: .34 });
  const wireEdge = new T.LineBasicMaterial({ color: 0xb3c5cd, transparent: true, opacity: .62 });
  const initialSelection = selectionColors(initial.dark);
  const selectedEdge = new T.LineBasicMaterial({ color: initialSelection.accent, transparent: true, opacity: .95, toneMapped: false });
  const selectedLine = new T.LineBasicMaterial({ color: initialSelection.accent, toneMapped: false });
  const fastenerEdge = new T.LineBasicMaterial({ color: 0xb95500, transparent: true, opacity: .96, depthWrite: false, toneMapped: false });
  const fastenerWire = new T.MeshBasicMaterial({ color: fastenerEdge.color, wireframe: true, transparent: true,
    opacity: .69, depthWrite: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
  // Постоянный сдвиг сохраняет контур на поверхности, а зависящий от наклона проявляет скрытые линии.
  const panelDepthOffset = { polygonOffset: true, polygonOffsetFactor: 0, polygonOffsetUnits: 1 };
  const selection = new T.MeshStandardMaterial({ color: initialSelection.fill, roughness: .82, emissive: pero[9], ...panelDepthOffset });
  const white = new T.MeshStandardMaterial({ color: 0xe3e7e9, roughness: .82, ...panelDepthOffset });
  const invisible = new T.MeshBasicMaterial({ visible: false });
  const sharedMaterials = new Set<T.Material>([standardEdge, wireEdge, selectedEdge, selectedLine, fastenerEdge, fastenerWire, selection, white, invisible]);
  const xrayMaterials = new Map<T.Material, { material: T.Material; release: () => void }>();
  const surfaceTextures = createViewerSurfaceTextures();
  const ray = new T.Raycaster();
  const canBatchOpaqueMeshes = coarsePointer && !section;
  if (canBatchOpaqueMeshes) ray.layers.enable(opaqueBatchSourceLayer);
  const editableParts = editableReviewParts(scene);
  const texturePanels = new Map(scene.panels.filter(part => editableParts.has(part.id)).map(part => [part.id, part]));
  const textureMeshes = new Set(scene.previewParts?.filter(part => editableParts.has(part.id)).map(part => part.id));
  const reviewMaterials = createReviewMaterials(editableParts, loadReviewTexture, refreshMaterialDisplay);
  let reviewMode = false;
  // Предпросмотр декоров: partId → клон материала с подменённой картой.
  const previews = new Map<string, T.MeshStandardMaterial>();
  const textureLoader = new T.TextureLoader();
  // Кеш загруженных превью-текстур: переключение декоров не должно тянуть сеть повторно.
  const previewTextures = new Map<string, Promise<T.Texture | undefined>>();
  const loadedPreviewTextures = new Set<T.Texture>();
  const loadPreviewTexture = (url: string): Promise<T.Texture | undefined> => {
    const cached = previewTextures.get(url);
    if (cached) return cached;
    const promise = new Promise<T.Texture | undefined>(resolve => {
      textureLoader.load(url, loaded => {
        if (abort.signal.aborted) {
          loaded.dispose();
          resolve(undefined);
          return;
        }
        loaded.colorSpace = T.SRGBColorSpace;
        loaded.wrapS = T.RepeatWrapping;
        loaded.wrapT = T.RepeatWrapping;
        loadedPreviewTextures.add(loaded);
        resolve(loaded);
      }, undefined, () => resolve(undefined));
    });
    previewTextures.set(url, promise);
    return promise;
  };
  let previewToken = 0;
  let options = initial;
  let auxiliaryLayer: ReturnType<typeof createViewerAuxiliary> | undefined;
  let markedParts = new Set<string>();
  let numberAnchors: NumberAnchor[] | undefined;
  const visibleNumberAnchors: NumberAnchor[] = [];
  const numberCandidates: ViewerPartNumberCandidate[] = [];
  const clippedNumberCandidates: ViewerPartNumberCandidate[] = [];
  const numberPoint = new T.Vector3();
  const numberVisibilityFrustum = new T.Frustum();
  const numberViewProjection = new T.Matrix4();
  const numberCameraView = new T.Matrix4(), numberCameraProjection = new T.Matrix4();
  let numberCameraMask = -1;
  let numberWidth = 0, numberHeight = 0;
  let numberPanelStyle: PanelStyle | undefined;
  let numberCentersCurrent = false;
  let numberLayer: NumberLayer | undefined;
  let hiddenNumbers: ReadonlySet<string> | undefined;
  let numberOcclusion: ReturnType<typeof createViewerNumberOcclusion> | undefined;
  let numberOcclusionPass: NumberOcclusionPass | undefined;
  let numberOcclusionPending = false;
  let numberOcclusionFrame: number | undefined;
  let cameraGestureActive = false;
  let explosionAmount = 0;
  let explosionAnchors = new Map<string, Set<T.Object3D>>();
  let moveExplosion: ReturnType<typeof bindExplosion> | undefined;
  let highlightedFasteners = new Set<string>();
  let measurements: ViewerMeasurementOptions = { enabled: false, showAuthored: false, points: [] };
  let records: PartMesh[] = [];
  let recordsByMesh = new Map<T.Object3D, PartMesh>();
  let lines: PartLine[] = [];
  let recordsByLine = new Map<T.Object3D, PartLine>();
  let recordsByPart = new Map<string, (PartMesh | PartLine)[]>();
  let model: T.Object3D | undefined;
  let modelRenderList: { cameraMask: number; sourceLayerVersion: number | undefined; children: T.Object3D[] } | undefined;
  let staticModelInstalled = false;
  let worldMatricesCurrent = false;
  let opaqueBatches: ViewerOpaqueBatches | undefined;
  let outlineBatches: ViewerOutlineBatches | undefined;
  let prepareOutlines = false;
  const outlineBlockers = new Set<T.Object3D>();
  let rayCandidates: ReturnType<typeof createViewerRayCandidates> | undefined;
  let rayBoundsPrepared = false;
  const outlines = new Map<T.BufferGeometry, T.EdgesGeometry>();
  let nextOutline = 0;
  let installedParts = 0;
  let cameraDirty = false;
  let selectionRedraw: 'wait-for-paint' | 'ready' | undefined;
  let dampingPending = false;
  const beforeCameraPosition = new T.Vector3(), beforeCameraTarget = new T.Vector3();
  let cssWidth = 1;
  let cssHeight = 1;
  let projection: ProjectionFrame = { halfWidth: 1, halfHeight: 1 };
  let currentView: View | undefined = 'iso';
  let initialPerspectivePose: { position: T.Vector3; target: T.Vector3; zoom: number } | undefined;
  const keepCameraPose = () => { initialPerspectivePose = undefined; };
  let phase: ViewerPhase = 'loading';
  let loadingFullModel = false;
  let pointer: { id: number; x: number; y: number } | undefined;
  let pendingPick: { id: number; x: number; y: number; at: number; source: 'mouse' | 'touch'; pick: ViewerPick } | undefined;
  let previousTap: { partId: string; point: Vec2; source: string; at: number } | undefined;
  let selectablePartIds: ReadonlySet<string> | undefined;
  let wallEditor: WallEditor | undefined;
  let wallLayer: ReturnType<typeof createWallEditorOverlay> | undefined;
  let lengthEditing = false;
  let hoverFrame: number | undefined;
  let hoverPointer: { x: number; y: number } | undefined;
  let hoverTolerance = 0;
  const drawingTouches = new Set<number>();
  let multiTouch = false;
  let placementEditor: PlacementEditor | undefined;
  let placementLayer: ReturnType<typeof createPlacementOverlay> | undefined;
  let placementHidden = new Set<string>();
  let appliedTargets = new Set<string>();
  let appliedPartMap: PlacementEditor['byPartId'] | undefined;
  let placementFrame: number | undefined;
  let placementPointer: PointerEvent | undefined;
  const stage = host.parentElement ?? host;

  const asPixel = (worldPoint: T.Vector3) => {
    const p = worldPoint.clone().project(camera);
    return [(p.x + 1) * cssWidth / 2, (1 - p.y) * cssHeight / 2] as const;
  };

  function cameraDepth(point: T.Vector3) {
    const matrix = camera.matrixWorldInverse.elements;
    return -(matrix[2] * point.x + matrix[6] * point.y + matrix[10] * point.z + matrix[14]);
  }

  function perspectivePointVisible(point: T.Vector3) {
    const depth = cameraDepth(point);
    return depth >= camera.near && depth <= camera.far;
  }

  function projectMeasurement(point: Vec3): Vec2 | undefined {
    const projected = new T.Vector3(...point).multiplyScalar(.001).applyMatrix4(modelFrame.matrixWorld);
    if (camera instanceof T.PerspectiveCamera) {
      // Выносная линия находится в 2D-слое и может лежать перед ближайшей поверхностью модели.
      const depth = cameraDepth(projected);
      if (depth < minimumPerspectiveNear || depth > camera.far) return;
    }
    projected.project(camera);
    if (![projected.x, projected.y, projected.z].every(Number.isFinite) ||
        camera instanceof T.OrthographicCamera && Math.abs(projected.z) > 1) return;
    return [(projected.x + 1) * cssWidth / 2, (1 - projected.y) * cssHeight / 2];
  }

  function measurementObstacles(): ScreenRect[] {
    const controls = stage.querySelectorAll?.('.view-segment, .view-tools, .viewport-help, .selected-part, [data-viewport-obstacle]');
    const canvas = controls?.length && overlay.getBoundingClientRect?.();
    if (!canvas || !canvas.width || !canvas.height) return [];
    const scaleX = cssWidth / canvas.width, scaleY = cssHeight / canvas.height;
    const obstacles: ScreenRect[] = [];
    for (const control of controls) {
      const rect = control.getBoundingClientRect();
      const box = {
        left: Math.max(0, (rect.left - canvas.left) * scaleX), right: Math.min(cssWidth, (rect.right - canvas.left) * scaleX),
        top: Math.max(0, (rect.top - canvas.top) * scaleY), bottom: Math.min(cssHeight, (rect.bottom - canvas.top) * scaleY),
      };
      if (box.left < box.right && box.top < box.bottom) obstacles.push(box);
    }
    return obstacles;
  }

  function measure(context: CanvasRenderingContext2D, p: T.Vector3, q: T.Vector3, offset: number, label: string,
    fixed: FixedMeasurements) {
    if (camera instanceof T.PerspectiveCamera && (!perspectivePointVisible(p) || !perspectivePointVisible(q))) return;
    const [x, y] = asPixel(p);
    const [x2, y2] = asPixel(q);
    const len = Math.hypot(x2 - x, y2 - y);
    if (len < 30) return;
    const nx = -(y2 - y) / len;
    const ny = (x2 - x) / len;
    const startX = x + nx * offset;
    const startY = y + ny * offset;
    const endX = x2 + nx * offset;
    const endY = y2 + ny * offset;
    const textX = (startX + endX) / 2;
    const textY = (startY + endY) / 2;
    if (textX < 29 || textX > cssWidth - 29 || textY < 20 || textY > cssHeight - 18) return;
    const sign = Math.sign(offset);
    const strokes: ScreenSegment[] = [
      [[x + nx * 6 * sign, y + ny * 6 * sign], [startX + nx * 5 * sign, startY + ny * 5 * sign]],
      [[x2 + nx * 6 * sign, y2 + ny * 6 * sign], [endX + nx * 5 * sign, endY + ny * 5 * sign]],
      [[startX, startY], [endX, endY]],
    ];
    context.beginPath();
    for (const [start, end] of strokes) {
      context.moveTo(...start);
      context.lineTo(...end);
    }
    context.stroke();
    const textWidth = context.measureText(label).width;
    const half = textWidth / 2 + 5;
    fixed.strokes.push(...strokes);
    const halfHeight = 8;
    const bounds = {
      left: Math.max(half + 2, textX - maxFixedLabelOffset), top: Math.max(halfHeight + 2, textY - maxFixedLabelOffset),
      right: Math.min(cssWidth - half - 2, textX + maxFixedLabelOffset),
      bottom: Math.min(cssHeight - halfHeight - 2, textY + maxFixedLabelOffset),
    };
    if (bounds.left > bounds.right || bounds.top > bounds.bottom) return;
    const preferred = [Math.max(bounds.left, Math.min(textX, bounds.right)),
      Math.max(bounds.top, Math.min(textY, bounds.bottom))] as const;
    const position = nearestLabelCenter(preferred, bounds, fixed.obstacles, half, halfHeight);
    if (!position || Math.hypot(position[0] - textX, position[1] - textY) > maxFixedLabelOffset) return;
    const [labelX, labelY] = position;
    if (labelX !== textX || labelY !== textY) {
      context.setLineDash([3, 3]);
      context.beginPath();
      context.moveTo(textX, textY);
      context.lineTo(labelX, labelY);
      context.stroke();
      context.setLineDash([]);
      fixed.strokes.push([[textX, textY], position]);
    }
    const box = { left: labelX - half, top: labelY - halfHeight, right: labelX + half, bottom: labelY + halfHeight };
    fixed.captions.push({ text: label, box });
    fixed.obstacles.push(box);
  }

  function requestFrame() {
    if (!abort.signal.aborted && frameRequest === undefined) frameRequest = window.requestAnimationFrame(renderFrame);
  }

  function cancelFrame() {
    if (frameRequest !== undefined) window.cancelAnimationFrame(frameRequest);
    frameRequest = undefined;
  }

  function hasFrameWork() {
    return cameraDirty || selectionRedraw !== undefined || dampingPending || !motionPlayer.settled || nextOutline < records.length ||
      canPrepareRayBounds() || canPrepareOutlineBatches() || section?.pending();
  }

  function markCameraDirty() {
    cameraDirty = true;
    requestFrame();
  }

  function advanceCamera() {
    if (!dampingPending) {
      controls.update();
      return;
    }
    beforeCameraPosition.copy(camera.position);
    beforeCameraTarget.copy(controls.target);
    controls.update();
    // Инерция продолжается и ниже порога события change в OrbitControls.
    if (camera.position.distanceToSquared(beforeCameraPosition) <= 1e-16 &&
        controls.target.distanceToSquared(beforeCameraTarget) <= 1e-16) stopCameraInertia();
  }

  function renderFrame(time: number) {
    // Сохраняем ID до конца callback: OrbitControls может синхронно поднять change.
    try {
      if (abort.signal.aborted) return;
      const moving = motionPlayer.advance(time);
      if (moving) updateMotionDisplay();
      // Совмещаем дорисовку контуров с изменением позы или выполняем её в покое.
      const addedOutlines = (moving || motionPlayer.settled) && addOutlines();
      advanceCamera();
      if (cameraDirty || moving || addedOutlines || section?.pending() || selectionRedraw === 'ready') {
        const change = selectionRedraw || addedOutlines || moving && cameraDirty
          ? undefined : moving ? 'motion' : cameraDirty ? 'camera' : undefined;
        renderNow(change);
      } else if (selectionRedraw === 'wait-for-paint') {
        // На свободном кадре браузер сначала показывает меню и карточку детали.
        selectionRedraw = 'ready';
      } else {
        prepareRayBounds();
        prepareOutlineBatches();
      }
    } finally { frameRequest = undefined; }
    if (hasFrameWork()) requestFrame();
    else queueNumberOcclusion();
  }

  function renderChildren(root: T.Object3D) {
    const cameraMask = camera.layers.mask;
    const sourceLayerVersion = opaqueBatches?.sourceLayerVersion;
    if (modelRenderList?.cameraMask === cameraMask && modelRenderList.sourceLayerVersion === sourceLayerVersion)
      return modelRenderList.children;

    const children: T.Object3D[] = [];
    const omitOpaqueSources = sourceLayerVersion !== undefined && (cameraMask & opaqueSourceMask) === 0;
    function append(node: T.Object3D) {
      if (node.visible === false) return;
      const { constructor } = node;
      // Вложенный Group с ненулевым порядком сохраняет свой исходный проход.
      if (constructor === T.Object3D || constructor === T.Group && node.renderOrder === 0 ||
          omitOpaqueSources && constructor === T.Mesh && node.layers.mask === opaqueSourceMask) {
        for (const child of node.children) append(child);
      } else children.push(node);
    }
    for (const child of root.children) append(child);
    modelRenderList = { cameraMask, sourceLayerVersion, children };
    return children;
  }

  function renderNow(change?: 'camera' | 'motion') {
    cameraDirty = false;
    selectionRedraw = undefined;
    updatePerspectiveNear();
    if (opaqueBatches) {
      // Теневая карта видит и исходные сетки вне фрустума пользовательской камеры.
      opaqueBatches.setEnabled(!shadows.pending && options.panelStyle === 'color' && !explosionAmount && motionPlayer.settled &&
        motionPlayer.atBase && !wallEditor?.active && !placementEditor);
      opaqueBatches.flush(camera);
    }
    if (options.auxiliaryObjectsVisible && auxiliaryObjects?.length) {
      const color = selectionColors(options.dark).accent;
      if (!auxiliaryLayer) {
        auxiliaryLayer = createViewerAuxiliary(auxiliaryObjects, depthSign, color);
        world.add(auxiliaryLayer.group);
        worldMatricesCurrent = false;
      }
      auxiliaryLayer.update(camera, color);
    }
    const canReuseModel = worldMatricesCurrent && coarsePointer && phase === 'ready' && staticModelInstalled &&
      !explosionAmount && !section && !shadows.enabled && !wallEditor && !placementEditor;
    const reuseWorldMatrices = change === 'camera' && canReuseModel && motionPlayer.settled;
    const refreshMotionMatrices = change === 'motion' && canReuseModel && !auxiliaryLayer?.group.visible;
    if (refreshMotionMatrices) motionPlayer.updateWorldMatrices();
    outlineBatches?.flush(camera, outlineBatchesAllowed() && !hasVisibleOutlineBlocker(), reuseWorldMatrices);
    section?.renderOutline();
    // Three.js обновляет матрицы камеры отдельно от матриц сцены.
    const renderModel = reuseWorldMatrices || refreshMotionMatrices ? model : undefined;
    world.matrixWorldAutoUpdate = !renderModel;
    worldMatricesCurrent = false;
    if (!renderModel) modelRenderList = undefined;
    const originalChildren = renderModel?.children;
    try {
      if (renderModel) renderModel.children = renderChildren(renderModel);
      renderer.render(world, camera);
      worldMatricesCurrent = true;
    } finally {
      if (renderModel && originalChildren) renderModel.children = originalChildren;
      world.matrixWorldAutoUpdate = true;
    }
    if (frameRequest === undefined && hasFrameWork()) requestFrame();
    if (options.presentation?.partNumbers && canFindClippedNumbers()) syncNumberOcclusionView();
    drawOverlay();
    updateNumberOcclusion();
  }

  function drawOverlay(projectNumbers = true) {
    numberLayer = undefined;
    const context = overlay.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, cssWidth, cssHeight);
    drawAxes(context);
    const { accent, dimensionStroke } = selectionColors(options.dark);
    context.strokeStyle = dimensionStroke;
    context.font = '11px ui-monospace, Consolas, monospace';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    const authored = measurements.showAuthored ? scene.authoredDimensions ?? [] : [];
    const points = measurements.enabled && phase === 'ready' && motionPlayer.settled && !explosionAmount ? measurements.points : [];
    const showPartNumbers = options.presentation?.partNumbers === true;
    const showOverallDimensions = options.dimensions && !auxiliaryOnly;
    const obstacles = showOverallDimensions || wallEditor?.active || authored.length || points.length || showPartNumbers ? measurementObstacles() : [];
    const fixed: FixedMeasurements = { captions: [], strokes: [], obstacles };
    if (wallEditor?.active && wallEditor.draft && currentView === 'top') {
      const { start, end } = wallEditor.draft;
      const a = new T.Vector3(start.xMm * .001, 0, start.zMm * .001 * depthSign);
      const b = new T.Vector3(end.xMm * .001, 0, end.zMm * .001 * depthSign);
      measure(context, a, b, 22, wallCentimetres(wallLengthMm(start, end)) + ' см', fixed);
    }
    if (showOverallDimensions) drawOverallDimensions(context, fixed);
    if (authored.length || points.length) drawViewerMeasurements(context, { authored, points, project: projectMeasurement,
      width: cssWidth, height: cssHeight, dark: options.dark, fixedStrokes: fixed.strokes, obstacles: fixed.obstacles,
      labelObstacles: showPartNumbers ? fixed.obstacles : undefined });
    for (const { text, box: { left, top, right, bottom } } of fixed.captions) {
      context.fillStyle = options.dark ? pero[8] : pero[0];
      context.beginPath();
      context.roundRect(left, top, right - left, bottom - top, 3);
      context.fill();
      context.fillStyle = accent;
      context.fillText(text, (left + right) / 2, (top + bottom) / 2 + .5);
    }
    if (showPartNumbers && model) {
      if (projectNumbers) projectPartNumbers();
      fixed.obstacles.push({ left: 0, right: 68, top: Math.max(0, cssHeight - 64), bottom: cssHeight });
      numberLayer = { context, obstacles: fixed.obstacles };
      const pass = numberOcclusionPass;
      if (projectNumbers && pass && clippedNumberCandidates.length > 0) {
        const previous = pass.clippedObstacles;
        if (previous.length !== fixed.obstacles.length || previous.some(({ left, right, top, bottom }, index) => {
          const current = fixed.obstacles[index];
          return left !== current.left || right !== current.right || top !== current.top || bottom !== current.bottom;
        })) {
          pass.nextClipped = pass.nextSample = 0;
          pass.clippedBounds = undefined;
          pass.clippedLabels.length = 0;
          pass.clippedObstacles = fixed.obstacles;
        }
      }
      const occlude = canOccludeNumbers();
      const partial = occlude && numberOcclusionPending && numberOcclusionPass?.partialDrawn ? numberOcclusionPass : undefined;
      const candidates = partial ? numberCandidates.filter(label => partial.tested.has(label.id)) : numberCandidates;
      const clipped = canFindClippedNumbers() ? numberOcclusionPass?.clippedLabels : undefined;
      layoutNumbers(numberLayer, occlude ? hiddenNumbers : undefined, undefined,
        clipped?.length ? [...candidates, ...clipped] : candidates);
    }
  }

  function createNumberAnchors() {
    const anchors: NumberAnchor[] = [];
    for (const [ordinal, part] of sourceParts.entries()) {
      const { id } = part;
      const records = recordsByPart.get(id);
      const record = records?.find(item => !('mesh' in item) || item.primary) ?? records?.[0];
      if (!record) continue;
      const object = 'mesh' in record ? record.mesh : record.line;
      anchors.push({ object, center: new T.Vector3(),
        label: { id, number: displayPartNumber(part, ordinal + 1), x: 0, y: 0, depth: 0 } });
    }
    return anchors;
  }

  function projectPartNumbers() {
    numberAnchors ??= createNumberAnchors();
    const cacheCenters = staticModelInstalled && !wallEditor && !placementEditor;
    if (!numberCentersCurrent || !cacheCenters) {
      visibleNumberAnchors.length = 0;
      for (const anchor of numberAnchors) {
        const { object, center } = anchor;
        if (!visibleObject(object)) continue;
        if (!object.geometry.boundingSphere) object.geometry.computeBoundingSphere();
        const sphere = object.geometry.boundingSphere;
        if (!sphere) continue;
        center.copy(sphere.center).applyMatrix4(object.matrixWorld);
        visibleNumberAnchors.push(anchor);
      }
      numberCentersCurrent = cacheCenters;
    }
    numberCandidates.length = 0;
    clippedNumberCandidates.length = 0;
    const seekClipped = canFindClippedNumbers();
    for (const { center, label } of visibleNumberAnchors) {
      if (section && !section.contains(center, label.id)) continue;
      const point = numberPoint.copy(center).project(camera);
      label.selected = partHighlighted(label.id);
      if (!Number.isFinite(point.x + point.y + point.z) || Math.max(Math.abs(point.x), Math.abs(point.y), Math.abs(point.z)) > 1) {
        if (seekClipped) clippedNumberCandidates.push(label);
        continue;
      }
      label.x = (point.x + 1) * cssWidth / 2;
      label.y = (1 - point.y) * cssHeight / 2;
      label.depth = point.z;
      numberCandidates.push(label);
    }
  }

  function layoutNumbers(layer: NumberLayer, occluded?: ReadonlySet<string>,
    visitLayout?: (label: ViewerPartNumberCandidate) => void | 'occluded' | 'pause',
    candidates: readonly ViewerPartNumberCandidate[] = numberCandidates) {
    drawViewerPartNumbers(layer.context, { candidates, width: cssWidth, height: cssHeight,
      obstacles: layer.obstacles, dark: options.dark, occluded, visitLayout });
  }

  function canOccludeNumbers() {
    return options.panelStyle === 'color' && !section && canFindClippedNumbers();
  }

  function canFindClippedNumbers() {
    return phase === 'ready' && staticModelInstalled && records.length > 0 && options.panelStyle !== 'wire' &&
      !wallEditor && !placementEditor;
  }

  function updateNumberOcclusion() {
    numberOcclusionPending = numberLayer !== undefined &&
      (clippedNumberCandidates.length > 0 || numberCandidates.length > 0 && canOccludeNumbers());
    if (!numberOcclusionPending) {
      hiddenNumbers = undefined;
      numberOcclusionPass = undefined;
      cancelNumberOcclusion();
      return;
    }
    queueNumberOcclusion();
  }

  function syncNumberOcclusionView() {
    if (camera.layers.mask !== numberCameraMask || cssWidth !== numberWidth || cssHeight !== numberHeight ||
        options.panelStyle !== numberPanelStyle || !numberCameraView.equals(camera.matrixWorldInverse) ||
        !numberCameraProjection.equals(camera.projectionMatrix)) {
      numberCameraMask = camera.layers.mask;
      numberWidth = cssWidth;
      numberHeight = cssHeight;
      numberPanelStyle = options.panelStyle;
      numberCameraView.copy(camera.matrixWorldInverse);
      numberCameraProjection.copy(camera.projectionMatrix);
      numberOcclusionPass = undefined;
      hiddenNumbers = undefined;
    }
  }

  function canProcessNumberOcclusion() {
    return numberOcclusionPending && !cameraGestureActive && !abort.signal.aborted && frameRequest === undefined && !hasFrameWork();
  }

  function cancelNumberOcclusion() {
    if (numberOcclusionFrame !== undefined) window.cancelAnimationFrame(numberOcclusionFrame);
    numberOcclusionFrame = undefined;
  }

  function queueNumberOcclusion() {
    if (numberOcclusionFrame === undefined && canProcessNumberOcclusion())
      numberOcclusionFrame = window.requestAnimationFrame(processNumberOcclusion);
  }

  function scanClippedNumbers(pass: NumberOcclusionPass, index: ReturnType<typeof createViewerNumberOcclusion>,
    opaqueView: boolean, takeRay: () => boolean, deadline: number, layer: NumberLayer) {
    let boundsChecked = 0;
    const contains = section?.contains;
    while (pass.nextClipped < clippedNumberCandidates.length) {
      const label = clippedNumberCandidates[pass.nextClipped];
      if (!pass.clippedBounds) {
        if (boundsChecked >= maxClippedBoundsPerFrame || boundsChecked > 0 && performance.now() >= deadline) return false;
        boundsChecked++;
        pass.clippedBounds = index.clippedBounds(label.id, camera, cssWidth, cssHeight);
        if (!pass.clippedBounds) {
          pass.nextClipped++;
          continue;
        }
      }
      const { left, top, right, bottom } = pass.clippedBounds;
      const [u, v] = clippedNumberSamples[pass.nextSample];
      const x = left + (right - left) * u, y = top + (bottom - top) * v;
      const fits = numberFitsViewport(layer.context, label.number, x, y, cssWidth, cssHeight, layer.obstacles);
      if (fits && !takeRay()) return false;
      pass.nextSample++;
      const depth = fits ? index.visibleDepth(label.id, x, y, camera, cssWidth, cssHeight, opaqueView, contains) : undefined;
      if (depth !== undefined) {
        label.x = x;
        label.y = y;
        label.depth = depth;
        pass.clippedLabels.push(label);
      }
      if (depth !== undefined || pass.nextSample === clippedNumberSamples.length) {
        pass.nextClipped++;
        pass.clippedBounds = undefined;
        pass.nextSample = 0;
      }
    }
    return true;
  }

  function processNumberOcclusion() {
    numberOcclusionFrame = undefined;
    if (!numberLayer || !canProcessNumberOcclusion()) return;
    if (!numberCandidates.length && motionPlayer.atBase && !explosionAmount) {
      numberVisibilityFrustum.setFromProjectionMatrix(numberViewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      if (!numberVisibilityFrustum.intersectsBox(box)) {
        numberOcclusionPending = false;
        return;
      }
    }
    const index = numberOcclusion ??= createViewerNumberOcclusion(records, mesh =>
      opaqueBatches !== undefined && mesh.layers.mask === opaqueSourceMask);
    if (!index.prepareFrame()) {
      queueNumberOcclusion();
      return;
    }
    const pass = numberOcclusionPass ??= { hidden: new Set(), tested: new Set(), partialDrawn: false,
      nextClipped: 0, nextSample: 0, clippedLabels: [], clippedObstacles: numberLayer.obstacles };
    const hiddenBefore = pass.hidden.size;
    const clippedBefore = pass.clippedLabels.length;
    const deadline = performance.now() + numberOcclusionBudgetMs;
    let testedThisFrame = 0;
    function takeRay() {
      if (testedThisFrame >= maxNumberRaysPerFrame || testedThisFrame > 0 && performance.now() >= deadline) return false;
      testedThisFrame++;
      return true;
    }
    const opaqueView = canOccludeNumbers();
    let paused = false;
    if (opaqueView) layoutNumbers(numberLayer, pass.hidden, ({ id, x, y }) => {
      if (pass.tested.has(id)) return;
      if (!takeRay()) {
        paused = true;
        return 'pause';
      }
      pass.tested.add(id);
      if (index.isHidden(id, x, y, camera, cssWidth, cssHeight)) {
        pass.hidden.add(id);
        return 'occluded';
      }
    });
    if (!paused && scanClippedNumbers(pass, index, opaqueView, takeRay, deadline, numberLayer)) {
      numberOcclusionPending = false;
    }
    if (pass.hidden.size !== hiddenBefore || pass.clippedLabels.length !== clippedBefore ||
        (!paused && (hiddenNumbers !== pass.hidden || pass.partialDrawn))) {
      hiddenNumbers = pass.hidden;
      pass.partialDrawn = paused;
      drawOverlay(false);
    }
    queueNumberOcclusion();
  }

  function invalidateNumberPose() {
    numberCentersCurrent = false;
    numberOcclusion = undefined;
    numberOcclusionPass = undefined;
    hiddenNumbers = undefined;
  }

  function cameraGestureStarted() {
    cameraGestureActive = true;
    cancelNumberOcclusion();
  }

  function cameraGestureEnded() {
    cameraGestureActive = false;
    queueNumberOcclusion();
  }

  function drawOverallDimensions(context: CanvasRenderingContext2D, fixed: FixedMeasurements) {
    const { x: left, y: bottom, z: back } = box.min;
    const { x: right, y: top, z: front } = box.max;
    const pt = (x: number, y: number, z: number) => new T.Vector3(x, y, z);
    const label = (dimension: number) => `${millimetres(dimension)} мм`;
    measure(context, pt(left, bottom, front), pt(right, bottom, front), 27, label(dimensions[0]), fixed);
    const heightStart = [pt(left, bottom, front), pt(left, bottom, back), pt(right, bottom, front), pt(right, bottom, back)]
      .reduce((edge, point) => asPixel(point)[0] < asPixel(edge)[0] ? point : edge);
    const verticalView = currentView === 'top' || currentView === 'bottom';
    if (!verticalView) measure(context, heightStart, pt(heightStart.x, top, heightStart.z), -28, label(dimensions[1]), fixed);
    if (currentView !== 'front' && currentView !== 'back') measure(context, pt(right, bottom, front), pt(right, bottom, back), 26, label(dimensions[2]), fixed);
    if (!verticalView && bottom - floor > .001) {
      const start = pt(left, floor, heightStart.z), end = pt(right, floor, heightStart.z);
      if (camera instanceof T.PerspectiveCamera && (!perspectivePointVisible(start) || !perspectivePointVisible(end))) return;
      context.setLineDash([4, 4]);
      const [x1, y1] = asPixel(start);
      const [x2, y2] = asPixel(end);
      context.beginPath();
      context.moveTo(x1, y1);
      context.lineTo(x2, y2);
      context.stroke();
      fixed.strokes.push([[x1, y1], [x2, y2]]);
      context.setLineDash([]);
      measure(context, pt(heightStart.x, floor, heightStart.z), heightStart, -28, `От пола ${label((bottom - floor) * 1000)}`, fixed);
    }
  }

  async function capturePng(): Promise<Blob | undefined> {
    const source = renderer.domElement;
    const { width, height } = source;
    if (abort.signal.aborted || (!model && !emptyRoom && !auxiliaryOnly) || !host.clientWidth || !host.clientHeight || !width || !height) return;
    let stop: (() => void) | undefined;
    try {
      const canvas = source.ownerDocument.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) return;
      // Копируем WebGL сразу после отрисовки, пока браузер не очистил буфер кадра.
      renderNow();
      const background = host.parentElement ? getComputedStyle(host.parentElement).backgroundColor : '';
      context.fillStyle = background || (options.dark ? '#202223' : pero[1]);
      context.fillRect(0, 0, width, height);
      context.drawImage(source, 0, 0, width, height);
      context.drawImage(overlay, 0, 0, width, height);
      if (abort.signal.aborted) return;
      return await new Promise<Blob | undefined>(resolve => {
        stop = () => resolve(undefined);
        abort.signal.addEventListener('abort', stop, { once: true });
        canvas.toBlob(blob => resolve(!abort.signal.aborted && blob?.size ? blob : undefined), 'image/png');
      });
    } catch { return undefined; }
    finally { if (stop) abort.signal.removeEventListener('abort', stop); }
  }

  function drawAxes(context: CanvasRenderingContext2D) {
    const x = 34;
    const y = cssHeight - 31;
    const [centerX, centerY] = asPixel(center);
    const axes = [
      { name: 'X', vector: new T.Vector3(1, 0, 0), dark: '#eb9e8d', light: '#923f35' },
      { name: 'Y', vector: new T.Vector3(0, 1, 0), dark: '#95ca9c', light: '#3d7748' },
      { name: 'Z', vector: new T.Vector3(0, 0, depthSign), dark: '#91b8df', light: '#385e8e' },
    ];
    const vectors = axes.map(axis => {
      const [dx, dy] = asPixel(axis.vector.add(center));
      return { ...axis, dx: dx - centerX, dy: dy - centerY };
    });
    const scale = 20 / Math.max(...vectors.map(vector => Math.hypot(vector.dx, vector.dy)));
    context.font = '10px ui-monospace, Consolas, monospace';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    for (const vector of vectors) {
      const dx = vector.dx * scale;
      const dy = vector.dy * scale;
      const length = Math.hypot(dx, dy);
      if (length < 3) continue;
      context.fillStyle = context.strokeStyle = options.dark ? vector.dark : vector.light;
      context.beginPath();
      context.moveTo(x, y);
      context.lineTo(x + dx, y + dy);
      context.stroke();
      const offset = 7 / length;
      context.fillText(vector.name, x + dx * (1 + offset), y + dy * (1 + offset));
    }
  }

  function frustum() {
    const aspect = cssWidth / cssHeight;
    if (camera instanceof T.PerspectiveCamera) {
      camera.aspect = aspect;
    } else {
      const padding = explosionPlan.reach * explosionAmount;
      const halfHeight = frameHalfHeight({ halfWidth: projection.halfWidth + padding, halfHeight: projection.halfHeight + padding }, aspect);
      camera.left = -halfHeight * aspect;
      camera.right = halfHeight * aspect;
      camera.top = halfHeight;
      camera.bottom = -halfHeight;
    }
    camera.updateProjectionMatrix();
  }

  function zoomBy(factor: number) {
    if (abort.signal.aborted || !Number.isFinite(factor) || factor <= 0) return;
    const zoom = T.MathUtils.clamp(camera.zoom * factor, controls.minZoom, controls.maxZoom);
    if (zoom === camera.zoom) return;
    clearTapSequence();
    keepCameraPose();
    camera.zoom = zoom;
    camera.updateProjectionMatrix();
    markCameraDirty();
  }

  function stopCameraInertia() {
    dampingPending = false;
    const damping = controls.enableDamping;
    controls.enableDamping = false;
    controls.update();
    controls.enableDamping = damping;
  }

  function switchCamera(perspective: boolean) {
    const next = perspective ? perspectiveCamera : orthographicCamera;
    if (camera === next) return;
    camera = next;
    controls.object = next;
    controls.minDistance = 0;
    controls.maxDistance = Infinity;
  }

  function perspectiveDistanceLimits(distance: number, diagonal: number) {
    const near = minimumPerspectiveNear;
    const minDistance = Math.min(distance, Math.max(near * 2, diagonal / 512));
    const maxDistance = Math.max(distance, Math.max(diagonal * 2, 1) * 4);
    return { near, far: Math.max(maxDistance + diagonal * 2, 20), minDistance, maxDistance };
  }

  function setPerspectiveDistanceLimits(distance: number, diagonal: number) {
    const { far, minDistance, maxDistance } = perspectiveDistanceLimits(distance, diagonal);
    controls.minDistance = minDistance;
    controls.maxDistance = maxDistance;
    perspectiveCamera.far = far;
  }

  function updatePerspectiveNear() {
    if (!(camera instanceof T.PerspectiveCamera)) return;
    let near = minimumPerspectiveNear;
    if (!wallEditor && !placementEditor && !options.auxiliaryObjectsVisible) {
      // Дальний ракурс требует различать слои толщиной в миллиметры. Держим плоскость перед всеми деталями и сеткой.
      const direction = cameraForward.set(0, 0, -1).applyQuaternion(camera.quaternion);
      const x = Math.abs(direction.x), y = Math.abs(direction.y), z = Math.abs(direction.z);
      const cameraOffset = direction.dot(camera.position);
      const explosionPadding = explosionPlan.reach * explosionAmount;
      let firstDepth = direction.dot(depthCenter) - cameraOffset - hingeArcPadding -
        (depthHalfSize.x + explosionPadding) * x - (depthHalfSize.y + explosionPadding) * y - (depthHalfSize.z + explosionPadding) * z;
      if (shadows.enabled) {
        const shadowFloorDepth = center.x * direction.x + (floor - .006) * direction.y + center.z * direction.z -
          cameraOffset - shadowRadius * 3 * (x + z);
        firstDepth = Math.min(firstDepth, shadowFloorDepth);
      }
      near = T.MathUtils.clamp(firstDepth / 2, minimumPerspectiveNear, camera.far / 2);
    }
    if (camera.near === near) return;
    camera.near = near;
    camera.updateProjectionMatrix();
  }

  function frameCamera(direction: T.Vector3) {
    const graph = wallLayer?.bounds();
    const baseFrame = graph ? fitBox.clone().union(viewerBox(graph)) : fitBox;
    const perspective = camera instanceof T.PerspectiveCamera;
    const frame = perspective && explosionAmount ? baseFrame.clone().expandByScalar(explosionPlan.reach * explosionAmount) : baseFrame;
    const focus = graph ? frame.getCenter(new T.Vector3()) : center;
    const diagonal = graph || frame !== baseFrame ? frame.getSize(new T.Vector3()).length() : fitDiagonal;
    const distance = Math.max(diagonal * 2, 1);
    camera.position.copy(focus).addScaledVector(direction, distance);
    camera.zoom = 1;
    camera.far = Math.max(distance * 4, 20);
    controls.target.copy(focus);
    if (perspective) setPerspectiveDistanceLimits(distance, diagonal);
    controls.update();
    camera.updateMatrixWorld();
    const aspect = cssWidth / cssHeight;
    const tangent = Math.tan(reviewPerspectiveFov * Math.PI / 360);
    const appliedDistance = camera.position.distanceTo(focus);
    let halfWidth = 0, halfHeight = 0, perspectiveDistance = minimumPerspectiveNear * 2;
    for (const x of [frame.min.x, frame.max.x]) for (const y of [frame.min.y, frame.max.y]) for (const z of [frame.min.z, frame.max.z]) {
      const point = new T.Vector3(x, y, z).applyMatrix4(camera.matrixWorldInverse);
      if (perspective) {
        const height = frameHalfHeight({ halfWidth: Math.abs(point.x), halfHeight: Math.abs(point.y) }, aspect);
        // Ближняя вершина и ширина окна могут ограничивать вписывание сильнее центра модели.
        perspectiveDistance = Math.max(perspectiveDistance, appliedDistance + point.z + Math.max(minimumPerspectiveNear * 2, height / tangent));
      } else {
        halfWidth = Math.max(halfWidth, Math.abs(point.x));
        halfHeight = Math.max(halfHeight, Math.abs(point.y));
      }
    }
    if (perspective) {
      camera.position.copy(focus).addScaledVector(direction, perspectiveDistance);
      setPerspectiveDistanceLimits(perspectiveDistance, diagonal);
      controls.update();
    } else {
      projection = { halfWidth, halfHeight };
    }
    frustum();
  }

  function configureView(view: View) {
    stopPlacementFrame();
    placementGesture.reset();
    currentView = view;
    updatePointerControls();
    stopCameraInertia();
    switchCamera(view === 'perspective');
    camera.up.set(0, 1, 0);
    frameCamera(new T.Vector3(...cameraDirection(scene, view)).normalize());
  }

  function setView(view: View) {
    clearTapSequence();
    keepCameraPose();
    configureView(view);
    renderNow();
  }

  function fitView() {
    if (abort.signal.aborted) return;
    clearTapSequence();
    keepCameraPose();
    const direction = camera.position.clone().sub(controls.target).normalize();
    stopCameraInertia();
    frameCamera(direction);
    renderNow();
  }

  function settleReviewMotion(targets: MotionTargets) {
    options = { ...options, motionTargets: targets };
    if (motionPlayer.setTargets(targets, performance.now(), true)) {
      refreshDimensions();
      renderNow();
    }
  }

  function reviewCamera(): ReviewCamera {
    settleReviewMotion(options.motionTargets);
    const perspective = camera instanceof T.PerspectiveCamera;
    const view: ReviewCamera = {
      position: camera.position.toArray(),
      target: controls.target.toArray(),
      up: camera.up.toArray(),
      zoom: perspective ? camera.zoom : effectiveReviewZoom(camera.zoom, projection, reviewProjection, cssWidth / cssHeight),
    };
    if (perspective) view.projection = 'perspective';
    if (scene.motions?.length) view.openMotionIds = motionPlayer.openMotionIds;
    // Убираем оставшуюся инерцию, сохраняя позу, которая была в момент клика.
    const rawZoom = camera.zoom;
    const damping = controls.enableDamping;
    controls.enableDamping = false;
    controls.update();
    camera.position.fromArray(view.position);
    camera.zoom = rawZoom;
    camera.updateProjectionMatrix();
    controls.target.fromArray(view.target);
    controls.update();
    controls.enableDamping = damping;
    return view;
  }

  function partInReviewView(part: Part, view: ReviewCamera, isoHalfHeight: number, aspect: number) {
    const position = new T.Vector3(...view.position);
    const target = new T.Vector3(...view.target);
    const distance = position.distanceTo(target);
    let probe: T.PerspectiveCamera | T.OrthographicCamera;
    if (view.projection === 'perspective') {
      const { near, far } = perspectiveDistanceLimits(distance, fitDiagonal);
      probe = new T.PerspectiveCamera(reviewPerspectiveFov, aspect, near, far);
      probe.zoom = view.zoom;
    } else {
      const halfHeight = isoHalfHeight / view.zoom;
      probe = new T.OrthographicCamera(-halfHeight * aspect, halfHeight * aspect, halfHeight, -halfHeight,
        orthographicCamera.near, Math.max(distance * 4, 20));
    }
    probe.position.copy(position);
    probe.up.fromArray(view.up).normalize();
    probe.lookAt(target);
    probe.updateMatrixWorld();
    probe.updateProjectionMatrix();
    const volume = new T.Box3();
    for (const record of records) if (record.id === part.id) volume.expandByObject(record.mesh);
    for (const record of lines) if (record.id === part.id) volume.expandByObject(record.line);
    const box = volume.isEmpty() ? viewerBox(new T.Box3(new T.Vector3(...part.min).multiplyScalar(.001),
      new T.Vector3(...part.max).multiplyScalar(.001))) : volume;
    const frustum = new T.Frustum().setFromProjectionMatrix(probe.projectionMatrix.multiply(probe.matrixWorldInverse));
    return frustum.intersectsBox(box);
  }

  function setReviewCamera(view: ReviewCamera, partId: string, targets?: MotionTargets): 'bookmark' | 'iso' | false {
    const part = sourceParts.find(item => item.id === partId);
    if (abort.signal.aborted || !model || !part) return false;
    clearTapSequence();
    // Проверяем видимость детали уже в сохранённой позе механизма.
    if (targets) settleReviewMotion(targets);
    const aspect = cssWidth / cssHeight;
    const isoHalfHeight = frameHalfHeight(reviewProjection, aspect);
    if (!reviewCameraFitsModel(view, center.toArray(), fitDiagonal, isoHalfHeight) ||
        !partInReviewView(part, view, isoHalfHeight, aspect)) {
      setView('iso');
      return 'iso';
    }
    // Убираем остаток инерции перед переходом к сохранённому ракурсу.
    keepCameraPose();
    stopCameraInertia();
    switchCamera(view.projection === 'perspective');
    currentView = undefined;
    camera.position.fromArray(view.position);
    camera.up.fromArray(view.up).normalize();
    controls.target.fromArray(view.target);
    const distance = camera.position.distanceTo(controls.target);
    if (camera instanceof T.PerspectiveCamera) {
      camera.zoom = view.zoom;
      setPerspectiveDistanceLimits(distance, fitDiagonal);
    } else {
      const restored = restoreReviewFraming(view.zoom, reviewProjection, controls.minZoom, controls.maxZoom);
      camera.zoom = restored.zoom;
      camera.far = Math.max(distance * 4, 20);
      projection = restored.frame;
    }
    frustum();
    controls.update();
    updatePointerControls();
    renderNow();
    return 'bookmark';
  }

  function partVisible(id: string) {
    const group = parts.get(id)!;
    return options.groups[group.category] && !options.hidden.has(id) && !placementHidden.has(id) &&
      !group.hierarchy.some(id => options.hiddenGroups.has(id));
  }

  function applyLineDisplay(part: PartLine) {
    const previousVisible = part.line.visible;
    part.line.visible = partVisible(part.id);
    if (previousVisible !== part.line.visible) {
      numberCentersCurrent = false;
      hiddenNumbers = undefined;
      numberOcclusionPass = undefined;
    }
    const paint = partHighlighted(part.id) ? selectedLine : options.panelStyle === 'wire' ? wireEdge : part.original;
    part.line.material = section?.clipMaterials(paint, part.id) ?? paint;
  }

  function xrayMaterial(base: T.Material) {
    const cached = xrayMaterials.get(base);
    if (cached) return cached.material;
    const material = base.clone();
    // Three.js не копирует обработчики шейдера при клонировании материала.
    material.onBeforeCompile = base.onBeforeCompile;
    material.customProgramCacheKey = base.customProgramCacheKey;
    material.transparent = true;
    material.opacity = Math.min(base.opacity, xrayOpacity);
    material.depthWrite = false;
    const release = () => {
      base.removeEventListener('dispose', release);
      xrayMaterials.delete(base);
      material.dispose();
    };
    xrayMaterials.set(base, { material, release });
    base.addEventListener('dispose', release);
    return material;
  }

  function clearXrayMaterials() {
    for (const { release } of xrayMaterials.values()) release();
  }

  function applyDisplay(part: PartMesh) {
    const previousVisible = part.mesh.visible, previousMaterial = part.mesh.material;
    part.mesh.visible = partVisible(part.id);
    if (previousVisible !== part.mesh.visible) {
      numberCentersCurrent = false;
      hiddenNumbers = undefined;
    }
    const selected = partHighlighted(part.id);
    const wire = options.panelStyle === 'wire';
    // Предпросмотр декора сохраняет видимость текстуры выбранной детали.
    const preview = reviewMode ? reviewMaterials.materialFor(part) : previews.get(part.id);
    const shaded = options.panelStyle === 'white' ? white : selected && !reviewMode ? selection : part.original;
    const hasOutline = part.nativeOutline === undefined ? !!part.edges : !!part.nativeOutline;
    const base = preview ?? shaded;
    let paint = base;
    if (wire && hasOutline) paint = invisible;
    else if (options.panelStyle === 'xray' && !selected && !opaqueFasteners.has(part.id)) {
      paint = Array.isArray(base) ? base.map(xrayMaterial) : xrayMaterial(base);
    }
    if (options.presentation?.textures === false) paint = Array.isArray(paint) ? paint.map(surfaceTextures.flat) : surfaceTextures.flat(paint);
    part.mesh.material = section?.clipMaterials(paint, part.id) ?? paint;
    if (previousVisible !== part.mesh.visible || previousMaterial !== part.mesh.material) {
      numberOcclusionPass = undefined;
      hiddenNumbers = undefined;
    }
    shadows.updateMesh(part.mesh, previousVisible, previousMaterial);
    opaqueBatches?.update(part.mesh);
    if (outlineBatches) updateOutlineBlocker(part.mesh);
    const highlighted = part.mesh.visible && highlightedFasteners.has(part.id);
    if (part.edges) {
      part.edges.visible = part.mesh.visible && (options.presentation?.outlines !== false || wire || selected || highlighted);
      const edge = selected ? selectedEdge : highlighted ? fastenerEdge : wire ? wireEdge : standardEdge;
      part.edges.material = section?.clipMaterial(edge, part.id) ?? edge;
    }
    // У гладкой сетки без контура подсветка крепежа использует её исходные треугольники.
    const noOutline = part.nativeOutline === null || part.nativeOutline === undefined && part.edges?.geometry.getAttribute('position').count === 0;
    const showWireframe = highlighted && !selected && noOutline;
    if (showWireframe) {
      const wireframePaint = section?.clipMaterial(fastenerWire, part.id) ?? fastenerWire;
      if (part.fastenerWireframe) part.fastenerWireframe.material = wireframePaint;
      else {
        part.fastenerWireframe = new T.Mesh(part.mesh.geometry, wireframePaint);
        part.mesh.add(part.fastenerWireframe);
        if (outlineBatches) updateOutlineBlocker(part.fastenerWireframe);
      }
    } else if (part.fastenerWireframe) {
      outlineBlockers.delete(part.fastenerWireframe);
      part.fastenerWireframe.removeFromParent();
      part.fastenerWireframe = undefined;
    }
  }

  function refreshMaterialDisplay() {
    if (abort.signal.aborted) return;
    for (const part of records) applyDisplay(part);
    renderNow();
  }

  function setFastenerHighlight(ids: readonly string[]) {
    if (abort.signal.aborted) return;
    const next = new Set(ids.filter(id => parts.has(id)));
    if (next.size === highlightedFasteners.size && [...next].every(id => highlightedFasteners.has(id))) return;
    highlightedFasteners = next;
    refreshMaterialDisplay();
  }

  function setMeasurementOptions(next: ViewerMeasurementOptions) {
    if (next.enabled !== measurements.enabled) clearTapSequence();
    if (abort.signal.aborted) return;
    const redraw = next.enabled !== measurements.enabled || next.showAuthored !== measurements.showAuthored ||
      next.points !== measurements.points;
    measurements = next;
    if (redraw) renderNow();
  }

  function applyExplosion() {
    invalidateNumberPose();
    if (!moveExplosion && model && explosionAmount && explosionPlan.reach) {
      cachedMotionBounds.clear();
      moveExplosion = bindExplosion(modelFrame, model, explosionAnchors, explosionPlan.offsets);
    }
    moveExplosion?.(explosionAmount);
    section?.moved();
    shadows.invalidate();
  }

  function setExplosion(amount: number) {
    if (abort.signal.aborted) return;
    const next = Number.isFinite(amount) ? T.MathUtils.clamp(amount, 0, 1) : 0;
    if (next === explosionAmount) return;
    explosionAmount = next;
    applyExplosion();
    frustum();
    renderNow();
  }

  function updateMotionDisplay() {
    if (motionPlayer.settled) refreshDimensions();
    else applyExplosion();
  }

  function setReviewAppearance(textures?: ReadonlyMap<string, ReviewSurfaceTexture>) {
    const changedMode = reviewMode !== (textures !== undefined);
    reviewMode = textures !== undefined;
    reviewMaterials.setTextures(textures);
    if (changedMode) refreshMaterialDisplay();
  }

  function partHighlighted(id: string) {
    return options.selected === id || markedParts.has(id);
  }

  function refreshPartDisplay(id: string) {
    for (const part of recordsByPart.get(id) ?? []) {
      if ('mesh' in part) applyDisplay(part);
      else applyLineDisplay(part);
    }
  }

  function setSelected(selected?: string) {
    const previous = options.selected;
    if (abort.signal.aborted || previous === selected) return;
    options = { ...options, selected };
    let redraw = false;
    for (const id of [previous, selected]) {
      if (id === undefined || markedParts.has(id)) continue;
      refreshPartDisplay(id);
      redraw = true;
    }
    if (redraw) {
      selectionRedraw ??= 'wait-for-paint';
      requestFrame();
    }
  }

  function setMarkedParts(ids: ReadonlySet<string>) {
    if (abort.signal.aborted) return;
    const next = new Set<string>();
    const changed: string[] = [];
    for (const id of ids) {
      if (!parts.has(id)) continue;
      next.add(id);
      if (!markedParts.has(id)) changed.push(id);
    }
    for (const id of markedParts) if (!next.has(id)) changed.push(id);
    if (!changed.length) return;
    markedParts = next;
    let redraw = false;
    for (const id of changed) {
      if (id === options.selected) continue;
      refreshPartDisplay(id);
      redraw = true;
    }
    if (redraw) renderNow();
  }

  function setOptions(next: DisplayOptions) {
    const reduceMotion = reducedMotion.matches;
    const canStartOnFrame = phase === 'ready' && staticModelInstalled && motionPlayer.settled && !reduceMotion &&
      !measurements.enabled && !explosionAmount && !section && !shadows.enabled && !wallEditor && !placementEditor &&
      next.motionTargets !== options.motionTargets && next.groups === options.groups &&
      next.hiddenGroups === options.hiddenGroups && next.hidden === options.hidden && next.selected === options.selected &&
      next.dimensions === options.dimensions && next.dark === options.dark && next.panelStyle === options.panelStyle &&
      next.presentation === options.presentation && next.auxiliaryObjectsVisible === options.auxiliaryObjectsVisible;
    const leaveXray = options.panelStyle === 'xray' && next.panelStyle !== 'xray';
    const appearanceChanged = options.dark !== next.dark;
    options = next;
    const motionChanged = motionPlayer.setTargets(next.motionTargets, performance.now(), reduceMotion);
    if (canStartOnFrame && motionChanged && !motionPlayer.settled) {
      // Первый кадр применит движение. До него поза и настройки отображения те же.
      requestFrame();
      return;
    }
    if (auxiliaryLayer) auxiliaryLayer.group.visible = next.auxiliaryObjectsVisible === true;
    shadows.setEnabled(next.presentation?.shadows === true);
    opaqueBatches?.setReceiveShadow(shadows.enabled);
    updateGrid();
    section?.setFillOpacity(next.panelStyle === 'wire' ? 0 : next.panelStyle === 'xray' ? xrayOpacity : 1);
    if (motionChanged) updateMotionDisplay();
    gridPaint.color.set(next.dark ? '#465760' : '#859ba1');
    wireEdge.color.set(next.dark ? '#b3c5cd' : '#43565f');
    if (appearanceChanged) {
      const colors = selectionColors(next.dark);
      selection.color.set(colors.fill);
      selectedEdge.color.set(colors.accent);
      selectedLine.color.set(colors.accent);
      wallLayer?.setDark(next.dark);
    }
    fastenerEdge.color.set(next.dark ? '#ffb05b' : '#b95500');
    fastenerWire.color.copy(fastenerEdge.color);
    for (const part of records) applyDisplay(part);
    for (const part of lines) applyLineDisplay(part);
    if (leaveXray) clearXrayMaterials();
    renderNow();
  }

  function ensureOutline(part: PartMesh) {
    if (part.nativeOutline !== undefined) return part.nativeOutline ?? undefined;
    if (!part.edges) {
      const source = part.mesh.geometry;
      let geometry = outlines.get(source);
      if (!geometry) {
        geometry = new T.EdgesGeometry(source, 26);
        outlines.set(source, geometry);
      }
      part.edges = new T.LineSegments(geometry, standardEdge);
      part.mesh.add(part.edges);
      fixLocalMatrix(part.edges);
      worldMatricesCurrent = false;
      applyDisplay(part);
    }
    return part.edges.geometry;
  }

  function addOutlines() {
    if (nextOutline >= records.length) return false;
    const frameBudget = performance.now() + 3;
    let added = false;
    // Legacy GLBs have separate vertex buffers for repeated details. Limit outline work to a few milliseconds per frame.
    do {
      const part = records[nextOutline++];
      if (part.nativeOutline === undefined) {
        ensureOutline(part);
        added = true;
      }
    } while (nextOutline < records.length && performance.now() < frameBudget);
    return added;
  }

  function outlineBatchesAllowed() {
    return options.panelStyle === 'color' && options.presentation?.outlines !== false && !shadows.enabled &&
      !explosionAmount && motionPlayer.settled && motionPlayer.atBase && !wallEditor && !placementEditor;
  }

  function updateOutlineBlocker(object: T.Object3D) {
    if (!(object instanceof T.Mesh || object instanceof T.Line || object instanceof T.Points || object instanceof T.Sprite)) return;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    if (materials.some(material => material.visible && material.transparent)) outlineBlockers.add(object);
    else outlineBlockers.delete(object);
  }

  function hasVisibleOutlineBlocker() {
    for (const object of outlineBlockers) if (visibleObject(object)) return true;
    return false;
  }

  function canPrepareOutlineBatches() {
    return prepareOutlines && phase === 'ready' && nextOutline >= records.length && outlineBatchesAllowed();
  }

  function prepareOutlineBatches() {
    if (!canPrepareOutlineBatches()) return;
    prepareOutlines = false;
    const inputs: { line: T.LineSegments; generated: boolean }[] = [{ line: grid, generated: false }];
    for (const part of records) if (part.edges) inputs.push({ line: part.edges, generated: part.nativeOutline === undefined });
    for (const { line } of lines) inputs.push({ line, generated: false });
    const known = new Set<T.Object3D>(inputs.map(({ line }) => line));
    world.traverse(object => { if (!known.has(object)) updateOutlineBlocker(object); });
    outlineBatches = createViewerOutlineBatches(renderer, modelFrame, standardEdge, inputs);
    if (outlineBatches) worldMatricesCurrent = false;
  }

  function refreshDimensions() {
    if (!model) return;
    // Размеры учитывают положение механизмов. Разнесение и видимость меняют только показ.
    // Сгенерированные контуры используют вершины тех же сеток.
    if (motionPlayer.atBase) box = savedBox;
    else {
      moveExplosion?.(0);
      // Порядок механизмов берём из достигнутой позы, включая зависимости между ними.
      const pose = staticModelInstalled && motionPlayer.settled && !explosionAmount && !wallEditor && !placementEditor
        ? JSON.stringify(motionPlayer.openMotionIds) : undefined;
      const cached = pose === undefined ? undefined : cachedMotionBounds.get(pose);
      if (cached) box = cached;
      else {
        const packed = staticModelInstalled ? packedModelBounds(model) : undefined;
        box = packed ?? new T.Box3().setFromObject(model, true);
        if (pose !== undefined && packed) {
          cachedMotionBounds.set(pose, packed);
          if (cachedMotionBounds.size > maxCachedMotionPoses) {
            const oldest = cachedMotionBounds.keys().next();
            if (!oldest.done) cachedMotionBounds.delete(oldest.value);
          }
        }
      }
    }
    applyExplosion();
    dimensions = motionPlayer.atBase ? size : box.getSize(new T.Vector3()).multiplyScalar(1000).toArray();
    onDimensions({ size: dimensions, bottom: box.min.y * 1000 });
  }

  // Мгновенная подмена текстуры одной детали. UV в GLB запечены под родной раппорт
  // материала, поэтому повтор и поворот берем из настроек предпросмотра (обычно 1 и 0) —
  // точный вид придёт с новой редакцией GLB после сохранения. Полная текстура декора
  // может грузиться по сети заметное время, поэтому сначала показываем миниатюру.
  function setPartPreview(partId: string, texture: PartPreviewTexture) {
    if (abort.signal.aborted) return;
    const targets = records.filter(record => record.id === partId);
    if (!targets.length) return;
    const originals = Array.isArray(targets[0].original) ? targets[0].original : [targets[0].original];
    const base = originals.find((item): item is T.MeshStandardMaterial => (item as T.MeshStandardMaterial).isMeshStandardMaterial === true);
    if (!base) return;
    const token = ++previewToken;
    const apply = (loaded: T.Texture) => {
      if (abort.signal.aborted || token !== previewToken) return;
      loaded.center.set(.5, .5);
      loaded.rotation = (texture.rotationDeg ?? 0) * Math.PI / 180;
      loaded.repeat.set(texture.repeatX ?? 1, texture.repeatY ?? 1);
      const material = base.clone();
      material.map = loaded;
      material.needsUpdate = true;
      previews.get(partId)?.dispose();
      previews.set(partId, material);
      for (const record of records) if (record.id === partId) applyDisplay(record);
      renderNow();
    };
    if (texture.thumbUrl) {
      void loadPreviewTexture(texture.thumbUrl).then(loaded => {
        if (loaded) apply(loaded);
      });
    }
    void loadPreviewTexture(texture.url).then(loaded => {
      if (loaded) apply(loaded);
    });
  }

  function clearPartPreviews() {
    if (!previews.size) return;
    previewToken++;
    const touched = new Set(previews.keys());
    for (const preview of previews.values()) preview.dispose();
    previews.clear();
    for (const record of records) if (touched.has(record.id)) applyDisplay(record);
    renderNow();
  }

  function restoreMaterials() {
    // У клонов для сечений те же карты, что у исходных материалов.
    // disposeScene должен видеть исходные материалы и освобождать каждую карту один раз.
    for (const record of records) {
      record.mesh.material = record.original;
      if (record.edges) record.edges.material = standardEdge;
      if (record.fastenerWireframe) record.fastenerWireframe.material = fastenerWire;
    }
    for (const record of lines) record.line.material = record.original;
  }

  function install(next: T.Object3D, primary?: (mesh: T.Mesh) => boolean, native?: GlbNativeEdges, animated = false) {
    const nextRecords: PartMesh[] = [];
    const nextLines: PartLine[] = [];
    const nativeGeometry = new Map<T.Object3D, T.BufferGeometry | null>();
    let staticGraph = !animated;
    next.updateMatrixWorld(true);
    next.traverse(object => {
      staticGraph &&= staticModelNode(object);
      const line = (object as T.LineSegments).isLineSegments ? object as T.LineSegments : undefined;
      const mesh = (object as T.Mesh).isMesh ? object as T.Mesh : undefined;
      if (!line && !mesh) return;
      let node: T.Object3D | null = object;
      while (node && !parts.has(node.userData.partId)) node = node.parent;
      if (!node) return;
      const id = node.userData.partId as string;
      if (parts.get(id)!.lines) {
        if (line) nextLines.push({ id, line, anchor: node, original: line.material });
        return;
      }
      if (!mesh) return;
      const isPrimary = primary?.(mesh) ?? true;
      const panel = isPrimary ? texturePanels.get(id) : undefined;
      const textureSpace = panel ? panelTextureSpace(panel, mesh) :
        isPrimary && textureMeshes.has(id) ? meshTextureSpace(mesh) : undefined;
      const attribute = native?.get(node);
      let nativeOutline = nativeGeometry.get(node);
      let edges: PartMesh['edges'];
      if (attribute !== undefined && nativeOutline === undefined) {
        nativeOutline = attribute ? new T.BufferGeometry().setAttribute('position', attribute) : null;
        nativeGeometry.set(node, nativeOutline);
        if (nativeOutline) edges = new T.LineSegments(nativeOutline, standardEdge);
      }
      nextRecords.push({ id, mesh, anchor: node, original: mesh.material, primary: isPrimary, textureSpace, nativeOutline, edges });
    });
    const nextParts = new Map<string, (PartMesh | PartLine)[]>();
    for (const part of [...nextRecords, ...nextLines]) {
      const entries = nextParts.get(part.id);
      if (entries) entries.push(part);
      else nextParts.set(part.id, [part]);
    }
    if (!nextParts.size || nextParts.size !== parts.size) {
      for (const outline of nativeGeometry.values()) outline?.dispose();
      disposeScene(next, sharedMaterials);
      return false;
    }
    if (model) {
      opaqueBatches?.close();
      opaqueBatches = undefined;
      outlineBatches?.close();
      outlineBatches = undefined;
      outlineBlockers.clear();
      restoreMaterials();
      clearXrayMaterials();
      modelFrame.remove(model);
      disposeScene(model, sharedMaterials);
    }
    const root = new T.Group();
    root.add(next);
    // Матрицы модели рассчитаны выше. Флаг нового корня обновит мировые матрицы после присоединения.
    // Узлы с костями и пользовательским поведением могут менять позу других узлов импортированного дерева.
    if (staticGraph) next.traverse(object => { object.matrixAutoUpdate = false; });
    fixLocalMatrix(root);
    model = root;
    cachedMotionBounds.clear();
    clearTapSequence();
    modelRenderList = undefined;
    staticModelInstalled = staticGraph;
    numberAnchors = undefined;
    hiddenNumbers = undefined;
    invalidateNumberPose();
    rayCandidates = undefined;
    rayBoundsPrepared = false;
    records = nextRecords;
    lines = nextLines;
    recordsByPart = nextParts;
    installedParts = nextParts.size;
    nextOutline = 0;
    outlines.clear();
    recordsByMesh = new Map(records.map(record => [record.mesh, record]));
    recordsByLine = new Map(lines.map(record => [record.line, record]));
    for (const record of records) {
      if (record.edges) {
        record.anchor.add(record.edges);
        fixLocalMatrix(record.edges);
      }
      for (const material of Array.isArray(record.original) ? record.original : [record.original]) {
        Object.assign(material, panelDepthOffset);
      }
    }
    modelFrame.add(root);
    if (canBatchOpaqueMeshes && primary && records.length >= 128) {
      opaqueBatches = createViewerOpaqueBatches(modelFrame, records.map(record => record.mesh));
    }
    prepareOutlines = canBatchOpaqueMeshes && Boolean(primary) && staticGraph && records.length >= 128;
    section?.bind(records.map(record => record.mesh), mesh => recordsByMesh.get(mesh)!.anchor, mesh => recordsByMesh.get(mesh)!.id);
    const anchors = new Map<string, Set<T.Object3D>>();
    for (const { id, anchor } of [...records, ...lines]) {
      if (!anchors.has(id)) anchors.set(id, new Set());
      anchors.get(id)!.add(anchor);
    }
    motionPlayer.bind(modelFrame, root, anchors);
    explosionAnchors = anchors;
    moveExplosion = undefined;
    if (motionPlayer.settled && !motionPlayer.atBase) refreshDimensions();
    else applyExplosion();
    reviewMaterials.setParts(records);
    setOptions(options);
    return true;
  }

  function resizeBuffers() {
    const { clientWidth, clientHeight } = host;
    if (!clientWidth || !clientHeight) return false;
    cssWidth = clientWidth;
    cssHeight = clientHeight;
    renderer.setSize(cssWidth, cssHeight, false);
    const pixelRatio = renderer.getPixelRatio();
    overlay.width = Math.round(cssWidth * pixelRatio);
    overlay.height = Math.round(cssHeight * pixelRatio);
    overlay.getContext('2d')?.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    return true;
  }

  function rememberInitialPerspective() {
    initialPerspectivePose = { position: camera.position.clone(), target: controls.target.clone(), zoom: camera.zoom };
  }

  function resize() {
    const sizeChanged = cssWidth !== host.clientWidth || cssHeight !== host.clientHeight;
    if (!resizeBuffers()) return;
    const pose = initialPerspectivePose;
    // OrbitControls реагирует и на простой тап. Проверяем изменение позы только при изменении размера.
    const untouched = sizeChanged && pose && camera.position.distanceToSquared(pose.position) <= 1e-12 &&
      controls.target.distanceToSquared(pose.target) <= 1e-12 && camera.zoom === pose.zoom;
    if (untouched) {
      frameCamera(camera.position.clone().sub(controls.target).normalize());
      rememberInitialPerspective();
    } else {
      if (sizeChanged) keepCameraPose();
      frustum();
    }
    renderNow();
  }

  const drawingWalls = () => Boolean(wallEditor?.active && currentView === 'top');
  function updatePointerControls() {
    const drawing = drawingWalls();
    const lock = placementGesture.cameraLock();
    controls.enableRotate = !drawing;
    controls.mouseButtons.LEFT = lock === 'mouse' ? null : drawing ? T.MOUSE.PAN : T.MOUSE.ROTATE;
    controls.touches.ONE = lock === 'touch' ? null : T.TOUCH.ROTATE;
    // При рисовании один палец двигает конец стены. Два пальца оставляют штатные сдвиг и масштаб.
    if (!drawing) { drawingTouches.clear(); multiTouch = false; }
    renderer.domElement.style.cursor = lock ? 'grabbing' : drawing || (!wallEditor?.active && placementEditor?.catalog) ? 'crosshair' : '';
  }

  function stopHover() {
    if (hoverFrame !== undefined) window.cancelAnimationFrame(hoverFrame);
    hoverFrame = undefined;
    hoverPointer = undefined;
  }

  function updateGrid() {
    const enabled = options.presentation?.grid !== false;
    grid.visible = enabled && !wallEditor;
    wallLayer?.setGridVisible(enabled);
  }

  function setWallEditor(next: WallEditor | undefined, editingLength = false) {
    if (next?.active && !wallEditor?.active) {
      stopPlacementFrame();
      placementGesture.reset();
    }
    wallEditor = next;
    lengthEditing = editingLength;
    if (next && !wallLayer) {
      wallLayer = createWallEditorOverlay();
      wallLayer.setDark(options.dark);
      modelFrame.add(wallLayer.group);
    }
    wallLayer?.update(next, !savedRoomWalls || next?.replaceWalls === true);
    updateGrid();
    if (!drawingWalls() || lengthEditing) stopHover();
    updatePointerControls();
    renderNow();
  }

  function syncPlacedParts() {
    const targets = placementLayer?.hiddenTargets() ?? new Set<string>();
    const byPart = placementEditor?.byPartId;
    if (byPart === appliedPartMap && targets.size === appliedTargets.size && [...targets].every(key => appliedTargets.has(key))) return;
    const previous = placementHidden;
    const next = new Set<string>();
    for (const [partId, owner] of byPart ?? []) if (targets.has(placementKey(owner))) next.add(partId);
    appliedTargets = targets;
    appliedPartMap = byPart;
    placementHidden = next;
    for (const record of records) if (next.has(record.id) !== previous.has(record.id)) applyDisplay(record);
  }

  function setPlacementEditor(next: PlacementEditor | undefined) {
    if (!next || next.catalog?.id !== placementEditor?.catalog?.id) {
      stopPlacementFrame();
      placementGesture.reset();
    }
    placementEditor = next;
    if (next && !placementLayer) {
      placementLayer = createPlacementOverlay();
      modelFrame.add(placementLayer.group);
    }
    placementLayer?.setPending(next?.pending ?? noPendingPlacements);
    syncPlacedParts();
    updatePointerControls();
    if (placementLayer) renderNow();
  }

  function stopPlacementFrame() {
    if (placementFrame !== undefined) window.cancelAnimationFrame(placementFrame);
    placementFrame = undefined;
    placementPointer = undefined;
  }

  function movePlacement(event: PointerEvent) {
    if (!placementGesture.wantsMove(event)) return;
    placementPointer = event;
    if (placementFrame !== undefined) return;
    placementFrame = window.requestAnimationFrame(() => {
      placementFrame = undefined;
      const pointer = placementPointer;
      placementPointer = undefined;
      if (pointer) placementGesture.move(pointer);
    });
  }

  const placementDown = (event: PointerEvent) => {
    if (!placementEditor || wallEditor?.active) return;
    stopPlacementFrame();
    placementGesture.begin(event);
    // OrbitControls видит указатель, но первую кнопку/палец отдаёт инструменту. Второй палец начинает масштабирование.
    updatePointerControls();
  };

  const pointerDown = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0) clearTapSequence();
    if (drawingWalls() && event.pointerType === 'touch') {
      drawingTouches.add(event.pointerId);
      if (drawingTouches.size > 1) {
        multiTouch = true;
        stopHover();
      }
    }
    pointer = event.button === 0 && event.isPrimary ? { id: event.pointerId, x: event.clientX, y: event.clientY } : undefined;
  };
  const pointerMove = (event: PointerEvent) => {
    if (controls.enableDamping && (event.buttons || event.pointerType === 'touch') && !placementGesture.cameraLock()) {
      dampingPending = true;
      requestFrame();
    }
    if (pointer?.id === event.pointerId && Math.hypot(pointer.x - event.clientX, pointer.y - event.clientY) > tapDistancePx) {
      pointer = undefined;
      clearTapSequence();
    }
    movePlacement(event);
    const hovering = event.pointerType === 'touch'
      ? !multiTouch && drawingTouches.has(event.pointerId)
      : event.buttons === 0;
    if (!drawingWalls() || lengthEditing || !event.isPrimary || !hovering) return;
    hoverPointer = { x: event.clientX, y: event.clientY };
    if (hoverFrame !== undefined) return;
    hoverFrame = window.requestAnimationFrame(() => {
      hoverFrame = undefined;
      const cursor = hoverPointer;
      if (!cursor || !drawingWalls() || lengthEditing || !wallEditor) return;
      const hit = floorPointAt(ray, camera, host.getBoundingClientRect(), cursor.x, cursor.y, depthSign);
      if (hit) hoverTolerance = hit.toleranceMm;
      wallEditor.onHover(hit?.point, hoverTolerance);
    });
  };
  function clearDrawingHover() {
    stopHover();
    if (drawingWalls() && !lengthEditing) wallEditor?.onHover(undefined, hoverTolerance);
  }
  const pointerLeave = (event: PointerEvent) => {
    stopPlacementFrame();
    placementGesture.leave();
    if (event.pointerType !== 'touch') clearDrawingHover();
  };
  function finishDrawingTouch(event: PointerEvent) {
    if (!drawingTouches.delete(event.pointerId)) return false;
    const fromMultiTouch = multiTouch;
    if (!drawingTouches.size) multiTouch = false;
    return fromMultiTouch;
  }
  const pointerCancel = (event: PointerEvent) => {
    finishDrawingTouch(event);
    stopPlacementFrame();
    placementGesture.cancelPointer(event);
    updatePointerControls();
    pointer = undefined;
    clearTapSequence();
    clearDrawingHover();
  };
  const placementCaptureLost = (event: PointerEvent) => {
    if (!placementEditor || wallEditor?.active) return;
    stopPlacementFrame();
    if (placementGesture.cameraLock()) pointer = undefined;
    placementGesture.cancelPointer(event);
    updatePointerControls();
  };
  function pointerRay(clientX: number, clientY: number, pixels = 6): Vec2 | undefined {
    const rect = host.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const point: Vec2 = [clientX - rect.left, clientY - rect.top];
    const screen = new T.Vector2(point[0] / rect.width * 2 - 1, 1 - point[1] / rect.height * 2);
    if (camera instanceof T.PerspectiveCamera) {
      updatePerspectiveNear();
      camera.updateMatrixWorld();
      // Raycaster принимает один допуск на все глубины. Экранный допуск проверяем у каждого попадания.
      const height = camera.getViewSize(camera.far, new T.Vector2()).y;
      ray.params.Line = { threshold: pixels * height / rect.height };
    } else {
      ray.params.Line = { threshold: pixels * (camera.top - camera.bottom) / (rect.height * camera.zoom) };
    }
    ray.setFromCamera(screen, camera);
    return point;
  }

  function containsHit(point: T.Vector3, object: T.Object3D) {
    return (camera instanceof T.OrthographicCamera || perspectivePointVisible(point)) &&
      (!section || section.contains(point, partRecord(object)?.id));
  }

  function pointerHits(point: Vec2, tolerance: number) {
    const hits = ray.intersectObjects<T.Mesh | T.LineSegments>(visibleGeometryOnRay(), false);
    if (!(camera instanceof T.PerspectiveCamera)) return hits;
    const range = { near: camera.near, far: camera.far, depth: cameraDepth };
    let adjusted = false;
    const visible = hits.filter(hit => {
      const line = recordsByLine.get(hit.object)?.line;
      if (!line) return perspectivePointVisible(hit.point);
      if (hit.index === undefined) return false;
      const closest = perspectiveLinePoint(line, hit.index, point, tolerance, asPixel, range);
      if (!closest) return false;
      hit.point = closest;
      hit.distance = closest.clone().sub(ray.ray.origin).dot(ray.ray.direction);
      adjusted = true;
      return true;
    });
    if (adjusted) visible.sort((a, b) => a.distance - b.distance);
    return visible;
  }

  // Общий луч для выбора кликом и для контекстного меню; координаты — внутри вьювера.
  const pickAt = (clientX: number, clientY: number, eligible?: ReadonlySet<string>) => {
    const tolerance = 6;
    const point = pointerRay(clientX, clientY, tolerance);
    if (!point) return;
    const hits = pointerHits(point, tolerance);
    const touched = section || eligible ? hits.find(hit => (!section || containsHit(hit.point, hit.object)) &&
      (!eligible || eligible.has(partRecord(hit.object)?.id ?? ''))) : hits[0];
    const part = touched && partRecord(touched.object);
    return part ? { id: part.id, point } : undefined;
  };

  function visibleObject(object: T.Object3D) {
    for (let node: T.Object3D | null = object; node; node = node.parent) if (!node.visible) return false;
    return true;
  }

  function rayBoundsAtBase() {
    return !explosionAmount && motionPlayer.settled && motionPlayer.atBase;
  }

  function canPrepareRayBounds() {
    return !rayBoundsPrepared && phase === 'ready' && records.length >= minRayCandidateMeshes && rayBoundsAtBase();
  }

  function prepareRayBounds() {
    if (!canPrepareRayBounds()) return;
    rayCandidates ??= createViewerRayCandidates(records.map(part => part.mesh));
    rayBoundsPrepared = rayCandidates.prepareFrame();
  }

  function visibleGeometryOnRay() {
    const cached = rayBoundsAtBase() ? rayCandidates : undefined;
    const objects: (T.Mesh | T.LineSegments)[] = cached?.candidates(ray.ray, visibleObject) ?? [];
    if (!cached) {
      for (const { mesh } of records) if (visibleObject(mesh)) objects.push(mesh);
    }
    // Луч может зацепить линию на расстоянии от неё в пределах экранного допуска.
    for (const { line } of lines) if (visibleObject(line)) objects.push(line);
    return objects;
  }

  function partRecord(object: T.Object3D) {
    return recordsByMesh.get(object) ?? recordsByLine.get(object);
  }

  function measureAt(event: PointerEvent) {
    if (abort.signal.aborted || !measurements.onPick || phase !== 'ready' ||
        !motionPlayer.settled || explosionAmount || wallEditor?.active || placementEditor?.catalog || options.panelStyle === 'wire') return;
    const tolerance = event.pointerType === 'touch' ? 14 : 8;
    const point = pointerRay(event.clientX, event.clientY, tolerance);
    if (!point) return;
    const hit = pointerHits(point, tolerance).find(intersection => {
      if (section && !containsHit(intersection.point, intersection.object)) return false;
      const paint = intersection.object.material;
      const material = Array.isArray(paint) ? paint[intersection.face?.materialIndex ?? 0] : paint;
      return material?.visible && (!material.transparent || material.opacity > 0);
    });
    if (!hit) return;
    const perspective = camera instanceof T.PerspectiveCamera ? { near: camera.near, far: camera.far, depth: cameraDepth } : undefined;
    const contains = section || perspective ? (point: T.Vector3) => containsHit(point, hit.object) : undefined;
    const line = recordsByLine.get(hit.object);
    if (line) {
      measurements.onPick(snapLineMeasurement(line.id, hit, line.line, point, tolerance, asPixel, modelFrame, contains));
      return;
    }
    const part = recordsByMesh.get(hit.object);
    if (!part) return;
    measurements.onPick(snapMeasurement(part.id, { ...hit, object: part.mesh }, point, tolerance,
      asPixel, modelFrame, () => ensureOutline(part), contains, perspective));
  }
  const placementGesture = createPlacementGesture({
    editor: () => wallEditor?.active ? undefined : placementEditor,
    targetAt({ clientX, clientY }, floor, editor) {
      const picked = pickAt(clientX, clientY);
      const owner = picked && editor.byPartId.get(picked.id);
      return owner ?? (floor && editor.draftAt?.(floor.point, floor.toleranceMm));
    },
    floorAt({ clientX, clientY }) {
      const vertical = Math.abs(camera.getWorldDirection(new T.Vector3()).y);
      if (vertical < .08) return;
      const floor = floorPointAt(ray, camera, host.getBoundingClientRect(), clientX, clientY, depthSign);
      return floor && { ...floor, toleranceMm: floor.toleranceMm / Math.max(vertical, .25) };
    },
    show(hint) {
      placementLayer?.setPreview(hint);
      syncPlacedParts();
      onPlacementPreview?.(hint);
      renderNow();
    },
  });
  const pointerUp = (event: PointerEvent) => {
    stopPlacementFrame();
    const handledPlacement = placementGesture.end(event);
    updatePointerControls();
    if (handledPlacement || finishDrawingTouch(event)) {
      pointer = undefined;
      clearTapSequence();
      return;
    }
    if (!pointer || pointer.id !== event.pointerId ||
        Math.hypot(pointer.x - event.clientX, pointer.y - event.clientY) > tapDistancePx) {
      clearTapSequence();
      return;
    }
    pointer = undefined;
    if (drawingWalls() && wallEditor) {
      clearTapSequence();
      stopHover();
      if (lengthEditing) return;
      const hit = floorPointAt(ray, camera, host.getBoundingClientRect(), event.clientX, event.clientY, depthSign);
      if (hit) wallEditor.onPoint(hit.point, hit.toleranceMm);
      return;
    }
    if (measurements.enabled) { clearTapSequence(); measureAt(event); return; }
    const picked = pickAt(event.clientX, event.clientY, selectablePartIds);
    const source = event.pointerType;
    if (picked && (source === 'touch' || source === 'mouse')) {
      // Луч уже проверен. Тач ждёт подтверждения цели, мышь получает системное число щелчков.
      pendingPick = { id: event.pointerId, x: event.clientX, y: event.clientY, at: performance.now(), source,
        pick: { ...picked, touch: source === 'touch' } };
      return;
    }
    clearTapSequence();
    onSelect(picked && { ...picked, touch: false });
  };

  function selectTap(pick: ViewerPick, source: 'mouse' | 'touch', at: number, clickCount: number) {
    const previous = previousTap;
    const repeat = source === 'mouse' ? clickCount === 2 : previous && at - previous.at <= tapPairWindowMs;
    const pair = previous && repeat && previous.source === source &&
      Math.hypot(previous.point[0] - pick.point[0], previous.point[1] - pick.point[1]) <= tapDistancePx;
    // Только обычный выбор с известным механизмом может начать пару.
    const repeatable = onSelect(pair ? { ...pick, previousPartId: previous.partId } : pick);
    previousTap = repeatable === true ? { partId: pick.id, point: pick.point, source, at } : undefined;
  }

  function clearTapSequence() {
    previousTap = undefined;
    pendingPick = undefined;
  }

  const beforePointerDown = (event: PointerEvent) => {
    if (pendingPick || event.target !== renderer.domElement || !event.isPrimary || event.button !== 0) clearTapSequence();
  };
  const finishTap = (event: MouseEvent) => {
    const pending = pendingPick;
    pendingPick = undefined;
    if (!pending) return;
    const pointerType = 'pointerType' in event ? event.pointerType : undefined;
    const pointerId = 'pointerId' in event && typeof event.pointerId === 'number' ? event.pointerId : 0;
    const fromTouch = pending.source === 'touch';
    const near = Math.hypot(event.clientX - pending.x, event.clientY - pending.y) <= tapDistancePx;
    // В WebKit click может перейти на тип mouse и другой pointerId после касания.
    const sameTouch = pointerType === 'touch' && pending.id > 0 && pointerId > 0 ? pointerId === pending.id : near;
    const matches = fromTouch
      ? (!pointerType || pointerType === 'touch' || pointerType === 'mouse') && sameTouch
      : (!pointerType || pointerType === 'mouse') && near && event.target === renderer.domElement;
    if (event.button !== 0 || !event.detail || !matches) {
      clearTapSequence();
      return;
    }
    // Браузер может перенаправить click соседней кнопке при уточнении попадания пальцем.
    if (fromTouch && event.target !== renderer.domElement) {
      event.preventDefault();
      event.stopPropagation();
    }
    selectTap(pending.pick, pending.source, pending.at, event.detail);
  };
  const contextMenu = (event: MouseEvent) => {
    clearTapSequence();
    event.preventDefault();
    if (!onContext || drawingWalls()) return;
    const picked = pickAt(event.clientX, event.clientY);
    onContext(picked ? { id: picked.id, point: picked.point } : undefined);
  };
  const dragOver = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes(plannerCatalogDragType) || !placementGesture.previewCatalog(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };
  const drop = (event: DragEvent) => {
    const token = event.dataTransfer?.getData(plannerCatalogDragType);
    if (token && placementGesture.dropCatalog(event, token)) event.preventDefault();
  };
  const dragLeave = () => placementGesture.leave();
  const preventDragZoom = (event: WheelEvent) => {
    clearTapSequence();
    if (placementGesture.cameraLock()) { event.preventDefault(); event.stopImmediatePropagation(); }
  };
  const cancelPlacement = () => {
    stopPlacementFrame();
    if (placementGesture.cameraLock()) pointer = undefined;
    placementGesture.reset();
    updatePointerControls();
  };
  const cancelPlacementKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || wallEditor?.active ||
        (!placementGesture.cameraLock() && !placementEditor?.catalog) ||
        (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]'))) return;
    event.preventDefault();
    cancelPlacement();
    placementEditor?.cancel?.();
  };
  const report = (next: ViewerPhase) => {
    phase = next;
    onState({ phase: next, parts: installedParts });
    if (hasFrameWork()) requestFrame();
    if (numberLayer && canOccludeNumbers()) syncNumberOcclusionView();
    updateNumberOcclusion();
  };
  const contextLost = (event: Event) => {
    event.preventDefault();
    abort.abort();
    cancelFrame();
    cancelNumberOcclusion();
    report('unavailable');
  };
  function loadFullModel() {
    if (!url || auxiliaryOnly || loadingFullModel || abort.signal.aborted) return;
    loadingFullModel = true;
    report(model ? 'preview' : 'loading');
    void loadLocalGlb(url, abort.signal, preloadedGlb)
      .then(async gltf => {
        let native: GlbNativeEdges;
        try { native = await readGlbNativeEdges(gltf, abort.signal); }
        catch (failure) { disposeScene(gltf.scene, sharedMaterials); throw failure; }
        if (abort.signal.aborted) disposeScene(gltf.scene, sharedMaterials);
        else report(install(gltf.scene, mesh => isPrimaryGlbPrimitive(gltf, mesh), native, Boolean(gltf.animations?.length))
          ? 'ready' : model ? 'limited' : 'failed');
      })
      .catch(() => { if (!abort.signal.aborted) report(model ? 'limited' : 'failed'); })
      .finally(() => { loadingFullModel = false; });
  }

  const observer = new ResizeObserver(resize);
  observer.observe(host);
  renderer.domElement.addEventListener('pointerdown', placementDown, true);
  renderer.domElement.addEventListener('pointerdown', pointerDown);
  renderer.domElement.addEventListener('pointermove', pointerMove);
  renderer.domElement.addEventListener('pointerup', pointerUp);
  renderer.domElement.addEventListener('pointercancel', pointerCancel);
  renderer.domElement.addEventListener('lostpointercapture', placementCaptureLost);
  renderer.domElement.addEventListener('wheel', preventDragZoom, { passive: false, capture: true });
  renderer.domElement.addEventListener('dragover', dragOver);
  renderer.domElement.addEventListener('drop', drop);
  renderer.domElement.addEventListener('dragleave', dragLeave);
  window.addEventListener('pointerdown', beforePointerDown, { capture: true, signal: abort.signal });
  window.addEventListener('click', finishTap, { capture: true, signal: abort.signal });
  window.addEventListener('blur', clearTapSequence, { signal: abort.signal });
  window.addEventListener('blur', cameraGestureEnded, { signal: abort.signal });
  window.addEventListener('blur', cancelPlacement);
  window.addEventListener('keydown', cancelPlacementKey);
  stage.addEventListener('pointerleave', pointerLeave);
  renderer.domElement.addEventListener('contextmenu', contextMenu);
  renderer.domElement.addEventListener('webglcontextlost', contextLost);
  controls.addEventListener('change', markCameraDirty);
  controls.addEventListener('start', cameraGestureStarted);
  controls.addEventListener('end', cameraGestureEnded);
  setWallEditor(initialWallEditor);
  setPlacementEditor(initialPlacementEditor);
  const sized = resizeBuffers();
  // Масштаб сохранённых ортографических камер отсчитывается от изометрической рамки.
  configureView('iso');
  const reviewProjection = projection;
  const startView = initialWallEditor?.active ? 'top' : initialView;
  if (startView !== 'iso') configureView(startView);
  if (startView === 'perspective') rememberInitialPerspective();
  if (sized) renderNow();
  if (!emptyRoom && !auxiliaryOnly && !scene.previewParts?.length) {
    // Параметрические детали можно показать до загрузки GLB с текстурами.
    try { install(createScenePreview(scene)); } catch { /* GLB по-прежнему может загрузиться. */ }
  }
  if (emptyRoom || auxiliaryOnly) report('ready');
  else if (url) loadFullModel();
  else report(model ? 'limited' : 'failed');

  return {
    setView,
    fitView,
    zoomBy,
    setSelected,
    setMarkedParts,
    setPickFilter: (ids: ReadonlySet<string> | undefined) => {
      selectablePartIds = ids;
      clearTapSequence();
    },
    setOptions,
    setFastenerHighlight,
    setMeasurementOptions,
    setExplosion,
    capturePng,
    setWallEditor,
    setPlacementEditor,
    loadFullModel,
    setReviewAppearance,
    reviewCamera,
    setReviewCamera,
    setPartPreview,
    clearPartPreviews,
    angle(): CameraAngle {
      return {
        direction: camera.getWorldDirection(new T.Vector3()).negate().toArray(),
        up: new T.Vector3(0, 1, 0).applyQuaternion(camera.quaternion).toArray(),
      };
    },
    close() {
      abort.abort();
      markedParts.clear();
      stopHover();
      stopPlacementFrame();
      observer.disconnect();
      cancelFrame();
      cancelNumberOcclusion();
      controls.removeEventListener('change', markCameraDirty);
      controls.removeEventListener('start', cameraGestureStarted);
      controls.removeEventListener('end', cameraGestureEnded);
      controls.dispose();
      renderer.domElement.removeEventListener('webglcontextlost', contextLost);
      renderer.domElement.removeEventListener('pointerdown', placementDown, true);
      renderer.domElement.removeEventListener('pointerdown', pointerDown);
      renderer.domElement.removeEventListener('pointermove', pointerMove);
      renderer.domElement.removeEventListener('pointerup', pointerUp);
      renderer.domElement.removeEventListener('pointercancel', pointerCancel);
      renderer.domElement.removeEventListener('lostpointercapture', placementCaptureLost);
      renderer.domElement.removeEventListener('wheel', preventDragZoom, true);
      renderer.domElement.removeEventListener('dragover', dragOver);
      renderer.domElement.removeEventListener('drop', drop);
      renderer.domElement.removeEventListener('dragleave', dragLeave);
      window.removeEventListener('blur', cancelPlacement);
      window.removeEventListener('keydown', cancelPlacementKey);
      stage.removeEventListener('pointerleave', pointerLeave);
      renderer.domElement.removeEventListener('contextmenu', contextMenu);
      previewToken++;
      reviewMaterials.close();
      opaqueBatches?.close();
      opaqueBatches = undefined;
      outlineBatches?.close();
      outlineBatches = undefined;
      modelRenderList = undefined;
      rayCandidates = undefined;
      numberAnchors = undefined;
      visibleNumberAnchors.length = 0;
      numberCandidates.length = 0;
      clippedNumberCandidates.length = 0;
      numberOcclusion = undefined;
      numberOcclusionPass = undefined;
      numberLayer = undefined;
      hiddenNumbers = undefined;
      for (const preview of previews.values()) preview.dispose();
      previews.clear();
      restoreMaterials();
      clearXrayMaterials();
      for (const texture of loadedPreviewTextures) texture.dispose();
      loadedPreviewTextures.clear();
      previewTextures.clear();
      surfaceTextures.close();
      wallLayer?.close();
      placementLayer?.close();
      section?.close();
      auxiliaryLayer?.close();
      shadows.close();
      disposeScene(world, sharedMaterials);
      for (const material of sharedMaterials) material.dispose();
      reflection?.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      const context = renderer.getContext();
      if ('fenceSync' in context) setTimeout(() => releaseViewerContext(context), 0);
    },
  };
}
