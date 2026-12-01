import { BoxGeometry, Mesh, MeshStandardMaterial, Quaternion, Texture, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { describe, expect, it, vi } from 'vitest';
import { createReviewMaterials, editableReviewParts, panelTextureSpace } from '../../apps/web/src/review-materials.js';
import type { ReviewSurfaceTexture } from '../../apps/web/src/review-materials.js';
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

function decor(url: string, scaleMm = 390, scaleMmY = 390, rotationDeg = 0): ReviewSurfaceTexture {
  return { url, scaleMm, scaleMmY, rotationDeg };
}

function compileProjection(material: MeshStandardMaterial) {
  const shader: Parameters<MeshStandardMaterial['onBeforeCompile']>[0] = {
    vertexShader: '#include <uv_vertex>', fragmentShader: '', uniforms: {},
  };
  material.onBeforeCompile(shader, {} as Parameters<MeshStandardMaterial['onBeforeCompile']>[1]);
  return shader;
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
    const candidate = {
      id: 'preview-component', moduleId: 'module', name: 'Компонент', materialId: board.id,
      min: front.min, max: front.max, role: 'component' as const, appearanceEditable: true,
    };
    preview.previewParts = [
      candidate,
      { ...candidate, id: 'protected-component', appearanceEditable: false },
      { ...candidate, id: 'glass-component', materialId: glass.id },
    ];
    expect([...editableReviewParts(preview)]).toEqual(['front', 'preview-component']);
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
    decals.setTextures(new Map([['a', decor('blob:texture')], ['b', decor('blob:texture')], ['handle', decor('blob:invalid')]]));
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
    decals.setTextures(new Map([['b', decor('blob:texture')]]));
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
    overlays.setTextures(new Map([['a', decor('blob:old')]]));
    overlays.setTextures(new Map([['a', decor('blob:new')]]));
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
    const shader = compileProjection(material!);
    expect(shader.vertexShader).toContain('vMapUv = rotatedUV / reviewDecorRepeat;');
    expect(shader.vertexShader).toContain('reviewPanelSpace * vec4(position, 1.0)');
    overlays.close();
    expect(current).toHaveBeenCalledOnce();
  });

  it('заменяет запечённые UV разным раппортом и поворотом для двух деталей с общей картой', async () => {
    const geometry = new BoxGeometry();
    const baked = new Texture();
    const original = new MeshStandardMaterial({ map: baked });
    const a = { id: 'a', mesh: new Mesh(geometry, original), original, primary: true };
    const b = { id: 'b', mesh: new Mesh(geometry, original), original, primary: true };
    const image = new Texture();
    const loadTexture = vi.fn(async () => image);
    const overlays = createReviewMaterials(new Set(['a', 'b']), loadTexture, () => undefined);
    overlays.setParts([a, b]);
    overlays.setTextures(new Map([['a', decor('blob:same', 800, 200, 90)], ['b', decor('blob:same', 250, 550, -30)]]));
    await Promise.resolve();
    const first = compileProjection(overlays.materialFor(a)!);
    const second = compileProjection(overlays.materialFor(b)!);
    expect(first.vertexShader).toContain('vMapUv = rotatedUV / reviewDecorRepeat;');
    expect(first.uniforms.reviewDecorRepeat.value.toArray()).toEqual([.8, .2]);
    expect(first.uniforms.reviewDecorRotation.value.x).toBeCloseTo(0);
    expect(first.uniforms.reviewDecorRotation.value.y).toBeCloseTo(1);
    expect(second.uniforms.reviewDecorRepeat.value.toArray()).toEqual([.25, .55]);
    expect(second.uniforms.reviewDecorRotation.value.x).toBeCloseTo(Math.sqrt(3) / 2);
    expect(second.uniforms.reviewDecorRotation.value.y).toBeCloseTo(-.5);
    const unchanged = overlays.materialFor(b);
    overlays.setTextures(new Map([['a', decor('blob:same', 360, 180, 0)], ['b', decor('blob:same', 250, 550, -30)]]));
    expect(compileProjection(overlays.materialFor(a)!).uniforms.reviewDecorRepeat.value.toArray()).toEqual([.36, .18]);
    expect(overlays.materialFor(b)).toBe(unchanged);
    expect(loadTexture).toHaveBeenCalledExactlyOnceWith('blob:same');
    expect(geometry.hasAttribute('uv')).toBe(true);
    expect(original.map).toBe(baked);
    overlays.close();
  });

  it('получает те же локальные координаты повёрнутой панели из GLB и быстрого просмотра', () => {
    const rotation = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 3);
    const panel = { ...front, frame: { origin: [360, 225, -125], rotation: rotation.toArray(),
      width: 500, height: 300, thickness: 18 } } satisfies WebScene['panels'][number];
    const baked = new Mesh(), preview = new Mesh();
    preview.position.set(...panel.frame.origin).multiplyScalar(.001);
    preview.quaternion.copy(rotation);
    preview.scale.setScalar(.001);
    preview.updateMatrixWorld(true);
    const localMm = new Vector3(240, 115, 18);
    const worldMetres = localMm.clone().applyMatrix4(preview.matrixWorld);
    const fromGlb = worldMetres.applyMatrix4(panelTextureSpace(panel, baked).position);
    const fromPreview = localMm.applyMatrix4(panelTextureSpace(panel, preview).position);
    for (const [axis, expected] of [.24, .115, .018].entries()) {
      expect(fromGlb.getComponent(axis)).toBeCloseTo(expected);
      expect(fromPreview.getComponent(axis)).toBeCloseTo(expected);
    }
  });
});
