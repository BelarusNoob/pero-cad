import { types } from 'node:util';
import { deflateSync } from 'node:zlib';
import { readNativeApprovalModel, type NativeNode } from './native-artifact.js';

export type Tags = WeakMap<NativeNode, number>;
export type AssemblyTree = { header: NativeNode; document: NativeNode; tags: Tags };
const fileLimit = 32 * 1024 * 1024;
const documentLimit = 96 * 1024 * 1024;
const prefix = Buffer.of(0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0);
const separator = Buffer.of(1, 0, 0, 255, 1);

export function requireAssembly(condition: unknown): asserts condition {
  if (!condition) throw new Error('Не подтверждена структура проверочной сборки.');
}

export function fileView(input: Buffer) {
  requireAssembly(types.isUint8Array(input) && Object.getPrototypeOf(input) === Buffer.prototype &&
    !['buffer', 'byteOffset', 'byteLength'].some(k => Object.hasOwn(input, k)) &&
    !types.isSharedArrayBuffer(input.buffer) && input.byteLength > 0 && input.byteLength <= fileLimit);
  return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

export function readTree(bytes: Buffer): AssemblyTree {
  const tags: Tags = new WeakMap();
  const sections: NativeNode[] = [];
  readNativeApprovalModel(bytes, node => sections.push(node), true, tags, true);
  const [header, document] = sections;
  return { header, document, tags };
}

// Словарь строим только по дереву результата. До выделения выходного
// буфера считаем точный размер вместе с именами, длинами и кодами типов.
function section(root: NativeNode, tags: Tags, budget: { nodes: number }, limit: number) {
  const names = new Map([['', 0]]);
  let size = 8;
  function count(n: NativeNode, depth: number) {
    requireAssembly(--budget.nodes >= 0 && depth <= 128);
    if (!names.has(n.name)) {
      requireAssembly(names.size < 8192 && /^[A-Za-z0-9.]+$/.test(n.name));
      names.set(n.name, names.size);
      size += 4 + n.name.length;
    }
    const tag = tags.get(n), value = n.value;
    size += 9;
    switch (tag) {
      case 0: requireAssembly(value === undefined); break;
      case 1: case 2: requireAssembly(value === (tag === 1)); break;
      case 3: case 4: case 5:
        requireAssembly(Number.isFinite(value));
        size += tag === 3 ? 1 : tag === 4 ? 4 : 8;
        break;
      case 6: requireAssembly(typeof value === 'string'); size += 4 + value.length * 2; break;
      case 7: requireAssembly(Buffer.isBuffer(value)); size += 4 + value.length; break;
      default: throw new Error('Неподдерживаемый тип свойства B3D.');
    }
    requireAssembly(size <= limit);
    for (const child of n.children) count(child, depth + 1);
  }
  count(root, 0);

  const data = Buffer.alloc(size);
  let at = data.writeUInt32LE(names.size);
  for (const name of names.keys()) {
    at = data.writeUInt32LE(name.length, at);
    at += data.write(name, at, 'latin1');
  }
  function append(n: NativeNode) {
    at = data.writeUInt32LE(names.get(n.name)!, at);
    at = data.writeUInt32LE(n.children.length, at);
    const tag = tags.get(n)!;
    data[at++] = tag;
    const value = n.value;
    if (typeof value === 'number') {
      at = tag === 3 ? data.writeUInt8(value, at) : tag === 4 ? data.writeInt32LE(value, at) : data.writeDoubleLE(value, at);
    } else if (typeof value === 'string') {
      at = data.writeUInt32LE(value.length, at);
      at += data.write(value, at, 'utf16le');
    } else if (Buffer.isBuffer(value)) {
      at = data.writeUInt32LE(value.length, at);
      at += value.copy(data, at);
    }
    for (const child of n.children) append(child);
  }
  append(root);
  requireAssembly(at === size);
  return data;
}

export function encodeTree(tree: AssemblyTree) {
  const budget = { nodes: 200_000 };
  const header = section(tree.header, tree.tags, budget, fileLimit - prefix.length - separator.length - 1);
  const maxOutputLength = fileLimit - prefix.length - header.length - separator.length;
  const document = section(tree.document, tree.tags, budget, documentLimit);
  return Buffer.concat([prefix, header, separator, deflateSync(document, { maxOutputLength })]);
}
