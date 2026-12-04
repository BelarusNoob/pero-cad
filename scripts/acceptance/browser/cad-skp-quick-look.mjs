import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { chromium } from 'playwright';
import { cadAcceptanceOrigin } from './cad-import.mjs';

const { values } = parseArgs({ options: {
  corpus: { type: 'string' }, converter: { type: 'string' }, 'web-root': { type: 'string' },
  'base-url': { type: 'string' }, 'screenshots-dir': { type: 'string' }, 'many-small': { type: 'boolean' },
} });
const base = values['base-url'] ? cadAcceptanceOrigin(values['base-url']) : undefined;
const manySmall = values['many-small'];
assert.ok(manySmall ? !base && !values.converter && !values.corpus : values.corpus && Boolean(values.converter) !== Boolean(base),
  'Используйте --many-small для локальной нагрузки или --corpus с одним режимом, --converter для Vite либо --base-url для стенда.');
assert.ok(!base || !values['web-root'], 'Параметр --web-root относится к режиму Vite.');
assert.ok(!values['screenshots-dir'] || base, 'Снимки интерфейса доступны в режиме --base-url.');
const invite = base ? (process.env.PERO_ACCEPTANCE_INVITE_FILE
  ? await readFile(process.env.PERO_ACCEPTANCE_INVITE_FILE, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim() : '';
if (base) assert.ok(invite, 'Укажите приглашение стенда через PERO_ACCEPTANCE_INVITE_FILE или PERO_ACCEPTANCE_INVITE.');
const screenshots = values['screenshots-dir'];
if (screenshots) await mkdir(screenshots, { recursive: true });

const fixtures = {
  'pin-one': {
    2017: 'b4f605b33422d65c3c19cf481a8c77fde142c5a51a86ae38e9cfc392b62b62c6',
    2026: '4e0d9746784057c43ceecb060da7d9e7238fc949ed9058e49f2c0f8b371a4e09',
  },
  'pin-fixed-distort': {
    2017: 'c5beabd473d2c00d652ebadc21197cc6b915ac38694923beb155e6ee7be14605',
    2026: '6bf2a8940b0ec3fa2020c21c43421d086724fed63f5f1704941737965426679b',
  },
};
const scenario = 'cad-skp-quick-look';
const textureSha256 = '11344278721752b123ad00365222cbd6fb7c43971ee31f575e5b6c1917ac7c60';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const run = promisify(execFile);

function splitGlb(bytes) {
  assert.equal(bytes.toString('ascii', 0, 4), 'glTF');
  assert.equal(bytes.readUInt32LE(4), 2);
  assert.equal(bytes.readUInt32LE(8), bytes.length);
  const jsonEnd = 20 + bytes.readUInt32LE(12);
  return { document: JSON.parse(bytes.toString('utf8', 20, jsonEnd)), data: bytes.subarray(jsonEnd + 8) };
}

function readAccessor(document, data, index) {
  const accessor = document.accessors[index], view = document.bufferViews[accessor.bufferView];
  const components = { SCALAR: 1, VEC2: 2, VEC3: 3 }[accessor.type];
  const [read, bytes] = {
    5121: ['readUInt8', 1], 5123: ['readUInt16LE', 2], 5125: ['readUInt32LE', 4], 5126: ['readFloatLE', 4],
  }[accessor.componentType];
  const start = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const stride = view.byteStride ?? components * bytes;
  return Array.from({ length: accessor.count }, (_, i) =>
    Array.from({ length: components }, (_, n) => data[read](start + i * stride + n * bytes)));
}

function readNativeFixture(bytes, expectedTextureHash, expectedType) {
  const { document, data } = splitGlb(bytes);
  assert.ok(document.nodes.every(node => !node.matrix && !node.translation && !node.rotation && !node.scale),
    'Контрольные координаты принадлежат неподвижным граням.');
  const triangles = [];
  let texture;
  for (const primitive of document.meshes.flatMap(mesh => mesh.primitives)) {
    const material = document.materials[primitive.material];
    const pbr = material.pbrMetallicRoughness;
    const { POSITION, NORMAL, TEXCOORD_0, _PERO_Q } = primitive.attributes;
    const projected = Number.isInteger(_PERO_Q);
    if (projected) {
      const source = document.textures[pbr.baseColorTexture.index], sampler = document.samplers[source.sampler];
      assert.equal(sampler.wrapS, 10497);
      assert.equal(sampler.wrapT, 10497);
      assert.equal(pbr.baseColorTexture.extensions, undefined);
      const image = document.images[source.source], view = document.bufferViews[image.bufferView];
      assert.equal(image.mimeType, expectedType);
      const offset = view.byteOffset ?? 0;
      const payload = data.subarray(offset, offset + view.byteLength);
      assert.equal(digest(payload), expectedTextureHash, 'Байты исходной текстуры расходятся.');
      texture = payload;
    } else {
      assert.equal(pbr.baseColorTexture, undefined);
    }

    assert.equal(primitive.mode, 4);
    const positions = readAccessor(document, data, POSITION);
    const normals = readAccessor(document, data, NORMAL);
    const uvs = projected ? readAccessor(document, data, TEXCOORD_0) : [];
    const quotients = projected ? readAccessor(document, data, _PERO_Q).flat() : [];
    const indices = Number.isInteger(primitive.indices) ? readAccessor(document, data, primitive.indices).flat() : positions.map((_, i) => i);
    for (let i = 0; i < indices.length; i += 3) {
      const vertices = indices.slice(i, i + 3).map(index => {
        const [x, y, z] = positions[index];
        return { point: [x - .5, y, z + .5], normal: normals[index], uv: uvs[index], q: quotients[index] };
      });
      assert.equal(vertices.length, 3);
      triangles.push({ projected, vertices, pbr });
    }
  }
  assert.equal(triangles.filter(face => face.projected).length, 2);
  assert.equal(triangles.filter(face => !face.projected).length, 2);
  return { texture, triangles };
}

const isClose = (left, right, tolerance = .00002) =>
  left.length === right.length && left.every((value, i) => Math.abs(value - right[i]) <= tolerance);
const numbers = value => (value.match(/[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?/giu) ?? []).map(Number);

function usdaArray(source, name, size) {
  const list = source.match(new RegExp(name + ' = \\[([^\\]]*)\\]', 'u'));
  assert.ok(list, 'В USD отсутствует ' + name);
  const values = numbers(list[1]);
  assert.ok(values.length && values.length % size === 0 && values.every(Number.isFinite));
  return Array.from({ length: values.length / size }, (_, i) => values.slice(i * size, i * size + size));
}

function applyTransform(point, matrix, translation) {
  return [0, 1, 2].map(axis => {
    let value = translation ? matrix[12 + axis] : 0;
    for (let i = 0; i < 3; i++) value += point[i] * matrix[i * 4 + axis];
    return value;
  });
}

function readStoredArchive(bytes) {
  const end = bytes.length - 22;
  assert.ok(end >= 0);
  assert.equal(bytes.readUInt32LE(end), 0x06054b50, 'В USDZ отсутствует конец каталога ZIP.');
  assert.equal(bytes.readUInt16LE(end + 20), 0);
  const catalog = bytes.readUInt32LE(end + 16);
  assert.equal(catalog + bytes.readUInt32LE(end + 12), end);
  const files = new Map();
  for (let offset = 0; offset < catalog;) {
    assert.ok(offset + 30 <= catalog);
    assert.equal(bytes.readUInt32LE(offset), 0x04034b50);
    assert.equal(bytes.readUInt16LE(offset + 8), 0, 'USDZ хранит файлы без ZIP-сжатия.');
    assert.equal(bytes.readUInt16LE(offset + 6) & 8, 0);
    const length = bytes.readUInt32LE(offset + 22);
    assert.equal(bytes.readUInt32LE(offset + 18), length);
    const nameEnd = offset + 30 + bytes.readUInt16LE(offset + 26);
    const start = nameEnd + bytes.readUInt16LE(offset + 28);
    assert.ok(start + length <= catalog);
    const name = bytes.toString('utf8', offset + 30, nameEnd);
    assert.ok(!files.has(name), 'Повторяющийся файл в USDZ.');
    const payload = bytes.subarray(start, start + length);
    assert.equal(crc32(payload), bytes.readUInt32LE(offset + 14), 'В USDZ повреждён файл ' + name);
    files.set(name, payload);
    offset = start + length;
  }
  assert.equal(files.size, bytes.readUInt16LE(end + 10));
  assert.equal(files.keys().next().value, 'model.usda');
  return files;
}

function readUsdZ(bytes) {
  const archive = readStoredArchive(bytes);
  const read = path => {
    const file = archive.get(path);
    assert.ok(file, 'В USDZ отсутствует ' + path);
    return file.toString('utf8');
  };
  const model = read('model.usda');
  assert.match(model, /^#usda 1\.0\r?$/mu);
  assert.match(model, /^\s*metersPerUnit = 1\r?$/mu);
  assert.match(model, /^\s*upAxis = "Y"\r?$/mu);
  assert.doesNotMatch(model, /_pero_(?:q|face)\b/iu);
  const materials = new Map(Array.from(model.matchAll(/^\tdef Material "(Material_\d+)"\r?\n\t\{([\s\S]*?)^\t\}/gmu),
    ([, id, material]) => [id, material]));
  const triangles = [], textures = {};
  let meshCount = 0;
  const objects = model.matchAll(/def Xform "Object_\d+" \(\s+prepend references = @\.\/(geometries\/Geometry_\d+\.usda)@<\/Geometry>[\s\S]*?matrix4d xformOp:transform = ([^\r\n]+)[\s\S]*?rel material:binding = <\/Materials\/(Material_\d+)>/gu);
  for (const [, path, transform, id] of objects) {
    meshCount++;
    const geometry = read(path), material = materials.get(id);
    assert.ok(material, 'Не привязан материал ' + id);
    assert.doesNotMatch(geometry, /_pero_(?:q|face)\b/iu);
    const matrix = numbers(transform);
    assert.equal(matrix.length, 16);
    assert.ok(isClose([matrix[3], matrix[7], matrix[11], matrix[15]], [0, 0, 0, 1]));
    const points = usdaArray(geometry, 'points', 3).map(point => applyTransform(point, matrix, true));
    const normals = usdaArray(geometry, 'normals', 3).map(normal => applyTransform(normal, matrix, false));
    const counts = usdaArray(geometry, 'faceVertexCounts', 1).flat();
    const indices = usdaArray(geometry, 'faceVertexIndices', 1).flat();
    assert.ok(counts.every(count => count === 3));
    assert.equal(indices.length, counts.length * 3);
    assert.equal(normals.length, points.length);
    assert.ok(indices.every(index => Number.isInteger(index) && index >= 0 && index < points.length));

    const texturePath = /^\s*asset inputs:file = @(textures\/Texture_[^@/]+\.png)@/mu.exec(material)?.[1];
    let uvs = [];
    if (texturePath) {
      assert.match(material, /info:id = "UsdUVTexture"/u);
      assert.match(material, /inputs:diffuseColor\.connect = <\/Materials\/Material_\d+\/Texture_\d+_diffuse\.outputs:rgb>/u);
      assert.match(material, /inputs:varname = "st"/u);
      assert.match(material, /inputs:sourceColorSpace = "sRGB"/u);
      assert.ok(isClose(numbers(/float4 inputs:scale = (\([^\r\n)]+\))/u.exec(material)[1]), [1, 1, 1, 1]));
      assert.ok(isClose(numbers(/inputs:rotation = ([^\r\n]+)/u.exec(material)[1]), [0]));
      assert.ok(isClose(numbers(/inputs:scale = (\([^\r\n)]+\))/u.exec(material)[1]), [1, 1]));
      assert.ok(isClose(numbers(/inputs:translation = (\([^\r\n)]+\))/u.exec(material)[1]), [0, 0]));
      const png = archive.get(texturePath);
      assert.ok(png, 'В архиве отсутствует связанная PNG-текстура.');
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      textures[texturePath] = png.toString('base64');
      uvs = usdaArray(geometry, 'primvars:st', 2);
      assert.equal(uvs.length, points.length);
      assert.ok(uvs.every(uv => uv.every(value => value >= -.00002 && value <= 1.00002)));
    }
    for (let i = 0; i < indices.length; i += 3) {
      const vertices = indices.slice(i, i + 3).map(index => ({ point: points[index], normal: normals[index], uv: uvs[index] }));
      triangles.push({ vertices, texturePath, material });
    }
  }
  const textureCount = [...archive.keys()].filter(name => /^textures\/[^/]+\.png$/u.test(name)).length;
  assert.equal(textureCount, Object.keys(textures).length, 'Каждая экспортированная карта должна использоваться.');
  return { triangles, textures, meshCount, textureCount };
}

function interpolate(points, weights) {
  return points[0].map((_, axis) => weights.reduce((sum, weight, i) => sum + weight * points[i][axis], 0));
}

function samplePositions(exported, native, alpha) {
  const pending = new Set(native.triangles);
  const samples = [];
  assert.equal(exported.triangles.length, pending.size, 'Обе стороны грани должны остаться в USDZ.');
  for (const triangle of exported.triangles) {
    const source = [...pending].find(face => face.projected === Boolean(triangle.texturePath) &&
      triangle.vertices.every(vertex => face.vertices.some(original => isClose(original.point, vertex.point))));
    assert.ok(source, 'В USDZ изменились положение, габариты или материал грани.');
    pending.delete(source);
    const order = triangle.vertices.map(vertex => source.vertices.findIndex(original => isClose(original.point, vertex.point)));
    assert.ok(order.every((index, i) => order[(i + 1) % 3] === (index + 1) % 3), 'Изменилось направление обхода грани.');
    const ordered = order.map(index => source.vertices[index]);
    assert.ok(triangle.vertices.every((vertex, i) => isClose(vertex.normal, ordered[i].normal)), 'В USDZ изменились нормали.');
    const roughness = numbers(/float inputs:roughness = ([^\r\n]+)/u.exec(triangle.material)?.[1] ?? '');
    const metallic = numbers(/float inputs:metallic = ([^\r\n]+)/u.exec(triangle.material)?.[1] ?? '');
    assert.ok(isClose(roughness, [source.pbr.roughnessFactor]));
    assert.ok(isClose(metallic, [source.pbr.metallicFactor]));
    if (!triangle.texturePath) {
      const color = numbers(/color3f inputs:diffuseColor = ([^\r\n]+)/u.exec(triangle.material)?.[1] ?? '');
      assert.ok(isClose(color, source.pbr.baseColorFactor.slice(0, 3)), 'Изменился исходный фоновый материал.');
      continue;
    }

    if (alpha < 1) {
      assert.match(triangle.material, /inputs:opacity\.connect = <\/Materials\/Material_\d+\/Texture_\d+_diffuse\.outputs:a>/u);
    }
    const isAffine = ordered.every(vertex => vertex.q === ordered[0].q);
    const originalUvs = ordered.map(vertex => vertex.uv);
    const bakedUvs = triangle.vertices.map(vertex => vertex.uv);
    for (let a = 1; a < 11; a++) for (let b = 1; b < 12 - a; b++) {
      const weights = [a / 12, b / 12, (12 - a - b) / 12];
      const weightedQ = weights.map((weight, i) => ordered[i].q * weight);
      const denominator = weightedQ.reduce((sum, value) => sum + value, 0);
      assert.ok(Math.abs(denominator) > .000001);
      const rational = interpolate(originalUvs, weightedQ.map(value => value / denominator));
      const affine = interpolate(originalUvs, weights);
      const [s, t] = interpolate(bakedUvs, weights);
      // UsdUVTexture отсчитывает t снизу, а Canvas читает строки изображения сверху.
      samples.push({ rational, affine, target: [s, 1 - t], texturePath: triangle.texturePath, isAffine });
    }
  }
  assert.equal(pending.size, 0);
  assert.ok(samples.length >= 100);
  return samples;
}

async function compareColors(page, native, exported, samples, type, alpha) {
  return page.evaluate(async ({ native, textures, samples, type, alpha }) => {
    async function read(encoded, type) {
      const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type }));
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext('2d');
      try {
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, canvas.width, canvas.height);
      } finally {
        image.close();
      }
    }

    const original = await read(native, type);
    const images = new Map(await Promise.all(Object.entries(textures).map(async ([name, encoded]) =>
      [name, await read(encoded, 'image/png')])));
    const toLinear = Array.from({ length: 256 }, (_, value) => {
      const channel = value / 255;
      return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
    });
    const toSrgb = value => 255 * (value <= .0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - .055);

    function bilinear(image, [u, v], repeat) {
      const x = u * image.width - .5, y = v * image.height - .5;
      const ix = Math.floor(x), iy = Math.floor(y);
      const h = x - ix, k = y - iy;
      const wrap = (index, size) => repeat ? ((index % size) + size) % size : Math.max(0, Math.min(size - 1, index));
      const at = (col, row) => (wrap(row, image.height) * image.width + wrap(col, image.width)) * 4;
      const corners = [at(ix, iy), at(ix + 1, iy), at(ix, iy + 1), at(ix + 1, iy + 1)];
      const weights = [(1 - h) * (1 - k), h * (1 - k), (1 - h) * k, h * k];
      return [0, 1, 2, 3].map(channel => {
        const sum = corners.reduce((accumulator, offset, i) => {
          const value = image.data[offset + channel];
          return accumulator + (channel === 3 ? value : toLinear[value]) * weights[i];
        }, 0);
        return channel === 3 ? sum : toSrgb(sum);
      });
    }

    const errors = [], alphaErrors = [], alphaSamples = [];
    const alphaByProjection = { affine: [], projective: [] };
    let affineTotal = 0;
    let alphaInteriorMax = 0;
    const difference = (left, right) => left.slice(0, 3)
      .reduce((sum, value, i) => sum + Math.abs(value - right[i]), 0) / 3;
    for (const location of samples) {
      const correct = bilinear(original, location.rational, true);
      const affine = bilinear(original, location.affine, true);
      const baked = bilinear(images.get(location.texturePath), location.target, false);
      errors.push(difference(baked, correct));
      const alphaError = Math.abs(baked[3] - correct[3] * alpha);
      alphaErrors.push(alphaError);
      alphaByProjection[location.isAffine ? 'affine' : 'projective'].push(alphaError);
      const [u, v] = location.rational;
      const nearWrap = Math.abs(u - Math.round(u)) * original.width <= 1 ||
        Math.abs(v - Math.round(v)) * original.height <= 1;
      if (!nearWrap) alphaInteriorMax = Math.max(alphaInteriorMax, alphaError);
      alphaSamples.push(baked[3]);
      affineTotal += difference(affine, correct);
    }
    const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
    const alphaMaxError = Math.max(...alphaErrors);
    return {
      samples: samples.length, colorMean: mean(errors),
      colorP95: errors.sort((a, b) => a - b)[Math.floor(errors.length * .95)],
      affineMean: affineTotal / samples.length, alphaMean: mean(alphaErrors), alphaMaxError, alphaInteriorMax,
      alphaP95: alphaErrors.sort((a, b) => a - b)[Math.floor(alphaErrors.length * .95)],
      minAlpha: Math.min(...alphaSamples), maxAlpha: Math.max(...alphaSamples),
      ...(alphaByProjection.affine.length ? {
        mixed: Object.fromEntries(Object.entries(alphaByProjection).map(([name, values]) =>
          [name, { samples: values.length, alphaMean: mean(values), alphaMaxError: Math.max(...values) }])),
      } : {}),
    };
  }, { native: native.toString('base64'), textures: exported.textures, samples, type, alpha });
}

async function createFixtureTexture(page, colorful = false) {
  const encoded = await page.evaluate(async colorful => {
    const canvas = new OffscreenCanvas(32, 32);
    const context = canvas.getContext('2d');
    const image = context.createImageData(canvas.width, canvas.height);
    for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
      const color = colorful ? [25 + x * 7, 18 + y * 7, 240 - 3 * (x + y), 255] : [171, 100, 224, 96 + 2 * x + 2 * y];
      image.data.set(color, (y * canvas.width + x) * 4);
    }
    context.putImageData(image, 0, 0);
    const png = await canvas.convertToBlob({ type: 'image/png' });
    return btoa(String.fromCharCode(...new Uint8Array(await png.arrayBuffer())));
  }, colorful);
  return Buffer.from(encoded, 'base64');
}

function legacyAlphaGlb(source, png, alpha, mixed = false) {
  const { document, data: original } = splitGlb(source);
  const data = Buffer.alloc(Math.ceil((original.length + png.length) / 4) * 4);
  original.copy(data);
  png.copy(data, original.length);
  const bufferView = document.bufferViews.push({ buffer: 0, byteOffset: original.length, byteLength: png.length }) - 1;
  document.buffers[0].byteLength = data.length;
  document.images[0] = { mimeType: 'image/png', bufferView };
  for (const primitive of document.meshes.flatMap(mesh => mesh.primitives)) {
    if (!Number.isInteger(primitive.attributes._PERO_Q)) continue;
    const material = document.materials[primitive.material];
    material.alphaMode = 'BLEND';
    material.pbrMetallicRoughness.baseColorFactor[3] = alpha;
    delete primitive.attributes._PERO_FACE;
    const accessor = document.accessors[primitive.attributes._PERO_Q], view = document.bufferViews[accessor.bufferView];
    const offset = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    for (let i = 0; i < accessor.count; i++) {
      const position = offset + i * (view.byteStride ?? 4);
      data.writeFloatLE(mixed && i < 3 ? 1 : -data.readFloatLE(position), position);
    }
    if (mixed) {
      assert.equal(primitive.indices, undefined);
      const uv = document.accessors[primitive.attributes.TEXCOORD_0], coordinates = document.bufferViews[uv.bufferView];
      const start = (coordinates.byteOffset ?? 0) + (uv.byteOffset ?? 0);
      for (let i = 0; i < 3; i++) {
        const position = start + i * (coordinates.byteStride ?? 8);
        data.writeFloatLE(.5 + .8 * data.readFloatLE(position), position);
        data.writeFloatLE(.1 + .8 * data.readFloatLE(position + 4), position + 4);
      }
    }
  }
  return packGlb(document, data);
}

function packGlb(document, data) {
  assert.equal(data.length % 4, 0);
  const json = Buffer.from(JSON.stringify(document));
  const padded = Math.ceil(json.length / 4) * 4;
  const header = Buffer.alloc(20);
  header.write('glTF');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + padded + data.length, 8);
  header.writeUInt32LE(padded, 12);
  header.write('JSON', 16);
  const bin = Buffer.alloc(8);
  bin.writeUInt32LE(data.length);
  bin.write('BIN\0', 4);
  return Buffer.concat([header, json, Buffer.alloc(padded - json.length, 32), bin, data]);
}

function legacyGridFixture(texture) {
  const columns = 32, rows = 16;
  const verticesPerTriangle = 3;
  const positions = [], normals = [], uvs = [], quotients = [];
  for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
    const x = column / columns, z = row / rows;
    positions.push(x, 0, -z, x + 1 / columns, 0, -z, x, 0, -z - 1 / rows);
    normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
    const u = .05 + .62 * column / (columns - 1), v = .05 + .52 * row / (rows - 1);
    uvs.push(u, v, u + .18, v, u, v + .27);
    quotients.push(1, .84, .93);
  }
  const count = columns * rows * verticesPerTriangle;
  const partId = 'legacy-grid';
  const document = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, extras: { partId, moduleId: partId, materialId: partId } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2, _PERO_Q: 3 }, material: 0, mode: 4 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: .75 } }],
    textures: [{ source: 0, sampler: 0 }],
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
    images: [{ bufferView: 4, mimeType: 'image/png' }],
    bufferViews: [], accessors: [], buffers: [],
  };
  const chunks = [];
  let offset = 0;
  const attributes = [
    { type: 'VEC3', values: positions, bounds: { min: [0, 0, -1], max: [1, 0, 0] } },
    { type: 'VEC3', values: normals }, { type: 'VEC2', values: uvs }, { type: 'SCALAR', values: quotients },
  ];
  for (const [index, attribute] of attributes.entries()) {
    const chunk = Buffer.from(new Float32Array(attribute.values).buffer);
    document.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: chunk.length, target: 34962 });
    document.accessors.push({ bufferView: index, componentType: 5126, count, type: attribute.type, ...attribute.bounds });
    chunks.push(chunk);
    offset += chunk.length;
  }
  document.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: texture.length });
  const rawLength = offset + texture.length;
  const length = Math.ceil(rawLength / 4) * 4;
  document.buffers.push({ byteLength: length });
  const glb = packGlb(document, Buffer.concat([...chunks, texture], length));
  const scene = {
    units: 'mm', name: 'Плоская сетка контрольных треугольников',
    bounds: { min: [0, 0, -1000], max: [1000, 0, 0] },
    modules: [{ id: partId, name: 'Сетка' }], panels: [],
    materials: [{ id: partId, name: 'Текстура' }],
    previewParts: [{ id: partId, moduleId: partId, materialId: partId, primitive: 'mesh', name: 'Сетка', source: 'skp',
      min: [0, 0, -1000], max: [1000, 0, 0] }],
  };
  return { glb, scene, columns, rows, uvs, quotients };
}

function atlasSamples(exported, grid) {
  const { columns, rows, uvs, quotients } = grid;
  const seen = new Set();
  const thirds = [1 / 3, 1 / 3, 1 / 3];
  const samples = exported.triangles.map(triangle => {
    assert.ok(triangle.texturePath);
    const points = triangle.vertices.map(({ point, normal }) => {
      const x = Math.round((point[0] + .5) * columns), y = Math.round((.5 - point[2]) * rows);
      assert.ok(isClose(point, [x / columns - .5, 0, .5 - y / rows]));
      assert.ok(isClose(normal, [0, 1, 0]));
      return [x, y];
    });
    const x0 = Math.min(...points.map(([x]) => x)), y0 = Math.min(...points.map(([, y]) => y));
    const corner = points.findIndex(([x, y]) => x === x0 && y === y0);
    assert.ok(corner >= 0 && x0 >= 0 && x0 < columns && y0 >= 0 && y0 < rows);
    assert.deepEqual(points[(corner + 1) % 3], [x0 + 1, y0]);
    assert.deepEqual(points[(corner + 2) % 3], [x0, y0 + 1]);
    const id = y0 * columns + x0;
    assert.ok(!seen.has(id), 'Одна из исходных граней продублирована.');
    seen.add(id);
    const nativeUvs = [[uvs[id * 6], uvs[id * 6 + 1]], [uvs[id * 6 + 2], uvs[id * 6 + 3]], [uvs[id * 6 + 4], uvs[id * 6 + 5]]];
    const q = quotients.slice(id * 3, id * 3 + 3);
    const total = q.reduce((sum, value) => sum + value, 0);
    const [s, t] = interpolate(triangle.vertices.map(vertex => vertex.uv), thirds);
    return {
      rational: interpolate(nativeUvs, q.map(value => value / total)), affine: interpolate(nativeUvs, thirds),
      target: [s, 1 - t], texturePath: triangle.texturePath, isAffine: false,
    };
  });
  assert.equal(seen.size, columns * rows);
  return samples;
}

async function verifyAtlas(page) {
  const texture = await createFixtureTexture(page, true);
  const grid = legacyGridFixture(texture);
  const { sizeM, type, encoded, inputUnchanged } = await exportFixture(page, grid.glb, grid.scene);
  assert.equal(type, 'model/vnd.usdz+zip');
  assert.ok(isClose(sizeM, [1, 0, 1]));
  assert.equal(inputUnchanged, true);
  const bytes = Buffer.from(encoded, 'base64');
  const exported = readUsdZ(bytes);
  const samples = atlasSamples(exported, grid);
  const counts = { triangles: exported.triangles.length, meshes: exported.meshCount, textures: exported.textureCount };
  assert.ok(counts.meshes <= 4 && counts.textures <= 4, 'Развёртки маленьких граней не собраны в атлас: ' + JSON.stringify(counts));
  const metrics = await compareColors(page, texture, exported, samples, 'image/png', 1);
  assert.ok(metrics.colorMean <= 4 && metrics.colorP95 <= 10, 'В атласе перепутаны области текстуры: ' + JSON.stringify(metrics));
  console.log(JSON.stringify({ scenario, kind: 'many-small-legacy-q', status: 'passed', ...counts, bytes: bytes.length, metrics }));
}

async function exportFixture(page, glb, scene) {
  return page.evaluate(async ({ encoded, scene }) => {
    const [{ createArScopes, prepareArModel }, { renderArUsdZ }] = await Promise.all([
      import('/src/ar-model.ts'), import('/src/ar-quick-look.ts'),
    ]);
    const signal = new AbortController().signal;
    const preloadedGlb = Uint8Array.from(atob(encoded), character => character.charCodeAt(0)).buffer;
    const glbUrl = new URL('/__pero_skp_quick_look/fixture.glb', location.href).href;
    const model = await prepareArModel({ scene, glbUrl, preloadedGlb }, createArScopes(scene)[0], signal);
    const identityOf = mesh => {
      const { map } = mesh.material;
      return [mesh, mesh.geometry, mesh.material, map, map?.source, map?.image];
    };
    const identity = model.group.children.map(identityOf);
    function snapshot() {
      return JSON.stringify(model.group.children.map(mesh => ({
        matrix: mesh.matrixWorld.elements, opacity: mesh.material.opacity, transparent: mesh.material.transparent,
        attributes: Object.entries(mesh.geometry.attributes).map(([name, attribute]) => [name,
          Array.from({ length: attribute.count }, (_, i) =>
            Array.from({ length: attribute.itemSize }, (_, n) => attribute.getComponent(i, n)))]),
      })));
    }
    const before = snapshot();
    try {
      const blob = await renderArUsdZ(model, signal);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let raw = '';
      for (let offset = 0; offset < bytes.length; offset += 16384) raw += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
      const inputUnchanged = model.group.children.length === identity.length && model.group.children.every((mesh, i) =>
        identityOf(mesh).every((item, index) => item === identity[i][index])) && snapshot() === before;
      return { sizeM: model.sizeM, type: blob.type, encoded: btoa(raw), inputUnchanged };
    } finally {
      model.dispose();
    }
  }, { encoded: glb.toString('base64'), scene });
}

async function verifyExport(page, glb, getAsset,
  { alpha = 1, textureHash = textureSha256, textureType = 'image/jpeg', mixed = false } = {}) {
  const native = readNativeFixture(glb, textureHash, textureType);
  const { sizeM, type, encoded, inputUnchanged } = await getAsset();
  assert.equal(type, 'model/vnd.usdz+zip');
  assert.ok(isClose(sizeM, [1, 0, 1]), 'Подготовленная модель должна остаться размером 1 × 1 м.');
  if (inputUnchanged !== undefined)
    assert.equal(inputUnchanged, true, 'Экспорт не должен менять исходные UVQ, материал и текстуру просмотра.');
  const bytes = Buffer.from(encoded, 'base64');
  assert.deepEqual([...bytes.subarray(0, 4)], [80, 75, 3, 4]);
  const exported = readUsdZ(bytes);
  const samples = samplePositions(exported, native, alpha);
  const metrics = await compareColors(page, native.texture, exported, samples, textureType, alpha);
  const evidence = JSON.stringify(metrics);
  assert.ok(metrics.colorMean <= 4 && metrics.colorP95 <= 10, 'Цвет запечённой текстуры расходится с нативной UVQ: ' + evidence);
  if (mixed) {
    assert.ok(metrics.mixed?.affine.samples > 0 && metrics.mixed.projective.samples > 0, 'Нет контрольных точек обоих видов.');
    for (const [name, face] of Object.entries(metrics.mixed))
      assert.ok(face.alphaMean <= 1.5 && face.alphaMaxError <= 8, 'Альфа смешанного примитива (' + name + '): ' + evidence);
  }
  if (alpha === 1) {
    assert.ok(metrics.affineMean >= 3 && metrics.colorMean < metrics.affineMean / 2,
      'Контрольные точки должны различать проективную и аффинную текстуру: ' + evidence);
    assert.ok(metrics.alphaMaxError <= 2, 'Непрозрачная текстура не должна получать просветы: ' + evidence);
  } else {
    // Двойная билинейная выборка даёт больший разброс в пределах одного текселя от периодического шва.
    assert.ok(metrics.alphaMean <= 1.5 && metrics.alphaP95 <= 4 && metrics.alphaInteriorMax <= 6 &&
      metrics.alphaMaxError <= 8 && metrics.maxAlpha - metrics.minAlpha > 20,
      'Запекание должно сохранить распределение альфы с учётом прозрачности материала: ' + evidence);
  }
  return { sizeM, bytes: bytes.length, triangles: exported.triangles.length, textures: Object.keys(exported.textures).length, metrics };
}

async function json(response, status) {
  assert.equal(response.status(), status, 'Ответ ' + new URL(response.url()).pathname);
  return response.json();
}

async function readQuickLookLink(anchor) {
  return anchor.evaluate(async element => {
    const response = await fetch(element.href);
    if (!response.ok) throw new Error('Ссылка Quick Look не отдаёт подготовленный файл.');
    const blob = await response.blob();
    const reader = new FileReader();
    const dataUrl = await new Promise((resolve, reject) => {
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    return { type: blob.type, encoded: dataUrl.slice(dataUrl.indexOf(',') + 1) };
  });
}

async function verifyThroughApp(browser, source, kind, version, expectedSha256) {
  // Chromium проверяет путь приложения и выдачу USDZ. Запуск Quick Look на физическом устройстве проверяется отдельно.
  const width = version === '2017' ? 320 : 390;
  const context = await browser.newContext({
    viewport: { width, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  try {
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'xr', { value: undefined, configurable: true });
      const supports = DOMTokenList.prototype.supports;
      DOMTokenList.prototype.supports = function (token) {
        return token === 'ar' || supports.call(this, token);
      };
    });
    await json(await context.request.post(base + '/api/web/session', { data: { token: invite }, maxRedirects: 0 }), 200);
    const api = base + '/api/web/cad';
    const { project: submitted } = await json(await context.request.post(api + '/imports', {
      headers: { 'Idempotency-Key': randomUUID() },
      multipart: { file: { name: kind + '.skp', mimeType: 'application/octet-stream', buffer: source } },
    }), 202);
    const projectPath = api + '/projects/' + submitted.id;
    let project;
    for (let attempt = 0; attempt < 160; attempt++) {
      ({ project } = await json(await context.request.get(projectPath), 200));
      if (project.status === 'ready' || project.status === 'failed') break;
      await pause(250);
    }
    assert.equal(project.status, 'ready', project.error || 'Модель с проективной текстурой должна подготовиться.');
    const revision = project.revisions[0].id;
    const revisionPath = projectPath + '/revisions/' + revision;
    const original = await context.request.get(revisionPath + '/source');
    assert.equal(original.status(), 200);
    assert.equal(digest(await original.body()), expectedSha256, 'Скачанный SKP должен совпадать с загруженным.');
    const glb = await context.request.get(revisionPath + '/glb');
    assert.equal(glb.status(), 200);

    const page = await context.newPage();
    page.setDefaultTimeout(17_000);
    const externalOrigins = new Set();
    page.on('request', request => {
      const url = new URL(request.url());
      if (['http:', 'https:'].includes(url.protocol) && url.origin !== base) externalOrigins.add(url.origin);
    });
    const pageUrl = new URL('/', base);
    pageUrl.search = new URLSearchParams({ cad: project.id, revision }).toString();
    await page.goto(pageUrl.href);
    await page.locator('[data-model-phase="ready"][data-model-revision="' + revision + '"]').waitFor({ timeout: 50_000 });
    const tools = page.getByRole('button', { name: /^(Инструменты 3D|Меню инструментов 3D)$/u });
    await tools.tap();
    await page.getByRole('button', { name: 'Примерить в AR', exact: true }).tap();
    const dialog = page.getByRole('dialog', { name: 'Примерка в AR', exact: true });
    const anchor = dialog.getByRole('link', { name: 'Открыть AR на iPhone или iPad', exact: true });
    await anchor.waitFor({ timeout: 45_000 });
    assert.equal(await anchor.getAttribute('rel'), 'ar');
    assert.match(await anchor.getAttribute('href'), /^blob:.*#allowsContentScaling=0$/u);
    assert.equal(await anchor.locator('img').count(), 1);
    const sizeMm = JSON.parse(await dialog.locator('[data-ar-size-mm]').getAttribute('data-ar-size-mm'));
    assert.ok(isClose(sizeMm, [1000, 0, 1000], .02), 'Диалог должен показывать габариты плоской модели.');
    const result = await verifyExport(page, await glb.body(), async () =>
      ({ ...await readQuickLookLink(anchor), sizeM: sizeMm.map(value => value / 1000) }));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    if (screenshots) await page.screenshot({
      path: join(screenshots, kind + '-' + version + '-quick-look-' + width + '.png'), animations: 'disabled',
    });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await tools.and(page.locator(':focus')).waitFor();
    assert.deepEqual([...externalOrigins], [], 'Геометрия и Quick Look используют данные с того же сайта.');
    return { project: project.id, revision, width, ...result };
  } finally {
    await context.close();
  }
}

async function verifyViaVite(page, source, kind, version, expectedSha256) {
  const temporary = await mkdtemp(join(tmpdir(), 'pero-skp-quick-look-'));
  const glbPath = join(temporary, 'fixture.glb'), scenePath = join(temporary, 'scene.json');
  try {
    await run(resolve(values.converter), [source, glbPath, scenePath, kind], { windowsHide: true });
    const [glb, sceneJson] = await Promise.all([readFile(glbPath), readFile(scenePath, 'utf8')]);
    const scene = JSON.parse(sceneJson);
    const before = digest(glb);
    const result = await verifyExport(page, glb, () => exportFixture(page, glb, scene));
    assert.equal(digest(glb), before);
    console.log(JSON.stringify({ scenario, kind, version, status: 'passed', sourceSha256: expectedSha256, textureSha256, ...result }));
    if (kind === 'pin-one' && version === '2026') {
      const texture = await createFixtureTexture(page);
      const alpha = .6;
      const variant = legacyAlphaGlb(glb, texture, alpha);
      const legacy = await verifyExport(page, variant, () => exportFixture(page, variant, scene),
        { alpha, textureHash: digest(texture), textureType: 'image/png' });
      assert.equal(digest(glb), before);
      console.log(JSON.stringify({ scenario, kind: 'legacy-negative-q-alpha', status: 'passed', ...legacy }));
      const mixed = legacyAlphaGlb(glb, texture, alpha, true);
      const mixedResult = await verifyExport(page, mixed, () => exportFixture(page, mixed, scene),
        { alpha, textureHash: digest(texture), textureType: 'image/png', mixed: true });
      assert.equal(digest(glb), before);
      console.log(JSON.stringify({ scenario, kind: 'mixed-affine-projective-alpha', status: 'passed', ...mixedResult }));
    }
  } finally {
    await Promise.all([glbPath, scenePath].map(file => unlink(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })));
    await rmdir(temporary);
  }
}

let vite;
try {
  if (!base) {
    const root = values['web-root'] ? resolve(values['web-root']) : fileURLToPath(new URL('../../../apps/web/', import.meta.url));
    const { createServer } = await import('vite');
    vite = await createServer({ root, configFile: false, server: { host: '127.0.0.1', port: 0, hmr: false } });
    await vite.listen();
  }
  const browser = await chromium.launch({
    headless: true, executablePath: process.env.PERO_ACCEPTANCE_CHROME || undefined,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  try {
    let page;
    if (vite) {
      const port = vite.httpServer.address().port;
      const harness = 'http://127.0.0.1:' + port + '/__pero_skp_quick_look/';
      page = await browser.newPage({ serviceWorkers: 'block' });
      await page.route(harness, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">' }));
      await page.goto(harness);
    }
    if (manySmall) {
      await verifyAtlas(page);
    } else {
      for (const [kind, versions] of Object.entries(fixtures)) {
        for (const [version, expectedSha256] of Object.entries(versions)) {
          const source = resolve(values.corpus, version, kind + '.skp');
          try {
            const native = await readFile(source);
            assert.equal(digest(native), expectedSha256);
            if (base) {
              const result = await verifyThroughApp(browser, native, kind, version, expectedSha256);
              console.log(JSON.stringify({ scenario, kind, version, status: 'passed', sourceSha256: expectedSha256, textureSha256, ...result }));
            } else {
              await verifyViaVite(page, source, kind, version, expectedSha256);
            }
            assert.equal(digest(await readFile(source)), expectedSha256);
          } catch (error) {
            const message = invite ? error.message.replaceAll(invite, '[скрыто]') : error.message;
            console.error(JSON.stringify({ scenario, kind, version, status: 'failed', error: message }));
            process.exitCode = 1;
          }
        }
      }
    }
  } finally {
    await browser.close();
  }
} finally {
  await vite?.close();
}
