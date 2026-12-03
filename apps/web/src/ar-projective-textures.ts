import {
  BufferAttribute, BufferGeometry, CanvasTexture, Group, Matrix3, Mesh, NoBlending,
  OrthographicCamera, PlaneGeometry, ShaderMaterial, SRGBColorSpace, Vector2, Vector3, Vector4,
  WebGLRenderer, WebGLRenderTarget,
} from 'three';
import type { MeshStandardMaterial, Texture } from 'three';
import { createProjectiveAtlas } from './ar-projective-atlas';
import type { ProjectiveAtlasPage } from './ar-projective-atlas';

const border = 2;
const maxChartSide = 2048;
const maxChartPixels = 16 * 1024 * 1024;
const invalidChart = () => new Error('В сохранённой GLB повреждена проективная развёртка.');
const unavailable = () => new Error('Не удалось запечь проективную текстуру для Quick Look.');

type Axis = 0 | 1 | 2;
type ExportPart = { geometry: BufferGeometry; material: MeshStandardMaterial };
type Chart = {
  origin: Vector3;
  alongX: Vector3;
  alongY: Vector3;
  imageWidth: number;
  imageHeight: number;
  uvPixel: (index: number) => Vector2;
};
type Bucket = { triangles: number[]; uv: number[] };
type PendingParts = {
  geometry: BufferGeometry;
  material: MeshStandardMaterial;
  result: ExportPart[];
  pages: Map<ProjectiveAtlasPage, Bucket>;
};

function triangleGroups(geometry: BufferGeometry) {
  const position = geometry.getAttribute('position');
  const uv = geometry.getAttribute('uv');
  const q = geometry.getAttribute('_pero_q');
  const face = geometry.getAttribute('_pero_face');
  if (geometry.getIndex() || !position || position.count % 3 || !uv || !q ||
      uv.count !== position.count || q.count !== position.count || face && face.count !== position.count) throw invalidChart();

  const groups = new Map<number, number[]>();
  for (let first = 0; first < position.count; first += 3) {
    // В ранее сохранённых GLB границы сторон отсутствуют. Отдельная развёртка
    // каждого проективного треугольника сохраняет его собственные координаты.
    const affine = q.getX(first) === q.getX(first + 1) && q.getX(first) === q.getX(first + 2);
    const id = face ? face.getX(first) : affine ? 0 : first + 1;
    if (!Number.isInteger(id) || id < 0 ||
        face && (face.getX(first + 1) !== id || face.getX(first + 2) !== id) || id === 0 && !affine) throw invalidChart();
    const triangles = groups.get(id) ?? [];
    triangles.push(first);
    groups.set(id, triangles);
  }
  return groups;
}

function flatGeometry(source: BufferGeometry, triangles: readonly number[], chartUv?: () => Vector2) {
  const geometry = new BufferGeometry();
  for (const name of ['position', 'normal', 'uv']) {
    const attribute = source.getAttribute(name);
    if (!attribute) continue;
    const values = new Float32Array(triangles.length * 3 * attribute.itemSize);
    let offset = 0;
    for (const first of triangles) {
      for (let index = first; index < first + 3; index++) {
        if (name === 'uv' && chartUv) {
          const uv = chartUv();
          values[offset++] = uv.x;
          values[offset++] = uv.y;
        } else {
          for (let component = 0; component < attribute.itemSize; component++) {
            values[offset++] = attribute.getComponent(index, component);
          }
        }
      }
    }
    geometry.setAttribute(name, new BufferAttribute(values, attribute.itemSize));
  }
  return geometry;
}

function positionAxes(source: BufferGeometry, triangles: readonly number[]) {
  const position = source.getAttribute('position');
  const axes: Axis[] = [0, 1, 2];
  const p = new Vector3(), e = new Vector3(), f = new Vector3(), normal = new Vector3();
  let example = -1;
  let maxArea = 0;
  let drop: Axis = 0;
  for (const first of triangles) {
    p.fromBufferAttribute(position, first);
    e.fromBufferAttribute(position, first + 1).sub(p);
    f.fromBufferAttribute(position, first + 2).sub(p);
    normal.crossVectors(e, f);
    const area = normal.lengthSq();
    if (area <= maxArea) continue;
    maxArea = area;
    example = first;
    drop = 0;
    for (const axis of axes) if (Math.abs(normal.getComponent(axis)) > Math.abs(normal.getComponent(drop))) drop = axis;
  }
  if (example < 0) throw invalidChart();
  const [x, y] = axes.filter(axis => axis !== drop);
  return { example, x, y };
}

function widthAndHeight(texture: Texture): [number, number] {
  const image: unknown = texture.image;
  if (!image || typeof image !== 'object' || !('width' in image) || !('height' in image) ||
      typeof image.width !== 'number' || typeof image.height !== 'number' ||
      !Number.isFinite(image.width) || !Number.isFinite(image.height) || image.width <= 0 || image.height <= 0) throw unavailable();
  return [image.width, image.height];
}

function planChart(source: BufferGeometry, triangles: readonly number[], texture: Texture, maxSide: number): Chart | undefined {
  const position = source.getAttribute('position');
  const uv = source.getAttribute('uv');
  const q = source.getAttribute('_pero_q');
  const { example, x, y } = positionAxes(source, triangles);
  const min = new Vector2(Infinity, Infinity), max = new Vector2(-Infinity, -Infinity);
  const point = (index: number) => new Vector2(position.getComponent(index, x), position.getComponent(index, y));
  for (const first of triangles) {
    for (let index = first; index < first + 3; index++) {
      const current = point(index);
      min.min(current);
      max.max(current);
    }
  }
  const span = max.sub(min);
  if (!(span.x > 0) || !(span.y > 0)) throw invalidChart();
  const coord = (index: number) => point(index).sub(min).divide(span);
  const matrix = texture.matrixAutoUpdate
    ? new Matrix3().setUvTransform(texture.offset.x, texture.offset.y, texture.repeat.x, texture.repeat.y,
      texture.rotation, texture.center.x, texture.center.y)
    : texture.matrix;
  function sample(index: number) {
    const weight = q.getX(index);
    return new Vector3(uv.getX(index) * weight, uv.getY(index) * weight, weight).applyMatrix3(matrix);
  }

  const a = coord(example), b = coord(example + 1).sub(a), c = coord(example + 2).sub(a);
  const determinant = b.x * c.y - b.y * c.x;
  if (!determinant) throw invalidChart();
  const anchor = sample(example);
  const dB = sample(example + 1).sub(anchor), dC = sample(example + 2).sub(anchor);
  const alongX = dB.clone().multiplyScalar(c.y).addScaledVector(dC, -b.y).divideScalar(determinant);
  const alongY = dC.clone().multiplyScalar(b.x).addScaledVector(dB, -c.x).divideScalar(determinant);
  const origin = anchor.clone().addScaledVector(alongX, -a.x).addScaledVector(alongY, -a.y);

  const [sourceWidth, sourceHeight] = widthAndHeight(texture);
  let columns = 1, rows = 1;
  const numerator = (d: Vector3, h: Vector3) => Math.hypot(
    (d.x * h.z - h.x * d.z) * sourceWidth, (d.y * h.z - h.y * d.z) * sourceHeight,
  );
  for (const first of triangles) {
    let smallest = Infinity, nx = 0, ny = 0;
    for (let index = first; index < first + 3; index++) {
      const uvq = sample(index);
      const st = coord(index);
      const fit = origin.clone().addScaledVector(alongX, st.x).addScaledVector(alongY, st.y);
      // Подтверждаем единую проекцию стороны после квантования в GLB.
      if ((Math.sign(fit.z) !== Math.sign(uvq.z) ||
          Math.abs(fit.x / fit.z - uvq.x / uvq.z) * sourceWidth > 0.125 ||
          Math.abs(fit.y / fit.z - uvq.y / uvq.z) * sourceHeight > 0.125) && triangles.length > 1) return undefined;
      smallest = Math.min(smallest, Math.abs(fit.z));
      nx = Math.max(nx, numerator(alongX, fit));
      ny = Math.max(ny, numerator(alongY, fit));
    }
    // На каждом треугольнике числитель производной линейный, а Q сохраняет знак.
    columns = Math.max(columns, nx / smallest ** 2);
    rows = Math.max(rows, ny / smallest ** 2);
  }

  const keep = maxSide - border * 2;
  const width = Math.min(keep, Math.ceil(columns));
  const height = Math.min(keep, Math.ceil(rows));
  if (![width, height].every(Number.isFinite)) throw invalidChart();
  const imageWidth = width + border * 2, imageHeight = height + border * 2;
  const uvPixel = (index: number) => {
    const st = coord(index);
    return st.set(border + st.x * width, border + st.y * height);
  };
  return { uvPixel, origin, alongX, alongY, imageWidth, imageHeight };
}

function rasterizer() {
  if (typeof document === 'undefined') throw unavailable();
  let renderer: WebGLRenderer;
  try {
    renderer = new WebGLRenderer({ alpha: true, antialias: false, powerPreference: 'low-power' });
  } catch (error) {
    throw new Error(unavailable().message, { cause: error });
  }
  const target = new WebGLRenderTarget(1, 1, { depthBuffer: false });
  const scene = new Group();
  const plane = new PlaneGeometry(2, 2);
  const material = new ShaderMaterial({
    uniforms: {
      sourceMap: { value: null }, opacityFactor: { value: 1 }, chart: { value: new Vector4() },
      origin: { value: new Vector3() }, alongX: { value: new Vector3() }, alongY: { value: new Vector3() },
    },
    vertexShader: `
      varying vec2 uvChart;
      void main() {
        uvChart = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D sourceMap;
      uniform float opacityFactor;
      uniform vec4 chart;
      uniform vec3 origin;
      uniform vec3 alongX;
      uniform vec3 alongY;
      varying vec2 uvChart;
      void main() {
        vec2 st = uvChart * chart.xy + chart.zw;
        vec3 uvq = origin + st.x * alongX + st.y * alongY;
        if (abs(uvq.z) < 1e-20) discard;
        vec4 sampleColor = texture2D(sourceMap, uvq.xy / uvq.z);
        vec3 linear = max(sampleColor.rgb, vec3(0.0));
        vec3 srgb = mix(12.92 * linear, 1.055 * pow(linear, vec3(1.0 / 2.4)) - 0.055,
          step(vec3(0.0031308), linear));
        gl_FragColor = vec4(srgb, sampleColor.a * opacityFactor);
      }
    `,
    blending: NoBlending,
    depthTest: false,
    depthWrite: false,
  });
  const mesh = new Mesh(plane, material);
  mesh.frustumCulled = false;
  scene.add(mesh);
  const camera = new OrthographicCamera();
  return {
    maxSide: Math.min(maxChartSide, renderer.capabilities.maxTextureSize),
    draw(plan: Omit<Chart, 'uvPixel'>, source: Texture, opacity: number, margin = border) {
      const { imageWidth: width, imageHeight: height } = plan;
      const inverseX = 1 / (width - 2 * margin), inverseY = 1 / (height - 2 * margin);
      material.uniforms.chart.value.set(width * inverseX, height * inverseY, -margin * inverseX, -margin * inverseY);
      material.uniforms.origin.value.copy(plan.origin);
      material.uniforms.alongX.value.copy(plan.alongX);
      material.uniforms.alongY.value.copy(plan.alongY);
      material.uniforms.sourceMap.value = source;
      material.uniforms.opacityFactor.value = opacity;
      target.setSize(width, height);
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      if (renderer.getContext().isContextLost()) throw unavailable();
      const pixels = new Uint8Array(width * height * 4);
      renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
      renderer.setRenderTarget(null);
      return pixels;
    },
    dispose() {
      target.dispose();
      material.dispose();
      plane.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}

function textureFromPixels(pixels: Uint8Array, width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw unavailable();
  const image = context.createImageData(width, height);
  const stride = width * 4;
  for (let row = 0; row < height; row++) {
    const start = (height - row - 1) * stride;
    image.data.set(pixels.subarray(start, start + stride), row * stride);
  }
  context.putImageData(image, 0, 0);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

export function createArProjectiveBaker(signal: AbortSignal) {
  const geometries: BufferGeometry[] = [];
  const materials: MeshStandardMaterial[] = [];
  const textures = new Set<CanvasTexture>();
  const pending: PendingParts[] = [];
  const affineMaterials = new Map<MeshStandardMaterial, MeshStandardMaterial>();
  const cache = new Map<BufferGeometry, Map<MeshStandardMaterial, ExportPart[]>>();
  let raster: ReturnType<typeof rasterizer> | undefined;
  let atlas: ReturnType<typeof createProjectiveAtlas> | undefined;
  let pixels = 0;
  let nextYield = performance.now() + 16;
  let maxTextureSize = 1024;
  function reserve(count: number) {
    if (pixels + count > maxChartPixels)
      throw new Error('Для проективных текстур модели не хватает памяти экспорта AR. Выберите отдельный узел.');
    pixels += count;
  }
  function exportMaterial(source: MeshStandardMaterial, texture: CanvasTexture) {
    textures.add(texture);
    const material = source.clone();
    material.map = texture;
    // USDZ использует альфу диффузной карты при соединённом входе opacity.
    material.opacity = 1;
    materials.push(material);
    const [width, height] = widthAndHeight(texture);
    maxTextureSize = Math.max(maxTextureSize, width, height);
    return material;
  }
  function affineMaterial(source: MeshStandardMaterial, map: Texture) {
    if (source.opacity === 1 || !source.transparent && source.alphaTest === 0) return source;
    const existing = affineMaterials.get(source);
    if (existing) return existing;
    const target = raster ??= rasterizer();
    const [width, height] = widthAndHeight(map);
    const scale = Math.min(1, target.maxSide / Math.max(width, height));
    const imageWidth = Math.max(1, Math.round(width * scale)), imageHeight = Math.max(1, Math.round(height * scale));
    reserve(imageWidth * imageHeight);
    const pixels = target.draw({
      imageWidth, imageHeight, origin: new Vector3(0, 0, 1),
      alongX: new Vector3(1, 0, 0), alongY: new Vector3(0, 1, 0),
    }, map, source.opacity, 0);
    const baked = textureFromPixels(pixels, imageWidth, imageHeight);
    baked.wrapS = map.wrapS;
    baked.wrapT = map.wrapT;
    baked.offset.copy(map.offset);
    baked.repeat.copy(map.repeat);
    baked.center.copy(map.center);
    baked.rotation = map.rotation;
    const material = exportMaterial(source, baked);
    affineMaterials.set(source, material);
    return material;
  }
  async function yieldIfNeeded() {
    if (performance.now() < nextYield) return;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    signal.throwIfAborted();
    nextYield = performance.now() + 16;
  }

  return {
    maxTextureSize: () => maxTextureSize,
    async prepare(geometry: BufferGeometry, source: MeshStandardMaterial): Promise<ExportPart[]> {
      signal.throwIfAborted();
      const existing = cache.get(geometry)?.get(source);
      if (existing) return existing;
      const map = source.map;
      if (!map) throw unavailable();
      widthAndHeight(map);
      if (source.normalMap || source.roughnessMap || source.metalnessMap || source.emissiveMap || source.aoMap || source.alphaMap)
        throw new Error('В Quick Look пока нельзя запечь проективную карту вместе с картами обработки поверхности.');
      const result: ExportPart[] = [];
      const groups = triangleGroups(geometry);
      const pages = new Map<ProjectiveAtlasPage, Bucket>();
      async function bakeChart(chart: Chart, triangles: readonly number[], target: ReturnType<typeof rasterizer>, texture: Texture) {
        signal.throwIfAborted();
        const layout = atlas ??= createProjectiveAtlas(target.maxSide, reserve);
        const pixels = target.draw(chart, texture, source.opacity);
        const { page, x, y } = layout.write(chart.imageWidth, chart.imageHeight, pixels);
        const bucket = pages.get(page) ?? { triangles: [], uv: [] };
        for (const first of triangles) {
          bucket.triangles.push(first);
          for (let index = first; index < first + 3; index++) {
            const point = chart.uvPixel(index);
            bucket.uv.push(x + point.x, y + chart.imageHeight - point.y);
          }
        }
        pages.set(page, bucket);
        await yieldIfNeeded();
      }

      const affine = groups.get(0);
      if (affine) {
        const flat = flatGeometry(geometry, affine);
        geometries.push(flat);
        result.push({ geometry: flat, material: affineMaterial(source, map) });
        groups.delete(0);
      }
      for (const triangles of groups.values()) {
        const target = raster ??= rasterizer();
        const chart = planChart(geometry, triangles, map, target.maxSide);
        if (chart) {
          await bakeChart(chart, triangles, target, map);
        } else {
          for (const first of triangles) {
            const triangle = planChart(geometry, [first], map, target.maxSide);
            if (!triangle) throw invalidChart();
            await bakeChart(triangle, [first], target, map);
          }
        }
      }
      const variants = cache.get(geometry) ?? new Map<MeshStandardMaterial, ExportPart[]>();
      variants.set(source, result);
      cache.set(geometry, variants);
      if (pages.size) pending.push({ geometry, material: source, result, pages });
      return result;
    },
    async finish() {
      const byPage = new Map<ProjectiveAtlasPage, Map<MeshStandardMaterial, MeshStandardMaterial>>();
      for (const { geometry, material, pages, result } of pending) {
        signal.throwIfAborted();
        for (const [page, bucket] of pages) {
          const variants = byPage.get(page) ?? new Map<MeshStandardMaterial, MeshStandardMaterial>();
          const baked = variants.get(material) ?? exportMaterial(material, page.finish());
          variants.set(material, baked);
          byPage.set(page, variants);
          const uv = new Vector2();
          let offset = 0;
          const flat = flatGeometry(geometry, bucket.triangles,
            () => uv.set(bucket.uv[offset++] / page.width, 1 - bucket.uv[offset++] / page.height));
          geometries.push(flat);
          result.push({ geometry: flat, material: baked });
        }
        await yieldIfNeeded();
      }
      pending.length = 0;
      atlas?.release();
    },
    dispose() {
      for (const geometry of geometries) geometry.dispose();
      for (const material of materials) material.dispose();
      for (const texture of textures) {
        texture.dispose();
        texture.image.width = texture.image.height = 0;
      }
      raster?.dispose();
      atlas?.release();
      cache.clear();
      affineMaterials.clear();
      pending.length = 0;
    },
  };
}
