import { strict as assert } from 'node:assert';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Vector3 } from 'three';
import { test } from 'vitest';
import { artifactGrid, artifactPart, prepareArtifact } from '../../apps/frontend/src/scene/artifact-model.js';
import { paintModel } from '../../apps/frontend/src/scene/artifact-light.js';
import type { Artifact } from '../../apps/frontend/src/artifacts.js';

function sample() {
  const root = new Group();
  const drawer = new Group();
  drawer.rotation.y = Math.PI / 2;
  const panel = new Group();
  panel.userData = { partId: 'side' };
  const mesh = () => new Mesh(new BoxGeometry(0.01, 0.02, 0.03), new MeshStandardMaterial());
  const face = mesh();
  const tape = mesh();
  panel.add(face, tape);
  const knob = mesh();
  knob.userData = { partId: 'knob' };
  const shelf = mesh();
  shelf.userData = { partId: 'shelf' };
  shelf.position.set(1.5, 0.1, -0.3);
  drawer.add(panel, knob);
  root.add(drawer, shelf);
  const data: Pick<Artifact, 'bounds' | 'motions' | 'parts'> = {
    bounds: { min: [1000, 100, -300], max: [2000, 1100, 100] },
    motions: [{ id:'box',label:'Ящик',base:0,kind:'drawer',tracks:[{type:'slide',partIds:['side','knob'],offset:[25,0,-315]}] }],
    parts: ['side', 'knob', 'shelf'].map(id => ({
      id, name: id, color: '#356890', material: 'Эмаль', min: [0, 0, 0], max: [1, 1, 1],
    })),
  };
  return { root, data, face, tape, shelf, knob };
}

const position = (mesh: Mesh) => mesh.getWorldPosition(new Vector3()).toArray().map(n => Math.round(n * 1e6) / 1e6);

test('Метрическую GLB ставим на пол и разворачиваем передней стороной к камере', () => {
  const { root, data, shelf } = sample();
  prepareArtifact(root, data);
  assert.deepEqual(position(shelf), [0, 0, 200]);
});

test('Несколько примитивов одной детали выбираются по ID узла GLB', () => {
  const { face, tape, knob } = sample();
  assert.equal(artifactPart(face), 'side');
  assert.equal(artifactPart(tape), 'side');
  assert.equal(artifactPart(knob), 'knob');
});

test('Ход в мм передаётся только указанным деталям, с учётом поворота родителя и без накопления ошибки', () => {
  const { root, data, face, tape, knob, shelf } = sample();
  const model = prepareArtifact(root, data);
  const start = position(face), fixed = position(shelf);
  model.pose(0.5);
  model.pose(1);
  model.pose(1);
  for (const mesh of [face, tape, knob]) {
    assert.deepEqual(position(mesh), [start[0] + 25, start[1], start[2] + 315]);
  }
  assert.deepEqual(position(shelf), fixed);
  model.pose(0);
  assert.deepEqual(position(face), start);
});

test('Отсутствующую связь со сценой нельзя молча заменить неподвижной деталью', () => {
  const { root, data } = sample();
  data.motions[0].tracks[0].partIds.push('missing');
  assert.throws(() => prepareArtifact(root, data), /движени/);
});

test('Шаг сетки в мм остаётся одинаковым при изменении габаритов', () => {
  for (const width of [1100, 1300]) {
    const diagonal = Math.hypot(width, 750, 442);
    const { span, divisions } = artifactGrid(diagonal);
    assert.equal(span / divisions, 100);
    assert.ok(span >= 4 * diagonal);
  }
});

test('Отображение определяется свойствами поверхности даже при необычном названии', () => {
  const { root, data, shelf, knob } = sample();
  data.parts[2].material = 'Пластик под латунь';
  data.parts[1].surface = 'metal';
  const paint = paintModel(prepareArtifact(root,data));
  assert.ok(knob.material.metalness > 0);
  assert.equal(shelf.material.metalness, 0);
  paint.dispose();
});

test('Кромка сохраняет собственный цвет и не получает отделку пласти', () => {
  const {root, data, face, tape} = sample();
  data.parts[0].materialId = 'board';
  data.parts[0].surface = 'metal';
  face.material.userData.materialId = 'board';
  tape.material.userData.materialId = 'edge';
  tape.material.color.set('#aa3311');
  const paint = paintModel(prepareArtifact(root,data));
  assert.equal(tape.material.color.getHexString(), 'aa3311');
  assert.equal(tape.material.metalness, 0);
  assert.ok(face.material.metalness > 0);
  paint.dispose();
});

test('В рентгене нет непрозрачных теней, при возврате восстанавливается цвет детали', () => {
  const { root, data, shelf } = sample();
  const paint = paintModel(prepareArtifact(root, data));
  paint.update({ selected: null, xray: true, dark: false });
  assert.equal(shelf.castShadow, false);
  assert.equal(shelf.receiveShadow, false);
  assert.equal(shelf.material.transparent, true);
  paint.update({ selected: null, xray: false, dark: false });
  assert.equal(shelf.castShadow, true);
  assert.equal(shelf.receiveShadow, true);
  assert.equal(shelf.material.color.getHexString(), '356890');
  paint.dispose();
});
