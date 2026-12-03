import { BufferGeometry, Float32BufferAttribute, Group, Mesh, MeshStandardMaterial, Texture } from 'three';
import type { Material, WebGLRenderer } from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { renderArUsdZ } from '../../apps/web/src/ar-quick-look.js';
import { disposeScene, loadLocalGlb } from '../../apps/web/src/three-assets.js';

const hooks = vi.hoisted(() => ({ parse: vi.fn(), exportUsdZ: vi.fn() }));

vi.mock('three/addons/loaders/GLTFLoader.js', () => ({ GLTFLoader: class { parseAsync = hooks.parse; } }));
vi.mock('three/addons/exporters/USDZExporter.js', () => ({ USDZExporter: class { parseAsync = hooks.exportUsdZ; } }));

function mesh(material: MeshStandardMaterial, q?: readonly number[]) {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], 3));
  geometry.setAttribute('uv', new Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 1], 2));
  if (q) geometry.setAttribute('_pero_q', new Float32BufferAttribute([...q], 1));
  return new Mesh(geometry, material);
}

async function load(scene: Group, ...extra: Group[]) {
  vi.stubGlobal('window', { location: new URL('http://127.0.0.1:8080/') });
  hooks.parse.mockResolvedValue({ scene, scenes: [scene, ...extra] });
  return loadLocalGlb('/fixture.glb', new AbortController().signal, new TextEncoder().encode('glTF').buffer);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  hooks.parse.mockReset();
  hooks.exportUsdZ.mockReset();
});

it('передаёт в карту UVQ со знаком при общем материале с обычной сеткой', async () => {
  const texture = new Texture();
  const common = new MeshStandardMaterial({ map: texture });
  const projected = mesh(common, [1, .5, 2, -1, -2, -.5]);
  const repeated = mesh(common, [1, .5, 2, -1, -2, -.5]);
  const ordinary = mesh(common);
  const mixed = new Group().add(projected, repeated, ordinary);
  await load(mixed);

  expect(projected.material).not.toBe(common);
  expect(repeated.material).toBe(projected.material);
  expect(ordinary.material).toBe(common);
  expect(projected.material.map).toBe(texture);
  expect(projected.material.customProgramCacheKey()).not.toBe(ordinary.material.customProgramCacheKey());

  const shader = {
    vertexShader: '#include <uv_vertex>',
    fragmentShader: '#include <map_fragment>\n#include <clipping_planes_fragment>\n#include <normal_fragment_begin>',
    uniforms: {},
  } as Parameters<Material['onBeforeCompile']>[0];
  projected.material.onBeforeCompile(shader, {} as WebGLRenderer);
  expect(shader.vertexShader).toContain('attribute float _pero_q;');
  expect(shader.vertexShader).toContain('mapTransform * vec3( MAP_UV * _pero_q, _pero_q )');
  expect(shader.fragmentShader).toContain('texture2D( map, peroMapUvQ.xy / peroMapUvQ.z )');
  expect(shader.fragmentShader).toContain('diffuseColor *= sampledDiffuseColor;');
  expect(shader.fragmentShader).toContain('#include <clipping_planes_fragment>');
  expect(shader.fragmentShader).toContain('#include <normal_fragment_begin>');

  const disposals = [vi.spyOn(common, 'dispose'), vi.spyOn(projected.material, 'dispose'), vi.spyOn(texture, 'dispose')];
  disposeScene(mixed);
  disposals.forEach(spy => expect(spy).toHaveBeenCalledOnce());
});

it('отклоняет деление на ноль до передачи материала шейдеру', async () => {
  const material = new MeshStandardMaterial({ map: new Texture() });
  const disposal = vi.spyOn(material, 'dispose');
  await expect(load(new Group().add(mesh(material, [1, .5, 0, -1, -2, -.5])))).rejects.toThrow(/UVQ/u);
  expect(disposal).toHaveBeenCalledOnce();
});

it('проверяет точность Quick Look по активной карте, включая замену декора', async () => {
  hooks.exportUsdZ.mockResolvedValue(new Uint8Array([0x50, 0x4b, 3, 4]));
  const projected = mesh(new MeshStandardMaterial({ map: new Texture() }), [1, .5, 2, 1, 2, .5]);
  const group = new Group().add(projected);
  await load(group);
  const model = { group, sizeM: [1, 1, 0] as [number, number, number], dispose: () => disposeScene(group) };
  const signal = new AbortController().signal;
  await expect(renderArUsdZ(model, signal)).rejects.toThrow(/проективн/u);
  expect(hooks.exportUsdZ).not.toHaveBeenCalled();

  const original = projected.material;
  projected.material = original.clone();
  projected.material.map = new Texture();
  await expect(renderArUsdZ(model, signal)).resolves.toMatchObject({ type: 'model/vnd.usdz+zip', size: 4 });
  expect(hooks.exportUsdZ).toHaveBeenCalledOnce();
  original.map?.dispose();
  original.dispose();
  model.dispose();
});
