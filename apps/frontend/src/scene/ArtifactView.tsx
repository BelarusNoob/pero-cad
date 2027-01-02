import { memo, useCallback, useLayoutEffect, useRef, useState } from 'react';
import {
  Box3, GridHelper, LineSegments, LoadingManager, MathUtils, Mesh, PCFSoftShadowMap,
  Matrix4, Raycaster, Scene, Vector2, Vector3, WebGLRenderer, type Color, type Group,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { ArtifactViewProps } from '../artifacts.js';
import { artifactDirection, artifactGrid, prepareArtifact } from './artifact-model.js';
import { applyGlbProjectiveTextures } from '../../../web/src/three-projective-texture.js';
import { disposeScene, readGlbNativeEdges, type GlbNativeEdges } from '../../../web/src/three-assets.js';
import { xrayLight } from './xray-light.js';
import { OrbitMemory, pickPart, type Preset } from './artifact-inspect.js';
import { createViewCamera, fitExtent, frameOrtho, keepPivot, lineThreshold, minZoom, maxZoom, phoneFrame, projectBounds, syncViewCamera, zoomStep } from './ortho.js';
import { illuminate, paintModel } from './artifact-light.js';
import { dimensionLines } from './dimensions.js';
import { captureJpeg, viewDetails, type CaptureSlot } from './screen-capture.js';
import type { CaptureView } from '../live/types.js';
import { RenderFailure } from '../app/work/Viewer';

type ViewMemory = {
  orbit: OrbitMemory;
  finishes?: Map<string,Color>;
};
class WebglUnavailable extends Error {}

export function openingAt(state:Pick<ArtifactViewProps,'opened'|'inspection'>,id:string) {
  return state.inspection?.positions.get(id) ?? Number(state.opened.has(id));
}

async function readScene(base64: string, signal: AbortSignal) {
  const manager = new LoadingManager();
  manager.setURLModifier(path => {
    // GLTFLoader сам создаёт URL встроенных в BIN материалов SketchUp.
    if(path.startsWith('blob:') && new URL(path).origin===location.origin)return path;
    throw new Error('Внешние ресурсы в предпросмотре запрещены.');
  });
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const gltf = await new GLTFLoader(manager).parseAsync(bytes.buffer, '');
  try {
    applyGlbProjectiveTextures([gltf.scene]);
    // Сохраняем исходные рёбра из того же встроенного GLB. Если в старом
    // файле нет корректной разметки, остаётся обводка по самой поверхности.
    const edges=await readGlbNativeEdges(gltf,signal).catch(()=>new Map());
    signal.throwIfAborted();
    return {root:gltf.scene,edges};
  }catch(error){
    disposeScene(gltf.scene);
    throw error;
  }
}

function mount(canvas: HTMLCanvasElement, labels: HTMLCanvasElement, root: Group, initial: ArtifactViewProps,
  nativeEdges: GlbNativeEdges, memory: ViewMemory, ready:()=>void) {
  const { artifact } = initial;
  const model = prepareArtifact(root, artifact);
  const { size, frame, primitives } = model;
  const meshes = primitives.map(({ mesh }) => mesh);
  const context = canvas.getContext('webgl2', { alpha: true, antialias: true });
  if (!context) throw new WebglUnavailable('Требуется WebGL 2.');
  // При смене редакции сам холст и его контекст остаются прежними. Не переносим
  // режим загрузки CanvasTexture в служебные 3D-текстуры нового рендерера.
  context.pixelStorei(context.UNPACK_FLIP_Y_WEBGL, false);
  context.pixelStorei(context.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  const renderer = new WebGLRenderer({ canvas, context, alpha: true });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  const scene = new Scene();
  const radius = Math.max(1, size.length());
  const camera = createViewCamera(radius * 20);
  const display = camera.clone();
  const center = new Vector3(0, size.y / 2, 0);
  const pan = new Vector2();
  const controls = new OrbitControls(camera, canvas);
  controls.minZoom = minZoom;
  controls.maxZoom = maxZoom;
  controls.rotateSpeed = 0.72;
  const gridSize = artifactGrid(radius);
  const grid = new GridHelper(gridSize.span, gridSize.divisions, 0x7d7a72, 0x938e85);
  grid.material.transparent = true;
  grid.material.opacity = 0.26;
  grid.material.depthWrite = false;
  scene.add(frame, grid);
  const { shadow, key } = illuminate(scene, artifact, size);
  const feet = artifact.parts.filter(p => p.min[1] <= artifact.bounds.min[1] + 1);

  // При начальном кадрировании учитываем также ход ящика и дугу поворота двери.
  // При открывании и смене выделения камера остаётся на месте.
  const targets: Vector3[] = [];
  function includeBounds(box: Box3) {
    if (box.isEmpty()) return;
    for (let i = 0; i < 8; i++) {
      targets.push(new Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y,
        i & 4 ? box.max.z : box.min.z));
    }
  }
  const tracks = artifact.motions.flatMap(m => m.tracks);
  const moving = new Set(tracks.flatMap(track => track.partIds));
  const travelMeshes = primitives.filter(({part})=>moving.has(part.id)).map(({mesh})=>mesh);
  const steps = tracks.reduce((n, track) =>
    track.type === 'hinge' ? Math.max(n, Math.ceil(Math.abs(track.angleDegrees) / 15)) : n, 1);
  const distance = radius * 4;
  controls.target.copy(center);
  camera.position.copy(artifactDirection(artifact,'home')).setLength(distance).add(center);
  controls.update();
  syncViewCamera(display, camera, center);
  model.pose(0);
  includeBounds(new Box3().setFromObject(frame, true));
  const closed = projectBounds(display,meshes);
  const travel = closed.clone(), matrix = new Matrix4(), corners = new Box3();
  for (let i = 1; i <= steps && moving.size; i++) {
    model.pose(i / steps);
    frame.updateMatrixWorld();
    const box = new Box3();
    for (const mesh of travelMeshes) {
      box.expandByObject(mesh);
      // Для запаса на движение достаточно габаритов каждого узла. Общее
      // положение корпуса зафиксировано до начала прохода и не пересчитывается.
      if (mesh.geometry.boundingBox) {
        matrix.multiplyMatrices(display.matrixWorldInverse,mesh.matrixWorld);
        travel.union(corners.copy(mesh.geometry.boundingBox).applyMatrix4(matrix));
      }
    }
    includeBounds(box);
  }
  const paint = paintModel(model, nativeEdges, initial.viewKey ? {
    key:initial.viewKey, parts:artifact.parts, previous:memory.finishes,
  } : undefined);
  memory.finishes=undefined;
  const duration = getComputedStyle(canvas).getPropertyValue('--motion-view').trim();
  const fadeMs = (parseFloat(duration)||0) * (duration.endsWith('ms')?1:1000);
  let firstFrame:number|undefined;
  const lighting = xrayLight(scene, renderer, grid);
  const phone = window.matchMedia('(max-width:780px)');
  const mobileFrame = phoneFrame(closed,travel);
  const extent = fitExtent(display, targets);
  let state = initial;
  let pending = 0;
  const fractions = new Map<string, number>();
  const animations = artifact.motions.map(({ id }) => {
    const value = openingAt(initial,id);
    fractions.set(id, value);
    return { id, from: value, to: value, start: 0 };
  });
  model.pose(fractions);
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let painted = false;

  function schedule() {
    if (!pending) pending = requestAnimationFrame(render);
  }
  function render(now: number) {
    pending = 0;
    let changed = false;
    for (const { id, from, to, start } of animations) {
      if (fractions.get(id) === to) continue;
      const t = reduced.matches ? 1 : MathUtils.clamp((now - start) / 375, 0, 1);
      fractions.set(id, t === 1 ? to : MathUtils.lerp(from, to, t * t * (3 - 2 * t)));
      changed = true;
      if (t < 1) schedule();
    }
    if (changed) {
      model.pose(fractions);
      renderer.shadowMap.needsUpdate = true;
    }
    firstFrame??=now;
    const progress=reduced.matches||!fadeMs ? 1 : MathUtils.clamp((now-firstFrame)/fadeMs,0,1);
    if (paint.blend(progress)) schedule();
    draw();
    if (!painted) { painted=true; ready(); }
  }
  function draw() {
    syncViewCamera(display, camera, center);
    renderer.render(scene, display);
    if (state.dimensions && labels.clientWidth && labels.clientHeight)
      dimensionLines(labels, display, state.dark, size);
  }

  let preset: Preset = 'home';
  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (renderer.getPixelRatio() !== dpr) renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    labels.width = Math.round(w * dpr);
    labels.height = Math.round(h * dpr);
    frameOrtho(camera, extent, w, h, pan, phone.matches?mobileFrame:undefined);
    schedule();
  }
  function view(mode: ArtifactViewProps['camera']['mode']) {
    if (mode === 'zoom-in' || mode === 'zoom-out') {
      camera.zoom = zoomStep(camera.zoom,mode);
      camera.updateProjectionMatrix();
      controls.update();
      return;
    }
    preset = mode;
    if (mode === 'home') {
      camera.zoom = 1;
      pan.set(0,0);
    }
    controls.target.copy(center);
    const direction = artifactDirection(artifact,mode);
    camera.position.copy(direction).setLength(distance).add(controls.target);
    controls.update();
    if (camera.view) frameOrtho(camera,extent,camera.view.fullWidth,camera.view.fullHeight,pan,phone.matches?mobileFrame:undefined);
  }
  function update(next: ArtifactViewProps) {
    if (state.camera.seq !== next.camera.seq) view(next.camera.mode);
    state = next;
    let snapped = false;
    for (const motion of animations) {
      const next = openingAt(state,motion.id);
      // Не интерполируем проверенную позу. Даже кадр, отправленный сразу
      // после нажатия, должен совпадать с расчётом, включая зависимые двери.
      if (state.inspection) {
        if (fractions.get(motion.id) !== next) snapped = true;
        motion.from = motion.to = next;
        fractions.set(motion.id, next);
        continue;
      }
      if (motion.to === next) continue;
      motion.from = fractions.get(motion.id)!;
      motion.to = next;
      motion.start = performance.now();
    }
    if (snapped) model.pose(fractions);
    grid.visible = state.grid;
    // Скрытая опора не должна оставлять пятно, запечённое в общей текстуре пола.
    shadow.visible = !state.xray && !feet.some(({ id }) =>
      state.hiddenIds?.has(id) || state.transparentIds?.has(id));
    labels.hidden = !state.dimensions;
    lighting(state.xray);
    paint.update(state);
    renderer.shadowMap.needsUpdate = true;
    schedule();
  }

  let press: PointerEvent | null = null;
  function down(event: PointerEvent) {
    press = event.isPrimary && event.button === 0 ? event : null;
    canvas.style.cursor = 'grabbing';
  }
  function move(event: PointerEvent) {
    if (press && Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) > 4) press = null;
  }
  function cancel() {
    press = null;
    canvas.style.cursor = 'grab';
  }
  function pick(event: PointerEvent) {
    move(event);
    const tap = press?.pointerId === event.pointerId;
    cancel();
    if (!tap) return;
    const rect = canvas.getBoundingClientRect();
    const ray = new Raycaster();
    ray.setFromCamera(new Vector2(2 * (event.clientX - rect.left) / rect.width - 1,
      1 - 2 * (event.clientY - rect.top) / rect.height), display);
    // Three.js измеряет порог линий в локальных метрах GLB без масштаба родительской группы.
    ray.params.Line.threshold=lineThreshold(display,rect.height);
    state.onSelect(pickPart(ray, meshes, state.transparentIds));
  }

  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  phone.addEventListener('change',resize);
  function changeView() {
    keepPivot(camera,center,controls.target,pan);
    schedule();
  }
  controls.addEventListener('change', changeView);
  canvas.addEventListener('webglcontextrestored', schedule);
  canvas.addEventListener('pointerdown', down);
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerup', pick);
  canvas.addEventListener('pointercancel', cancel);
  const previous = memory.orbit.restore(initial.viewKey, size);
  if (previous) {
    preset = previous.mode;
    camera.zoom = previous.zoom;
    pan.copy(previous.pan);
    controls.target.copy(previous.target);
    camera.position.copy(previous.position);
    controls.update();
  } else if (state.camera.seq) view(state.camera.mode);
  resize();
  update(initial);

  return {
    update,
    // Используем выставленную позу. Вызов render(now) здесь сдвинул бы
    // открывающийся ящик и нарушил очередь кадров анимации.
    capture() {
      if (!painted || !context) return;
      // Промежуточный цвет анимации не должен попасть в контекст новой версии.
      paint.blend(1);
      return { fractions, jpeg: captureJpeg(canvas, state.dimensions ? labels : undefined, context, draw) };
    },
    dispose() {
      memory.orbit.save(initial.viewKey, size, preset, camera.position, controls.target, camera.zoom, pan);
      if (painted) memory.finishes=paint.finishes();
      observer.disconnect();
      phone.removeEventListener('change',resize);
      cancelAnimationFrame(pending);
      controls.removeEventListener('change', changeView);
      controls.dispose();
      canvas.removeEventListener('webglcontextrestored', schedule);
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerup', pick);
      canvas.removeEventListener('pointercancel', cancel);
      scene.traverse(node => {
        if (node instanceof Mesh || node instanceof LineSegments) {
          node.geometry.dispose();
          for (const mat of Array.isArray(node.material) ? node.material : [node.material]) mat.dispose();
        }
      });
      paint.dispose();
      shadow.material.map?.dispose();
      key.shadow.dispose();
      renderer.resetState();
      renderer.dispose();
    },
  };
}

function sameIds(a?: ReadonlySet<string>, b?: ReadonlySet<string>) {
  if (a === b) return true;
  if (!a?.size || !b?.size) return !a?.size && !b?.size;
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

function sameInspection(a: ArtifactViewProps['inspection'], b: ArtifactViewProps['inspection']) {
  if (a === b) return true;
  if (!a || !b || a.partIds[0] !== b.partIds[0] || a.partIds[1] !== b.partIds[1] ||
    a.positions.size !== b.positions.size) return false;
  for (const [id, value] of a.positions) if (b.positions.get(id) !== value) return false;
  return true;
}

export function sceneEqual(a: ArtifactViewProps, b: ArtifactViewProps) {
  return a.artifact === b.artifact && a.viewKey === b.viewKey && a.selected === b.selected &&
    a.grid === b.grid && a.xray === b.xray && a.dark === b.dark && a.dimensions === b.dimensions &&
    a.camera.seq === b.camera.seq && a.camera.mode === b.camera.mode &&
    sameIds(a.opened,b.opened) && sameIds(a.hiddenIds,b.hiddenIds) &&
    sameIds(a.transparentIds,b.transparentIds) && sameIds(a.measuredIds,b.measuredIds) &&
    sameInspection(a.inspection,b.inspection);
}

type Props = ArtifactViewProps & { capture?: CaptureSlot };

// Действия чата могут менять обработчик выбора, не меняя ни одного пикселя 3D.
export function ArtifactView(props: Props) {
  const select = useRef(props.onSelect);
  useLayoutEffect(() => { select.current = props.onSelect; }, [props.onSelect]);
  const onSelect = useCallback((id: string | null) => select.current(id), []);
  return <ArtifactCanvas {...props} onSelect={onSelect}/>;
}

const ArtifactCanvas = memo(function ArtifactCanvas(props: Props) {
  // Память живёт ровно столько, сколько холст этого изделия в текущем сеансе.
  const [memory] = useState<ViewMemory>(()=>({orbit:new OrbitMemory()}));
  const canvas = useRef<HTMLCanvasElement>(null);
  const labels = useRef<HTMLCanvasElement>(null);
  const latest = useRef(props);
  const instance = useRef<ReturnType<typeof mount> | null>(null);
  const [status, setStatus] = useState<'loading'|'webgl'|'model'|''>('loading');
  const [attempt,setAttempt]=useState(0);
  useLayoutEffect(() => {
    if (!sceneEqual(latest.current,props)) instance.current?.update(props);
    latest.current = props;
  }, [props]);
  useLayoutEffect(() => {
    const { capture, artifact } = props;
    if (!capture) return;
    const read: CaptureView = source => {
      if (capture.current !== read || source !== artifact || latest.current.artifact !== source) return;
      const shot = instance.current?.capture();
      const frame = viewDetails(source, latest.current, shot?.fractions ?? latest.current.inspection?.positions);
      if (shot?.jpeg) frame.jpeg = shot.jpeg;
      return frame;
    };
    capture.current = read;
    return () => { if (capture.current === read) capture.current = undefined; };
  }, [props.capture, props.artifact, props.viewKey]);
  useLayoutEffect(() => {
    const loading = new AbortController();
    setStatus('loading');
    readScene(props.artifact.glb, loading.signal).then(({root,edges}) => {
      if (loading.signal.aborted) {disposeScene(root);return;}
      try{
        instance.current = mount(canvas.current!, labels.current!, root, latest.current, edges, memory, ()=>{
          if (!loading.signal.aborted) setStatus('');
        });
      }catch(error){
        disposeScene(root);
        throw error;
      }
    }).catch(error => {
      if (!loading.signal.aborted) setStatus(error instanceof WebglUnavailable?'webgl':'model');
    });
    return () => {
      loading.abort();
      instance.current?.dispose();
      instance.current = null;
    };
  }, [props.artifact, props.viewKey, attempt, memory]);

  return <div className={status?'':'scene-ready'} style={{ position: 'relative', height: '100%', width: '100%', overflow: 'hidden' }}>
    <canvas ref={canvas} aria-label={props.artifact.sourceFormat==='skp'?'Модель из SKP':'Модель из B3D'} aria-description="Перетаскивайте для вращения, нажмите на деталь для выбора"
      style={{ display: 'block', height: '100%', width: '100%', cursor: 'grab', opacity: status ? 0 : 1 }} />
    <canvas ref={labels} aria-hidden="true"
      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none', opacity: status ? 0 : 1 }} />
    {status==='loading'&&<div className="scene-loading" role="status" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' }}>Загружаем модель…</div>}
    {(status==='webgl'||status==='model')&&<RenderFailure webgl={status==='webgl'} retry={()=>setAttempt(n=>n+1)}/>}
  </div>;
}, (a,b) => a.capture === b.capture && sceneEqual(a,b));
