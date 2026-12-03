const maxGlbBytes = 48 * 1024 * 1024;
const maxMetadataBytes = 4 * 1024 * 1024;
const maxNodes = 12_000;
const maxMeshes = 6000;
const maxTriangles = 250_000;
const maxLineSegments = 120_000;
const maxTextures = 48;
const maxPixels = 24 * 1024 * 1024;
const maxTextureSide = 4096;
const maxDecorBytes = 8 * 1024 * 1024;
const readableExtensions = new Set([
  'KHR_lights_punctual', 'KHR_materials_emissive_strength', 'KHR_materials_unlit', 'KHR_texture_transform',
]);

type GlbDoc = {
  asset?: { version?: string };
  scenes: { nodes: number[] }[];
  nodes: { children?: number[]; mesh?: number; skin?: number; weights?: number[] }[];
  meshes: { weights?: number[]; primitives: {
    attributes: Record<string, number>; indices?: number; mode?: number; targets?: unknown[];
  }[] }[];
  accessors: { count: number; bufferView?: number; byteOffset?: number; componentType: number; type: string; sparse?: unknown }[];
  buffers: { byteLength: number; uri?: unknown }[];
  bufferViews: { byteOffset?: number; byteLength: number; byteStride?: number; buffer: number }[];
  images?: { bufferView?: number; uri?: unknown; mimeType?: string }[];
  textures?: unknown[];
  skins?: unknown[];
  animations?: unknown[];
  extensionsUsed?: string[];
  extensionsRequired?: string[];
};

class ArAssetError extends Error {}

const invalidGlb = () => { throw new ArAssetError('Не удалось проверить сохранённый GLB для AR.'); };
const glbLimit = () => { throw new ArAssetError('Модель превышает предел размера или сложности для AR. Выберите более компактную редакцию.'); };
const componentBytes = new Map([[5120, 1], [5121, 1], [5122, 2], [5123, 2], [5125, 4], [5126, 4]]);
const componentCount = new Map([['SCALAR', 1], ['VEC2', 2], ['VEC3', 3], ['VEC4', 4]]);

function rasterSize(bytes: Uint8Array, mime: string): [number, number] | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (mime === 'image/png' && bytes.length >= 24 && view.getUint32(0) === 0x89504e47 &&
      view.getUint32(4) === 0x0d0a1a0a && view.getUint32(12) === 0x49484452) {
    return [view.getUint32(16), view.getUint32(20)];
  }
  if (mime !== 'image/jpeg' || bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
  for (let at = 2; at + 2 < bytes.length;) {
    if (bytes[at++] !== 0xff) return;
    while (bytes[at] === 0xff) at++;
    const marker = bytes[at++];
    if (marker === 0xda || marker === 0xd9 || at + 2 > bytes.length) return;
    const length = view.getUint16(at);
    if (length < 2 || at + length > bytes.length) return;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 7) return;
      return [view.getUint16(at + 5), view.getUint16(at + 3)];
    }
    at += length;
  }
}

function rasterPixels(bytes: Uint8Array, mime: string): number | undefined {
  const size = rasterSize(bytes, mime);
  if (size?.every(side => side > 0 && side <= maxTextureSide)) return size[0] * size[1];
}

function isIndex(value: number | undefined, length: number): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 && value < length;
}

function checkNodes(doc: GlbDoc) {
  if (doc.nodes.length > maxNodes || doc.meshes.length > maxMeshes ||
      doc.scenes[0].nodes.length > maxNodes) glbLimit();
  const pending = doc.scenes[0].nodes.map(index => ({ index, depth: 0 }));
  const seen = new Set<number>();
  while (pending.length) {
    const { index, depth } = pending.pop()!;
    if (!isIndex(index, doc.nodes.length) || seen.has(index)) invalidGlb();
    if (depth > 64 || seen.size >= maxNodes) glbLimit();
    const node = doc.nodes[index];
    if (node.skin !== undefined || node.weights?.length) invalidGlb();
    seen.add(index);
    const children = node.children ?? [];
    if (pending.length + children.length > maxNodes) glbLimit();
    for (const child of children) pending.push({ index: child, depth: depth + 1 });
  }
  // Считаем и повторные экземпляры одной сетки.
  let triangles = 0, lines = 0;
  for (const index of seen) {
    const meshIndex = doc.nodes[index].mesh;
    if (meshIndex === undefined) continue;
    if (!isIndex(meshIndex, doc.meshes.length)) throw invalidGlb();
    const mesh = doc.meshes[meshIndex];
    if (mesh.weights?.length || !mesh.primitives.length) invalidGlb();
    for (const primitive of mesh.primitives) {
      const mode = primitive.mode ?? 4;
      if (mode !== 4 && mode !== 1 || primitive.targets?.length) invalidGlb();
      const position = doc.accessors[primitive.attributes.POSITION], indices = doc.accessors[primitive.indices ?? primitive.attributes.POSITION];
      const ratio = mode === 1 ? 2 : 3;
      if (!position || position.type !== 'VEC3' || position.componentType !== 5126 || !indices ||
        !Number.isSafeInteger(indices.count) || indices.count < ratio || indices.count % ratio) invalidGlb();
      if (primitive.indices !== undefined && (indices.type !== 'SCALAR' || ![5121, 5123, 5125].includes(indices.componentType)))
        invalidGlb();
      if (mode === 1) lines += indices.count / 2;
      else triangles += indices.count / 3;
      if (triangles > maxTriangles || lines > maxLineSegments) glbLimit();
    }
  }
}

function checkAccessors(doc: GlbDoc) {
  for (const accessor of doc.accessors) {
    if (!Number.isSafeInteger(accessor.count) || accessor.count < 1 ||
        !isIndex(accessor.bufferView, doc.bufferViews.length) || accessor.sparse !== undefined) throw invalidGlb();
    if (accessor.count > maxTriangles * 3) glbLimit();
    const view = doc.bufferViews[accessor.bufferView];
    const width = (componentBytes.get(accessor.componentType) ?? 0) * (componentCount.get(accessor.type) ?? 0);
    const offset = accessor.byteOffset ?? 0, stride = view.byteStride ?? width;
    if (!width || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(stride) ||
      stride < width || stride > 252 || offset + (accessor.count - 1) * stride + width > view.byteLength) invalidGlb();
  }
}

function checkExtensions(doc: GlbDoc) {
  if ([...(doc.extensionsUsed ?? []), ...(doc.extensionsRequired ?? [])].some(extension => !readableExtensions.has(extension)))
    invalidGlb();
  const pending: unknown[] = [doc];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item)) {
      if (item.length > 100_000) glbLimit();
      for (const child of item) if (child && typeof child === 'object') pending.push(child);
      continue;
    }
    // Загрузчик распознаёт некоторые расширения узлов даже без записи в extensionsUsed.
    for (const [name, value] of Object.entries(item)) {
      if (!value || typeof value !== 'object' || name === 'extras') continue;
      if (name === 'extensions' && Object.keys(value).some(extension => !readableExtensions.has(extension)))
        invalidGlb();
      pending.push(value);
    }
  }
}

function checkGlb(bytes: ArrayBuffer) {
  if (bytes.byteLength > maxGlbBytes) glbLimit();
  if (bytes.byteLength < 28) invalidGlb();
  const view = new DataView(bytes);
  if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2 ||
    view.getUint32(8, true) !== bytes.byteLength || view.getUint32(16, true) !== 0x4e4f534a) invalidGlb();
  const jsonSize = view.getUint32(12, true);
  if (jsonSize > maxMetadataBytes) glbLimit();
  const binary = 20 + jsonSize;
  if (binary + 8 > bytes.byteLength || view.getUint32(binary + 4, true) !== 0x004e4942 ||
    binary + 8 + view.getUint32(binary, true) !== bytes.byteLength) invalidGlb();
  const doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes, 20, jsonSize))) as GlbDoc;
  if (doc.asset?.version !== '2.0' || doc.scenes?.length !== 1 || doc.skins?.length || doc.animations?.length) invalidGlb();
  if (doc.buffers?.length !== 1 || doc.buffers[0].uri !== undefined)
    throw new ArAssetError('Для AR нужны только встроенные ресурсы GLB.');
  const bufferLength = doc.buffers[0].byteLength;
  if (!Number.isSafeInteger(bufferLength) || bufferLength < 0 || bufferLength > bytes.byteLength - binary - 8) invalidGlb();
  let totalViewBytes = 0;
  for (const buffer of doc.bufferViews) {
    const offset = buffer.byteOffset ?? 0;
    if (buffer.buffer !== 0 || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(buffer.byteLength) ||
      buffer.byteLength < 0 || offset + buffer.byteLength > bufferLength) invalidGlb();
    // Three.js выделяет каждый bufferView отдельно, даже если исходные диапазоны пересекаются.
    totalViewBytes += buffer.byteLength;
    if (totalViewBytes > maxGlbBytes) glbLimit();
  }
  if ((doc.images?.length ?? 0) > maxTextures || (doc.textures?.length ?? 0) > maxTextures) glbLimit();
  let pixels = 0;
  for (const image of doc.images ?? []) {
    if (image.uri !== undefined) throw new ArAssetError('Для AR нужны только встроенные изображения GLB.');
    if (!isIndex(image.bufferView, doc.bufferViews.length)) throw invalidGlb();
    const raw = doc.bufferViews[image.bufferView];
    const bitmap = new Uint8Array(bytes, binary + 8 + (raw.byteOffset ?? 0), raw.byteLength);
    const count = rasterPixels(bitmap, image.mimeType ?? '');
    if (!count || (pixels += count) > maxPixels) throw new ArAssetError('Встроенные изображения превышают предел AR или используют неподдерживаемый формат.');
  }
  checkExtensions(doc);
  checkAccessors(doc);
  checkNodes(doc);
}

async function boundedResponse(response: Response, limit: number, signal: AbortSignal, tooLarge: () => never): Promise<ArrayBuffer> {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel().catch(() => undefined);
    return tooLarge();
  }
  if (!response.body) throw new ArAssetError('Не удалось прочитать файл для AR.');
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let count = 0, finished = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) { finished = true; break; }
      count += next.value.byteLength;
      if (count > limit) return tooLarge();
      chunks.push(next.value);
    }
    signal.throwIfAborted();
    const bytes = new Uint8Array(count);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes.buffer;
  } finally {
    if (!finished) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function readArGlb(url: string, signal: AbortSignal, preloaded?: ArrayBuffer) {
  signal.throwIfAborted();
  const address = new URL(url, window.location.href);
  if (address.origin !== window.location.origin || (address.protocol !== 'https:' && address.protocol !== 'http:') ||
    address.username || address.password || address.hash) throw new ArAssetError('Файл AR должен находиться на сервере PERO.');
  let bytes = preloaded;
  if (!bytes) {
    const response = await fetch(address.href, { signal, mode: 'same-origin', credentials: 'same-origin', redirect: 'error' });
    if (!response.ok) throw new ArAssetError('Не удалось загрузить сохранённую модель для AR.');
    bytes = await boundedResponse(response, maxGlbBytes, signal, glbLimit);
  }
  try { checkGlb(bytes); }
  catch (error) { if (error instanceof ArAssetError) throw error; invalidGlb(); }
  signal.throwIfAborted();
  return { url: address.href, bytes };
}

export async function archivedArTexturePixels(url: string, signal: AbortSignal): Promise<number | undefined> {
  const address = new URL(url);
  if (address.protocol !== 'blob:' || address.origin !== window.location.origin) return undefined;
  const response = await fetch(address.href, { signal });
  if (!response.ok) return undefined;
  const mime = response.headers.get('content-type')?.split(';')[0];
  if (mime !== 'image/png' && mime !== 'image/jpeg') return undefined;
  const bytes = await boundedResponse(response, maxDecorBytes, signal, () => {
    throw new ArAssetError('Изображение декора превышает предел AR.');
  });
  return rasterPixels(new Uint8Array(bytes), mime);
}
