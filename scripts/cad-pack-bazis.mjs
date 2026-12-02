import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { parseArgs, TextDecoder } from 'node:util';

const mib = 1024 * 1024;
const maxTextures = 128;
const maxTextureBytes = 8 * mib;
const maxTextureTotal = 64 * mib;
const maxModelBytes = 250 * mib;
const pixelsLimit = 40_000_000;
const format = 'pero-bazis-open-model';
const modelFile = 'model.b3d';
const windows = process.platform === 'win32';
const b3dPrefix = Buffer.from([0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0]);
const pngPrefix = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const jpegEnd = Buffer.from([255, 217]);
const jpegFrames = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const invalidPath = /[\u0000-\u001f\u007f]/u;
const deviceName = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu;

function stamp(stats) {
  return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(':');
}

async function localEntry(path, label, directory = false) {
  const { root } = parse(path);
  const components = path.slice(root.length).split(sep).filter(Boolean);
  let current = root, info;
  for (const component of ['', ...components]) {
    current = join(current, component);
    try { info = await lstat(current, { bigint: true }); }
    catch { throw new Error(`${label} недоступен. Проверьте путь.`); }
    if (info.isSymbolicLink()) throw new Error(`${label} содержит символическую ссылку.`);
    if (current !== path && !info.isDirectory()) throw new Error(`${label} недоступен. Проверьте путь.`);
  }
  if (!(directory ? info.isDirectory() : info.isFile()))
    throw new Error(`${label} должен быть ${directory ? 'каталогом' : 'обычным файлом'}.`);
  return { path, canonical: await realpath(path), info, label };
}

async function checkedFile(entry, limit, action) {
  const expected = stamp(entry.info);
  if (entry.info.size === 0n || entry.info.size > BigInt(limit))
    throw new Error(`${entry.label} пуст или превышает предел ${limit / mib} МиБ.`);
  const flags = windows ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(entry.canonical, flags);
  const changed = () => new Error(`${entry.label} изменился во время упаковки.`);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || stamp(before) !== expected) throw changed();
    const result = await action(handle, Number(before.size));
    if (stamp(await handle.stat({ bigint: true })) !== expected) throw changed();
    const current = await localEntry(entry.path, entry.label);
    if (current.canonical !== entry.canonical || stamp(current.info) !== expected) throw changed();
    return result;
  } finally {
    await handle.close();
  }
}

async function readBytes(handle, size) {
  const bytes = Buffer.alloc(size);
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
    if (!bytesRead) throw new Error('Входной файл изменился во время упаковки.');
    offset += bytesRead;
  }
  return bytes;
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readCapture(path) {
  const capture = await localEntry(path, 'Список материалов');
  const bytes = await checkedFile(capture, 4 * mib, readBytes);
  let data;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new Error('Список материалов должен быть корректным JSON в UTF-8.'); }
  if (!plainObject(data) || data.format !== format || data.version !== 1 || data.modelFile !== modelFile ||
      !Array.isArray(data.materials) || (data.unavailable !== undefined && !Array.isArray(data.unavailable))) {
    throw new Error('Выберите файл pero-open-model.json из экспорта БАЗИС версии 1.');
  }
  if (data.materials.length > maxTextures) throw new Error(`В комплекте допускается до ${maxTextures} привязок материалов.`);
  return data;
}

function textureLocation(root, value, label) {
  const input = value.replaceAll('\\', '/');
  const drive = /^[a-z]:/iu.test(input);
  const unc = input.startsWith('//');
  const invalid = () => new Error(`${label} расположен за пределами выбранного корня текстур или имеет недопустимый путь.`);
  const components = (drive ? input.slice(2) : input).split('/');
  if ((drive && (!windows || input[2] !== '/')) ||
      (unc && (!windows || /^\/\/[?.](?:\/|$)/u.test(input))) ||
      (windows && input.startsWith('/') && !unc && !drive) ||
      components.some(item => item === '..' || item.includes(':') ||
        (windows && item !== '.' && (/[. ]$/u.test(item) || /[<>"|?*]/u.test(item) || deviceName.test(item))))) throw invalid();
  const path = resolve(root, input);
  const suffix = relative(root, path);
  if (!suffix || suffix === '..' || suffix.startsWith('..' + sep) || isAbsolute(suffix)) throw invalid();
  return path;
}

function dimensions(width, height) {
  return width > 0 && height > 0 && width * height <= pixelsLimit;
}

function isPng(bytes) {
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(pngPrefix) || bytes.readUInt32BE(8) !== 13 ||
      bytes.toString('ascii', 12, 16) !== 'IHDR' || !dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20))) return false;
  let image = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return false;
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    if (kind === 'acTL') return false;
    if (kind === 'IDAT' && length > 0) image = true;
    if (kind === 'IEND') return image && length === 0 && end === bytes.length;
    offset = end;
  }
  return false;
}

function isJpeg(bytes) {
  if (bytes.length < 12 || bytes[0] !== 255 || bytes[1] !== 216 || !bytes.subarray(-2).equals(jpegEnd)) return false;
  let frame = false;
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes[offset++] !== 255) return false;
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length || marker === 0 || marker === 0xd8 || marker === 0xd9) return false;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return false;
    if (jpegFrames.has(marker)) {
      if (length < 8 || !dimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3))) return false;
      frame = true;
    }
    if (marker === 0xda) return frame && length >= 6 && offset + length < bytes.length - 2;
    offset += length;
  }
  return false;
}

function textureExtension(bytes, path, label) {
  const extension = extname(path).toLowerCase();
  if (extension === '.png' && isPng(bytes)) return '.png';
  if ((extension === '.jpeg' || extension === '.jpg') && isJpeg(bytes)) return '.jpg';
  throw new Error(`${label} должен содержать одно изображение JPEG или PNG до 40 Мп и иметь соответствующее расширение.`);
}

// Те же правила сравнения применяет выборщик материалов в PERO CAD.
function nameKey(name) {
  return name.normalize('NFC').trim().toLocaleLowerCase('ru');
}

async function packTextures(root, entries) {
  const files = new Map(), bindings = new Map(), sources = new Map();
  let total = 0;
  const prefix = root.endsWith(sep) ? root : root + sep;
  for (const [index, item] of entries.entries()) {
    const label = `Файл текстуры №${index + 1}`;
    if (!plainObject(item) || typeof item.materialName !== 'string' || !item.materialName.trim() ||
        invalidPath.test(item.materialName) || typeof item.texturePath !== 'string' || !item.texturePath.trim() ||
        invalidPath.test(item.texturePath)) throw new Error(`${label} требует точного названия материала и пути.`);
    const path = textureLocation(root, item.texturePath, label);
    const source = await localEntry(path, label);
    if (!source.canonical.startsWith(prefix)) throw new Error(`${label} расположен за пределами корня текстур.`);
    const key = nameKey(item.materialName);
    const previous = bindings.get(key);
    if (previous && previous.source !== source.canonical)
      throw new Error(`${label} неоднозначно сопоставлен материалу. У одного названия несколько путей.`);
    if (previous) continue;
    bindings.set(key, { materialName: item.materialName, source: source.canonical });
    if (!sources.has(source.canonical)) {
      const bytes = await checkedFile(source, maxTextureBytes, readBytes);
      const extension = textureExtension(bytes, path, label);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const name = sha256 + extension;
      if (!files.has(name)) {
        total += bytes.length;
        if (total > maxTextureTotal) throw new Error('Размер текстур комплекта превышает 64 МиБ.');
        files.set(name, bytes);
      }
      sources.set(source.canonical, { file: 'textures/' + name, sha256 });
    }
  }
  const materials = [...bindings.values()].map(({ materialName, source }) => ({ materialName, ...sources.get(source) }));
  return { files, materials };
}

async function writeNew(path, write, created) {
  const handle = await open(path, 'wx', 0o600);
  created.push(path);
  try { return await write(handle); }
  finally { await handle.close(); }
}

async function copyModel(entry, target, created) {
  return checkedFile(entry, maxModelBytes, async (source, size) => {
    if (size <= b3dPrefix.length || !(await readBytes(source, b3dPrefix.length)).equals(b3dPrefix))
      throw new Error('Модель не содержит заголовок B3D (BZ85).');
    const digest = createHash('sha256');
    const chunk = Buffer.alloc(256 * 1024);
    await writeNew(target, async output => {
      for (let offset = 0; offset < size;) {
        const { bytesRead } = await source.read(chunk, 0, Math.min(chunk.length, size - offset), offset);
        if (!bytesRead) throw new Error('Входной файл изменился во время упаковки.');
        const bytes = chunk.subarray(0, bytesRead);
        digest.update(bytes);
        await output.writeFile(bytes);
        offset += bytesRead;
      }
    }, created);
    return digest.digest('hex');
  });
}

async function sameDirectory(path, expected) {
  if (!expected) return false;
  const current = await lstat(path, { bigint: true }).catch(() => undefined);
  return current?.isDirectory() && current.ino === expected.ino && current.dev === expected.dev;
}

async function outputPackage(path, model, textures) {
  const parent = await localEntry(dirname(path), 'Родительский каталог комплекта', true);
  const output = join(parent.canonical, basename(path));
  try { await mkdir(output, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Каталог комплекта уже существует. Выберите новый путь.');
    throw error;
  }
  const directory = await lstat(output, { bigint: true });
  const texturesDir = join(output, 'textures');
  const created = [];
  const textureFiles = [];
  let subdirectory;
  try {
    const modelSha256 = await copyModel(model, join(output, modelFile), created);
    await mkdir(texturesDir, { mode: 0o700 });
    subdirectory = await lstat(texturesDir, { bigint: true });
    for (const [name, bytes] of textures.files) {
      await writeNew(join(texturesDir, name), file => file.writeFile(bytes), textureFiles);
    }
    const manifest = { format, version: 1, modelFile, modelSha256, materials: textures.materials };
    const json = JSON.stringify(manifest, null, 2) + '\n';
    if (Buffer.byteLength(json) > mib) throw new Error('Манифест комплекта превышает 1 МиБ.');
    await writeNew(join(output, 'manifest.json'), file => file.writeFile(json), created);
  } catch (error) {
    if (await sameDirectory(output, directory)) {
      if (await sameDirectory(texturesDir, subdirectory)) {
        for (const file of textureFiles) await unlink(file).catch(() => undefined);
        await rmdir(texturesDir).catch(() => undefined);
      }
      for (const file of created) await unlink(file).catch(() => undefined);
      await rmdir(output).catch(() => undefined);
    }
    throw error;
  }
  return output;
}

async function run() {
  const { values } = parseArgs({ options: {
    capture: { type: 'string' }, 'texture-root': { type: 'string' }, output: { type: 'string' },
  } });
  if (!values.capture || !values['texture-root'] || !values.output)
    throw new Error('Укажите --capture <файл> --texture-root <каталог исходных текстур> --output <новый каталог>.');
  const capturePath = resolve(values.capture);
  const capture = await readCapture(capturePath);
  const root = await localEntry(resolve(values['texture-root']), 'Корень текстур', true);
  const model = await localEntry(join(dirname(capturePath), modelFile), 'Файл модели');
  const textures = await packTextures(root.canonical, capture.materials);
  const output = await outputPackage(resolve(values.output), model, textures);
  if (capture.unavailable?.length) console.warn(`Недоступных записей БАЗИС: ${capture.unavailable.length}. Подробности в pero-open-model.json.`);
  console.log(output);
}

try { await run(); }
catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
