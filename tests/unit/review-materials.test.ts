import { BoxGeometry, Mesh, MeshStandardMaterial, Texture } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { describe, expect, it, vi } from 'vitest';
import { createReviewMaterials, editableReviewPanels } from '../../apps/web/src/review-materials.js';
import { isPrimaryGlbPrimitive } from '../../apps/web/src/three-assets.js';
import type { Scene as WebScene } from '../../apps/web/src/types.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import type { Scene } from '../../packages/web-model/src/spec.js';

const board = { id: 'b3d-material-1', name: 'Фасад', kind: 'front', color: '#563a17', unit: 'м²', thickness: 18 } as const;
const edge = { id: 'edge', name: 'Кромка', kind: 'edge', color: '#cc651a', unit: 'м', thickness: 1 } as const;
const front = {
  id: 'front', name: 'Фасад', moduleId: 'module', materialId: board.id, role: 'front',
  plane: 'xy', min: [0, 0, 0], max: [500, 300, 18],
  holes: [], edges: [{ segmentIndex: 0, contourIndex: 0, materialId: edge.id, thickness: 1, width: 18 }],
} satisfies Scene['panels'][number];

const scene: Scene = { name: 'Сцена', units: 'mm', modules: [{ id: 'module', name: 'Шкаф' }],
  materials: [board, edge], panels: [front], bounds: { min: front.min, max: front.max } };

function deferredTexture() {
  let settle: (texture: Texture) => void = () => undefined;
  const load = new Promise<Texture>(resolve => { settle = resolve; });
  return { load, settle };
}

describe('Отделка в общем обзоре', () => {
  it('предлагает декоры только для панелей из плитных материалов без стекла и зеркал', () => {
    const glass = { ...board, id: 'tinted-glass', baseMaterialId: 'front-glass-clear-6' };
    const mirror = { ...board, id: 'front-mirror-silver-4' };
    const nativeGlass = { ...board, id: 'b3d-material-2', name: 'Стекло бронзовое 6 мм' };
    const fitting = { ...board, id: 'fitting', kind: 'component' as const, unit: 'шт' as const };
    const preview: WebScene = { ...scene, materials: [...scene.materials, glass, mirror, nativeGlass, fitting],
      panels: [...scene.panels, ...[glass, mirror, nativeGlass, fitting].map(item => ({ ...front, id: item.id, materialId: item.id }))],
    };
    expect([...editableReviewPanels(preview)]).toEqual(['front']);
  });

  it('отличает кромку от основной поверхности через ассоциации загрузчика GLB', async () => {
    const gltf = await new GLTFLoader().parseAsync(Uint8Array.from(makeGlb(scene)).buffer, '');
    const replacement: string[] = [], unchanged: string[] = [];
    gltf.scene.traverse(object => {
      if (!(object instanceof Mesh) || Array.isArray(object.material)) return;
      (isPrimaryGlbPrimitive(gltf, object) ? replacement : unchanged).push(object.material.name);
    });
    expect(replacement).toEqual([board.name]);
    expect(unchanged).toEqual([edge.name]);
  });

  it('применяет несколько назначений, делит одну текстуру и восстанавливает только снятый декор', async () => {
    const geometry = new BoxGeometry();
    const original = new MeshStandardMaterial({ color: board.color });
    const a = { id: 'a', mesh: new Mesh(geometry, original), original, primary: true };
    const b = { id: 'b', mesh: new Mesh(geometry, original), original, primary: true };
    const side = { ...a, mesh: new Mesh(geometry, original), primary: false };
    const handle = { ...a, id: 'handle', mesh: new Mesh(geometry, original) };
    const texture = new Texture();
    const dispose = vi.spyOn(texture, 'dispose');
    const loadTexture = vi.fn(async () => texture);
    const refresh = vi.fn();
    const decals = createReviewMaterials(new Set(['a', 'b']), loadTexture, refresh);
    decals.setParts([a, b, side, handle]);
    decals.setTextures(new Map([['a', 'blob:texture'], ['b', 'blob:texture'], ['handle', 'blob:invalid']]));
    await Promise.resolve();
    expect(loadTexture).toHaveBeenCalledExactlyOnceWith('blob:texture');
    const first = decals.materialFor(a), second = decals.materialFor(b);
    expect(first?.map).toBe(texture);
    expect(second?.map).toBe(texture);
    expect(first?.color.getHexString()).toBe('ffffff');
    expect(original.color.getHexString()).toBe('563a17');
    expect(original.map).toBeNull();
    expect(decals.materialFor(side)).toBeUndefined();
    expect(decals.materialFor(handle)).toBeUndefined();
    expect(a.mesh.geometry).toBe(b.mesh.geometry);
    expect(a.mesh.geometry.getAttribute('uv')).toBe(geometry.getAttribute('uv'));
    expect(refresh).toHaveBeenCalledTimes(1);
    decals.setTextures(new Map([['b', 'blob:texture']]));
    expect(decals.materialFor(a)).toBeUndefined();
    expect(decals.materialFor(b)).toBe(second);
    expect(dispose).not.toHaveBeenCalled();
    decals.setTextures(new Map());
    expect(decals.materialFor(b)).toBeUndefined();
    expect(dispose).toHaveBeenCalledOnce();
    decals.close();
  });

  it('сохраняет новое назначение при запоздалой загрузке и добавляет проекцию для модели без UV', async () => {
    const geometry = new BoxGeometry().deleteAttribute('uv');
    const original = new MeshStandardMaterial();
    const part = { id: 'a', mesh: new Mesh(geometry, original), original, primary: true };
    const first = deferredTexture(), second = deferredTexture();
    const firstImage = new Texture(), secondImage = new Texture();
    const obsolete = vi.spyOn(firstImage, 'dispose'), current = vi.spyOn(secondImage, 'dispose');
    const overlays = createReviewMaterials(new Set(['a']), url => url === 'blob:old' ? first.load : second.load, () => undefined);
    overlays.setTextures(new Map([['a', 'blob:old']]));
    overlays.setTextures(new Map([['a', 'blob:new']]));
    overlays.setParts([part]);
    second.settle(secondImage);
    await Promise.resolve();
    first.settle(firstImage);
    await Promise.resolve();
    const material = overlays.materialFor(part);
    expect(material?.map).toBe(secondImage);
    expect(obsolete).toHaveBeenCalledOnce();
    expect(geometry.hasAttribute('uv')).toBe(false);
    expect(original.map).toBeNull();
    const shader = { vertexShader: '#include <uv_vertex>' };
    material!.onBeforeCompile(shader as Parameters<MeshStandardMaterial['onBeforeCompile']>[0],
      {} as Parameters<MeshStandardMaterial['onBeforeCompile']>[1]);
    expect(shader.vertexShader).toContain('vMapUv = (mapTransform * vec3(');
    expect(shader.vertexShader).toContain('position.xy');
    overlays.close();
    expect(current).toHaveBeenCalledOnce();
  });
});
