import { ShapeUtils, Vector2 } from 'three';
import { getTextureAsset,woodTextureMean,woodTint,lightWoodTexture } from './texture-library.js';
import {modelError} from './spec.js';
import { milledTriangles, type LocalTriangle } from './machining-mesh.js';
import { axes, flatPoint, rectangle, sample, sampleAtSag } from './contours.js';
import type { B3dViewMesh } from './b3d-view-mesh.js';
import { extrusionComponents } from './frames.js';
import type { Frame, Material, PreviewPart, Scene, ScenePanel, Solid, Vec2, Vec3 } from './spec.js';

type MeshData = { pos: number[]; norm: number[] };
const maxB3dGlbBytes = 96 * 1024 * 1024;
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
function position(frame: Frame, x: number, y: number, z: number): Vec3 {
  const [a, b, c, w] = frame.rotation;
  const tx = 2 * (b * z - c * y),
    ty = 2 * (c * x - a * z),
    tz = 2 * (a * y - b * x);
  return [
    frame.origin[0] + x + w * tx + b * tz - c * ty,
    frame.origin[1] + y + w * ty + c * tx - a * tz,
    frame.origin[2] + z + w * tz + a * ty - b * tx,
  ];
}
function pointInFrame(point: Vec3, frame: Frame): Vec3 {
  const [x, y, z, w] = frame.rotation;
  return position({ origin: [0, 0, 0], rotation: [-x, -y, -z, w] },
    point[0] - frame.origin[0], point[1] - frame.origin[1], point[2] - frame.origin[2]);
}
function triangle(mesh: MeshData, a: Vec3, b: Vec3, c: Vec3, reverse: boolean) {
  if (reverse) [b, c] = [c, b];
  const u = b.map((v, i) => v - a[i]),
    v = c.map((x, i) => x - a[i]);
  const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const len = Math.hypot(...n);
  if (len < 1e-8) return;
  const normal = n.map((x) => x / len);
  for (const vertex of [a, b, c]) {
    mesh.pos.push(...vertex.map((x) => x / 1000));
    mesh.norm.push(...normal);
  }
}
function signed(points: Vec2[]) {
  return (
    points.reduce((s, p, i) => {
      const q = points[(i + 1) % points.length];
      return s + p[0] * q[1] - p[1] * q[0];
    }, 0) / 2
  );
}
function winding(points: Vec2[], positive: boolean): Vec2[] {
  return signed(points) > 0 === positive ? points : [...points].reverse();
}
function panelMesh(p: ScenePanel, bands = new Map<string, MeshData>(), depthAt?: (point: Vec2, depth: number) => number): MeshData {
  const [u, v, n] = axes[p.plane],
    thick = p.bend?.thickness ?? p.frame?.thickness ?? p.max[n] - p.min[n];
  const contours = p.contours ?? [
    rectangle(
      p.bend
        ? (p.bend.outerRadius * p.bend.arcDegrees * Math.PI) / 180
        : (p.frame?.width ?? p.max[u] - p.min[u]),
      p.bend ? p.max[1] - p.min[1] : (p.frame?.height ?? p.max[v] - p.min[v]),
    ),
  ];
  const loops = contours.map((s, i) => winding(sample(s), i === 0));
  // Keep the actual sidewall triangles on the same part. Its tape can have a different finish.
  const tapedSpans = (p.edges ?? []).flatMap((edge) => {
    const segment = contours[edge.contourIndex ?? 0]?.[edge.segmentIndex];
    if (!segment) return [];
    const points = sample([segment]);
    points.push(segment.type === 'circle' ? points[0] : segment.end);
    return points
      .slice(1)
      .map((b, i) => {
        const a = points[i],
          dx = b[0] - a[0],
          dy = b[1] - a[1],
          length = Math.hypot(dx, dy);
        return { a, dx, dy, length, id: edge.materialId };
      })
      .filter((span) => span.length > 1e-8);
  });
  const holes = p.holes.map((h) => ({
    points: Array.from({ length: 40 }, (_, i) => {
      const a = (-2 * Math.PI * i) / 40;
      return [
        h.center[0] + (h.diameter / 2) * Math.cos(a),
        h.center[1] + (h.diameter / 2) * Math.sin(a),
      ] as Vec2;
    }),
    low: h.face === 'min' ? 0 : Math.max(0, thick - h.depth),
    high: h.face === 'min' ? Math.min(thick, h.depth) : thick,
  }));
  const mesh: MeshData = { pos: [], norm: [] },
    flipped = !p.frame && p.plane === 'xz';
  const bend = p.bend;
  function sideMaterial(points: readonly (Vec2 | Vec3)[]): MeshData {
    const eps = 0.002; // CSG vertices may have crossed the float32 boundary.
    const hit = tapedSpans.find(({ a, dx, dy, length }) =>
      points.every(([x, y]) => {
        x -= a[0];
        y -= a[1];
        const along = (x * dx + y * dy) / length;
        return along >= -eps && along <= length + eps && Math.abs(x * dy - y * dx) <= eps * length;
      }),
    );
    if (!hit) return mesh;
    let data = bands.get(hit.id);
    if (!data) {
      data = { pos: [], norm: [] };
      bands.set(hit.id, data);
    }
    return data;
  }
  const strip = bend
    ? 2 * bend.outerRadius * Math.acos(1 - Math.min(0.1, bend.outerRadius / 8) / bend.outerRadius)
    : Infinity;
  function at(pt: Vec2, t: number): Vec3 {
    if (p.frame) return position(p.frame, pt[0], pt[1], depthAt ? depthAt(pt, t) : t);
    if (!bend) return flatPoint(p.plane, p.min, pt[0], pt[1], t);
    const angle = (bend.startDegrees * Math.PI) / 180 + pt[0] / bend.outerRadius,
      r = bend.outerRadius - t;
    return [
      bend.center[0] + r * Math.cos(angle),
      p.min[1] + pt[1],
      bend.center[1] + r * Math.sin(angle),
    ];
  }
  function clip(points: Vec3[], q: number, keepRight: boolean) {
    const result: Vec3[] = [];
    for (let i = 0; i < points.length; i++) {
      const a = points[(i + points.length - 1) % points.length],
        b = points[i];
      const ia = keepRight ? a[0] >= q : a[0] <= q,
        ib = keepRight ? b[0] >= q : b[0] <= q;
      if (ia !== ib) {
        const f = (q - a[0]) / (b[0] - a[0]);
        result.push([q, a[1] + f * (b[1] - a[1]), a[2] + f * (b[2] - a[2])]);
      }
      if (ib) result.push(b);
    }
    return result;
  }
  function surface(tri: LocalTriangle, reverse: boolean, output = mesh) {
    const world = (p: Vec3) => at([p[0], p[1]], p[2]);
    if (!bend) {
      triangle(output, world(tri[0]), world(tri[1]), world(tri[2]), reverse);
      return;
    }
    const first = Math.floor(Math.min(...tri.map((q) => q[0])) / strip),
      last = Math.floor(Math.max(...tri.map((q) => q[0])) / strip);
    for (let bin = first; bin <= last; bin++) {
      const poly = clip(clip(tri, bin * strip, true), (bin + 1) * strip, false);
      for (let i = 1; i < poly.length - 1; i++)
        triangle(output, world(poly[0]), world(poly[i]), world(poly[i + 1]), reverse);
    }
  }
  function cap(outer: Vec2[], inner: Vec2[][], t: number, positive: boolean) {
    const toPoints = (list: Vec2[]) => list.map((q) => new Vector2(...q));
    const idx = ShapeUtils.triangulateShape(toPoints(outer), inner.map(toPoints)),
      all = [...outer, ...inner.flat()];
    for (const [i, j, k] of idx) {
      surface(
        [
          [...all[i], t],
          [...all[j], t],
          [...all[k], t],
        ],
        flipped === positive,
      );
    }
  }
  function wall(loop: Vec2[], low: number, high: number) {
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i],
        b = loop[(i + 1) % loop.length];
      const output = tapedSpans.length ? sideMaterial([a, b]) : mesh;
      const count = Math.max(1, Math.ceil(Math.abs(b[0] - a[0]) / strip));
      let l = a;
      for (let k = 1; k <= count; k++) {
        const r: Vec2 = [a[0] + ((b[0] - a[0]) * k) / count, a[1] + ((b[1] - a[1]) * k) / count];
        triangle(output, at(l, low), at(r, low), at(r, high), flipped);
        triangle(output, at(l, low), at(r, high), at(l, high), flipped);
        l = r;
      }
    }
  }
  if (p.milling?.length) {
    for (const tri of milledTriangles(p, loops, thick)) {
      const spansDepth =
        Math.max(...tri.map((v) => v[2])) - Math.min(...tri.map((v) => v[2])) > 1e-6;
      surface(tri, flipped, spansDepth && tapedSpans.length ? sideMaterial(tri) : mesh);
    }
    return mesh;
  }
  cap(
    loops[0],
    [...loops.slice(1), ...holes.filter((h) => h.low === 0).map((h) => h.points)],
    0,
    false,
  );
  cap(
    loops[0],
    [...loops.slice(1), ...holes.filter((h) => h.high === thick).map((h) => h.points)],
    thick,
    true,
  );
  for (const loop of loops) wall(loop, 0, thick);
  for (const h of holes) {
    wall(h.points, h.low, h.high);
    if (h.low > 0) cap(winding(h.points, true), [], h.low, true);
    if (h.high < thick) cap(winding(h.points, true), [], h.high, false);
  }
  return mesh;
}
function solidMesh(s: Solid): MeshData {
  const g = s.geometry;
  if (g.kind === 'extrusion') {
    const caps = s.b3dExtrusionCaps;
    const depthAt = caps && (([u, v]: Vec2, depth: number) => {
      const { slope, offset } = depth === 0 ? caps.lower : caps.upper;
      return Math.max(0, Math.min(g.height, u * slope[0] + v * slope[1] + offset));
    });
    const panel: ScenePanel = {
      id: s.id,
      moduleId: s.moduleId,
      name: s.name,
      materialId: s.materialId,
      role: s.role ?? 'component',
      plane: 'xy',
      min: s.min,
      max: s.max,
      holes: [],
      edges: [],
      contours: g.contours,
      frame: { ...s.frame, width: 1, height: 1, thickness: g.height },
    };
    if (!g.componentStarts) return panelMesh(panel, undefined, depthAt);
    const pieces = extrusionComponents(g).map(contours => panelMesh({ ...panel, contours }, undefined, depthAt));
    return { pos: pieces.flatMap(piece => piece.pos), norm: pieces.flatMap(piece => piece.norm) };
  }
  const mesh: MeshData = { pos: [], norm: [] };
  if (g.kind === 'turned') {
    // A rotated curved meridian can lose precision in both sampling steps.
    const sagMm = 0.045;
    const meridian = winding(sampleAtSag(g.profile,sagMm), true);
    const radius = Math.max(...meridian.map(([r]) => r));
    const divisions = Math.max(
      20,
      Math.ceil(Math.PI / Math.acos(1 - Math.min(sagMm, radius / 8) / radius)),
    );
    const at = (phi: number, [r, z]: Vec2) =>
      position(s.frame, Math.cos(phi) * r, Math.sin(phi) * r, z);
    for (let i = 0; i < divisions; i++) {
      const a = (i * Math.PI * 2) / divisions,
        b = ((i + 1) * Math.PI * 2) / divisions;
      for (let j = 0; j < meridian.length; j++) {
        const p = meridian[j],
          q = meridian[(j + 1) % meridian.length];
        triangle(mesh, at(a, p), at(b, p), at(b, q), false);
        triangle(mesh, at(a, p), at(b, q), at(a, q), false);
      }
    }
    return mesh;
  }
  const steps = Math.max(
    16,
    Math.ceil(
      Math.PI /
        Math.acos(
          1 -
            Math.min(0.1, Math.max(g.bottomRadius, g.topRadius) / 8) /
              Math.max(g.bottomRadius, g.topRadius),
        ),
    ),
  );
  const at = (angle: number, r: number, z: number) =>
    position(s.frame, Math.cos(angle) * r, Math.sin(angle) * r, z);
  const bottom = position(s.frame, 0, 0, 0),
    top = position(s.frame, 0, 0, g.height);
  for (let i = 0; i < steps; i++) {
    const a = (i * 2 * Math.PI) / steps,
      b = ((i + 1) * 2 * Math.PI) / steps;
    const l = at(a, g.bottomRadius, 0),
      r = at(b, g.bottomRadius, 0),
      ll = at(a, g.topRadius, g.height),
      rr = at(b, g.topRadius, g.height);
    triangle(mesh, bottom, r, l, false);
    triangle(mesh, top, ll, rr, false);
    triangle(mesh, l, r, rr, false);
    triangle(mesh, l, rr, ll, false);
  }
  return mesh;
}
function linear(hex: string): number {
  const x = parseInt(hex, 16) / 255;
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
}
function finishImage(material: Material): string | undefined {
  if (material.texture)
    return material.texture.image === 'none' ? undefined : material.texture.image;
  const id = material.baseMaterialId ?? material.id;
  if (id === 'reference-concrete') return 'cast-concrete';
  if (['reference-oak', 'front-oak', 'front-oak-veneer-19', 'board-oak', 'worktop-oak', 'tone-oak-smoked'].includes(id))
    return 'oak-veneer';
}
function textureProjection(material: Material): [tileU: number, tileV: number, rotationDeg: number, travertine: boolean] | undefined {
  const texture = finishImage(material);
  if (texture) return [material.texture?.scaleMm ?? (texture === 'cast-concrete' ? 220 : 390),
    material.texture?.scaleMmY ?? material.texture?.scaleMm ?? (texture === 'cast-concrete' ? 220 : 390),
    material.texture?.rotationDeg ?? 0, texture === 'light-travertine-grain'];
}

function wrappedGrain(part: Solid) {
  if (part.role !== 'front-corner' || !/\/round-cheek\/round-(?:left|right)$/u.test(part.id) || part.geometry.kind !== 'extrusion') return;
  const loop = sample(part.geometry.contours[0]), inward = part.id.endsWith('/round-left') ? 1 : -1;
  // The texture join belongs on the inner return behind the drawer rather than the exposed front edge.
  const seam = loop.reduce((best, [x, depth], index) => {
    const edge = inward * (x - loop[best][0]);
    return edge > 1e-6 || Math.abs(edge) <= 1e-6 && depth < loop[best][1] ? index : best;
  }, 0);
  const points = [...loop.slice(seam), ...loop.slice(0, seam)];
  let length = 0;
  const spans = points.flatMap(([x, y], index) => {
    const next = points[(index + 1) % points.length], dx = next[0] - x, dy = next[1] - y;
    const span = Math.hypot(dx, dy), start = length;
    length += span;
    return span > 0 ? [{ x, y, dx, dy, span, start }] : [];
  });
  function station(u: number, v: number) {
    let closest = Infinity, result = 0;
    for (const { x, y, dx, dy, span, start } of spans) {
      const fraction = Math.max(0, Math.min(1, ((u - x) * dx + (v - y) * dy) / (span * span)));
      const distance = Math.hypot(u - x - dx * fraction, v - y - dy * fraction);
      if (distance < closest) { closest = distance; result = start + fraction * span; }
    }
    return result;
  }
  return { length, station };
}

function surfaceUvs(
  part: ScenePanel | Solid,
  mesh: MeshData,
  tileU: number,
  tileV: number,
  rotationDeg: number,
  travertine: boolean,
): number[] {
  const uvs: number[] = [];
  const rad = (rotationDeg * Math.PI) / 180,
    cos = Math.cos(rad),
    sin = Math.sin(rad);
  // Rotate the grain on the workpiece. Sampling coordinates rotate in the opposite direction.
  const add = (u: number, v: number) =>
    uvs.push((cos * u + sin * v) / tileU, (cos * v - sin * u) / tileV);
  const bend = 'bend' in part ? part.bend : undefined;
  const lathe = 'geometry' in part && part.geometry.kind !== 'extrusion';
  const wrap = 'geometry' in part ? wrappedGrain(part) : undefined;
  const frame = part.frame;
  const origin = frame?.origin ?? part.min;
  const basis: Vec3[] = frame
    ? [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ].map(([x, y, z]) => position({ ...frame, origin: [0, 0, 0] }, x, y, z))
    : axes['plane' in part ? part.plane : 'xy'].map(
        (i) => [0, 1, 2].map((k) => +(k === i)) as Vec3,
      );
  const dot = (a: Vec3, x: number, y: number, z: number) => a[0] * x + a[1] * y + a[2] * z;
  const alongWidth = travertine && 'plane' in part && !bend && Math.abs(basis[2][1]) > 0.85 &&
    (part.frame ? part.frame.width > part.frame.height :
      part.max[axes[part.plane][0]] - part.min[axes[part.plane][0]] > part.max[axes[part.plane][1]] - part.min[axes[part.plane][1]]);
  for (let i = 0; i < mesh.pos.length; i += 9) {
    let firstAngle: number | undefined;
    // The tile's veins follow V. On upright faces V is the projection of world up,
    // independently of the machining plane's choice of local U and V.
    let grainBasis: [Vec3, Vec3] | undefined;
    if (travertine && !bend && !lathe) {
      const nx = mesh.norm[i], ny = mesh.norm[i + 1], nz = mesh.norm[i + 2];
      const horizontal = Math.hypot(nx, nz), length = Math.hypot(nx, ny, nz);
      if (horizontal > length * 0.85) grainBasis = [
        [nz / horizontal, 0, -nx / horizontal],
        [-nx * ny / (length * horizontal), horizontal / length, -nz * ny / (length * horizontal)],
      ];
    }
    const normals = basis.map((axis) =>
      Math.abs(dot(axis, mesh.norm[i], mesh.norm[i + 1], mesh.norm[i + 2])),
    );
    const wrapped = wrap && normals[2] < .25 ? [0, 3, 6].map(offset => {
      const local = origin.map((v, axis) => mesh.pos[i + offset + axis] * 1000 - v) as Vec3;
      return wrap.station(dot(basis[0], ...local), dot(basis[1], ...local));
    }) : undefined;
    const crossesJoin = !!wrap && !!wrapped && Math.max(...wrapped) - Math.min(...wrapped) > wrap.length / 2;
    for (let v = 0; v < 3; v++) {
      const j = i + v * 3,
        x = mesh.pos[j] * 1000,
        y = mesh.pos[j + 1] * 1000,
        z = mesh.pos[j + 2] * 1000;
      const [u, h, n] = basis.map((axis) => dot(axis, x - origin[0], y - origin[1], z - origin[2]));
      if (wrap && wrapped) {
        const at = wrapped[v];
        add(at + (crossesJoin && at < .01 ? wrap.length : 0), n);
      } else if ((bend && Math.abs(mesh.norm[i + 1]) < 0.85) || (lathe && normals[2] < 0.85)) {
        let angle = bend
          ? Math.atan2(z - bend.center[1], x - bend.center[0]) - (bend.startDegrees * Math.PI) / 180
          : Math.atan2(h, u);
        angle = ((angle % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
        if (firstAngle === undefined) firstAngle = angle;
        while (angle - firstAngle > Math.PI) angle -= 2 * Math.PI;
        while (angle - firstAngle < -Math.PI) angle += 2 * Math.PI;
        add(angle * (bend?.outerRadius ?? Math.hypot(u, h)), bend ? y - part.min[1] : n);
      } else if (bend) add(x - bend.center[0], z - bend.center[1]);
      else if (grainBasis) {
        const [across, up] = grainBasis;
        add(dot(across, x - origin[0], y - origin[1], z - origin[2]), dot(up, x - origin[0], y - origin[1], z - origin[2]));
      }
      else if (normals[2] >= normals[0] && normals[2] >= normals[1]) {
        if (alongWidth) add(h, u);
        else add(u, h);
      }
      else if (normals[0] > normals[1]) add(n, h);
      else add(u, n);
    }
  }
  return uvs;
}
type Node = {
  name: string;
  children?: number[];
  mesh?: number;
  extras?: Record<string, string | number | null>;
  translation?: Vec3;
  rotation?: Frame['rotation'];
  extensions?: { KHR_lights_punctual: { light: number } };
};
type GlbImage = Pick<NonNullable<ReturnType<typeof getTextureAsset>>, 'bytes' | 'mimeType'>;
type SharedGeometry = { position: number; normal: number };
type SolidAttributes = SharedGeometry & { data: MeshData; uvs: Map<string, { values: number[]; accessor?: number }> };
type CabinetLight = { name:string; color:number[]; intensity:number; range:number } & (
  { type:'point' } | { type:'spot'; spot:{ innerConeAngle:number; outerConeAngle:number } }
);

function cabinetLightColor(name:string) {
  const kelvin=Number(name.match(/(\d{4})\s*[KК]/iu)?.[1]??3000);
  const warmth=Math.min(1,Math.max(0,(kelvin-2500)/4000));
  return [1,.53+.44*warmth,.28+.67*warmth];
}

function roundCoverId(solid:Solid) {
  if (solid.role!=='lighting'||solid.geometry.kind!=='extrusion'||solid.geometry.contours[0]?.[0]?.type!=='circle') return;
  return solid.id.replace(solid.geometry.contours.length===2?/-ring\/solid$/u:/\/solid$/u,'-cover/solid');
}

function glbContainer(json: Buffer, binary: readonly Buffer[] = [], bytes = 0): Buffer {
  const aligned = Math.ceil(json.length / 4) * 4;
  const out = Buffer.alloc(20 + aligned + (bytes ? 8 + bytes : 0));
  out.write('glTF');
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(aligned, 12);
  out.write('JSON', 16);
  out.fill(0x20, 20, 20 + aligned);
  json.copy(out, 20);
  if (!bytes) return out;

  out.writeUInt32LE(bytes, 20 + aligned);
  out.write('BIN\0', 24 + aligned);
  let offset = 28 + aligned;
  for (const chunk of binary) {
    chunk.copy(out, offset);
    offset += chunk.length;
  }
  return out;
}

export function makeGlb(scene: Scene, archivedImages?: ReadonlyMap<string, GlbImage>, nativeMeshes?: readonly B3dViewMesh[]): Buffer {
  function checkSize(projectedBytes: number) {
    if (nativeMeshes !== undefined && projectedBytes > maxB3dGlbBytes) throw Error('Модель просмотра превышает 96 МиБ.');
  }
  const nativeParts = nativeMeshes === undefined ? [] : scene.previewParts ?? [];
  const nativeById = new Map<string, B3dViewMesh>();
  const nativeMeshIndices = new Map<B3dViewMesh['primitives'], number | undefined>();
  const nativeEdgeIndices = new Map<Float32Array, number | undefined>();
  const nativePartsById = new Map(nativeParts.map(part => [part.id, part]));
  if (nativeMeshes !== undefined) {
    if (nativePartsById.size !== nativeParts.length || nativeParts.length !== nativeMeshes.length ||
        [...scene.panels, ...(scene.solids ?? [])].some(part => nativePartsById.has(part.id)))
      throw Error('Нативные сетки не соответствуют составу модели.');
    let projectedBytes = 28;
    for (const mesh of nativeMeshes) {
      const part = nativePartsById.get(mesh.id);
      if (!part || nativeById.has(mesh.id)) throw Error('Нативная сетка не соответствует детали модели.');
      const { origin, rotation } = mesh.frame;
      if (origin.length !== 3 || rotation.length !== 4 || ![...origin, ...rotation].every(Number.isFinite) ||
          Math.abs(Math.hypot(...rotation) - 1) > 1e-6) throw Error('Некорректное положение нативной сетки.');
      if (!(mesh.edges instanceof Float32Array) || mesh.edges.length % 6) throw Error('Неверные рёбра нативной детали.');
      if (part.primitive === 'lines') {
        if (mesh.lineMaterialId !== part.materialId || !mesh.edges.length || mesh.primitives.length)
          throw Error('Некорректный вспомогательный контур нативной детали.');
        projectedBytes += mesh.edges.byteLength;
        checkSize(projectedBytes);
        nativeById.set(mesh.id, mesh);
        continue;
      }
      if (mesh.lineMaterialId !== undefined) throw Error('Линии не соответствуют детали модели.');
      // Экземпляры каталоговой детали ссылаются на общие массивы из декодера.
      if (!nativeEdgeIndices.has(mesh.edges)) {
        projectedBytes += mesh.edges.byteLength;
        checkSize(projectedBytes);
        nativeEdgeIndices.set(mesh.edges, undefined);
      }
      if (!nativeMeshIndices.has(mesh.primitives)) {
        if (!mesh.primitives.length) throw Error('Неверные треугольники нативной детали.');
        for (const { positions, normals, uv } of mesh.primitives) {
          if (!(positions instanceof Float32Array) || !(normals instanceof Float32Array) || !(uv instanceof Float32Array) ||
              !positions.length || positions.length % 9 || normals.length !== positions.length || uv.length !== positions.length / 3 * 2)
            throw Error('Неверные атрибуты нативного треугольника.');
          projectedBytes += positions.byteLength + normals.byteLength + uv.byteLength;
          checkSize(projectedBytes);
        }
        nativeMeshIndices.set(mesh.primitives, undefined);
      }
      nativeById.set(mesh.id, mesh);
    }
  }
  const asset = { version: '2.0', generator: 'PERO CAD' };
  if (!scene.panels.length && !scene.solids?.length && !scene.previewParts?.length) {
    const text = JSON.stringify({ asset, scene: 0, scenes: [{ name: scene.name }] });
    checkSize(20 + Math.ceil(Buffer.byteLength(text) / 4) * 4);
    return glbContainer(Buffer.from(text, 'utf8'));
  }
  const materialIndex = new Map(scene.materials.map((m, i) => [m.id, i]));
  const views: {
    buffer: number;
    byteOffset: number;
    byteLength: number;
    target?: number;
  }[] = [];
  const accessors: {
    bufferView: number;
    componentType: number;
    count: number;
    type: string;
    min?: number[];
    max?: number[];
  }[] = [];
  const nodes: Node[] = [],
    binary: Buffer[] = [],
    meshes: { name: string; primitives: unknown[] }[] = [];
  const solidAttributes = new Map<string, SolidAttributes>();
  const solidMeshes = new Map<string, number>();
  const solidKeys = new Map<Solid, string>();
  const solidUses = new Map<string, number>();
  let bytes = 0;
  const cabinetLights: CabinetLight[]=[];
  const lenses=new Map(scene.solids?.filter(solid=>solid.role==='light-cover').map(solid=>[solid.id,solid]));
  for (const solid of scene.solids ?? []) {
    const material = scene.materials[materialIndex.get(solid.materialId) ?? -1];
    // The grain on flat travertine faces is defined relative to world up.
    if (solid.b3dExtrusionCaps || Math.abs(Math.hypot(...solid.frame.rotation) - 1) >= 1e-8 ||
        (solid.geometry.kind === 'extrusion' && material && finishImage(material) === 'light-travertine-grain')) continue;
    const key = JSON.stringify(solid.geometry);
    solidKeys.set(solid, key);
    solidUses.set(key, (solidUses.get(key) ?? 0) + 1);
  }
  function attribute(values: number[] | Float32Array, bounds: boolean, dimensions: 2 | 3 = 3, vertexAttribute = true) {
    if (!values.length || values.length % dimensions)
      throw Error('Деталь без корректной поверхности.');
    const attributeBytes = values.length * 4;
    checkSize(28 + bytes + attributeBytes);
    const isNative = values instanceof Float32Array;
    const direct = isNative && littleEndian;
    // Учитываем смещение typed view, чтобы соседние части исходного буфера не попали в GLB.
    const b = direct ? Buffer.from(values.buffer, values.byteOffset, values.byteLength) : Buffer.allocUnsafe(attributeBytes);
    const min = [Infinity, Infinity, Infinity],
      max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < values.length; i++) {
      const value = isNative ? values[i] : Math.fround(values[i]);
      if (isNative && !Number.isFinite(value)) throw Error('Нативная сетка содержит недопустимое число.');
      if (!direct) b.writeFloatLE(value, i * 4);
      if (bounds) {
        min[i % 3] = Math.min(min[i % 3], value);
        max[i % 3] = Math.max(max[i % 3], value);
      }
    }
    const vi =
      views.push({
        buffer: 0,
        byteOffset: bytes,
        byteLength: b.length,
        ...(vertexAttribute ? { target: 34962 } : {}),
      }) - 1;
    bytes += b.length;
    binary.push(b);
    return (
      accessors.push({
        bufferView: vi,
        componentType: 5126,
        count: values.length / dimensions,
        type: dimensions === 2 ? 'VEC2' : 'VEC3',
        ...(bounds ? { min, max } : {}),
      }) - 1
    );
  }
  const rootIndexes = new Map(
    scene.modules.map((m) => [
      m.id,
      nodes.push({ name: m.name, children: [], extras: { moduleId: m.id } }) - 1,
    ]),
  );
  const groupIndexes = new Map(
    (scene.groups ?? []).map((g) => [
      g.id,
      nodes.push({
        name: g.name,
        children: [],
        extras: { moduleId: g.moduleId, groupId: g.id },
      }) - 1,
    ]),
  );
  for (const g of scene.groups ?? []) {
    const parent = g.parentId ? groupIndexes.get(g.parentId) : rootIndexes.get(g.moduleId);
    if (parent === undefined) throw Error('Не найдена родительская группа ' + g.name);
    nodes[parent].children!.push(groupIndexes.get(g.id)!);
  }
  function attachPart(p: ScenePanel | Solid | PreviewPart, node: Node) {
    const parent = p.groupId ? groupIndexes.get(p.groupId) : rootIndexes.get(p.moduleId);
    if (parent === undefined) throw Error('Не найдена группа детали ' + p.name);
    const index = nodes.push(node) - 1;
    nodes[parent].children!.push(index);
    return index;
  }
  function primitive(p: ScenePanel | Solid, data: MeshData, matId: string, shared?: SharedGeometry, uv?: number) {
    const indexOfMaterial = materialIndex.get(matId);
    if (indexOfMaterial === undefined) throw Error('У детали отсутствует материал ' + p.name);
    const material = scene.materials[indexOfMaterial];
    const attributes: Record<string, number> = {
      POSITION: shared?.position ?? attribute(data.pos, true),
      NORMAL: shared?.normal ?? attribute(data.norm, false),
    };
    const projection = textureProjection(material);
    if (projection) attributes.TEXCOORD_0 = uv ?? attribute(surfaceUvs(p, data, ...projection), false, 2);
    return {
      attributes,
      material: indexOfMaterial,
      ...(matId === p.materialId ? {} : { extras: { edgeMaterialId: matId } }),
    };
  }
  function reusableSolid(p: Solid, key: string) {
    const local: Solid = { ...p, frame: { origin: [0, 0, 0], rotation: [0, 0, 0, 1] } };
    let shared = solidAttributes.get(key);
    if (!shared) {
      const data = solidMesh(local);
      shared = { data, position: attribute(data.pos, true), normal: attribute(data.norm, false), uvs: new Map() };
      solidAttributes.set(key, shared);
    }
    const material = scene.materials[materialIndex.get(p.materialId) ?? -1];
    const projection = material && textureProjection(material);
    let uv: number | undefined;
    if (projection) {
      const world = solidMesh(p);
      if (world.pos.length !== shared.data.pos.length) {
        const mesh = meshes.push({ name: p.name, primitives: [primitive(p, world, p.materialId)] }) - 1;
        return { mesh, local: false };
      }
      const recipe = JSON.stringify(projection);
      let common = shared.uvs.get(recipe);
      if (!common) {
        common = { values: surfaceUvs(local, shared.data, ...projection) };
        shared.uvs.set(recipe, common);
      }
      // Rotation roundoff can put a vertex on the other side of a polar texture seam.
      // In that case reuse the geometry and keep that instance's original UV projection.
      const legacy = surfaceUvs(p, world, ...projection);
      uv = legacy.some((value, index) => Math.abs(value - common.values[index]) > 1e-9)
        ? attribute(legacy, false, 2)
        : (common.accessor ??= attribute(common.values, false, 2));
    }
    const materialKey = JSON.stringify([key, p.materialId, uv]);
    const reused = solidMeshes.get(materialKey);
    if (reused !== undefined) return { mesh: reused, local: true };
    const mesh = meshes.push({ name: p.name, primitives: [primitive(local, shared.data, p.materialId, shared, uv)] }) - 1;
    solidMeshes.set(materialKey, mesh);
    return { mesh, local: true };
  }
  for (const p of [...scene.panels, ...(scene.solids ?? [])]) {
    const key = 'geometry' in p ? solidKeys.get(p) : undefined;
    const reusable = key !== undefined && (solidUses.get(key) ?? 0) > 1 ? key : undefined;
    let mi: number;
    let pose: Pick<Node, 'translation' | 'rotation'> | undefined;
    if (reusable !== undefined && 'geometry' in p) {
      const reuse = reusableSolid(p, reusable);
      mi = reuse.mesh;
      if (reuse.local) pose = { translation: p.frame.origin.map(value => value / 1000) as Vec3, rotation: p.frame.rotation };
    } else {
      const bands = new Map<string, MeshData>();
      const surface = 'geometry' in p ? solidMesh(p) : panelMesh(p, bands);
      const primitives = [primitive(p, surface, p.materialId)];
      for (const [matId, band] of bands)
        if (band.pos.length) primitives.push(primitive(p, band, matId));
      mi = meshes.push({ name: p.name, primitives }) - 1;
    }
    const index = attachPart(p, {
        name: p.name,
        mesh: mi,
        ...pose,
        extras: {
          partId: p.id,
          moduleId: p.moduleId,
          materialId: p.materialId,
          role: p.role ?? 'component',
        },
      });
    const coverId='geometry' in p?roundCoverId(p):undefined;
    const lens=coverId?lenses.get(coverId):undefined;
    if(lens&&'geometry' in p){
      // KHR spotlights emit along local -Z. This face and its normal travel with the
      // mounted fixture, and the origin is in the niche, in front of the glass.
      const [x,y,z]=pointInFrame(lens.frame.origin,p.frame);
      const localPoint:Vec3=[x,y,z-3];
      const origin=pose?localPoint:position(p.frame,...localPoint);
      const light=cabinetLights.push({name:p.name,type:'spot',color:cabinetLightColor(p.name),
        intensity:1.35,range:.75,spot:{innerConeAngle:.31,outerConeAngle:1.02}})-1;
      nodes[index].children=[nodes.push({name:p.name+' · свет',translation:origin.map(v=>v/1000) as Vec3,
        ...(pose?{}:{rotation:p.frame.rotation}),extras:{fixture:'round-flush'},
        extensions:{KHR_lights_punctual:{light}}})-1];
    }else if(p.materialId==='component-light-diffuser'){
      const extent=p.max.map((v,i)=>v-p.min[i]);
      const axis=extent[0]>=extent[2]?0:2;
      const length=extent[axis]/1000;
      const count=length>.48?2:1;
      nodes[index].children=[];
      for(let k=0;k<count;k++){
        const worldPoint=p.min.map((v,i)=>i===1 ? v-24 : v+extent[i]*(i===axis?(k+.5)/count:.5)) as Vec3;
        // The light must move with its part and retain the same world position in the closed model.
        const localPoint=pose && 'geometry' in p ? pointInFrame(worldPoint,p.frame) : worldPoint;
        const light=cabinetLights.push({name:p.name,type:'point',color:cabinetLightColor(p.name),
          intensity:Math.max(.18,length*.85)/count,range:Math.min(1.05,Math.max(.48,length+.12))})-1;
        nodes[index].children!.push(nodes.push({name:p.name+' · свет',translation:localPoint.map(value => value / 1000) as Vec3,
          extensions:{KHR_lights_punctual:{light}}})-1);
      }
    }
  }
  for (const p of nativeParts) {
    const surface = nativeById.get(p.id)!;
    const material = materialIndex.get(p.materialId);
    if (material === undefined) throw Error('У детали отсутствует материал ' + p.name);
    const translation = surface.frame.origin.map(value => value / 1000) as Vec3;
    const rotation = surface.frame.rotation;
    const extras = { partId: p.id, moduleId: p.moduleId, materialId: p.materialId, role: p.role };
    if (p.primitive === 'lines') {
      const attributes = { POSITION: attribute(surface.edges, true) };
      const mesh = meshes.push({ name: p.name, primitives: [{ attributes, material, mode: 1 }] }) - 1;
      attachPart(p, { name: p.name, mesh, translation, rotation, extras });
      continue;
    }
    let mesh = nativeMeshIndices.get(surface.primitives);
    if (mesh === undefined) {
      const primitives = surface.primitives.map(({ name, materialId, positions, normals, uv }) => {
        const material = materialIndex.get(materialId);
        if (material === undefined) throw Error('У нативной сетки отсутствует материал ' + p.name);
        return {
          attributes: { POSITION: attribute(positions, true), NORMAL: attribute(normals, false), TEXCOORD_0: attribute(uv, false, 2) },
          material, mode: 4, extras: { sourceName: name },
        };
      });
      mesh = meshes.push({ name: p.name, primitives }) - 1;
      nativeMeshIndices.set(surface.primitives, mesh);
    }
    let peroNativeEdges: number | null = null;
    if (surface.edges.length) {
      peroNativeEdges = nativeEdgeIndices.get(surface.edges) ?? attribute(surface.edges, false, 3, false);
      nativeEdgeIndices.set(surface.edges, peroNativeEdges);
    }
    attachPart(p, { name: p.name, mesh, translation, rotation, extras: { ...extras, peroNativeEdges } });
  }
  const imageKeys = [...new Set(scene.materials.map(finishImage).filter((x): x is string => !!x))];
  const woodMeans = new Map<string,readonly number[]>();
  const woodBytes=new Map<string,Buffer>();
  const images = imageKeys.map((key) => {
    const asset = archivedImages ? archivedImages.get(key) : getTextureAsset(key);
    if (!asset) throw Error('В каталоге отсутствует текстура ' + key);
    if(scene.materials.some(m=>m.texture?.image===key&&(m.appearanceEstimate||m.baseMaterialId))){
      const mean=woodTextureMean(key,asset.bytes);
      if(mean){woodMeans.set(key,mean);woodBytes.set(key,asset.bytes);}
    }
    const data = asset.bytes,
      index = views.push({ buffer: 0, byteOffset: bytes, byteLength: data.length }) - 1;
    const aligned = Math.ceil(data.length / 4) * 4;
    checkSize(28 + bytes + aligned);
    binary.push(data, Buffer.alloc(aligned - data.length));
    bytes += aligned;
    return { name: key, bufferView: index, mimeType: asset.mimeType };
  });
  const lifted=new Map<string,{index:number;mean:readonly number[]}>();
  const toneKey=(key:string,color:string)=>key+'-light-'+color.slice(1).toLowerCase();
  for(const m of scene.materials){
    const key=m.texture?.image;
    if(!key||!woodMeans.has(key))continue;
    const base=materialIndex.get(m.baseMaterialId??m.id);
    if(!woodTint(m,base===undefined?undefined:scene.materials[base]))continue;
    const name=toneKey(key,m.color);
    if(lifted.has(name))continue;
    const mean=woodMeans.get(key)!;
    const target=[1,3,5].map(i=>linear(m.color.slice(i,i+2)));
    if(target.every((n,i)=>n<=mean[i]))continue;
    const data=lightWoodTexture(woodBytes.get(key)!,mean,target);
    const white=data&&woodTextureMean(key,data);
    if(!data||!white)continue;
    const bufferView=views.push({buffer:0,byteOffset:bytes,byteLength:data.length})-1;
    const aligned=Math.ceil(data.length/4)*4;
    checkSize(28+bytes+aligned);
    binary.push(data,Buffer.alloc(aligned-data.length));bytes+=aligned;
    const index=images.push({name,bufferView,mimeType:'image/png'})-1;
    lifted.set(name,{index,mean:white});
  }
  const extensionsUsed=[...(cabinetLights.length?['KHR_lights_punctual']:[]),
    ...(scene.materials.some(m=>(m.baseMaterialId??m.id)==='component-light-ring')?['KHR_materials_emissive_strength']:[])];
  const json = JSON.stringify({
      asset,
      scene: 0,
      scenes: [{ name: scene.name, nodes: [...rootIndexes.values()] }],
      nodes: nodes.map(node => node.children?.length === 0 ? { ...node, children: undefined } : node),
      meshes,
      ...(extensionsUsed.length?{extensionsUsed}:{}),
      ...(cabinetLights.length?{extensions:{KHR_lights_punctual:{lights:cabinetLights}}}:{}),
      ...(images.length
        ? {
            images,
            textures: images.map((_, source) => ({ sampler: 0, source })),
            samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
          }
        : {}),
      materials: scene.materials.map((m) => {
        const tex = finishImage(m);
        const baseId = m.baseMaterialId ?? m.id;
        const baseIndex = materialIndex.get(baseId);
        const tint =
          m.baseMaterialId &&
          baseIndex !== undefined &&
          m.color.toLowerCase() !== scene.materials[baseIndex].color.toLowerCase();
        const calibrate=tex&&woodTint(m,baseIndex!==undefined?scene.materials[baseIndex]:undefined);
        const wood=calibrate&&tex?woodMeans.get(tex):undefined;
        if(calibrate&&!wood)throw modelError('MODEL_INVALID','Не удалось измерить фактический цвет текстуры «'+m.name+'».');
        const lighter=wood&&tex?lifted.get(toneKey(tex,m.color)):undefined;
        const factors=(lighter?.mean??wood)?.map((mean,i)=>linear(m.color.slice(i*2+1,i*2+3))/mean);
        if(factors?.some(factor=>factor>1))throw modelError('MODEL_INVALID',
          'Для цвета '+m.color+' выберите более светлую текстуру или однотонную отделку. Тонировкой GLB этот образец можно только затемнить.');
        const metal = m.kind === 'metal' || baseId === 'metal-brass';
        const mirror = baseId === 'front-mirror-silver-4';
        const opacity = baseId === 'front-glass-bronze-6' ? .37 : baseId === 'front-glass-graphite-6' ? 0.38 : baseId === 'front-glass-clear-6' ? 0.17 : 1;
        return {
          name: m.name,
          ...(m.doubleSided === true ? { doubleSided: true } : {}),
          extras: { materialId: m.id, ...(m.product ? { product: m.product } : {}),
            ...(m.panelLayers ? { panelLayers: m.panelLayers } : {}),
            ...(m.appearanceEstimate ? { appearanceEstimate: true } : {}), ...(m.thicknessEstimate ? { thicknessEstimate: true } : {}) },
          ...(opacity < 1 ? { alphaMode: 'BLEND' } : {}),
          ...(baseId === 'component-light-diffuser' ? { emissiveFactor: [0.9, 0.56, 0.24] } : {}),
          ...(baseId === 'component-light-ring' ? { emissiveFactor:[.98,.7,.36],
            extensions:{KHR_materials_emissive_strength:{emissiveStrength:4.6}} } : {}),
          pbrMetallicRoughness: {
            ...(tex ? { baseColorTexture: { index: lighter?.index??imageKeys.indexOf(tex) } } : {}),
            baseColorFactor:
              factors ? [...factors,opacity] :
              tex && !tint
                ? baseId === 'tone-oak-smoked'
                  ? [0.48, 0.39, 0.31, opacity]
                  : [1, 1, 1, opacity]
                : [
                    linear(m.color.slice(1, 3)),
                    linear(m.color.slice(3, 5)),
                    linear(m.color.slice(5, 7)),
                    opacity,
                  ],
            metallicFactor: mirror ? 1 : metal ? 0.48 : 0,
            roughnessFactor: m.roughness ?? (mirror ? 0.035 : opacity < 1 || baseId === 'component-appliance-glass' ? 0.16 : metal ? 0.32 :
              tex === 'cast-concrete' ? 0.9 : tex === 'light-travertine-grain' ? 0.6 : 0.67),
          },
        };
      }),
      buffers: [{ byteLength: bytes }],
      bufferViews: views,
      accessors,
    });
  checkSize(20 + Math.ceil(Buffer.byteLength(json) / 4) * 4 + (bytes ? 8 + bytes : 0));
  return glbContainer(Buffer.from(json, 'utf8'), binary, bytes);
}
