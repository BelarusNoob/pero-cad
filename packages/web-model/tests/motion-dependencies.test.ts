import { Group, Object3D, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { MotionPlayer, setMechanismOpen } from '../../../apps/web/src/viewer-motion.js';
import { sceneMotions } from '../../../apps/web/src/motions.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema, type Motion } from '../src/spec.js';

const door: Motion = { id: 'cover', kind: 'door', label: 'Подъёмная дверца', base: 0, tracks: [{
  type: 'hinge', partIds: ['front/panel'], angleDegrees: 90, pivot: [0, 120, 0], axis: [1, 0, 0],
}] };
const tray: Motion = { id: 'coffee', kind: 'drawer', label: 'Кофейная полка', base: 0, requiresOpen: [door.id], tracks: [{
  type: 'slide', partIds: ['tray/panel'], offset: [0, 0, -250],
}] };
const independent: Motion = { id: 'free', kind: 'drawer', label: 'Обычный ящик', base: 0, tracks: [{
  type: 'slide', partIds: ['free/panel'], offset: [101, 0, 0],
}] };

function niche(motions: Motion[] = [tray, door], withObstacle = false) {
  return webSpecSchema.parse({ version: 1, name: 'Кофейная ниша', panels: [
    { id: 'front', name: 'Дверца', plane: 'xy', uSize: 205, vSize: 120, thickness: 18, materialId: 'front-oak', role: 'front' },
    { id: 'tray', name: 'Полка', plane: 'xz', x: 30, y: 30, z: 32, uSize: 145, vSize: 125, thickness: 16, materialId: 'board-oak', role: 'shelf' },
    ...(withObstacle ? [{ id: 'obstacle', name: 'Соседняя неподвижная панель', plane: 'xy', x: 40, y: 22, z: -184,
      uSize: 100, vSize: 33, thickness: 20, materialId: 'board-oak' }] : []),
  ], motions });
}

function hingedAt(angleDegrees: number): Motion {
  const track = door.tracks[0]!;
  if (track.type !== 'hinge') throw new Error('Требуется поворотный фасад.');
  return { ...door, tracks: [{ ...track, angleDegrees }] };
}

function playback(motions = [tray, door, independent]) {
  const frame = new Group();
  const root = new Group();
  frame.add(root);
  const markers = [[0, .05, .005], [0, .035, .07], [1, 0, 0]].map(position => {
    const marker = new Object3D();
    marker.position.set(position[0], position[1], position[2]);
    root.add(marker);
    return marker;
  });
  const [frontMesh, trayMesh, freeMesh] = markers;
  const parts = new Map(['front/panel', 'tray/panel', 'free/panel'].map((id, i) => [id, new Set([markers[i]])]));
  const player = new MotionPlayer(motions, new Map());
  player.bind(frame, root, parts);
  const pose = (mesh: Object3D) => mesh.getWorldPosition(new Vector3());
  return { player, front: () => pose(frontMesh), tray: () => pose(trayMesh), free: () => pose(freeMesh) };
}

describe('Движение лотка за открываемым фасадом', () => {
  it('проверяет движение лотка по открытой позе дверцы и показывает настоящее препятствие', () => {
    const without = compileScene(niche([{ ...tray, requiresOpen: undefined }, door]));
    expect(without.motionWarnings).toContainEqual(expect.objectContaining({ motionId: 'coffee', againstId: 'front/panel' }));
    const sequential = compileScene(niche());
    expect(sequential.motionWarnings ?? []).toEqual([]);
    const blocked = compileScene(niche([tray, door], true));
    expect(blocked.motionWarnings).toContainEqual(expect.objectContaining({ motionId: 'coffee', againstId: 'obstacle/panel' }));
    const insufficient = compileScene(niche([tray, hingedAt(30)]));
    expect(insufficient.motionWarnings).toContainEqual(expect.objectContaining({ motionId: 'coffee', againstId: 'front/panel' }));
  });

  it('отклоняет неизвестные и циклические зависимости и неполную исходную позу', () => {
    expect(() => compileScene(niche([{ ...tray, requiresOpen: ['missing'] }, door]))).toThrow(/неизвестный механизм/);
    expect(() => compileScene(niche([tray, { ...door, requiresOpen: [tray.id] }]))).toThrow(/Циклическая зависимость/);
    expect(() => compileScene(niche([{ ...tray, base: 1 }, door]))).toThrow(/требует открытого механизма/);
    const scene = compileScene(niche());
    expect(sceneMotions({ ...scene, motions: [tray] })).toEqual([]);
  });

  it('в общем цикле полностью поднимает дверцу, выдвигает лоток и убирает их в обратном порядке', () => {
    const { player, front, tray: shelf, free } = playback();
    const allOpen = new Map([tray, door, independent].map(motion => [motion.id, 1] as const));
    player.setTargets(allOpen, 0, false);
    player.advance(160);
    expect(front().z).toBeLessThan(-.01);
    expect(shelf().z).toBeCloseTo(.07, 8);
    expect(free().x).toBeGreaterThan(1);
    expect(player.advance(320)).toBe(true);
    expect(player.advance(320)).toBe(false);
    expect(front().y).toBeCloseTo(.115, 8);
    expect(shelf().z).toBeCloseTo(.07, 8);
    expect(player.settled).toBe(false);
    player.advance(480);
    expect(shelf().z).toBeCloseTo(-.055, 8);
    expect(front().y).toBeCloseTo(.115, 8);
    player.advance(640);
    expect(shelf().z).toBeCloseTo(-.18, 8);
    expect(player.settled).toBe(true);

    player.setTargets(new Map(), 700, false);
    player.advance(860);
    expect(shelf().z).toBeCloseTo(-.055, 8);
    expect(front().y).toBeCloseTo(.115, 8);
    player.advance(1020);
    expect(shelf().z).toBeCloseTo(.07, 8);
    expect(front().y).toBeCloseTo(.115, 8);
    player.advance(1180);
    expect(front().y).toBeLessThan(.115);
    player.advance(1340);
    expect(player.settled && player.atBase).toBe(true);
  });

  it('индивидуальная команда при необходимости открывает и закрывает весь путь, сохраняя соседей общего фасада', () => {
    const second = { ...tray, id: 'second', label: 'Второй лоток', tracks: [{ ...tray.tracks[0]!, partIds: ['other/panel'] }] };
    const motions = [tray, door, independent, second];
    const both = setMechanismOpen(motions, new Map(), tray.id, 1);
    expect([both.get(tray.id), both.get(door.id), both.get(independent.id)]).toEqual([1, 1, 0]);
    const closed = setMechanismOpen(motions, both, tray.id, 0);
    expect([closed.get(tray.id), closed.get(door.id)]).toEqual([0, 0]);
    const shared = setMechanismOpen(motions, both, second.id, 1);
    expect(setMechanismOpen(motions, shared, tray.id, 0).get(door.id)).toBe(1);
    expect([...setMechanismOpen(motions, shared, door.id, 0).values()]).toEqual([0, 0, 0, 0]);

    const { player, front, tray: shelf } = playback();
    player.setTargets(both, 0, false);
    player.advance(320);
    player.advance(480);
    player.setTargets(closed, 480, false);
    player.advance(640);
    expect(front().y).toBeCloseTo(.115, 8);
    expect(shelf().z).toBeCloseTo(.0075, 8);
    player.advance(800);
    expect(shelf().z).toBeCloseTo(.07, 8);
    expect(front().y).toBeCloseTo(.115, 8);
  });
});
