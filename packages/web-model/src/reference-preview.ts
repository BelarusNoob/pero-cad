import sharp from 'sharp';
import { makeGlb } from './glb.js';
import { readGlbArtifact, readGlbTriangles } from './glb-artifact.js';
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
type Triangle = { p: [Vec3, Vec3, Vec3]; n: Vec3; c: Vec3; part:number; opacity:number };
type ReviewViewOptions = { views?:readonly [Vec3,Vec3]; translucent?:boolean };
/** Independent orthographic product views from the exported triangles, including milled faces. */
export async function makeReviewImage(scene: Scene, glb = makeGlb(scene), options:ReviewViewOptions={}): Promise<Buffer> {
  const tris: Triangle[] = [];
  const colors = new Map(scene.materials.map(m => [m.id,[1,3,5].map(i=>parseInt(m.color.slice(i,i+2),16)) as Vec3]));
  const codec=options.translucent?(readGlbArtifact(glb).doc as {
    materials?:{alphaMode?:string;pbrMetallicRoughness?:{baseColorFactor?:number[]}}[];
  }).materials:undefined;
  const opacity=new Map(scene.materials.map((material,index)=>[material.id,
    codec?.[index]?.alphaMode==='BLEND'?codec[index].pbrMetallicRoughness?.baseColorFactor?.[3]??1:1]));
  const parts = new Map([...scene.panels,...scene.solids??[]].map((p,i) => [p.id,{
    index:i,color:colors.get(p.materialId)!,opacity:opacity.get(p.materialId)??1,
  }]));
  for (const {partId,triangle} of readGlbTriangles(glb,scene)) {
    const part = partId && parts.get(partId);
    if (!part) continue;
    const [a,b,c] = triangle;
    const normal = cross([b[0]-a[0],b[1]-a[1],b[2]-a[2]],[c[0]-a[0],c[1]-a[1],c[2]-a[2]]);
    if (Math.hypot(...normal)>1e-9) tris.push({p:triangle,n:normalize(normal),c:part.color,part:part.index,opacity:part.opacity});
  }
  const w = 1440,
    h = 1080,
    raw = Buffer.alloc(w * h * 3, 245);
  const light = normalize([-0.48, 0.78, -0.4]);
  function view(from: Vec3, y0: number, vh: number) {
    const v = normalize(from),
      right: Vec3 = Math.hypot(v[0], v[2]) < 1e-8 ? [1, 0, 0] : normalize([-v[2], 0, v[0]]),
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
    const indices=tris.map((_,i)=>i);
    const depthOf=(i:number)=>points[i].reduce((sum,p)=>sum+p[2],0);
    const ordered=options.translucent?
      [...indices.filter(i=>tris[i].opacity>=1),...indices.filter(i=>tris[i].opacity<1).sort((a,b)=>depthOf(a)-depthOf(b))]:indices;
    for (const i of ordered) {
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
          if(t.opacity>=1)zBuffer[j] = depth;
          partAt[j]=t.part;
          const k = 3 * ((y + y0) * w + x);
          for(let channel=0;channel<3;channel++)
            raw[k+channel]=Math.round(rgb[channel]*t.opacity+raw[k+channel]*(1-t.opacity));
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
  view(options.views?.[0]??[-0.6, 0.31, -1], 0, 540);
  view(options.views?.[1]??[0, 0, -1], 540, 540);
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } })
    .png()
    .toBuffer();
}
