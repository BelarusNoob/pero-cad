import { Box3, Mesh, MeshBasicMaterial, OrthographicCamera, PerspectiveCamera, Raycaster, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { createWallEditorOverlay, floorPointAt, readWallLengthMm } from '../../apps/web/src/wall-editor-overlay.js';
import type { WallEditor } from '../../apps/web/src/planner-wall-editor-types.js';

const vertices = [
  { id: 'a', xMm: 0, zMm: 0 }, { id: 'b', xMm: 3000, zMm: 0 },
  { id: 'c', xMm: 3000, zMm: 2000 }, { id: 'd', xMm: 0, zMm: 2000 },
];
const walls = [
  { id: 'a-b', startVertexId: 'a', endVertexId: 'b' }, { id: 'b-c', startVertexId: 'b', endVertexId: 'c' },
  { id: 'c-d', startVertexId: 'c', endVertexId: 'd' }, { id: 'd-a', startVertexId: 'd', endVertexId: 'a' },
];
const edit: WallEditor = { active: true, graph: { vertices, walls: walls.slice(0, 3) }, heightMm: 2600, wallThicknessMm: 160,
  onPoint() {}, onHover() {}, onCancel() {}, onSetLength() {},
};

describe('Слой рисования стен в 3D', () => {
  it('попадает лучом на Y=0 и возвращает точные координаты CAD с допуском в масштабе окна', () => {
    const camera = new OrthographicCamera(-2, 2, 2, -2, .01, 100);
    camera.position.set(1, 8, 2);
    camera.up.set(0, 0, -1);
    camera.lookAt(1, 0, 2);
    const ray = new Raycaster(), rect = { width: 400, height: 400, left: 10, top: 20 };
    const first = floorPointAt(ray, camera, rect, 310, 320, 1)!;
    expect(first.point.xMm).toBeCloseTo(2000, 8);
    expect(first.point.zMm).toBeCloseTo(3000, 8);
    expect(first.toleranceMm).toBeCloseTo(80);
    camera.zoom = 2;
    camera.updateProjectionMatrix();
    const mirrored = floorPointAt(ray, camera, rect, 310, 320, -1)!;
    expect(mirrored.point.xMm).toBeCloseTo(1500, 8);
    expect(mirrored.point.zMm).toBeCloseTo(-2500, 8);
    expect(mirrored.toleranceMm).toBeCloseTo(40);
    expect(floorPointAt(ray, camera, rect, 9, 320, 1)).toBeUndefined();
  });

  it('масштабирует допуск пола по глубине луча в перспективе', () => {
    const camera = new PerspectiveCamera(45, 1, .01, 100);
    camera.position.set(1, 8, 2);
    camera.up.set(0, 0, -1);
    camera.lookAt(1, 0, 2);
    camera.updateMatrixWorld();
    const ray = new Raycaster(), rect = { width: 400, height: 400, left: 10, top: 20 };
    const ndc = new Vector3(2, 0, 3).project(camera);
    const hit = floorPointAt(ray, camera, rect, 10 + (1 + ndc.x) * 200, 20 + (1 - ndc.y) * 200, -1)!;
    expect(hit.point.xMm).toBeCloseTo(2000, 8);
    expect(hit.point.zMm).toBeCloseTo(-3000, 8);
    expect(hit.toleranceMm).toBeCloseTo(16_000 * Math.tan(Math.PI / 8) * 8 / 400);
  });

  it('держит сетку на полу, рисует стены снаружи внутренних граней и добавляет пол при замыкании', () => {
    const overlay = createWallEditorOverlay();
    try {
      overlay.update(edit, true);
      const grid = overlay.group.getObjectByName('wall-editor-grid')!;
      const floor = overlay.group.getObjectByName('wall-editor-floor')!;
      expect(grid.position.y).toBe(0);
      expect(floor.visible).toBe(false);
      const front = overlay.group.getObjectByName('a-b')!;
      overlay.update({ ...edit, graph: { vertices, walls } }, true);
      expect(overlay.group.getObjectByName('a-b')).toBe(front);
      expect(floor.visible).toBe(true);
      const wallEnds = new Box3().setFromObject(front);
      expect(wallEnds.min.z).toBeCloseTo(-.16, 8);
      expect(wallEnds.max.z).toBeCloseTo(0, 8);
      const footprint = new Box3().setFromObject(floor);
      expect(footprint.min.toArray()).toEqual([0, 0, 0]);
      expect(footprint.max.x).toBeCloseTo(3);
      expect(footprint.max.z).toBeCloseTo(2);
      overlay.update(edit, true);
      expect(floor.visible).toBe(false);
    } finally { overlay.close(); }
  });

  it('переиспользует меш черновика и стен при движении указателя, меняя лишь длину и положение', () => {
    const overlay = createWallEditorOverlay();
    try {
      const start = { xMm: 600, zMm: -200 };
      overlay.update({ ...edit, draft: { start, end: { xMm: 1600, zMm: -200 } } }, true);
      const draft = overlay.group.getObjectByName('wall-editor-draft')!;
      const saved = overlay.group.getObjectByName('a-b');
      expect(draft.visible).toBe(true);
      expect(draft.scale.x).toBeCloseTo(1);
      overlay.update({ ...edit, draft: { start, end: { xMm: 1200, zMm: 600 } } }, true);
      expect(overlay.group.getObjectByName('wall-editor-draft')).toBe(draft);
      expect(overlay.group.getObjectByName('a-b')).toBe(saved);
      expect(draft.rotation.y).toBeCloseTo(-Math.atan2(800, 600));
      overlay.update({ ...edit, active: false }, false);
      expect(draft.visible).toBe(false);
    } finally { overlay.close(); }
  });

  it('понимает точную длину в сантиметрах с запятой и не принимает неположительное число', () => {
    expect(readWallLengthMm(' 125,35 ')).toBeCloseTo(1253.5);
    expect(readWallLengthMm('0')).toBeUndefined();
    expect(readWallLengthMm('1e3')).toBeUndefined();
  });

  it('показывает выделение и черновик стены в палитре текущей темы', () => {
    const overlay = createWallEditorOverlay();
    try {
      overlay.update({ ...edit, selectedWallId: 'a-b', draft: {
        start: { xMm: 0, zMm: 2000 }, end: { xMm: 0, zMm: 0 },
      } }, true);
      function color(name: string) {
        const mesh = overlay.group.getObjectByName(name);
        if (!(mesh instanceof Mesh) || !(mesh.material instanceof MeshBasicMaterial)) throw new Error('Нет материала стены.');
        return mesh.material.color.getHexString();
      }
      overlay.setDark(false);
      expect(color('a-b')).toBe('746e68');
      expect(color('wall-editor-draft')).toBe('0b1012');
      overlay.setDark(true);
      expect(color('a-b')).toBe('ada7a1');
      expect(color('wall-editor-draft')).toBe('f3f0ec');
    } finally { overlay.close(); }
  });
});
