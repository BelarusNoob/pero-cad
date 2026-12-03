import { inflateSync } from 'node:zlib';
import { Matrix4, Quaternion, Vector3 } from 'three';
import type { Frame, Segment, Vec2 } from './spec.js';

type Value = string | number | boolean | Buffer | undefined;
export type NativeNode = { name: string; value: Value; children: NativeNode[] };
export type NativePart = { node: NativeNode; world: Matrix4; properties: ReadonlyMap<string, string>; kind: 'panel' | 'solid' };
export type B3dImportProfile = '10.13' | '23.15' | '25.17';
type NativePreviewModel = { model: NativeNode; profile: B3dImportProfile; furnitureList?: NativeNode };

const prefix = Buffer.from([0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0]);
const marker = Buffer.from([1, 0, 0, 255, 1]);
const mib = 1024 * 1024;
const legacyInflatedBytes = 96 * mib;
const modernPreviewInflatedBytes = 160 * mib;
const legacyPreviewNodes = 200_000;
const modernPreviewNodes = 320_000;
const modernPreviewBlobBytes = 4 * mib;
const profiles = [
  { name: '10.13', major: 10, minor: 13, previewOnly: false },
  { name: '23.15', major: 23, minor: 15, previewOnly: true },
  { name: '25.17', major: 25, minor: 17, previewOnly: true },
] as const;

export function badNative(message: string): never {
  throw new Error('Проверка B3D — ' + message);
}
export const nativeChild = (node: NativeNode | undefined, name: string) => node?.children.find(child => child.name === name);
export const nativeValue = (node: NativeNode | undefined, name: string) => nativeChild(node, name)?.value;

function section(bytes: Buffer, start: number, budget?: { remaining: number }, maxBlobBytes = Infinity) {
  let offset = start;
  let largestBlob = 0;
  function take(length: number) {
    if (length < 0 || length > bytes.length - offset) badNative('усечённая запись.');
    const end = offset + length, result = bytes.subarray(offset, end);
    offset = end;
    return result;
  }
  const uint = () => take(4).readUInt32LE();
  const count = uint();
  if (count === 0 || count * 4 > bytes.length - offset || (budget && count > 8192))
    badNative('недопустимый словарь свойств.');
  const names = Array.from({ length: count }, () => take(uint()).toString('latin1'));
  function readNode(depth: number): NativeNode {
    const index = take(4).readInt32LE(), count = uint(), type = take(1)[0];
    if (depth > 128 || index < -1 || index >= names.length || count * 9 > bytes.length - offset)
      badNative('некорректное дерево объектов.');
    if (budget) {
      budget.remaining -= 1;
      if (count > budget.remaining) badNative('в дереве B3D слишком много записей.');
    }
    let value: Value;
    switch (type) {
      case 0: case 8: break;
      case 1: value = true; break;
      case 2: value = false; break;
      case 3: value = take(1)[0]; break;
      case 4: value = take(4).readInt32LE(); break;
      case 5: case 9: value = take(8).readDoubleLE(); break;
      case 6: value = take(uint() * 2).toString('utf16le'); break;
      case 7: {
        const length = uint();
        if (length > maxBlobBytes) badNative('бинарное свойство превышает 4 МиБ.');
        value = take(length);
        largestBlob = Math.max(largestBlob, length);
        break;
      }
      default: return badNative('неизвестный тип свойства.');
    }
    const children: NativeNode[] = [];
    for (let i = 0; i < count; i++) children.push(readNode(depth + 1));
    return { name: names[index] ?? '', value, children };
  }
  const root = readNode(0);
  return { root, offset, largestBlob };
}

function readModel(bytes: Buffer, maxNodes: number | undefined, preview: boolean): NativePreviewModel {
  if (!bytes.subarray(0, prefix.length).equals(prefix)) badNative('неверный заголовок BZ85.');
  const budget = maxNodes === undefined ? undefined : { remaining: maxNodes };
  const header = section(bytes, prefix.length, budget);
  const version = nativeValue(header.root, 'Version');
  const profile = profiles.find(candidate => candidate.minor === version && (preview || !candidate.previewOnly));
  if (header.root.name !== 'Header' || !profile ||
      !bytes.subarray(header.offset, header.offset + marker.length).equals(marker)) badNative('неверная структура документа.');
  if (profile.previewOnly) {
    if (header.largestBlob > modernPreviewBlobBytes) badNative('бинарное свойство в заголовке превышает 4 МиБ.');
    // Учитываем записи заголовка в общем лимите после определения профиля документа.
    if (budget) budget.remaining += modernPreviewNodes - legacyPreviewNodes;
  }
  const maxOutputLength = profile.previewOnly ? modernPreviewInflatedBytes : legacyInflatedBytes;
  let uncompressed: Buffer;
  try {
    uncompressed = inflateSync(bytes.subarray(header.offset + marker.length), { maxOutputLength });
  } catch {
    return badNative('не удалось распаковать документ.');
  }
  const document = section(uncompressed, 0, budget, profile.previewOnly ? modernPreviewBlobBytes : Infinity);
  if (document.offset !== uncompressed.length || document.root.name !== 'Document' ||
      nativeValue(document.root, 'VersionMajor') !== profile.major || nativeValue(document.root, 'VersionMinor') !== profile.minor)
    badNative('неверная версия документа.');
  const model = nativeChild(document.root, 'Model');
  if (!model?.children.length) return badNative('в файле нет модели.');
  if (!profile.previewOnly) return { model, profile: profile.name };
  const furnitureLists = document.root.children.filter(node => node.name === 'FurnList');
  return { model, profile: profile.name, furnitureList: furnitureLists.length === 1 ? furnitureLists[0] : undefined };
}

export function readNativeModel(bytes: Buffer, maxNodes?: number): NativeNode {
  return readModel(bytes, maxNodes, false).model;
}

// Современные профили используются для просмотра импортированных изделий.
export function readNativePreviewModel(bytes: Buffer): NativePreviewModel {
  return readModel(bytes, legacyPreviewNodes, true);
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
