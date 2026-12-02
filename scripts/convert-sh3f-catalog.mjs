import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import sharp from 'sharp';
import { Box3, Matrix3, ShapeUtils, Vector2, Vector3 } from 'three';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';

const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const maxInputBytes = 16 * 1024 * 1024;
const inputOptions = { limitInputPixels: 16_777_216, failOn: 'error' };
const utf8 = new TextDecoder('utf-8', { fatal: true });
const fallbackDecoder = new TextDecoder('windows-1252');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const trimComment = line => line.split(/\s+#/, 1)[0].trim();
const unit = value => Math.max(0, Math.min(1, value));

function normalizedText(bytes) {
  if (typeof bytes === 'string') return bytes.replace(/\r\n?/g, '\n');
  try { return utf8.decode(bytes).replace(/\r\n?/g, '\n'); }
  catch { return fallbackDecoder.decode(bytes).replace(/\r\n?/g, '\n'); }
}

function parseMaterials(bytes, path) {
  const materials = new Map();
  let properties;
  for (const raw of normalizedText(bytes).split('\n')) {
    const line = trimComment(raw);
    if (!line || line.startsWith('#')) continue;
    const [, key, value] = /^(\S+)\s+(.+)$/.exec(line) ?? [];
    if (!key) continue;
    const property = key.toLowerCase();
    if (property === 'newmtl') {
      properties = { path };
      materials.set(value, properties);
    } else if (properties) {
      properties[property] = value;
      if (property === 'd' || property === 'tr') {
        const opacity = Number(value.trim().split(/\s+/).at(-1));
        if (Number.isFinite(opacity)) properties.opacity = unit(property === 'd' ? opacity : 1 - opacity);
      }
    }
  }
  return materials;
}

export function parseLegacyPalette(source) {
  const body = normalizedText(source).match(/\bJAVA_3D_MATERIALS\s*=\s*([\s\S]*?);/)?.[1];
  if (!body) throw new Error('В источнике отсутствует стандартная палитра Java 3D.');
  const mtl = Array.from(body.matchAll(/"(?:[^"\\]|\\.)*"/g), match => JSON.parse(match[0])).join('');
  return parseMaterials(mtl);
}

function sourcePath(path, reference, files) {
  const name = reference.trim().replace(/^["']|["']$/g, '');
  if (!name || /(?:^[a-z][a-z0-9+.-]*:|^[/\\]|\0)/i.test(name) || name.includes('\\')) {
    throw new Error(`Внешний ресурс недоступен: ${name}`);
  }
  const expected = posix.join(posix.dirname(path), name);
  if (Object.hasOwn(files, expected)) return expected;
  const matches = Object.keys(files).filter(candidate => candidate.toLowerCase() === expected.toLowerCase());
  if (matches.length === 1) return matches[0];
  throw new Error(`Файл материалов недоступен: ${expected}`);
}

function mapFile(properties, key, files) {
  const reference = properties[key];
  if (!reference) return undefined;
  const base = posix.dirname(properties.path) + '/';
  const line = reference.replace(/["']/g, '').trim();
  const matched = Object.keys(files).filter(path => path.startsWith(base)).map(path => path.slice(base.length))
    .filter(name => line.toLowerCase() === name.toLowerCase() || line.toLowerCase().endsWith(' ' + name.toLowerCase()))
    .sort((a, b) => b.length - a.length);
  const name = matched[0] ?? line;
  return { path: sourcePath(properties.path, name, files), options: line.slice(0, line.length - name.length) };
}

function triangulateFace(references, vertices) {
  const points = references.map(reference => {
    const index = Number(reference.split('/', 1)[0]);
    const point = vertices.at(index < 0 ? index : index - 1);
    if (!index || !point) throw new Error('Грань OBJ ссылается на отсутствующую вершину.');
    return point;
  });
  // Выбираем ось наибольшей площади и сохраняем исходный порядок обхода.
  const normal = new Vector3();
  for (const [i, point] of points.entries()) normal.add(new Vector3().crossVectors(point, points[(i + 1) % points.length]));
  const abs = normal.toArray().map(Math.abs);
  const axis = abs.indexOf(Math.max(...abs));
  if (!abs[axis]) return [];
  const contour = points.map(point => new Vector2(point.getComponent((axis + 1) % 3), point.getComponent((axis + 2) % 3)));
  return ShapeUtils.triangulateShape(contour, []).map(triangle => {
    const [a, b, c] = triangle.map(index => contour[index]);
    const area = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    if (area * normal.getComponent(axis) < 0) [triangle[1], triangle[2]] = [triangle[2], triangle[1]];
    return 'f ' + triangle.map(index => references[index]).join(' ');
  });
}

function triangleObj(text) {
  const vertices = [], lines = [];
  for (const raw of text.split('\n')) {
    const line = trimComment(raw);
    if (!line || line.startsWith('#') || /^[lp]\s/.test(line)) continue;
    if (/^v\s/.test(line)) vertices.push(new Vector3(...line.split(/\s+/).slice(1, 4).map(Number)));
    if (/^f\s/.test(line)) {
      const face = line.split(/\s+/).slice(1);
      if (face.length > 3) { lines.push(...triangulateFace(face, vertices)); continue; }
    }
    lines.push(line.replace(/^(mtllib|usemtl|[fgosv])\t+/, '$1 '));
  }
  return lines.join('\n');
}

function collectMesh(text, rotation) {
  const matrix = new Matrix3().set(...rotation);
  if (rotation.length !== 9 || !rotation.every(Number.isFinite) || Math.abs(matrix.determinant() - 1) > .005) {
    throw new Error('Некорректный поворот исходной модели.');
  }
  const bounds = new Box3(), pieces = new Map(), vertex = new Vector3();
  const group = new OBJLoader().parse(triangleObj(text));
  group.traverse(mesh => {
    if (!mesh.isMesh) return;
    const position = mesh.geometry.getAttribute('position');
    const normal = mesh.geometry.getAttribute('normal');
    const uv = mesh.geometry.getAttribute('uv');
    if (!position || position.count % 3 || !normal || position.count !== normal.count) throw new Error('Некорректная геометрия OBJ.');
    for (let index = 0; index < position.count; index++) {
      vertex.fromBufferAttribute(position, index).applyMatrix3(matrix);
      if (![vertex.x, vertex.y, vertex.z].every(Number.isFinite)) throw new Error('Недопустимая вершина OBJ.');
      bounds.expandByPoint(vertex);
    }
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const ranges = mesh.geometry.groups.length ? mesh.geometry.groups : [{ start: 0, count: position.count, materialIndex: 0 }];
    for (const range of ranges) {
      const name = materials[range.materialIndex]?.name || '';
      let parts = pieces.get(name);
      if (!parts) { parts = []; pieces.set(name, parts); }
      parts.push({ position, normal, uv, start: range.start, count: range.count });
    }
  });
  if (!pieces.size || bounds.isEmpty()) throw new Error('В OBJ отсутствует объёмная модель.');
  return { pieces, bounds, matrix, libraries: group.materialLibraries };
}

function makeDocument() {
  const doc = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [] }], buffers: [], bufferViews: [], accessors: [], materials: [] };
  const chunks = [];
  let offset = 0;
  function view(bytes, target) {
    const index = doc.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, ...(target && { target }) }) - 1;
    const pad = (4 - (bytes.length % 4)) % 4;
    chunks.push(bytes);
    if (pad) chunks.push(Buffer.alloc(pad));
    offset += bytes.length + pad;
    return index;
  }
  function accessor(array, type, count, componentType, limits) {
    const data = Buffer.from(array.buffer, array.byteOffset, array.byteLength);
    const target = type === 'SCALAR' ? 34963 : 34962;
    return doc.accessors.push({ bufferView: view(data, target), componentType, count, type, ...limits }) - 1;
  }
  function finish() {
    doc.buffers.push({ byteLength: offset });
    const json = Buffer.from(JSON.stringify(doc));
    const padded = Buffer.concat([json, Buffer.alloc((4 - json.length % 4) % 4, 0x20)]);
    const header = Buffer.alloc(20), binHeader = Buffer.alloc(8);
    header.write('glTF');
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(28 + padded.length + offset, 8);
    header.writeUInt32LE(padded.length, 12);
    header.write('JSON', 16);
    binHeader.writeUInt32LE(offset, 0);
    binHeader.write('BIN\0', 4);
    return Buffer.concat([header, padded, binHeader, ...chunks]);
  }
  const images = new Map();
  function texture(bytes, mimeType) {
    const hash = sha256(bytes);
    if (images.has(hash)) return images.get(hash);
    doc.images ??= [];
    doc.textures ??= [];
    const source = doc.images.push({ bufferView: view(bytes), mimeType }) - 1;
    const index = doc.textures.push({ source }) - 1;
    images.set(hash, index);
    return index;
  }
  return { doc, accessor, finish, texture };
}

function addPrimitive(document, mesh, group, span, material) {
  const positions = [], normals = [], uvs = [], indices = [], vertices = new Map();
  const point = new Vector3(), direction = new Vector3();
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const { position, normal, uv, start, count } of group) {
    for (let index = start; index < start + count; index++) {
      point.fromBufferAttribute(position, index).applyMatrix3(mesh.matrix).sub(mesh.bounds.min).multiply(span);
      direction.fromBufferAttribute(normal, index).applyMatrix3(mesh.matrix).divide(span).normalize();
      const p = point.toArray().map(Math.fround);
      const n = (direction.lengthSq() > .5 ? direction.toArray() : [0, 1, 0]).map(Math.fround);
      const u = uv ? [uv.getX(index), Math.fround(1 - uv.getY(index))] : [0, 0];
      if (!u.every(Number.isFinite)) throw new Error('Недопустимые координаты текстуры.');
      const key = [...p, ...n, ...u].join(',');
      let vertex = vertices.get(key);
      if (vertex === undefined) {
        vertex = vertices.size;
        vertices.set(key, vertex);
        positions.push(...p);
        normals.push(...n);
        uvs.push(...u);
        for (const [axis, v] of p.entries()) { min[axis] = Math.min(min[axis], v); max[axis] = Math.max(max[axis], v); }
      }
      indices.push(vertex);
    }
  }
  if (!indices.length || indices.length % 3) throw new Error('Некорректный список треугольников.');
  const vertexCount = vertices.size;
  const indexType = vertexCount <= 65_536 ? Uint16Array : Uint32Array;
  const accessor = (data, type, bounds) => document.accessor(Float32Array.from(data), type, vertexCount, 5126, bounds);
  document.doc.meshes[0].primitives.push({ material, attributes: {
    POSITION: accessor(positions, 'VEC3', { min, max }), NORMAL: accessor(normals, 'VEC3'), TEXCOORD_0: accessor(uvs, 'VEC2'),
  }, indices: document.accessor(indexType.from(indices), 'SCALAR', indices.length, indexType === Uint16Array ? 5123 : 5125) });
}

async function sourceImage(bytes) {
  const { format, width, height, hasAlpha } = await sharp(bytes, inputOptions).metadata();
  if (!width || !height || !['jpeg', 'png'].includes(format)) throw new Error('Файл текстуры должен быть PNG или JPEG.');
  return { bytes, mimeType: 'image/' + format, width, height, alpha: !!hasAlpha };
}

async function withAlpha(color, opacity) {
  if (color?.alpha && color.bytes.equals(opacity.bytes)) return color;
  const width = color?.width ?? opacity.width, height = color?.height ?? opacity.height;
  const alphaSource = sharp(opacity.bytes, inputOptions).resize(width, height, { fit: 'fill' });
  const alpha = await (opacity.alpha ? alphaSource.extractChannel('alpha') : alphaSource.greyscale()).raw().toBuffer();
  const rgb = color ? await sharp(color.bytes, inputOptions).toColourspace('srgb').removeAlpha().raw().toBuffer()
    : Buffer.alloc(width * height * 3, 255);
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[4 * i] = rgb[3 * i];
    rgba[4 * i + 1] = rgb[3 * i + 1];
    rgba[4 * i + 2] = rgb[3 * i + 2];
    rgba[4 * i + 3] = alpha[i];
  }
  const bytes = await sharp(rgba, { raw: { width, height, channels: 4 } }).png().toBuffer();
  return { bytes, mimeType: 'image/png', alpha: true };
}

async function packedMap(source, writePixel) {
  const { data, info } = await sharp(source.bytes, inputOptions).removeAlpha().greyscale().raw().toBuffer({ resolveWithObject: true });
  const rgb = Buffer.alloc(data.length * 3);
  for (let i = 0; i < data.length; i++) writePixel(rgb, i, data, info.width, info.height);
  return sharp(rgb, { raw: { width: info.width, height: info.height, channels: 3 } }).png().toBuffer();
}

async function bumpTexture(source, options) {
  const number = '([-+]?\\d*\\.?\\d+)';
  const scale = Number(options.match(new RegExp('-bm\\s+' + number))?.[1] ?? 1);
  const offset = options.match(new RegExp('-o\\s+' + number + '\\s+' + number))?.slice(1).map(Number) ?? [0, 0];
  const bytes = await packedMap(source, (rgb, i, data, width, height) => {
    const x = (i % width + Math.round(offset[0] * width)) % width;
    const y = (Math.floor(i / width) - Math.round(offset[1] * height)) % height;
    const at = (u, v) => data[((v + height) % height) * width + (u + width) % width];
    const dx = (at(x - 1, y) - at(x + 1, y)) / 255, dy = (at(x, y - 1) - at(x, y + 1)) / 255;
    const length = Math.hypot(dx, dy, 1);
    rgb[3 * i] = Math.round((1 + dx / length) * 127.5);
    rgb[3 * i + 1] = Math.round((1 - dy / length) * 127.5);
    rgb[3 * i + 2] = Math.round((1 + 1 / length) * 127.5);
  });
  return { bytes, scale: Math.max(0, scale) };
}

const linear = value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
function materialColor(value, fallback) {
  const channels = value?.split(/\s+/).slice(0, 3).map(Number);
  return channels?.length === 3 && channels.every(Number.isFinite) ? channels.map(channel => linear(unit(channel))) : fallback;
}

async function addMaterial(document, name, properties, files, readImage) {
  const resolveMap = async key => {
    const ref = mapFile(properties, key, files);
    return ref && { ...ref, image: await readImage(ref.path) };
  };
  const [color, alpha, bump, specular] = await Promise.all(['map_kd', 'map_d', properties.map_bump ? 'map_bump' : 'bump', 'map_ks'].map(resolveMap));
  const image = alpha ? await withAlpha(color?.image, alpha.image) : color?.image;
  const opacity = properties.opacity ?? 1;
  const transmissive = opacity < 1 || image?.alpha;
  const shininess = Number(properties.ns);
  const roughness = Number.isFinite(shininess) ? Math.max(.07, Math.min(1, Math.sqrt(2 / (Math.max(0, shininess) + 2)))) : .8;
  const pbr = { baseColorFactor: [...materialColor(properties.kd, [.6, .6, .6]), opacity], metallicFactor: 0,
    roughnessFactor: specular ? 1 : roughness };
  const material = { name, doubleSided: true, pbrMetallicRoughness: pbr, ...(transmissive && { alphaMode: 'BLEND' }) };
  if (image) pbr.baseColorTexture = { index: document.texture(image.bytes, image.mimeType) };
  if (bump) {
    const normal = await bumpTexture(bump.image, bump.options);
    material.normalTexture = { index: document.texture(normal.bytes, 'image/png'), scale: normal.scale };
  }
  if (specular) {
    const bytes = await packedMap(specular.image, (rgb, i, grayscale) => {
      rgb[i * 3] = 255;
      rgb[i * 3 + 1] = Math.round(255 * (roughness + (1 - roughness) * (1 - grayscale[i] / 255)));
    });
    pbr.metallicRoughnessTexture = { index: document.texture(bytes, 'image/png') };
  }
  const emissive = materialColor(properties.ke, [0, 0, 0]);
  if (emissive.some(Boolean)) material.emissiveFactor = emissive;
  return document.doc.materials.push(material) - 1;
}

export async function createCatalogGlb({ modelPath, dimensions, rotation = identity, files, readFile, legacy = new Map() }) {
  const obj = normalizedText(await readFile(modelPath));
  const mesh = collectMesh(obj, rotation);
  const size = mesh.bounds.getSize(new Vector3());
  const target = [dimensions.widthMm, dimensions.heightMm, dimensions.depthMm];
  if ([...size.toArray(), ...target].some(value => !Number.isFinite(value) || value <= 0)) throw new Error('Недопустимые габариты модели.');
  const span = new Vector3(...target).multiplyScalar(.001).divide(size);
  const materials = new Map(legacy);
  for (const library of new Set(mesh.libraries)) {
    const path = sourcePath(modelPath, library, files);
    for (const [name, properties] of parseMaterials(await readFile(path), path)) materials.set(name, properties);
  }
  const images = new Map();
  function readImage(path) {
    let image = images.get(path);
    if (!image) { image = readFile(path).then(sourceImage); images.set(path, image); }
    return image;
  }
  const document = makeDocument();
  for (const [name, group] of mesh.pieces) {
    const properties = materials.get(name) ?? materials.get('default') ?? {};
    const material = await addMaterial(document, name || 'default', properties, files, readImage);
    addPrimitive(document, mesh, group, span, material);
  }
  const raw = document.finish();
  if (raw.length > maxInputBytes) throw new Error('Готовый GLB превышает 16 МиБ.');
  return raw;
}

export function packCatalogGlb(raw) {
  const bytes = gzipSync(raw, { level: 9 });
  bytes[9] = 255; // Одинаковый заголовок gzip на Windows и Linux.
  return { sha256: sha256(raw), bytes };
}
export const createCatalogThumbnail = bytes => sharp(bytes, inputOptions).resize(180, 180, { fit: 'inside', withoutEnlargement: true })
  .webp({ quality: 81 }).toBuffer();

const version = 'sh3f-1.9.3';
const sourceTag = 'https://svn.code.sf.net/p/sweethome3d/code/!svn/rvr/9017/tags/V_1_9_3/3DModels/';
const paletteUrl = 'https://svn.code.sf.net/p/sweethome3d/code/!svn/rvr/9025/tags/V_7_5/SweetHome3D/src/com/eteks/sweethome3d/j3d/OBJLoader.java';
const defaultOutput = fileURLToPath(new URL('../packages/web-model/assets/interior-catalog/sh3f-1.9.3/', import.meta.url));

async function downloadSource(url) {
  let failure;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(45_000), redirect: 'error' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      if (Number(response.headers.get('content-length')) > maxInputBytes) throw new Error('Превышен размер файла.');
      const chunks = [];
      let byteLength = 0;
      for await (const chunk of response.body) {
        byteLength += chunk.length;
        if (byteLength > maxInputBytes) throw new Error('Превышен размер файла.');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } catch (error) {
      failure = error;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, (attempt + 1) * 750));
    }
  }
  throw new Error(`Не удалось прочитать ${url}`, { cause: failure });
}

function sourceReader(cache, download) {
  return async function readSource(path, expected) {
    if (!/^[\da-f]{64}$/.test(expected ?? '')) throw new Error('Не указан SHA-256 исходного ресурса.');
    const palette = path === 'legacy-materials.java';
    const segments = path.split('/');
    if (segments.some(part => !part || part === '.' || part === '..' || /[:\\\0]/.test(part))) throw new Error('Недопустимый путь исходного ресурса.');
    const local = join(cache, sha256(path));
    let bytes = await readFile(local).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!bytes) {
      if (!download) throw new Error(`Отсутствует ${path}. Добавьте --download для загрузки закреплённого источника.`);
      const url = palette ? paletteUrl : sourceTag + segments.map(encodeURIComponent).join('/');
      bytes = await downloadSource(url);
      if (sha256(bytes) === expected) await writeFile(local, bytes);
    }
    if (bytes.length > maxInputBytes || sha256(bytes) !== expected) throw new Error(`Не совпадает SHA-256 или размер ресурса ${path}.`);
    return bytes;
  };
}

async function cli() {
  const { values } = parseArgs({ options: {
    'source-cache': { type: 'string' }, 'assets-dir': { type: 'string' }, 'item': { type: 'string', multiple: true }, 'download': { type: 'boolean' },
  } });
  if (!values['source-cache']) throw new Error('Укажите --source-cache <каталог исходников>.');
  const destination = resolve(values['assets-dir'] ?? defaultOutput);
  const lock = JSON.parse(await readFile(join(destination, 'sources.json'), 'utf8'));
  if (lock.version !== version || lock.sourceTag !== sourceTag || lock.legacyPalette.url !== paletteUrl) throw new Error('Неизвестный выпуск исходных моделей.');
  const cache = resolve(values['source-cache']);
  if (values.download) await mkdir(cache, { recursive: true });
  const readSource = sourceReader(cache, values.download);
  const legacy = parseLegacyPalette(await readSource('legacy-materials.java', lock.legacyPalette.sha256));
  const entries = values.item?.length ? lock.items.filter(item => values.item.includes(item.entry.id)) : lock.items;
  if (!entries.length || (values.item?.length && entries.length !== values.item.length)) throw new Error('В источнике отсутствует указанная модель.');
  await Promise.all(['models', 'thumbs'].map(folder => mkdir(join(destination, folder), { recursive: true })));
  const items = [];
  let rawBytes = 0, packedBytes = 0, thumbnailBytes = 0, maxGlbBytes = 0;
  for (const { entry, rotation, modelPath, iconPath, files } of entries) {
    if (!/^sh3f-[a-z0-9-]+$/.test(entry.id) || entry.version !== version) throw new Error('Недопустимый идентификатор модели.');
    const readFile = path => readSource(path, Object.hasOwn(files, path) ? files[path] : undefined);
    try {
      const raw = await createCatalogGlb({ ...entry, rotation, modelPath, files, legacy, readFile });
      const packed = packCatalogGlb(raw);
      const preview = await createCatalogThumbnail(await readFile(iconPath));
      await Promise.all([
        writeFile(join(destination, 'models', entry.id + '.glb.gz'), packed.bytes),
        writeFile(join(destination, 'thumbs', entry.id + '.webp'), preview),
      ]);
      items.push({ ...entry, sha256: packed.sha256 });
      rawBytes += raw.length;
      packedBytes += packed.bytes.length;
      thumbnailBytes += preview.length;
      maxGlbBytes = Math.max(maxGlbBytes, raw.length);
      if (items.length % 50 === 0) console.log(`Конвертированы модели ${items.length}/${entries.length}`);
    } catch (error) {
      throw new Error(`Ошибка конвертации ${entry.id} · ${entry.name}: ${error.message}`, { cause: error });
    }
  }
  const output = values.item?.length ? 'manifest.sample.json' : 'manifest.json';
  await writeFile(join(destination, output), JSON.stringify({ version, items }, null, 2) + '\n');
  console.log(JSON.stringify({ items: items.length, rawBytes, packedBytes, thumbnailBytes, maxGlbBytes }));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await cli().catch(error => { console.error(error.message); process.exitCode = 1; });
}
