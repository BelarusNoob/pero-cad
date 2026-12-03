import { afterEach, expect, it, vi } from 'vitest';
import { loadLocalGlb, readGlbNativeEdges } from '../../apps/web/src/three-assets.js';

const points = [0, 0, 0, 1, 0, 0, 0, .5, 0, 1, .5, 0];

function nativeFixture(accessor = {}, coordinates = points, externalBuffer = false): ArrayBuffer {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, .5, 0]);
  const edges = new Float32Array(coordinates);
  const bin = Buffer.concat([Buffer.from(positions.buffer), Buffer.from(edges.buffer)]);
  const document = JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 1, 2] }],
    nodes: [
      { mesh: 0, name: 'native', extras: { partId: 'native', peroNativeEdges: 1 } },
      { mesh: 0, name: 'empty', extras: { partId: 'empty', peroNativeEdges: null } },
      { mesh: 0, name: 'legacy', extras: { partId: 'legacy' } },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: bin.length }, ...(externalBuffer ? [{ byteLength: edges.byteLength, uri: 'untrusted.bin' }] : [])],
    bufferViews: [{ buffer: 0, byteLength: positions.byteLength }, {
      buffer: externalBuffer ? 1 : 0, byteOffset: externalBuffer ? 0 : positions.byteLength, byteLength: edges.byteLength,
    }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, .5, 0] },
      { bufferView: 1, componentType: 5126, count: coordinates.length / 3, type: 'VEC3', ...accessor }],
  });
  const json = Buffer.from(document.padEnd(Math.ceil(document.length / 4) * 4));
  const header = Buffer.alloc(20);
  header.write('glTF');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(header.length + json.length + 8 + bin.length, 8);
  header.writeUInt32LE(json.length, 12);
  header.write('JSON', 16);
  const binary = Buffer.alloc(8);
  binary.writeUInt32LE(bin.length);
  binary.write('BIN\0', 4);
  return Uint8Array.from(Buffer.concat([header, json, binary, bin])).buffer;
}

async function load(fixture: ArrayBuffer) {
  const address = new URL('http://127.0.0.1:8080/');
  vi.stubGlobal('window', { location: address });
  return loadLocalGlb('/fixture.glb', new AbortController().signal, fixture);
}

afterEach(() => vi.unstubAllGlobals());

it('читает локальные пары линий GLB и различает пустой нативный контур и старую модель', async () => {
  const gltf = await load(nativeFixture());
  const native = await readGlbNativeEdges(gltf, new AbortController().signal);
  const outline = native.get(gltf.scene.getObjectByName('native')!);
  expect(outline?.count).toBe(4);
  expect(Array.from(outline?.array ?? [])).toEqual(points);
  expect(native.get(gltf.scene.getObjectByName('empty')!)).toBeNull();
  expect(native.has(gltf.scene.getObjectByName('legacy')!)).toBe(false);
});

it.each([
  ['непарные вершины', { count: 3 }, points, false],
  ['разреженный буфер', { sparse: { count: 0 } }, points, false],
  ['неверный тип', { componentType: 5123 }, points, false],
  ['неконечная координата', {}, [Infinity, ...points.slice(1)], false],
  ['внешний буфер', {}, points, true],
] as const)('отклоняет %s без обращения за внешним буфером', async (_title, descriptor, coordinates, external) => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const gltf = await load(nativeFixture(descriptor, [...coordinates], external));
  await expect(readGlbNativeEdges(gltf, new AbortController().signal)).rejects.toThrow(/нативн/u);
  expect(fetch).not.toHaveBeenCalled();
});
