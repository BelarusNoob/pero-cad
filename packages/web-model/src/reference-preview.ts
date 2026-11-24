import sharp from 'sharp';
import { makeGlb } from './glb.js';
import type { Scene, Vec3 } from './spec.js';

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const normalize = (a: Vec3): Vec3 => {
  const n = Math.hypot(...a);
  return [a[0] / n, a[1] / n, a[2] / n];
};
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
function litColor(channel: number, light: number) {
  const s=channel/255;
  const linear=(s<=.04045 ? s/12.92 : ((s+.055)/1.055)**2.4)*light;
  return Math.round(255*(linear<=.0031308 ? 12.92*linear : 1.055*linear**(1/2.4)-.055));
}
type Triangle = { p: [Vec3, Vec3, Vec3]; n: Vec3; c: Vec3; part:number };
/** Independent orthographic product views from the exported triangles, including milled faces. */
export async function makeReviewImage(scene: Scene): Promise<Buffer> {
  const glb = makeGlb(scene),
    end = 20 + glb.readUInt32LE(12);
  const doc = JSON.parse(glb.toString('utf8', 20, end));
  const tris: Triangle[] = [];
  function vertices(accessor: number) {
    const a = doc.accessors[accessor],
      start =
        end +
        8 +
        doc.bufferViews[a.bufferView].byteOffset +
        (a.byteOffset ?? 0);
    return Array.from(
      { length: a.count },
      (_, i): Vec3 =>
        [0, 1, 2].map((j) => glb.readFloatLE(start + 12 * i + 4 * j)) as Vec3,
    );
  }
  for (const [part,m] of doc.meshes.entries())
    for (const prim of m.primitives) {
      const p = vertices(prim.attributes.POSITION),
        n = vertices(prim.attributes.NORMAL);
      const mat = scene.materials[prim.material],
        color = [1, 3, 5].map((i) =>
          parseInt(mat.color.slice(i, i + 2), 16),
        ) as Vec3;
      for (let i = 0; i < p.length; i += 3)
        tris.push({ p: [p[i], p[i + 1], p[i + 2]], n: n[i], c: color, part });
    }
  const w = 1440,
    h = 1080,
    raw = Buffer.alloc(w * h * 3, 245);
  const light = normalize([-0.48, 0.78, -0.4]);
  function view(from: Vec3, y0: number, vh: number) {
    const v = normalize(from),
      right = normalize([-v[2], 0, v[0]]),
      up = cross(right, v);
    const zBuffer = new Float32Array(w * vh).fill(-Infinity);
    const partAt = new Int32Array(w * vh).fill(-1);
    const points = tris.map((tri) =>
      tri.p.map((p) => [dot(p, right), -dot(p, up), dot(p, v)] as Vec3),
    );
    let xmin = Infinity,
      xmax = -Infinity,
      ymin = Infinity,
      ymax = -Infinity;
    for (const t of points)
      for (const p of t) {
        xmin = Math.min(xmin, p[0]);
        xmax = Math.max(xmax, p[0]);
        ymin = Math.min(ymin, p[1]);
        ymax = Math.max(ymax, p[1]);
      }
    const scale = Math.min(
      (w - 50) / (xmax - xmin || 1),
      (vh - 32) / (ymax - ymin || 1),
    );
    const ox = (w - scale * (xmax + xmin)) / 2,
      oy = (vh - scale * (ymax + ymin)) / 2;
    for (let i = 0; i < tris.length; i++) {
      const t = tris[i];
      if (dot(t.n, v) < -0.00001) continue;
      const [a, b, c] = points[i].map(([x, y, z]) => [
        ox + scale * x,
        oy + scale * y,
        z,
      ]);
      const det = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
      if (Math.abs(det) < 1e-9) continue;
      const factor = 0.49 + 0.51 * Math.max(0, dot(t.n, light));
      const rgb = t.c.map(x=>litColor(x,factor));
      const sx = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))),
        ex = Math.min(w - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
      const sy = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))),
        ey = Math.min(vh - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
      for (let y = sy; y <= ey; y++)
        for (let x = sx; x <= ex; x++) {
          const u =
            ((b[1] - c[1]) * (x + 0.5 - c[0]) +
              (c[0] - b[0]) * (y + 0.5 - c[1])) /
            det;
          const q =
              ((c[1] - a[1]) * (x + 0.5 - c[0]) +
                (a[0] - c[0]) * (y + 0.5 - c[1])) /
              det,
            r = 1 - u - q;
          if (u < 0 || q < 0 || r < 0) continue;
          const depth = u * a[2] + q * b[2] + r * c[2],
            j = y * w + x;
          if (depth < zBuffer[j]) continue;
          zBuffer[j] = depth;
          partAt[j]=t.part;
          const k = 3 * ((y + y0) * w + x);
          raw[k] = rgb[0];
          raw[k + 1] = rgb[1];
          raw[k + 2] = rgb[2];
        }
    }
    // Show real part boundaries even when a facade gap projects to less than one pixel.
    // No edges appear inside a single triangulated panel.
    for (let y=1;y<vh;y++) for (let x=1;x<w;x++) {
      const i=y*w+x, id=partAt[i];
      if (id<0 || ((partAt[i-1]<0 || partAt[i-1]===id) && (partAt[i-w]<0 || partAt[i-w]===id))) continue;
      const k=3*((y+y0)*w+x);
      for(let c=0;c<3;c++) raw[k+c]=Math.round(raw[k+c]*.68);
    }
  }
  view([-0.6, 0.31, -1], 0, 540);
  view([0, 0, -1], 540, 540);
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } })
    .png()
    .toBuffer();
}
