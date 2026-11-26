import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { expect } from 'vitest';
import type { Scene } from '../src/spec.js';

type Node = { name: string; value?: string | number | Buffer; children: Node[] };
export const child = (node: Node, name: string) => node.children.find((entry) => entry.name === name)!;

function nativeModel(bytes: Buffer) {
  function section(data: Buffer, start: number) {
    let at = start;
    const number = () => { const n = data.readUInt32LE(at); at += 4; return n; };
    const take = (n: number) => { const b = data.subarray(at, at + n); at += n; return b; };
    const names = Array.from({ length: number() }, () => take(number()).toString('latin1'));
    function read(): Node {
      const name = names[number()] ?? '';
      const count = number();
      const type = data[at++];
      let value: Node['value'];
      if (type === 3) value = data[at++];
      else if (type === 4) value = take(4).readInt32LE(0);
      else if (type === 5 || type === 9) value = take(8).readDoubleLE(0);
      else if (type === 6) value = take(number() * 2).toString('utf16le');
      else if (type === 7) value = take(number());
      return { name, value, children: Array.from({ length: count }, read) };
    }
    const root = read();
    return { root, at };
  }
  expect(bytes.subarray(0, 4).toString()).toBe('BZ85');
  const header = section(bytes, 9);
  expect(header.root.name).toBe('Header');
  const document = section(inflateSync(bytes.subarray(header.at + 5)), 0).root;
  expect(child(document, 'VersionMajor').value).toBe(10);
  expect(child(document, 'VersionMinor').value).toBe(13);
  return child(document, 'Model');
}

function cadObjects(list: Node): Node[] {
  return list.children.flatMap((object) => {
    const desc = child(object, 'Objs');
    return desc ? [object, ...cadObjects(desc)] : [object];
  });
}

const executable = process.env.BAZIS_B3D_EXPORTER ?? fileURLToPath(new URL(
  '../../../crates/b3d-export/target/release/pero-b3d-export' + (process.platform === 'win32' ? '.exe' : ''),
  import.meta.url,
));
export const hasB3dExporter = Boolean(process.env.BAZIS_B3D_EXPORTER || existsSync(executable));

export function exportB3dBytesForTest(scene: Scene): Buffer {
  const sandbox = mkdtempSync(join(tmpdir(), 'pero-assessment-b3d-'));
  try {
    const file = join(sandbox, 'model.b3d');
    const result = spawnSync(executable, [file], { input: JSON.stringify(scene), encoding: 'utf8' });
    expect(result.status, result.stderr || result.error?.message).toBe(0);
    return readFileSync(file);
  } finally {
    for (const file of readdirSync(sandbox)) unlinkSync(join(sandbox, file));
    rmdirSync(sandbox);
  }
}

export function exportB3dForTest(scene: Scene): Node[] {
  return cadObjects(nativeModel(exportB3dBytesForTest(scene)));
}
