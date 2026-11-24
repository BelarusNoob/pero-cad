import * as T from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { millimetres } from './format';
import { arcAngles, bounds, cameraDirection, floorY, groupHierarchy, panelAxes, partGroup, sceneParts } from './geometry';
import type { View } from './geometry';
import type { Motion, Scene, Segment, Vec2, Vec3 } from './types';
import { MotionPlayer } from './viewer-motion';
import type { MotionTargets } from './viewer-motion';
import { disposeScene, loadLocalGlb } from './three-assets';
import type { CameraAngle } from './three-assets';

type Group = ReturnType<typeof partGroup>;
export type PanelStyle = 'wire' | 'white' | 'color';

export interface DisplayOptions {
  groups: Record<Group, boolean>;
  hiddenGroups: Set<string>;
  hidden: Set<string>;
  selected?: string;
  dimensions: boolean;
  dark: boolean;
  panelStyle: PanelStyle;
  motionTargets: MotionTargets;
}

interface PartMesh {
  id: string;
  mesh: T.Mesh;
  anchor: T.Object3D;
  original: T.Material | T.Material[];
  edges: T.LineSegments;
}

export interface ViewerPick {
  id: string;
  point: Vec2;
  touch: boolean;
}

export interface ViewerDimensions {
  size: Vec3;
  bottom: number;
}

function trace(path: T.Path, segments: Segment[]) {
  const first = segments[0];
  if (first.type !== 'circle') path.moveTo(...first.start);
  for (const segment of segments) {
    if (segment.type === 'line') path.lineTo(...segment.end);
    else if (segment.type === 'circle') path.absarc(...segment.center, segment.radius, 0, Math.PI * 2, false);
    else {
      const { start, end, radius } = arcAngles(segment);
      path.absarc(...segment.center, radius, start, end, segment.clockwise);
    }
  }
  path.closePath();
}

function fallbackModel(scene: Scene) {
  const model = new T.Group();
  const paint = new Map(scene.materials.map(material => [material.id,
    new T.MeshStandardMaterial({ color: material.color || '#c2b5a1', roughness: .78 })]));
  const defaultPaint = new T.MeshStandardMaterial({ color: '#c2b5a1', roughness: .78 });
  for (const panel of scene.panels) {
    if (panel.bend) continue;
    const [x, y, z] = panel.max.map((value, index) => (value - panel.min[index]) * .001);
    const material = paint.get(panel.materialId) ?? defaultPaint;
    if (panel.contours?.[0]?.length) {
      const shape = new T.Shape();
      trace(shape, panel.contours[0]);
      for (const contour of panel.contours.slice(1)) {
        if (!contour.length) continue;
        const hole = new T.Path();
        trace(hole, contour);
        shape.holes.push(hole);
      }
      const [u, v, normal] = panelAxes(panel.plane);
      const thickness = panel.max[normal] - panel.min[normal];
      const geometry = new T.ExtrudeGeometry(shape, { depth: thickness, bevelEnabled: false, curveSegments: 24 });
      const mesh = new T.Mesh(geometry, material);
      const axis = [new T.Vector3(), new T.Vector3(), new T.Vector3()];
      axis[0].setComponent(u, .001);
      axis[1].setComponent(v, .001);
      axis[2].setComponent(normal, .001);
      mesh.matrix.makeBasis(...axis as [T.Vector3, T.Vector3, T.Vector3]);
      mesh.matrix.setPosition(...panel.min.map(value => value * .001) as [number, number, number]);
      mesh.matrixAutoUpdate = false;
      mesh.userData.partId = panel.id;
      model.add(mesh);
    } else {
      const mesh = new T.Mesh(new T.BoxGeometry(x, y, z), material);
      mesh.position.set(panel.min[0] * .001 + x / 2, panel.min[1] * .001 + y / 2, panel.min[2] * .001 + z / 2);
      mesh.userData.partId = panel.id;
      model.add(mesh);
    }
  }
  const usedMaterials = new Set(model.children.map(child => (child as T.Mesh).material));
  for (const material of [...paint.values(), defaultPaint]) if (!usedMaterials.has(material)) material.dispose();
  return model;
}

export function createViewer(host: HTMLDivElement, overlay: HTMLCanvasElement, scene: Scene, url: string | undefined,
  motions: Motion[], initial: DisplayOptions, onSelect: (pick?: ViewerPick) => void,
  onDimensions: (dimensions: ViewerDimensions) => void, onContextLost: () => void) {
  const renderer = new T.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.domElement.setAttribute('aria-hidden', 'true');
  host.append(renderer.domElement);
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, .001, 100);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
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
  modelFrame.scale.z = -1;
  world.add(modelFrame);

  const { min, max, size } = bounds(scene);
  const sourceParts = sceneParts(scene);
  const motionPlayer = new MotionPlayer(motions, initial.motionTargets);
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const cadBox = new T.Box3(new T.Vector3(...min).multiplyScalar(.001), new T.Vector3(...max).multiplyScalar(.001));
  const reflect = (value: T.Box3) => new T.Box3(new T.Vector3(value.min.x, value.min.y, -value.max.z),
    new T.Vector3(value.max.x, value.max.y, -value.min.z));
  const savedBox = reflect(cadBox);
  let box = savedBox;
  let dimensions = size;
  const fitBox = reflect(motionPlayer.envelope(cadBox, sourceParts));
  const floor = floorY(scene, min[1]) * .001;
  fitBox.min.y = Math.min(fitBox.min.y, floor);
  const center = fitBox.getCenter(new T.Vector3());
  const diameter = Math.max(...size) * .001;
  const step = diameter > 4 ? .5 : diameter < .4 ? .05 : .1;
  const grid = new T.GridHelper(step * 48, 48);
  grid.position.set(center.x, floor - .003, center.z);
  const gridPaint = grid.material as T.LineBasicMaterial;
  gridPaint.transparent = true;
  gridPaint.opacity = .38;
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
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const parents = new Map(scene.groups?.map(group => [group.id, group.parentId]));
  const parts = new Map(sourceParts.map(part => [part.id, { category: partGroup(part, scene), hierarchy: groupHierarchy(parents, part.groupId) }]));
  const standardEdge = new T.LineBasicMaterial({ color: 0x322e29, transparent: true, opacity: .34 });
  const wireEdge = new T.LineBasicMaterial({ color: 0xb3c5cd, transparent: true, opacity: .62 });
  const selectedEdge = new T.LineBasicMaterial({ color: 0xa1e9bd, transparent: true, opacity: .95 });
  const selection = new T.MeshStandardMaterial({ color: 0x69c890, roughness: .82, emissive: 0x123620, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  const white = new T.MeshStandardMaterial({ color: 0xe3e7e9, roughness: .82, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  const invisible = new T.MeshBasicMaterial({ visible: false });
  const sharedMaterials = new Set<T.Material>([standardEdge, wireEdge, selectedEdge, selection, white, invisible]);
  const abort = new AbortController();
  const ray = new T.Raycaster();
  let options = initial;
  let records: PartMesh[] = [];
  let recordIds = new Map<T.Object3D, string>();
  let model: T.Object3D | undefined;
  let cssWidth = 1;
  let cssHeight = 1;
  let projectedWidth = 1;
  let projectedHeight = 1;
  let currentView: View = 'iso';
  let pointer: { id: number; x: number; y: number } | undefined;

  const asPixel = (worldPoint: T.Vector3) => {
    const p = worldPoint.clone().project(camera);
    return [(p.x + 1) * cssWidth / 2, (1 - p.y) * cssHeight / 2] as const;
  };

  function measure(context: CanvasRenderingContext2D, p: T.Vector3, q: T.Vector3, offset: number, label: string) {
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
    context.beginPath();
    context.moveTo(x + nx * 6 * Math.sign(offset), y + ny * 6 * Math.sign(offset));
    context.lineTo(startX + nx * 5 * Math.sign(offset), startY + ny * 5 * Math.sign(offset));
    context.moveTo(x2 + nx * 6 * Math.sign(offset), y2 + ny * 6 * Math.sign(offset));
    context.lineTo(endX + nx * 5 * Math.sign(offset), endY + ny * 5 * Math.sign(offset));
    context.moveTo(startX, startY);
    context.lineTo(endX, endY);
    context.stroke();
    const textWidth = context.measureText(label).width;
    context.fillStyle = options.dark ? '#233236' : '#ecf3ef';
    context.beginPath();
    context.roundRect(textX - textWidth / 2 - 5, textY - 8, textWidth + 10, 16, 3);
    context.fill();
    context.fillStyle = options.dark ? '#bbd4cd' : '#3a5d50';
    context.fillText(label, textX, textY + .5);
  }

  function render() {
    renderer.render(world, camera);
    const context = overlay.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, cssWidth, cssHeight);
    drawAxes(context);
    if (!options.dimensions) return;
    context.strokeStyle = options.dark ? '#9db7b0c7' : '#527868c2';
    context.font = '11px ui-monospace, Consolas, monospace';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    const { x: left, y: bottom, z: back } = box.min;
    const { x: right, y: top, z: front } = box.max;
    const pt = (x: number, y: number, z: number) => new T.Vector3(x, y, z);
    const label = (dimension: number) => `${millimetres(dimension)} мм`;
    measure(context, pt(left, bottom, front), pt(right, bottom, front), 27, label(dimensions[0]));
    const heightStart = [pt(left, bottom, front), pt(left, bottom, back), pt(right, bottom, front), pt(right, bottom, back)]
      .reduce((edge, point) => asPixel(point)[0] < asPixel(edge)[0] ? point : edge);
    if (currentView !== 'top') measure(context, heightStart, pt(heightStart.x, top, heightStart.z), -28, label(dimensions[1]));
    if (currentView !== 'front') measure(context, pt(right, bottom, front), pt(right, bottom, back), 26, label(dimensions[2]));
    if (currentView !== 'top' && bottom - floor > .001) {
      context.setLineDash([4, 4]);
      const [x1, y1] = asPixel(pt(left, floor, heightStart.z));
      const [x2, y2] = asPixel(pt(right, floor, heightStart.z));
      context.beginPath();
      context.moveTo(x1, y1);
      context.lineTo(x2, y2);
      context.stroke();
      context.setLineDash([]);
      measure(context, pt(heightStart.x, floor, heightStart.z), heightStart, -28, `От пола ${label((bottom - floor) * 1000)}`);
    }
  }

  function drawAxes(context: CanvasRenderingContext2D) {
    const x = 34;
    const y = cssHeight - 31;
    const [centerX, centerY] = asPixel(center);
    const axes = [
      { name: 'X', vector: new T.Vector3(1, 0, 0), dark: '#eb9e8d', light: '#923f35' },
      { name: 'Y', vector: new T.Vector3(0, 1, 0), dark: '#95ca9c', light: '#3d7748' },
      { name: 'Z', vector: new T.Vector3(0, 0, -1), dark: '#91b8df', light: '#385e8e' },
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
    const halfHeight = Math.max(projectedHeight, projectedWidth / aspect) * (aspect < .85 ? 1.36 : 1.29);
    camera.left = -halfHeight * aspect;
    camera.right = halfHeight * aspect;
    camera.top = halfHeight;
    camera.bottom = -halfHeight;
    camera.updateProjectionMatrix();
  }

  function setView(view: View) {
    currentView = view;
    controls.enableDamping = false;
    controls.update();
    controls.enableDamping = true;
    const direction = new T.Vector3(...cameraDirection(scene, view)).normalize();
    const distance = Math.max(fitBox.getSize(new T.Vector3()).length() * 2, 1);
    camera.position.copy(center).addScaledVector(direction, distance);
    camera.zoom = 1;
    camera.far = Math.max(distance * 4, 20);
    controls.target.copy(center);
    controls.update();
    camera.updateMatrixWorld();
    projectedWidth = 0;
    projectedHeight = 0;
    for (const x of [fitBox.min.x, fitBox.max.x]) for (const y of [fitBox.min.y, fitBox.max.y]) for (const z of [fitBox.min.z, fitBox.max.z]) {
      const point = new T.Vector3(x, y, z).applyMatrix4(camera.matrixWorldInverse);
      projectedWidth = Math.max(projectedWidth, Math.abs(point.x));
      projectedHeight = Math.max(projectedHeight, Math.abs(point.y));
    }
    frustum();
    render();
  }

  function setOptions(next: DisplayOptions) {
    options = next;
    const motionChanged = motionPlayer.setTargets(next.motionTargets, performance.now(), reducedMotion.matches);
    if (motionChanged && motionPlayer.settled) refreshDimensions();
    gridPaint.color.set(next.dark ? '#465760' : '#859ba1');
    wireEdge.color.set(next.dark ? '#b3c5cd' : '#43565f');
    const wire = options.panelStyle === 'wire';
    for (const part of records) {
      const group = parts.get(part.id);
      if (group) part.mesh.visible = options.groups[group.category] && !options.hidden.has(part.id) && !group.hierarchy.some(id => options.hiddenGroups.has(id));
      const selected = options.selected === part.id;
      part.mesh.material = wire ? invisible : selected ? selection : options.panelStyle === 'white' ? white : part.original;
      part.edges.material = selected ? selectedEdge : wire ? wireEdge : standardEdge;
    }
    render();
  }

  function refreshDimensions() {
    if (!model) return;
    // Visibility is a viewer filter. The geometric box still includes hidden components.
    box = motionPlayer.atBase ? savedBox : new T.Box3().setFromObject(model, true);
    dimensions = motionPlayer.atBase ? size : box.getSize(new T.Vector3()).multiplyScalar(1000).toArray();
    onDimensions({ size: dimensions, bottom: box.min.y * 1000 });
  }

  function install(next: T.Object3D) {
    const nextRecords: PartMesh[] = [];
    next.traverse(object => {
      if (!(object instanceof T.Mesh)) return;
      let node: T.Object3D | null = object;
      while (node && !parts.has(node.userData.partId)) node = node.parent;
      if (!node) return;
      nextRecords.push({ id: node.userData.partId, mesh: object, anchor: node, original: object.material,
        edges: new T.LineSegments(new T.EdgesGeometry(object.geometry, 26), standardEdge) });
    });
    if (!nextRecords.length || new Set(nextRecords.map(part => part.id)).size !== parts.size) {
      for (const part of nextRecords) part.edges.geometry.dispose();
      disposeScene(next, sharedMaterials);
      return false;
    }
    if (model) {
      for (const record of records) record.mesh.material = record.original;
      modelFrame.remove(model);
      disposeScene(model, sharedMaterials);
    }
    const root = new T.Group();
    root.add(next);
    model = root;
    records = nextRecords;
    recordIds = new Map(records.map(record => [record.mesh, record.id]));
    for (const record of records) {
      for (const material of Array.isArray(record.original) ? record.original : [record.original]) {
        material.polygonOffset = true;
        material.polygonOffsetFactor = 1;
        material.polygonOffsetUnits = 1;
      }
      record.mesh.add(record.edges);
    }
    modelFrame.add(root);
    const anchors = new Map<string, Set<T.Object3D>>();
    for (const { id, anchor } of records) {
      if (!anchors.has(id)) anchors.set(id, new Set());
      anchors.get(id)!.add(anchor);
    }
    motionPlayer.bind(modelFrame, root, anchors);
    if (motionPlayer.settled && !motionPlayer.atBase) refreshDimensions();
    setOptions(options);
    return true;
  }

  function resize() {
    const { clientWidth, clientHeight } = host;
    if (!clientWidth || !clientHeight) return;
    cssWidth = clientWidth;
    cssHeight = clientHeight;
    renderer.setSize(cssWidth, cssHeight, false);
    const pixelRatio = renderer.getPixelRatio();
    overlay.width = Math.round(cssWidth * pixelRatio);
    overlay.height = Math.round(cssHeight * pixelRatio);
    overlay.getContext('2d')?.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    frustum();
    render();
  }

  const pointerDown = (event: PointerEvent) => {
    pointer = event.button === 0 && event.isPrimary ? { id: event.pointerId, x: event.clientX, y: event.clientY } : undefined;
  };
  const pointerMove = (event: PointerEvent) => {
    if (pointer?.id === event.pointerId && Math.hypot(pointer.x - event.clientX, pointer.y - event.clientY) > 8) pointer = undefined;
  };
  const pointerCancel = () => { pointer = undefined; };
  const pointerUp = (event: PointerEvent) => {
    if (!pointer || pointer.id !== event.pointerId || Math.hypot(pointer.x - event.clientX, pointer.y - event.clientY) > 8) return;
    pointer = undefined;
    const rect = host.getBoundingClientRect();
    const screen = new T.Vector2((event.clientX - rect.left) / rect.width * 2 - 1,
      1 - (event.clientY - rect.top) / rect.height * 2);
    ray.setFromCamera(screen, camera);
    const touched = ray.intersectObjects(records.filter(record => record.mesh.visible).map(record => record.mesh), false)[0];
    const id = touched && recordIds.get(touched.object);
    onSelect(id ? { id, point: [event.clientX - rect.left, event.clientY - rect.top], touch: event.pointerType === 'touch' } : undefined);
  };
  const contextLost = (event: Event) => { event.preventDefault(); onContextLost(); };

  const observer = new ResizeObserver(resize);
  observer.observe(host);
  renderer.domElement.addEventListener('pointerdown', pointerDown);
  renderer.domElement.addEventListener('pointermove', pointerMove);
  renderer.domElement.addEventListener('pointerup', pointerUp);
  renderer.domElement.addEventListener('pointercancel', pointerCancel);
  renderer.domElement.addEventListener('webglcontextlost', contextLost);
  controls.addEventListener('change', render);
  renderer.setAnimationLoop(time => {
    const moving = motionPlayer.advance(time);
    if (moving && motionPlayer.settled) refreshDimensions();
    const orbiting = controls.update();
    if (moving && !orbiting) render();
  });
  setView('iso');
  if (!scene.solids?.length && !scene.panels.some(panel => panel.bend || panel.frame || panel.holes?.length || panel.milling?.length)) install(fallbackModel(scene));
  resize();

  if (url) void loadLocalGlb(url, abort.signal)
    .then(gltf => {
      if (abort.signal.aborted) disposeScene(gltf.scene, sharedMaterials);
      else if (!install(gltf.scene) && !model) onContextLost();
    })
    .catch(() => { if (!abort.signal.aborted && !model) onContextLost(); });
  else if (!model) onContextLost();

  return {
    setView,
    setOptions,
    angle(): CameraAngle {
      return {
        direction: camera.getWorldDirection(new T.Vector3()).negate().toArray(),
        up: new T.Vector3(0, 1, 0).applyQuaternion(camera.quaternion).toArray(),
      };
    },
    close() {
      abort.abort();
      observer.disconnect();
      renderer.setAnimationLoop(null);
      controls.removeEventListener('change', render);
      controls.dispose();
      renderer.domElement.removeEventListener('webglcontextlost', contextLost);
      renderer.domElement.removeEventListener('pointerdown', pointerDown);
      renderer.domElement.removeEventListener('pointermove', pointerMove);
      renderer.domElement.removeEventListener('pointerup', pointerUp);
      renderer.domElement.removeEventListener('pointercancel', pointerCancel);
      for (const record of records) record.mesh.material = record.original;
      disposeScene(world, sharedMaterials);
      for (const material of sharedMaterials) material.dispose();
      reflection?.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    },
  };
}
