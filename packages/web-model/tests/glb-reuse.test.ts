import { expect, it } from 'vitest';
import { Euler, Quaternion, Vector3 } from 'three';
import { makeGlb } from '../src/glb.js';
import { compileWebModel } from '../src/index.js';
import { verifyGlbParts } from '../src/verify-glb.js';
import { webSpecSchema } from '../src/spec.js';

function duplicateSolids() {
  const profile = [[0, 0], [12, 0], [7, 20], [0, 20]];
  const geometry = { kind: 'turned', profile: profile.map((start, index) => ({ type: 'line', start, end: profile[(index + 1) % profile.length] })) };
  return webSpecSchema.parse({ version: 1, name: 'Образцы точёной детали', groups: [{ id: 'fixture', name: 'Группа' }], modules: [],
    solids: ['board-oak', 'board-oak', 'board-white', 'front-oak-veneer-19'].map((materialId, index) => ({
      id: `part-${index}`, name: `Точёная деталь ${index}`, groupId: 'fixture', materialId,
      role: 'loose', x: 100 + index * 120, y: 40, z: -30, geometry,
      ...(index % 2 && { rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] }),
    })),
    motions: [{ id: 'slide', label: 'Сдвиг детали', kind: 'drawer', tracks: [{ partIds: ['part-2/solid'], type: 'slide', offset: [30, 0, 0] }] }],
    panels: [],
  });
}

function document(glb: Buffer) {
  return JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
}

function partAttributes(doc: ReturnType<typeof document>, partId: string) {
  const node = doc.nodes.find((entry: { extras?: { partId?: string } }) => entry.extras?.partId === partId);
  return doc.meshes[node.mesh].primitives[0].attributes;
}

function textureCoordinates(glb: Buffer, doc: ReturnType<typeof document>, partId: string) {
  const accessor = doc.accessors[partAttributes(doc, partId).TEXCOORD_0];
  const offset = 28 + glb.readUInt32LE(12) + doc.bufferViews[accessor.bufferView].byteOffset;
  return Array.from({ length: accessor.count * 2 }, (_, index) => glb.readFloatLE(offset + index * 4));
}

it('shares turned vertex and UV buffers with independent instance transforms and material bindings', () => {
  const { scene, glb } = compileWebModel(duplicateSolids());
  const doc = document(glb);
  const nodes = doc.nodes.filter((node: { mesh?: number }) => node.mesh !== undefined);
  expect(nodes).toHaveLength(4);
  expect(doc.meshes).toHaveLength(3);
  expect(nodes[0].mesh).toBe(nodes[1].mesh);
  expect(nodes[0].mesh).not.toBe(nodes[2].mesh);
  expect(nodes[0].mesh).not.toBe(nodes[3].mesh);
  const primitive = nodes.map((node: { mesh: number }) => doc.meshes[node.mesh].primitives[0]);
  expect(new Set(primitive.map(entry => entry.attributes.POSITION)).size).toBe(1);
  expect(new Set(primitive.map(entry => entry.attributes.NORMAL)).size).toBe(1);
  expect(primitive[0].attributes.TEXCOORD_0).toBeDefined();
  expect(primitive[0].attributes.TEXCOORD_0).toBe(primitive[3].attributes.TEXCOORD_0);
  expect(primitive[2].attributes.TEXCOORD_0).toBeUndefined();
  expect(doc.nodes.find((node: { extras?: { groupId?: string } }) => node.extras?.groupId === 'fixture').children)
    .toEqual(nodes.map((node: unknown) => doc.nodes.indexOf(node)));
  for (const [index, solid] of scene.solids!.entries()) {
    expect(nodes[index]).toMatchObject({ name: solid.name,
      extras: { partId: solid.id, materialId: solid.materialId, moduleId: solid.moduleId, role: solid.role },
      translation: solid.frame.origin.map(value => value / 1000), rotation: solid.frame.rotation });
    expect(doc.materials[primitive[index].material].extras.materialId).toBe(solid.materialId);
  }
  expect(scene.motions?.[0].tracks[0].partIds).toEqual(['part-2/solid']);
  expect(() => verifyGlbParts(glb, scene)).not.toThrow();
});

it('keeps the original texture seam on independently rotated instances while sharing their geometry', () => {
  const fixture = duplicateSolids();
  const { scene, glb } = compileWebModel({ ...fixture, motions: [], solids: Array.from({ length: 24 }, (_, i) => ({
    ...fixture.solids![0], id: `lathe-${i}`, x: 115 + 70 * i, y: 57, z: -23,
    rotation: new Quaternion().setFromEuler(new Euler(i * .173, i * .237, i * .113)).toArray(),
  })) });
  const output = document(glb);
  const attributes = scene.solids!.map(part => partAttributes(output, part.id));
  expect(new Set(attributes.map(({ POSITION }) => POSITION)).size).toBe(1);
  expect(new Set(attributes.map(({ NORMAL }) => NORMAL)).size).toBe(1);
  expect(new Set(attributes.map(({ TEXCOORD_0 }) => TEXCOORD_0)).size).toBeGreaterThan(1);
  for (const solid of scene.solids!) {
    const standalone = makeGlb({ ...scene, solids: [solid] });
    const expected = textureCoordinates(standalone, document(standalone), solid.id);
    const actual = textureCoordinates(glb, output, solid.id);
    expect(actual).toHaveLength(expected.length);
    expect(actual.some((coordinate, index) => Math.abs(coordinate - expected[index]) > 1e-7)).toBe(false);
  }
});

it('rejects a displaced node even when its shared buffer remains valid', () => {
  const { scene, glb } = compileWebModel(duplicateSolids());
  const doc = document(glb);
  const originalJsonEnd = 20 + glb.readUInt32LE(12);
  doc.nodes.find((node: { extras?: { partId?: string } }) => node.extras?.partId === 'part-2/solid').translation[0] += .03;
  const json = Buffer.from(JSON.stringify(doc));
  const padded = Math.ceil(json.length / 4) * 4;
  const mutated = Buffer.alloc(20 + padded + glb.length - originalJsonEnd);
  glb.copy(mutated, 0, 0, 20);
  mutated.writeUInt32LE(mutated.length, 8);
  mutated.writeUInt32LE(padded, 12);
  mutated.fill(0x20, 20, 20 + padded);
  json.copy(mutated, 20);
  glb.copy(mutated, 20 + padded, originalJsonEnd);
  expect(() => verifyGlbParts(mutated, scene)).toThrow(/GLB/u);
});

it('keeps the light fixed in world space on each reusable housing while attaching it to that part', () => {
  const fixture = duplicateSolids();
  const { glb } = compileWebModel({ ...fixture, motions: [], solids: fixture.solids!.slice(0, 2).map((solid, index) => ({
    ...solid, materialId: 'component-light-diffuser', name: index === 0 ? 'Светильник 2700 K' : 'Светильник 4500 K',
  })) });
  const doc = document(glb);
  const parts = doc.nodes.filter((node: { mesh?: number }) => node.mesh !== undefined);
  const lights = doc.extensions.KHR_lights_punctual.lights;
  expect(parts).toHaveLength(2);
  expect(lights).toHaveLength(2);
  expect(parts[0].mesh).toBe(parts[1].mesh);
  const worldPositions = [[.1, .004, -.02], [.23, .004, -.03]];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i], source = doc.nodes[part.children[0]];
    const world = new Vector3(...source.translation).applyQuaternion(new Quaternion(...part.rotation))
      .add(new Vector3(...part.translation)).toArray();
    world.forEach((value, axis) => expect(value).toBeCloseTo(worldPositions[i][axis], 8));
    const light = lights[source.extensions.KHR_lights_punctual.light];
    expect(light).toMatchObject({ name: part.name, type: 'point', intensity: .18, range: .48 });
    const warmth = i === 0 ? .05 : .5;
    expect(light.color).toEqual([1, .53 + .44 * warmth, .28 + .67 * warmth]);
    expect(doc.materials[doc.meshes[part.mesh].primitives[0].material].extras.materialId).toBe('component-light-diffuser');
  }
});
