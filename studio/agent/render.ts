import { setImmediate } from 'node:timers/promises';
import sharp from 'sharp';
import { Matrix4, Vector3 } from 'three';
import {
  accessorLayout, glbParts, glbTriangles, readGlbArtifact,
  type GlbArtifact, type GlbPrimitive, type WorldTriangle,
} from '../../packages/web-model/src/glb-artifact.js';

const views = {
  front: [0, 0, -1], corner: [0.5, 0.33, -1], below: [0.5, -0.7, -1], side: [1, 0, 0], top: [0, 1, 0],
};
export type RenderOptions = {
  nativeX?: boolean;
  motion?: ReadonlyMap<string, Matrix4>;
};
const width = 896, height = 768;
const w = width * 2, h = height * 2;

// Как в студии, фасад обращён к -Z. На плане передняя кромка внизу.
function camera(view: keyof typeof views) {
  const eye = new Vector3(...views[view]).normalize();
  const right = view === 'top' ? new Vector3(1, 0, 0) : new Vector3(-eye.z, 0, eye.x).normalize();
  const down = new Vector3().crossVectors(eye, right);
  return new Matrix4().makeBasis(right, down, eye).transpose();
}

type Texture = { data: Buffer; width: number; height: number };
async function texture(asset: GlbArtifact, index: number): Promise<Texture> {
  const { doc, bytes, start } = asset;
  const source = doc.textures?.[index]?.source;
  const image = source === undefined ? undefined : doc.images?.[source];
  const view = image && doc.bufferViews[image.bufferView];
  if (!view || view.buffer !== 0 || !['image/png', 'image/jpeg'].includes(image.mimeType))
    throw Error('В GLB отсутствует встроенная текстура.');
  const offset = view.byteOffset ?? 0;
  if (offset < 0 || offset + view.byteLength > doc.buffers[0].byteLength) throw Error('Повреждена текстура GLB.');
  const binary = bytes.subarray(start + offset, start + offset + view.byteLength);
  if (!((binary[0] === 255 && binary[1] === 216) || binary.toString('hex', 0, 8) === '89504e470d0a1a0a'))
    throw Error('Неизвестный формат текстуры GLB.');
  const { data, info } = await sharp(binary).resize(1024, 1024, {fit:'inside', withoutEnlargement:true})
    .toColourspace('srgb').removeAlpha().raw().toBuffer({resolveWithObject:true});
  return { data, width: info.width, height: info.height };
}

// В makeGlb у треугольников нет общей таблицы индексов, UV идут в порядке вершин.
function readUv(asset: GlbArtifact, surface: GlbPrimitive) {
  const attrs = surface.attributes;
  if (surface.indices !== undefined || !('TEXCOORD_0' in attrs) || typeof attrs.TEXCOORD_0 !== 'number')
    throw Error('В GLB отсутствует развёртка материала.');
  const { entry, at, stride } = accessorLayout(asset, attrs.TEXCOORD_0, 8);
  if (entry.type !== 'VEC2' || entry.componentType !== 5126 || entry.count !== asset.doc.accessors[attrs.POSITION].count)
    throw Error('Повреждена развёртка материала.');
  return (vertex: number) => [asset.bytes.readFloatLE(at + vertex * stride), asset.bytes.readFloatLE(at + vertex * stride + 4)];
}

const linear = Array.from({length:256}, (_, i) =>
  i <= 10 ? i / 3294.6 : ((i / 255 + 0.055) / 1.055) ** 2.4);
const srgb = Uint8ClampedArray.from({ length: 4097 }, (_, i) =>
  255 * (i / 4096 <= .0031308 ? 12.92 * i / 4096 : 1.055 * (i / 4096) ** (1 / 2.4) - .055));
const channel = (x: number) => srgb[Math.min(4096, Math.round(x * 4096))];
const wrap = (t: number, size: number) => Math.floor((t - Math.floor(t)) * size);

class Canvas {
  pixels = Buffer.alloc(w * h * 3, 244);
  depth = new Float32Array(w * h).fill(-Infinity);
  owners = new Uint32Array(w * h);

  triangle([a,b,c]: WorldTriangle, owner: number, color: number[], tex?: Texture, uv?: number[][]) {
    const bx = b[0]-a[0], by = b[1]-a[1], bz = b[2]-a[2];
    const cx = c[0]-a[0], cy = c[1]-a[1], cz = c[2]-a[2];
    const nx = by*cz-bz*cy, ny = bz*cx-bx*cz, nz = bx*cy-by*cx;
    if (Math.abs(nz) < 1e-8) return 0;
    const light = .55 + .55 * Math.max(0, Math.sign(nz) * (-.36*nx - .64*ny + .68*nz) / Math.hypot(nx,ny,nz));
    const r = color[0]*light, g = color[1]*light, blue = color[2]*light;
    const base = [channel(r),channel(g),channel(blue)];
    const left = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
    const right = Math.min(w, Math.ceil(Math.max(a[0], b[0], c[0])));
    const top = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
    const bottom = Math.min(h, Math.ceil(Math.max(a[1], b[1], c[1])));
    for (let y=top; y<bottom; y++) {
      const dy = y+.5-a[1];
      for (let x=left; x<right; x++) {
        const dx = x+.5-a[0];
        const u=(dx*cy-dy*cx)/nz, v=(dy*bx-dx*by)/nz;
        if (u < -1e-9 || v < -1e-9 || u+v > 1+1e-9) continue;
        const z = a[2]+u*bz+v*cz;
        const j = y*w+x;
        if (z < this.depth[j]) continue;
        this.depth[j] = z;
        this.owners[j] = owner;
        const k = 3*j;
        if (tex && uv) {
          const s = wrap((1-u-v)*uv[0][0]+u*uv[1][0]+v*uv[2][0],tex.width);
          const t = wrap((1-u-v)*uv[0][1]+u*uv[1][1]+v*uv[2][1],tex.height);
          const i = 3*(t*tex.width+s);
          this.pixels[k] = channel(r*linear[tex.data[i]]);
          this.pixels[k+1] = channel(g*linear[tex.data[i+1]]);
          this.pixels[k+2] = channel(blue*linear[tex.data[i+2]]);
        } else {
          this.pixels[k] = base[0];
          this.pixels[k+1] = base[1];
          this.pixels[k+2] = base[2];
        }
      }
    }
    return (right-left)*(bottom-top);
  }

  png() {
    // Границы деталей, включая стыки в одной плоскости. Не показываем рёбра триангуляции.
    for (let i=w; i<this.owners.length-w; i++) {
      const id = this.owners[i];
      if (id && (id!==this.owners[i-1] || id!==this.owners[i-w] || !this.owners[i+1] || !this.owners[i+w])) {
        for (let k=3*i; k<3*i+3; k++) this.pixels[k] *= .64;
      }
    }
    return sharp(this.pixels, {raw:{width:w,height:h,channels:3}})
      .resize(width, height).png().toBuffer();
  }
}

/** Ортогональный контроль непрозрачных деталей из проверенного GLB текущей редакции. */
export async function renderView(glb: Buffer, view: keyof typeof views, signal?: AbortSignal,
  { nativeX, motion }: RenderOptions = {}): Promise<Buffer> {
  signal?.throwIfAborted();
  const asset = readGlbArtifact(glb);
  const projection = camera(view);
  // В монтажном B3D ось X направлена влево. Движение задаётся в исходных
  // миллиметрах модели, до отражения. Оба прохода используют одну позу.
  if (nativeX) projection.multiply(new Matrix4().makeScale(-1, 1, 1));
  function posed(matrix: Matrix4, id?: string) {
    const movement = id === undefined ? undefined : motion?.get(id);
    return movement ? matrix.clone().multiply(movement) : matrix;
  }
  let minX=Infinity, minY=Infinity, maxX=-Infinity, maxY=-Infinity;
  let count=0;
  for (const part of glbParts(asset)) {
    for (const triangle of glbTriangles(asset, part, posed(projection, part.id))) {
      if (++count % 4096 === 0) await setImmediate(undefined, { signal });
      for (const [x,y] of triangle) {
        minX=Math.min(minX,x); minY=Math.min(minY,y);
        maxX=Math.max(maxX,x); maxY=Math.max(maxY,y);
      }
    }
  }
  if (!(maxX>minX && maxY>minY)) throw Error('Для просмотра нужна непустая модель.');
  const scale = .9 * Math.min(w/(maxX-minX), h/(maxY-minY));
  const transform = new Matrix4().makeScale(scale,scale,scale).multiply(projection)
    .setPosition((w-scale*(maxX+minX))/2, (h-scale*(maxY+minY))/2, 0);
  const canvas = new Canvas();
  const textures = new Map<number,Texture>();
  let owner = 0, samples = 0;
  await setImmediate(undefined, { signal });
  for (const part of glbParts(asset)) {
    owner++;
    const screen = posed(transform, part.id);
    for (const surface of part.primitives) {
      const pbr = asset.doc.materials[surface.material]?.pbrMetallicRoughness;
      if (!pbr?.baseColorFactor) throw Error('Для детали GLB не задан цвет.');
      const index = pbr.baseColorTexture?.index;
      let tex: Texture | undefined;
      if (index!==undefined) {
        tex = textures.get(index) ?? await texture(asset, index);
        textures.set(index, tex);
      }
      const uv = tex && readUv(asset, surface);
      let i=0;
      for (const triangle of glbTriangles(asset, {...part,primitives:[surface]}, screen)) {
        samples += canvas.triangle(triangle, owner, pbr.baseColorFactor, tex, uv && [uv(i),uv(i+1),uv(i+2)]);
        i+=3;
        // На крупных гранях отмена ждёт обработки максимум нескольких экранов.
        if (++count % 256 === 0 || samples >= 3*w*h) {
          samples = 0;
          await setImmediate(undefined, { signal });
        }
      }
    }
  }
  signal?.throwIfAborted();
  const png = await canvas.png();
  signal?.throwIfAborted();
  return png;
}
