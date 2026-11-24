import initManifold, { type Manifold as Body } from 'manifold-3d';
import { ShapeUtils, Vector2 } from 'three';
import { distance, endpoint, offsetPath } from './contours.js';
import { modelError, type ScenePanel, type Vec2, type Vec3 } from './spec.js';

const kernel = await initManifold();
kernel.setup();
type Cut = NonNullable<ScenePanel['milling']>[number];
export type LocalTriangle = [Vec3, Vec3, Vec3];

function cutter(cut: Cut, thickness: number): Body {
  const path = cut.path;
  const closed =
    path.length > 0 &&
    distance(endpoint(path[0], false), endpoint(path[path.length - 1], true)) <
      0.001;
  const profile = [...cut.profile];
  if (
    profile.length > 2 &&
    distance(profile[0], profile[profile.length - 1]) < 0.00001
  )
    profile.pop();
  if (profile.length < 3 || !path.length)
    throw modelError(
      'MODEL_INVALID',
      'У обработки нет траектории или замкнутого сечения.',
    );
  const rows = profile.map(([offset]) => offsetPath(path, offset));
  const n = rows[0].length,
    k = profile.length;
  if (n < (closed ? 3 : 2) || rows.some((row) => row.length !== n))
    throw modelError(
      'MODEL_INVALID',
      'Профиль не проходит поворот траектории «' + cut.name + '».',
    );
  const vertices: Vec3[] = [];
  for (let i = 0; i < n; i++)
    for (let j = 0; j < k; j++) {
      const [u, v] = rows[j][i],
        d = profile[j][1];
      vertices.push([u, v, cut.face === 'min' ? d : thickness - d]);
    }
  const triangles: number[][] = [];
  for (let i = 0; i < (closed ? n : n - 1); i++)
    for (let j = 0; j < k; j++) {
      const a = i * k + j,
        b = ((i + 1) % n) * k + j,
        c = ((i + 1) % n) * k + ((j + 1) % k),
        d = i * k + ((j + 1) % k);
      triangles.push([a, b, c], [a, c, d]);
    }
  if (!closed) {
    const section = profile.map(([x, y]) => new Vector2(x, y));
    const reversed = ShapeUtils.isClockWise(section);
    for (const [a, b, c] of ShapeUtils.triangulateShape(section, [])) {
      const cap = reversed ? [a, c, b] : [a, b, c];
      triangles.push(
        cap,
        [cap[2], cap[1], cap[0]].map((j) => (n - 1) * k + j),
      );
    }
  }
  let volume6 = 0;
  for (const [ai, bi, ci] of triangles) {
    const a = vertices[ai],
      b = vertices[bi],
      c = vertices[ci];
    volume6 +=
      a[0] * (b[1] * c[2] - b[2] * c[1]) +
      a[1] * (b[2] * c[0] - b[0] * c[2]) +
      a[2] * (b[0] * c[1] - b[1] * c[0]);
  }
  const mesh = new kernel.Mesh({
    numProp: 3,
    vertProperties: Float32Array.from(vertices.flat()),
    triVerts: Uint32Array.from(
      triangles.flatMap((t) => (volume6 < 0 ? [t[0], t[2], t[1]] : t)),
    ),
  });
  return new kernel.Manifold(mesh);
}

/** Boolean machining happens in developed coordinates. The caller maps the result to the panel frame or bend. */
export function milledTriangles(
  panel: ScenePanel,
  loops: Vec2[][],
  thickness: number,
): LocalTriangle[] {
  const section = new kernel.CrossSection(loops, 'EvenOdd');
  const bodies: Body[] = [];
  try {
    const base = section.extrude(thickness);
    bodies.push(base);
    for (const cut of panel.milling ?? []) bodies.push(cutter(cut, thickness));
    for (const h of panel.holes) {
      const cylinder = kernel.Manifold.cylinder(
        h.depth,
        h.diameter / 2,
        h.diameter / 2,
        48,
      );
      try {
        bodies.push(
          cylinder.translate([
            h.center[0],
            h.center[1],
            h.face === 'min' ? 0 : thickness - h.depth,
          ]),
        );
      } finally {
        cylinder.delete();
      }
    }
    const result = kernel.Manifold.difference(bodies);
    try {
      if (
        result.status() !== 'NoError' ||
        result.isEmpty() ||
        result.volume() >= base.volume() - 1e-6
      )
        throw Error(
          'Вычитание должно оставлять часть исходной панели и снимать материал.',
        );
      const mesh = result.getMesh();
      const vert = (i: number): Vec3 => {
        const k = i * mesh.numProp;
        return [
          mesh.vertProperties[k],
          mesh.vertProperties[k + 1],
          mesh.vertProperties[k + 2],
        ];
      };
      const triangles: LocalTriangle[] = [];
      for (let i = 0; i < mesh.triVerts.length; i += 3)
        triangles.push([
          vert(mesh.triVerts[i]),
          vert(mesh.triVerts[i + 1]),
          vert(mesh.triVerts[i + 2]),
        ]);
      return triangles;
    } finally {
      result.delete();
    }
  } catch (error) {
    throw modelError(
      'MODEL_INVALID',
      'Не удалось построить фрезеровку детали «' +
        panel.name +
        '»: ' +
        (error instanceof Error ? error.message : 'некорректное сечение.'),
    );
  } finally {
    for (const body of bodies) body.delete();
    section.delete();
  }
}
