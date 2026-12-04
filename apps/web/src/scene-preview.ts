import * as T from 'three';
import { arcAngles, panelAxes } from './geometry';
import type { Frame, Panel, Scene, Segment, Solid, Vec3 } from './types';

const metres = .001;
const curveSegments = 8;
const radialSegments = 16;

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

function extrusionShape(contours: Segment[][], holes: ReadonlyArray<{ center: [number, number]; diameter: number }> = []) {
  const shape = new T.Shape();
  trace(shape, contours[0]);
  for (const contour of contours.slice(1)) {
    if (!contour.length) continue;
    const path = new T.Path();
    trace(path, contour);
    shape.holes.push(path);
  }
  for (const hole of holes) {
    const path = new T.Path();
    path.absarc(...hole.center, hole.diameter / 2, 0, Math.PI * 2, false);
    shape.holes.push(path);
  }
  return shape;
}

function extrude(contours: Segment[][], depth: number, holes?: ReadonlyArray<{ center: [number, number]; diameter: number }>,
  componentStarts?: number[]) {
  const shape = componentStarts?.map((start, index) => extrusionShape(contours.slice(start, componentStarts[index + 1])))
    ?? extrusionShape(contours, holes);
  return new T.ExtrudeGeometry(shape, { depth, bevelEnabled: false, curveSegments });
}

function rectangularOutline(width: number, height: number): Segment[] {
  return [
    { type: 'line', start: [0, 0], end: [width, 0] }, { type: 'line', start: [width, 0], end: [width, height] },
    { type: 'line', start: [width, height], end: [0, height] }, { type: 'line', start: [0, height], end: [0, 0] },
  ];
}

function curvedBlank(bend: NonNullable<Panel['bend']>, height: number) {
  const start = T.MathUtils.degToRad(bend.startDegrees);
  const arc = T.MathUtils.degToRad(bend.arcDegrees);
  const steps = Math.max(4, Math.ceil(Math.abs(bend.arcDegrees) / 10));
  const positions: number[] = [];
  const faces: number[] = [];
  const quad = (a: number, b: number, c: number, d: number) => faces.push(a, b, d, b, c, d);
  for (let i = 0; i <= steps; i++) {
    const angle = start + arc * i / steps;
    for (const y of [0, height]) for (const r of [bend.outerRadius, bend.outerRadius - bend.thickness])
      positions.push(r * Math.cos(angle), y, r * Math.sin(angle));
    if (i === steps) break;
    const a = i * 4;
    quad(a, a + 2, a + 6, a + 4);
    quad(a + 1, a + 5, a + 7, a + 3);
    quad(a, a + 4, a + 5, a + 1);
    quad(a + 2, a + 3, a + 7, a + 6);
  }
  if (Math.abs(bend.arcDegrees) < 360) {
    const end = steps * 4;
    quad(0, 1, 3, 2);
    quad(end, end + 2, end + 3, end + 1);
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geometry.setIndex(faces);
  geometry.computeVertexNormals();
  return geometry;
}

function place(mesh: T.Mesh, frame: Frame) {
  mesh.position.fromArray(frame.origin).multiplyScalar(metres);
  mesh.quaternion.fromArray(frame.rotation);
  mesh.scale.setScalar(metres);
}

function panelMesh(panel: Panel, material: T.Material) {
  if (panel.bend) {
    const mesh = new T.Mesh(curvedBlank(panel.bend, panel.max[1] - panel.min[1]), material);
    mesh.position.set(panel.bend.center[0], panel.min[1], panel.bend.center[1]).multiplyScalar(metres);
    mesh.scale.setScalar(metres);
    return mesh;
  }
  const [u, v, normal] = panelAxes(panel.plane);
  const lengths = panel.max.map((max, i) => max - panel.min[i]);
  const width = panel.frame?.width ?? lengths[u];
  const height = panel.frame?.height ?? lengths[v];
  const thickness = panel.frame?.thickness ?? lengths[normal];
  const through = panel.holes?.filter(hole => hole.depth >= thickness - .005);
  const geometry = panel.contours?.[0]?.length || through?.length
    ? extrude(panel.contours?.[0]?.length ? panel.contours : [rectangularOutline(width, height)], thickness, through)
    : new T.BoxGeometry(width, height, thickness).translate(width / 2, height / 2, thickness / 2);
  const mesh = new T.Mesh(geometry, material);
  if (panel.frame) place(mesh, panel.frame);
  else {
    const axis: [T.Vector3, T.Vector3, T.Vector3] = [new T.Vector3(), new T.Vector3(), new T.Vector3()];
    [u, v, normal].forEach((index, i) => axis[i].setComponent(index, metres));
    mesh.matrix.makeBasis(...axis);
    mesh.matrix.setPosition(new T.Vector3(...panel.min).multiplyScalar(metres));
    mesh.matrixAutoUpdate = false;
  }
  return mesh;
}

function solidGeometry(geometry: Solid['geometry']): T.BufferGeometry {
  if (geometry.kind === 'extrusion') return extrude(geometry.contours, geometry.height, undefined, geometry.componentStarts);
  if (geometry.kind === 'revolution') {
    const { topRadius, bottomRadius, height } = geometry;
    return new T.CylinderGeometry(topRadius, bottomRadius, height, radialSegments).translate(0, height / 2, 0).rotateX(Math.PI / 2);
  }
  const path = new T.Path();
  trace(path, geometry.profile);
  return new T.LatheGeometry(path.getPoints(curveSegments), radialSegments).rotateX(Math.PI / 2);
}

/** The CAD scene is already on screen when the GLB's finer meshes, finishes and machining arrive. */
export function createScenePreview(scene: Scene) {
  const preview = new T.Group();
  const catalogue = new Map(scene.materials.map(material => [material.id, material]));
  const paint = new Map<string, T.MeshStandardMaterial>();
  function materialFor(id: string, role: string | undefined) {
    const emitting = role === 'lighting';
    const key = emitting ? `light:${id}` : id;
    let material = paint.get(key);
    if (!material) {
      const color = catalogue.get(id)?.color || '#c2b5a1';
      material = new T.MeshStandardMaterial({ color, side: T.DoubleSide, roughness: .78,
        ...(emitting && { emissive: color, emissiveIntensity: .85 }) });
      paint.set(key, material);
    }
    return material;
  }
  for (const panel of scene.panels) {
    const mesh = panelMesh(panel, materialFor(panel.materialId, panel.role));
    mesh.userData.partId = panel.id;
    preview.add(mesh);
  }
  const solids = new Map<string, T.BufferGeometry>();
  for (const solid of scene.solids ?? []) {
    const key = JSON.stringify(solid.geometry);
    let geometry = solids.get(key);
    if (!geometry) {
      geometry = solidGeometry(solid.geometry);
      solids.set(key, geometry);
    }
    const mesh = new T.Mesh(geometry, materialFor(solid.materialId, solid.role));
    place(mesh, solid.frame);
    mesh.userData.partId = solid.id;
    preview.add(mesh);
  }
  return preview;
}
