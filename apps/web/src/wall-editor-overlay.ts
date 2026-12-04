import * as T from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { plannerWallFootprints, plannerWallGraphSchema, plannerWallPath } from '../../../packages/web-model/src/planner-wall-graph';
import { pero, selectionColors } from './pero-colors';
import type { WallEditor, WallPoint } from './planner-wall-editor-types';

type CanvasRect = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;
type Outward = [number, number];
const millimetresPerMetre = 1000;
const snapPixels = 8;
const floorPlane = new T.Plane(new T.Vector3(0, 1, 0), 0);
const centimetres = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const floorOrientation = new T.Matrix4().set(1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1);

export function floorPointAt(ray: T.Raycaster, camera: T.OrthographicCamera | T.PerspectiveCamera, rect: CanvasRect,
  clientX: number, clientY: number, depthSign: number): { point: WallPoint; toleranceMm: number } | undefined {
  if (rect.width <= 0 || rect.height <= 0) return;
  const x = (clientX - rect.left) / rect.width * 2 - 1;
  const y = 1 - (clientY - rect.top) / rect.height * 2;
  if (Math.abs(x) > 1 || Math.abs(y) > 1) return;
  camera.updateMatrixWorld();
  ray.setFromCamera(new T.Vector2(x, y), camera);
  const onFloor = ray.ray.intersectPlane(floorPlane, new T.Vector3());
  if (!onFloor) return;
  let toleranceMm: number;
  if (camera instanceof T.PerspectiveCamera) {
    const depth = -onFloor.clone().applyMatrix4(camera.matrixWorldInverse).z;
    if (depth < camera.near || depth > camera.far) return;
    const height = camera.getViewSize(depth, new T.Vector2()).y;
    toleranceMm = height * millimetresPerMetre * snapPixels / rect.height;
  } else {
    toleranceMm = (camera.top - camera.bottom) * millimetresPerMetre * snapPixels / (rect.height * camera.zoom);
  }
  return { point: { xMm: onFloor.x * millimetresPerMetre, zMm: onFloor.z * depthSign * millimetresPerMetre }, toleranceMm };
}

export function readWallLengthMm(centimeters: string): number | undefined {
  const value = centimeters.trim();
  if (!/^\d+(?:[,.]\d+)?$/u.test(value)) return;
  const length = Number(value.replace(',', '.')) * 10;
  return Number.isFinite(length) && length > 0 ? length : undefined;
}

export function wallLengthMm(start: WallPoint, end: WallPoint) {
  return Math.hypot(end.xMm - start.xMm, end.zMm - start.zMm);
}

export const wallCentimetres = (lengthMm: number) => centimetres.format(lengthMm / 10);

function leftOf(start: WallPoint, end: WallPoint): Outward {
  const length = wallLengthMm(start, end);
  return length > 0 ? [(start.zMm - end.zMm) / length, (end.xMm - start.xMm) / length] : [0, 0];
}

function shape(points: readonly [number, number][]) {
  return new T.Shape(points.map(([x, z]) => new T.Vector2(x / millimetresPerMetre, -z / millimetresPerMetre)));
}

function placeWall(mesh: T.Mesh, start: WallPoint, end: WallPoint, outward: Outward, heightMm: number, thicknessMm: number) {
  const lengthMm = wallLengthMm(start, end);
  mesh.visible = Number.isFinite(lengthMm) && lengthMm > 1e-6 && Number.isFinite(heightMm) && heightMm > 0 &&
    Number.isFinite(thicknessMm) && thicknessMm > 0;
  if (!mesh.visible) return;
  const mm = millimetresPerMetre;
  mesh.scale.set(lengthMm / mm, heightMm / mm, thicknessMm / mm);
  mesh.position.set((start.xMm + end.xMm + outward[0] * thicknessMm) / (2 * mm), heightMm / (2 * mm),
    (start.zMm + end.zMm + outward[1] * thicknessMm) / (2 * mm));
  mesh.rotation.y = -Math.atan2(end.zMm - start.zMm, end.xMm - start.xMm);
}

export function createWallEditorOverlay() {
  const group = new T.Group();
  group.visible = false;
  const grid = new T.GridHelper(200, 2000, '#ffffff', '#ffffff');
  grid.name = 'wall-editor-grid';
  const majors = new T.GridHelper(200, 200, '#ffffff', '#ffffff');
  for (const [layer, opacity] of [[grid, .18], [majors, .44]] as const) {
    layer.material.transparent = true;
    layer.material.opacity = opacity;
    layer.material.depthWrite = false;
  }
  const wallGeometry = new T.BoxGeometry(1, 1, 1);
  const outlineGeometry = new T.EdgesGeometry(wallGeometry);
  const wallMaterial = new T.MeshBasicMaterial({ toneMapped: false });
  const selectedMaterial = new T.MeshBasicMaterial({ toneMapped: false });
  const draftMaterial = new T.MeshBasicMaterial({ toneMapped: false, transparent: true, opacity: .46, depthWrite: false });
  const outline = new T.LineBasicMaterial({ transparent: true, opacity: .72, toneMapped: false });
  const floor = new T.Mesh(new T.BufferGeometry(), new T.MeshBasicMaterial({
    toneMapped: false, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  }));
  floor.name = 'wall-editor-floor';
  floor.visible = false;
  function wallMesh(name: string, material: T.MeshBasicMaterial) {
    const mesh = new T.Mesh(wallGeometry, material);
    mesh.name = name;
    mesh.add(new T.LineSegments(outlineGeometry, outline));
    return mesh;
  }
  const draft = wallMesh('wall-editor-draft', draftMaterial);
  draft.visible = false;
  group.add(grid, majors, floor, draft);
  const models = new Map<string, { mesh: T.Mesh; edges: T.LineSegments }>();
  let graph: WallEditor['graph'] | undefined, heightMm = 0, thicknessMm = 0, visible = false;
  let path: ReturnType<typeof plannerWallPath> | undefined;
  let graphBounds: T.Box3 | undefined;

  function updateGraph(next: WallEditor, showGraph: boolean) {
    const parsed = plannerWallGraphSchema.safeParse(next.graph);
    path = parsed.success ? plannerWallPath(parsed.data) : undefined;
    const vertices = new Map(next.graph.vertices.map(vertex => [vertex.id, vertex]));
    const renderWalls = showGraph && Number.isFinite(thicknessMm) && thicknessMm > 0 && Number.isFinite(heightMm) && heightMm > 0;
    const footprints = !renderWalls ? [] : parsed.success ? plannerWallFootprints(parsed.data, thicknessMm) : next.graph.walls.flatMap(wall => {
      const start = vertices.get(wall.startVertexId), end = vertices.get(wall.endVertexId);
      if (!start || !end || !Number.isFinite(wallLengthMm(start, end)) || wallLengthMm(start, end) <= 1e-6) return [];
      const [x, z] = leftOf(start, end);
      return [{ wallId: wall.id, polygon: [[start.xMm, start.zMm], [end.xMm, end.zMm],
        [end.xMm + x * thicknessMm, end.zMm + z * thicknessMm],
        [start.xMm + x * thicknessMm, start.zMm + z * thicknessMm]] as [number, number][] }];
    });
    const slices = new Map<string, T.BufferGeometry[]>();
    for (const { wallId, polygon } of footprints) {
      const geometry = new T.ExtrudeGeometry(shape(polygon), { depth: heightMm / millimetresPerMetre, bevelEnabled: false })
        .applyMatrix4(floorOrientation);
      const parts = slices.get(wallId) ?? [];
      parts.push(geometry);
      slices.set(wallId, parts);
    }
    const fit = new T.Box3();
    for (const [id, components] of slices) {
      const geometry = components.length === 1 ? components[0] : mergeGeometries(components)!;
      if (components.length > 1) components.forEach(component => component.dispose());
      geometry.computeBoundingBox();
      if (geometry.boundingBox) fit.union(geometry.boundingBox);
      const edges = new T.EdgesGeometry(geometry);
      const current = models.get(id);
      if (current) {
        current.mesh.geometry.dispose();
        current.edges.geometry.dispose();
        current.mesh.geometry = geometry;
        current.edges.geometry = edges;
      } else {
        const mesh = new T.Mesh(geometry, wallMaterial), edgeLines = new T.LineSegments(edges, outline);
        mesh.name = id;
        mesh.add(edgeLines);
        group.add(mesh);
        models.set(id, { mesh, edges: edgeLines });
      }
    }
    for (const [id, model] of models) if (!slices.has(id)) {
      model.mesh.removeFromParent();
      model.mesh.geometry.dispose();
      model.edges.geometry.dispose();
      models.delete(id);
    }
    graphBounds = fit.isEmpty() ? undefined : fit;
    floor.visible = Boolean(showGraph && path?.closed);
    floor.geometry.dispose();
    if (showGraph && path?.closed) {
      floor.geometry = new T.ShapeGeometry(shape(path.vertices.map(point => [point.xMm, point.zMm]))).applyMatrix4(floorOrientation);
    } else floor.geometry = new T.BufferGeometry();
  }

  function update(editor: WallEditor | undefined, showGraph: boolean) {
    group.visible = Boolean(editor);
    if (!editor) return;
    if (editor.graph !== graph || editor.heightMm !== heightMm || editor.wallThicknessMm !== thicknessMm || showGraph !== visible) {
      graph = editor.graph; heightMm = editor.heightMm; thicknessMm = editor.wallThicknessMm; visible = showGraph;
      updateGraph(editor, showGraph);
    }
    for (const [id, model] of models) model.mesh.material = id === editor.selectedWallId ? selectedMaterial : wallMaterial;
    draft.visible = false;
    if (editor.active && editor.draft) {
      const { start, end } = editor.draft;
      const [x, z] = leftOf(start, end);
      const first = path?.vertices[0];
      const backwards = first && !path?.closed && wallLengthMm(first, start) < 1e-6;
      placeWall(draft, start, end, backwards ? [-x, -z] : [x, z], heightMm, thicknessMm);
    }
  }

  function setDark(dark: boolean) {
    const colors = selectionColors(dark);
    const gridColor = dark ? pero[4] : pero[7];
    grid.material.color.set(gridColor);
    majors.material.color.set(gridColor);
    wallMaterial.color.set(dark ? pero[7] : pero[3]);
    selectedMaterial.color.set(colors.fill);
    draftMaterial.color.set(colors.accent);
    outline.color.set(colors.accent);
    floor.material.color.set(dark ? pero[8] : pero[2]);
  }

  function setGridVisible(visible: boolean) {
    grid.visible = visible;
    majors.visible = visible;
  }

  setDark(false);
  return { group, update, setDark, setGridVisible, bounds: () => group.visible ? graphBounds : undefined, close() {
    group.removeFromParent();
    grid.dispose(); majors.dispose();
    wallGeometry.dispose(); outlineGeometry.dispose();
    for (const model of models.values()) { model.mesh.geometry.dispose(); model.edges.geometry.dispose(); }
    wallMaterial.dispose(); selectedMaterial.dispose(); draftMaterial.dispose(); outline.dispose();
    floor.geometry.dispose(); floor.material.dispose();
  } };
}
