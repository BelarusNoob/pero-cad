import { readSync } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { Transform, Writable, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflate, inflateSync } from 'node:zlib';
import { Matrix4, Quaternion, Vector3 } from 'three';
import type { Frame, Segment, Vec2 } from './spec.js';

type Value = string | number | boolean | Buffer | undefined;
export type NativeNode = { name: string; value: Value; children: NativeNode[] };
export type NativePart = { node: NativeNode; world: Matrix4; properties: ReadonlyMap<string, string>; kind: 'panel' | 'solid' };
export type B3dImportProfile = '10.13' | '23.15' | '25.17';
type NativePreviewModel = { model: NativeNode; profile: B3dImportProfile; furnitureList?: NativeNode; camera?: NativeNode };
type SectionBytes = { length: number; subarray(start: number, end: number): Buffer };
type NodeBudget = { remaining: number; valueTypes?: WeakMap<NativeNode, number>; canonical?: boolean };
type SectionMode = 'full' | 'header' | 'headerNames' | 'camera' | 'inventory';
type SectionCheck = (root: NativeNode) => void;

const prefix = Buffer.from([0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0]);
const marker = Buffer.from([1, 0, 0, 255, 1]);
const empty = Buffer.alloc(0);
const mib = 1024 * 1024;
const maxNativeFileBytes = 250 * mib;
const legacyInflatedBytes = 96 * mib;
const modernPreviewInflatedBytes = 160 * mib;
const maxFileInflatedBytes = 512 * mib;
const legacyPreviewNodes = 200_000;
const modernPreviewNodes = 320_000;
const modernPreviewBlobBytes = 4 * mib;
const profiles = [
  { name: '10.13', major: 10, minor: 13, previewOnly: false },
  { name: '23.15', major: 23, minor: 15, previewOnly: true },
  { name: '25.17', major: 25, minor: 17, previewOnly: true },
] as const;
type Profile = typeof profiles[number];

export function badNative(message: string): never {
  throw new Error('Проверка B3D — ' + message);
}
export const nativeChild = (node: NativeNode | undefined, name: string) => node?.children.find(child => child.name === name);
export const nativeValue = (node: NativeNode | undefined, name: string) => nativeChild(node, name)?.value;

function section(bytes: SectionBytes, start: number, budget?: NodeBudget, maxBlobBytes = Infinity, mode: SectionMode = 'full') {
  const headerOnly = mode === 'header', cameraOnly = mode === 'camera';
  let offset = start;
  let largestBlob = 0;
  let oversized = 0;
  let modelChildren: number | undefined;
  function take(length: number, load = true) {
    if (length < 0 || length > bytes.length - offset) badNative('усечённая запись.');
    const end = offset + length, result = load ? bytes.subarray(offset, end) : empty;
    offset = end;
    return result;
  }
  const uint = () => take(4).readUInt32LE();
  const count = uint();
  if (count === 0 || count * 4 > bytes.length - offset || (budget && count > 8192))
    badNative('недопустимый словарь свойств.');
  const names = Array.from({ length: count }, () => {
    const length = uint();
    // В режиме метаданных нужные имена имеют длину не больше VersionMajor/Minor.
    const load = cameraOnly ? length <= 'VersionMajor'.length
      : !headerOnly || length === 'Header'.length || length === 'Version'.length ||
        (!!budget?.valueTypes && (length === 'Anim'.length || length === 'Model'.length));
    return take(length, load).toString('latin1');
  });
  // В секциях эскиза Rust нулевое имя зарезервировано. Следующие имена
  // идут в порядке первого обхода, без повторных и неиспользуемых записей.
  let nextName = 1;
  if (budget?.canonical && (names[0] !== '' || new Set(names).size !== names.length))
    badNative('неверный словарь эскиза.');
  function readNode(depth: number, cameraAncestor = false): NativeNode | undefined {
    const index = take(4).readInt32LE(), count = uint(), type = take(1)[0];
    if (depth > 128 || index < -1 || index >= names.length || count * 9 > bytes.length - offset)
      badNative('некорректное дерево объектов.');
    if (budget) {
      if (budget.canonical) {
        if (index < 1 || index > nextName) badNative('нарушен порядок словаря эскиза.');
        if (index === nextName) nextName++;
      }
      budget.remaining -= 1;
      if (count > budget.remaining) badNative('в дереве B3D слишком много записей.');
    }
    const name = names[index] ?? '';
    const inCamera = cameraAncestor || depth === 1 && name === 'Camera';
    const keep = !cameraOnly || depth === 0 || inCamera || depth === 1 && (name === 'VersionMajor' || name === 'VersionMinor');
    if (cameraOnly && depth === 1 && name === 'Model' && modelChildren === undefined) modelChildren = count;
    let value: Value;
    switch (type) {
      case 0: case 8: break;
      case 1: value = true; break;
      case 2: value = false; break;
      case 3: value = take(1, keep)[0]; break;
      case 4: { const word = take(4, keep); if (keep) value = word.readInt32LE(); break; }
      case 5: case 9: { const word = take(8, keep); if (keep) value = word.readDoubleLE(); break; }
      case 6: value = take(uint() * 2, mode === 'full' || mode === 'inventory').toString('utf16le'); break;
      case 7: {
        const length = uint();
        if (length > maxBlobBytes) {
          if (mode !== 'inventory') badNative('бинарное свойство превышает 4 МиБ.');
          oversized++;
          take(length, false);
        } else value = take(length, mode === 'full' || mode === 'inventory');
        largestBlob = Math.max(largestBlob, length);
        break;
      }
      default: return badNative('неизвестный тип свойства.');
    }
    const children: NativeNode[] | undefined = keep ? [] : undefined;
    for (let i = 0; i < count; i++) {
      const child = readNode(depth + 1, inCamera);
      if (child) children?.push(child);
    }
    if (children) {
      const node = { name, value, children };
      // Несколько бинарных типов декодируются в одно значение JavaScript.
      // Для точной сверки каталога сохраняем код отдельно от обычного дерева.
      budget?.valueTypes?.set(node, type);
      return node;
    }
  }
  const root = readNode(0)!;
  if (budget?.canonical && nextName !== names.length) badNative('лишняя запись словаря эскиза.');
  return { root, offset, largestBlob, modelChildren, oversized };
}

function readHeader(bytes: SectionBytes, budget: NodeBudget | undefined, preview: boolean, check?: SectionCheck, sketchHeader = false) {
  if (!bytes.subarray(0, prefix.length).equals(prefix)) badNative('неверный заголовок BZ85.');
  // Только для нового эскиза проверяем текст и штатное изображение заголовка.
  const header = section(bytes, prefix.length, budget, sketchHeader ? modernPreviewBlobBytes : Infinity,
    sketchHeader ? 'full' : check ? 'headerNames' : 'header');
  check?.(header.root);
  const version = nativeValue(header.root, 'Version');
  const profile = profiles.find(candidate => candidate.minor === version && (preview || !candidate.previewOnly));
  if (header.root.name !== 'Header' || !profile ||
      !bytes.subarray(header.offset, header.offset + marker.length).equals(marker)) badNative('неверная структура документа.');
  if (profile.previewOnly) {
    // Карта тегов обычного импорта нужна только для групп 10.13.
    if (budget && !check) budget.valueTypes = undefined;
    if (header.largestBlob > modernPreviewBlobBytes) badNative('бинарное свойство в заголовке превышает 4 МиБ.');
    // Учитываем записи заголовка в общем лимите после определения профиля документа.
    if (budget) budget.remaining += modernPreviewNodes - legacyPreviewNodes;
  }
  return { profile, dataOffset: header.offset + marker.length };
}

function verifyDocument(document: ReturnType<typeof section>, size: number, profile: Profile) {
  if (document.offset !== size || document.root.name !== 'Document' ||
      nativeValue(document.root, 'VersionMajor') !== profile.major || nativeValue(document.root, 'VersionMinor') !== profile.minor)
    badNative('неверная версия документа.');
}

function documentCamera(root: NativeNode) {
  const cameras = root.children.filter(node => node.name === 'Camera');
  return cameras.length === 1 ? cameras[0] : undefined;
}

function readDocument(uncompressed: Buffer, profile: Profile, budget?: NodeBudget, check?: SectionCheck): NativePreviewModel {
  const document = section(uncompressed, 0, budget, profile.previewOnly ? modernPreviewBlobBytes : Infinity);
  verifyDocument(document, uncompressed.length, profile);
  check?.(document.root);
  const model = nativeChild(document.root, 'Model');
  if (!model?.children.length) return badNative('в файле нет модели.');
  const furnitureLists = document.root.children.filter(node => node.name === 'FurnList');
  const camera = documentCamera(document.root);
  return { model, profile: profile.name, furnitureList: furnitureLists.length === 1 ? furnitureLists[0] : undefined,
    ...(camera && { camera }) };
}

function readModel(bytes: Buffer, maxNodes: number | undefined, preview: boolean, check?: SectionCheck, sketchHeader = false,
  valueTypes?: WeakMap<NativeNode, number>, canonical = false):
    NativePreviewModel & { trailing?: Buffer } {
  const budget = maxNodes === undefined ? undefined : { remaining: maxNodes, valueTypes, canonical };
  const { profile, dataOffset } = readHeader(bytes, budget, preview, check, sketchHeader);
  const maxOutputLength = profile.previewOnly ? modernPreviewInflatedBytes : legacyInflatedBytes;
  const input = bytes.subarray(dataOffset);
  let uncompressed: Buffer, consumed = input.length;
  try {
    if (check) {
      // Типы Node не различают результат с info и обычный Buffer.
      const result = inflateSync(input, { maxOutputLength, info: true }) as unknown as
        { buffer: Buffer; engine: { bytesWritten: number } };
      uncompressed = result.buffer;
      consumed = result.engine.bytesWritten;
    } else uncompressed = inflateSync(input, { maxOutputLength });
  } catch {
    return badNative('не удалось распаковать документ.');
  }
  if (consumed !== input.length && profile.name !== '25.17') badNative('лишние данные после сжатого документа.');
  const parsed = readDocument(uncompressed, profile, budget, check);
  // Для сверки 25.17 сохраняем непрочитанный остаток как есть, без интерпретации.
  return consumed === input.length ? parsed : { ...parsed, trailing: input.subarray(consumed) };
}

export function readNativeModel(bytes: Buffer, maxNodes?: number): NativeNode {
  return readModel(bytes, maxNodes, false).model;
}

// Современные профили используются для просмотра импортированных изделий.
export function readNativePreviewModel(bytes: Buffer, valueTypes?: WeakMap<NativeNode, number>): NativePreviewModel {
  return readModel(bytes, legacyPreviewNodes, true, undefined, false, valueTypes);
}

// Дополнительные ограничения сверки не меняют режимы просмотра и импорта.
export function readNativeApprovalModel(bytes: Buffer, check: SectionCheck, sketchHeader = false,
  valueTypes?: WeakMap<NativeNode, number>, canonicalSketch = false) {
  if (bytes.length > maxNativeFileBytes) badNative('превышен размер файла.');
  return readModel(bytes, legacyPreviewNodes, !canonicalSketch, check, sketchHeader, valueTypes, canonicalSketch);
}

// До распаковки калибровочного образца исключаем более ёмкие профили просмотра.
export function checkNativeLegacyHeader(bytes: Buffer) {
  readHeader(bytes, { remaining: legacyPreviewNodes }, false);
}

function readFileSpan(descriptor: number, start: number, length: number): Buffer<ArrayBuffer> {
  const bytes = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length;) {
    const read = readSync(descriptor, bytes, offset, length - offset, start + offset);
    if (!read) badNative('усечённая запись.');
    offset += read;
  }
  return bytes;
}

function fileWindowBytes(descriptor: number, length: number): SectionBytes {
  let windowStart = 0;
  let windowBytes = empty;
  return {
    length,
    subarray(start, end) {
      const boundedEnd = Math.min(end, length);
      if (boundedEnd <= start) return empty;
      if (start < windowStart || boundedEnd > windowStart + windowBytes.length) {
        windowStart = start;
        windowBytes = readFileSpan(descriptor, start, Math.min(length - start, Math.max(64 * 1024, boundedEnd - start)));
      }
      return windowBytes.subarray(start - windowStart, boundedEnd - windowStart);
    },
  };
}

export async function inflateNativeDocument(source: Readable, output: Writable, limit: number): Promise<number> {
  let size = 0;
  const overflow = new Error('Проверка B3D — распакованный документ превышает допустимый размер.');
  const bounded = new Transform({
    transform(bytes: Buffer, _, write) {
      size += bytes.length;
      if (size > limit) write(overflow);
      else write(null, bytes);
    },
  });
  try {
    // Возможная подпись после завершённого потока zlib не является частью Document.
    await pipeline(source, createInflate(), bounded, output);
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('Z_'))
      badNative('не удалось распаковать документ.');
    throw error;
  }
  return size;
}

async function readFileDocument<T>(path: string, scratchFile: string,
  read: (descriptor: number, size: number, profile: Profile, budget: NodeBudget) => T,
  valueTypes?: WeakMap<NativeNode, number>): Promise<T> {
  const source = await open(path, 'r');
  try {
    const file = await source.stat();
    if (!file.isFile()) badNative('ожидался обычный исходный файл.');
    if (file.size > maxNativeFileBytes) badNative('файл превышает допустимый размер 250 МиБ.');
    const budget = { remaining: legacyPreviewNodes, valueTypes };
    const { profile, dataOffset } = readHeader(fileWindowBytes(source.fd, file.size), budget, true);
    if (dataOffset >= file.size) badNative('не удалось распаковать документ.');
    const scratch = await open(scratchFile, 'wx+', 0o600).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') badNative('не удалось создать временный файл.');
      throw error;
    });
    try {
      const input = source.createReadStream({ start: dataOffset, end: file.size - 1 });
      const output = new Writable({
        write(bytes: Buffer, _, done) { void scratch.writeFile(bytes).then(() => done(), done); },
      });
      const size = await inflateNativeDocument(input, output, maxFileInflatedBytes);
      return read(scratch.fd, size, profile, budget);
    } finally {
      try { await scratch.close(); } finally { await rm(scratchFile, { force: true }); }
    }
  } finally { await source.close(); }
}

/** Серверный просмотр в отдельном процессе импортёра. */
/** Только для локального индекса. Пропущенные массивы исключают полное подтверждение сцены. */
export function readNativeInventoryFile(path: string, scratchFile: string): Promise<NativePreviewModel & { oversized: number }> {
  return readFileDocument(path, scratchFile, (descriptor, size, profile) => {
    const document = section(fileWindowBytes(descriptor, size), 0, { remaining: 1_000_000 }, modernPreviewBlobBytes, 'inventory');
    verifyDocument(document, size, profile);
    const model = nativeChild(document.root, 'Model');
    if (!model?.children.length) return badNative('в файле нет модели.');
    const lists = document.root.children.filter(item => item.name === 'FurnList');
    return { model, profile: profile.name, oversized: document.oversized, furnitureList: lists.length === 1 ? lists[0] : undefined };
  });
}

export function readNativePreviewFile(path: string, scratchFile: string, valueTypes?: WeakMap<NativeNode, number>): Promise<NativePreviewModel> {
  return readFileDocument(path, scratchFile, (descriptor, size, profile, budget) =>
    readDocument(readFileSpan(descriptor, 0, size), profile, budget), valueTypes);
}

/** Читает камеру через файловое окно и проверяет структуру до конца документа. */
export function readNativeCameraFile(path: string, scratchFile: string): Promise<NativeNode | undefined> {
  return readFileDocument(path, scratchFile, (descriptor, size, profile, budget) => {
    const document = section(fileWindowBytes(descriptor, size), 0, budget, profile.previewOnly ? modernPreviewBlobBytes : Infinity, 'camera');
    verifyDocument(document, size, profile);
    if (!document.modelChildren) badNative('в файле нет модели.');
    return documentCamera(document.root);
  });
}
export function nativeFrame(node: NativeNode): Frame {
  const trans = nativeChild(node, 'Trans');
  const xyz = ['X', 'Y', 'Z'].map(key => nativeValue(trans, key) ?? 0);
  const quat = ['Rx', 'Ry', 'Rz', 'Rw'].map((key, i) => nativeValue(trans, key) ?? Number(i === 3));
  if (![...xyz, ...quat].every(value => typeof value === 'number' && Number.isFinite(value)))
    return badNative('некорректное положение детали.');
  const origin = xyz as Frame['origin'], rotation = quat as Frame['rotation'];
  if (Math.abs(rotation.reduce((length, value) => length + value * value, 0) - 1) > 1e-6)
    badNative('некорректный поворот детали.');
  return { origin, rotation };
}

export function nativeProperties(node: NativeNode): ReadonlyMap<string, string> {
  const properties = new Map<string, string>();
  for (const item of nativeChild(nativeChild(node, 'Params'), 'User')?.children ?? []) {
    const name = nativeValue(item, 'Name'), value = nativeValue(item, 'Value');
    if (typeof name !== 'string' || typeof value !== 'string') continue;
    if (properties.has(name)) badNative('повтор свойства детали.');
    properties.set(name, value);
  }
  return properties;
}

export function readNativeArtifact(bytes: Buffer): ReadonlyMap<string, NativePart> {
  const model = readNativeModel(bytes);
  const parts = new Map<string, NativePart>();
  function visit(node: NativeNode, parent: Matrix4) {
    const frame = nativeFrame(node);
    const position = new Vector3(...frame.origin), rotation = new Quaternion(...frame.rotation);
    const world = new Matrix4().compose(position, rotation, new Vector3(1, 1, 1)).premultiply(parent);
    const properties = nativeProperties(node);
    const panelId = properties.get('PERO_PANEL_ID'), solidId = properties.get('PERO_SOLID_ID');
    const id = panelId ?? solidId;
    if (id) {
      if (panelId && solidId || parts.has(id)) badNative('повтор идентификатора детали ' + id + '.');
      parts.set(id, { node, world, properties, kind: panelId ? 'panel' : 'solid' });
    } else if ([4002, 2004, 2001].includes(nativeValue(node, 'Type') as number)) {
      badNative('у детали отсутствует идентификатор.');
    }
    for (const child of nativeChild(node, 'Objs')?.children ?? []) visit(child, world);
  }
  for (const child of model.children) visit(child, new Matrix4());
  return parts;
}

export function nativeContour(node: NativeNode | undefined, field: string, maxSegments = Infinity): Segment[] {
  const value = nativeValue(node, field);
  if (!Buffer.isBuffer(value) || value.length < 4) return badNative('отсутствует ' + field + '.');
  const contour: Buffer = value;
  const count = contour.readUInt32LE();
  if (!count || count > maxSegments || count * 25 + 4 > contour.length)
    return badNative('некорректное число участков ' + field + '.');
  let at = 4;
  function read(index: number) {
    if (at + index + 8 > contour.length) badNative('усечённый участок ' + field + '.');
    const coordinate = contour.readDoubleLE(at + index);
    if (!Number.isFinite(coordinate)) badNative('некорректная координата контура.');
    return coordinate;
  }
  const point = (at: number): Vec2 => [read(at), read(at + 8)];
  const segments = Array.from({ length: count }, (): Segment => {
    switch (contour[at]) {
      case 0x10: {
        const segment = { type: 'line' as const, start: point(1), end: point(17) };
        at += 33;
        return segment;
      }
      case 0x11: case 0x14: {
        const segment = { type: 'circle' as const, center: point(1), radius: read(17) };
        at += 25;
        return segment;
      }
      case 0x12: {
        if (contour[at + 49] !== 0 && contour[at + 49] !== 1) badNative('некорректное направление дуги.');
        const segment = { type: 'arc' as const, center: point(1), start: point(17), end: point(33), clockwise: contour[at + 49] === 0 };
        at += 50;
        return segment;
      }
      default: return badNative('неизвестный участок ' + field + '.');
    }
  });
  if (at !== contour.length && at + count * 4 !== contour.length) badNative('лишние данные в контуре.');
  return segments;
}
