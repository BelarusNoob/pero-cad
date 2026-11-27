import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { compileCompoundAssembly } from '../src/compound-geometry.js';
import { readCompoundGroupDimensions } from '../src/compound-group-dimensions.js';
import { placeCompoundPhotoGroups, placeCompoundPhotoGroupsFromPixels } from '../src/compound-photo-group-placement.js';
import type { CompoundPhotoNode, CompoundPhotoPerception, CompoundPhotoRelation } from '../src/compound-photo-perception.js';
import { readCompoundGroupPixels } from '../src/compound-photo-group-raster.js';
import { glbParts, readGlbArtifact, readGlbTriangles } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { verifyGlbParts } from '../src/verify-glb.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

type Face = NonNullable<CompoundPhotoNode['facades']>[number];
type Quad = Face['quad'];
const dimensions = { width: 900, height: 900 };
const quad = (left: number, top: number, right: number, bottom: number, tilt = 0): Quad =>
  [[left, top], [right, top + tilt], [right, bottom + tilt], [left, bottom]];
const door = (q: Quad): Face => ({ id: 'door', kind: 'door', quad: q });
const open = (q: Quad, id: string): Face => ({ id, kind: 'open', quad: q });
const drawer = (q: Quad, id: string): Face => ({ id, kind: 'drawer', quad: q });
const panel = (id: string, name: string, q: Quad, facades: Face[], wood = false): CompoundPhotoNode => ({ id, name, kind: 'casework',
  planes: [{ face: 'front', quad: q }], facades, finish: wood ? { kind: 'wood', color: '#615041' } : { kind: 'paint', color: '#efece8' } });
const contact = (lowerId: string, upperId: string, axis: 'x' | 'y' | 'z'): CompoundPhotoRelation => ({ kind: 'contact', lowerId, upperId, axis });

function observation(): CompoundPhotoPerception {
  const low = quad(64, 225, 162, 323, -2), upperLeft = quad(64, 127, 162, 225, -2), upperRight = quad(162, 125, 260, 223, -2);
  const left = quad(57, 530, 246, 663, 9), right = quad(246, 539, 609, 672, 16);
  return { kind: 'compound', subject: 'Композиция со шкафами', sources: [{ image: 1, role: 'appearance' }], assembly: { image: 1, nodes: [
    panel('unit-low', 'Навесной куб, нижняя секция', low, [open(low, 'opening')], true),
    panel('unit-top-a', 'Навесной куб, верхний ряд слева', upperLeft, [open(upperLeft, 'opening')], true),
    panel('unit-top-b', 'Навесной куб, верхний ряд справа', upperRight, [open(upperRight, 'opening')], true),
    panel('floor-left', 'Левая секция нижнего ряда', left, [door(left)]),
    panel('floor-right', 'Правая секция нижнего ряда', right, [open(quad(249, 542, 425, 584, 8), 'open-a'),
      open(quad(430, 550, 606, 592, 8), 'open-b'), drawer(quad(249, 585, 425, 671, 8), 'drawer-a'),
      drawer(quad(430, 593, 606, 679, 8), 'drawer-b')]),
    { id: 'cover', name: 'Крышка нижнего ряда', kind: 'worktop', finish: { kind: 'paint', color: '#efece8' },
      planes: [{ face: 'top', quad: [[57, 530], [609, 555], [659, 531], [104, 507]] }] },
  ], relations: [
    contact('unit-low', 'unit-top-a', 'y'), contact('unit-top-a', 'unit-top-b', 'z'),
    contact('floor-left', 'floor-right', 'x'), contact('floor-left', 'cover', 'y'), contact('floor-right', 'cover', 'y'),
    { kind: 'ground', nodeId: 'floor-left' },
  ] } };
}

const brief = 'Нижний ряд шириной 1520 мм, высотой 425 мм, глубина корпуса 380 мм и с фасадами 403 мм. Верхние кубы 320 × 330 × 310 мм.';

describe('assigned dimensions across disconnected photographed casework groups', () => {
  it('constructs a full signed row with physically distinct body depth, face projection and cover', () => {
    const plan = placeCompoundPhotoGroups(observation(), brief, dimensions)!;
    const built = compileCompoundAssembly(plan.input);
    const { nodes, scene } = built;
    expect(built.anchor?.lengthMm).toBe(1520);
    expect(nodes.cover.bounds.min[1]).toBeCloseTo(407, 3);
    expect(nodes.cover.bounds.max).toEqual(expect.arrayContaining([expect.closeTo(1520, 3), expect.closeTo(425, 3), expect.closeTo(403, 3)]));
    for (const id of ['floor-left', 'floor-right']) {
      expect(nodes[id].bounds.min[2]).toBeCloseTo(0, 4);
      expect(nodes[id].bounds.max[2]).toBeCloseTo(403, 3);
      const sides = scene.panels.filter(part => part.moduleId === id && part.role.startsWith('side-'));
      expect(sides).toHaveLength(2);
      expect(sides.every(side => side.min[2] === 23 && side.max[2] === 400)).toBe(true);
      expect(scene.panels.find(part => part.id === id + '/back')?.max[2]).toBe(403);
      expect(scene.panels.some(part => part.id === id + '/top')).toBe(false);
    }
    expect(built.relations.filter(link => link.kind === 'ground')).toHaveLength(2);
    for (const id of ['unit-low', 'unit-top-a', 'unit-top-b']) {
      const { min, max } = nodes[id].bounds;
      expect(max[0] - min[0]).toBeCloseTo(320, 3);
      expect(max[1] - min[1]).toBeCloseTo(330, 3);
      expect(max[2] - min[2]).toBeCloseTo(310, 3);
    }
    expect(nodes['unit-low'].bounds.max[1]).toBeCloseTo(nodes['unit-top-a'].bounds.min[1], 3);
    expect(nodes['unit-top-a'].bounds.max[0]).toBeCloseTo(nodes['unit-top-b'].bounds.min[0], 3);
    expect(nodes['unit-low'].bounds.min[1]).toBeGreaterThan(nodes.cover.bounds.max[1]);
    expect(scene.motions?.map(motion => motion.kind)).toEqual(['door', 'drawer', 'drawer']);
    expect(scene.motionWarnings).toBeUndefined();
    const glb = makeGlb(scene);
    expect([...glbParts(readGlbArtifact(glb))]).toHaveLength(scene.panels.length);
    verifyGlbParts(glb, scene);
    const drawer = scene.motions!.find(motion => motion.kind === 'drawer')!;
    const unrelated = new Set(['floor-left/side-l', 'cover/panel', 'unit-top-a/top']);
    expect([...readGlbTriangles(glb, scene, new Map([[drawer.id, 1]]), unrelated)])
      .toEqual([...readGlbTriangles(glb, scene, new Map(), unrelated)]);
  });

  it.skipIf(!hasB3dExporter)('retains every component and local pose in native readback', () => {
    const plan = placeCompoundPhotoGroups(observation(), brief, dimensions)!;
    const { scene } = compileCompoundAssembly(plan.input);
    verifyB3dParts(exportB3dBytesForTest(scene), scene);
  });

  it('retains the registered cabinet envelope when an implausible refined opening needs the original facade witness', () => {
    const original = observation(), registered = structuredClone(original);
    const section = registered.assembly.nodes.find(node => node.id === 'floor-right')!;
    section.facades![1].quad = quad(430, 550, 606, 557, 8);
    section.facades![3].quad = quad(430, 558, 606, 679, 8);
    const result = placeCompoundPhotoGroups(registered, brief, dimensions, original);
    expect(result).toBeDefined();
    const { scene } = compileCompoundAssembly(result!.input);
    expect(scene.motions?.filter(motion => motion.kind === 'drawer')).toHaveLength(2);
    expect(placeCompoundPhotoGroups(registered, brief, dimensions)).toBeUndefined();
  });

  it('leaves partially scoped assemblies to the ordinary source solver', () => {
    const source = observation();
    source.assembly.nodes.push({ id: 'extra', kind: 'support', name: 'Дополнительная опора', planes: [], finish: { kind: 'metal' } });
    expect(placeCompoundPhotoGroups(source, brief, dimensions)).toBeUndefined();
  });

  it('uses physical case tops and source seams for a capture with a mislabeled stack and merged apertures', async () => {
    const source = observation(), { assembly } = source;
    assembly.nodes = assembly.nodes.filter(node => node.id !== 'cover');
    assembly.relations = assembly.relations.filter(relation => relation.kind !== 'contact' || relation.upperId !== 'cover');
    assembly.relations[0] = contact('unit-low', 'unit-top-a', 'z');
    const low = assembly.nodes.find(node => node.id === 'unit-low')!, cabinet = assembly.nodes.find(node => node.id === 'floor-right')!;
    low.facades = [open(quad(72, 230, 154, 272), 'open-before'), open(quad(72, 272, 154, 316), 'open-after')];
    low.shelves = [{ faceId: 'open-after', edge: [[72, 272], [154, 272]] }];
    cabinet.facades = [open(quad(249, 542, 606, 584, 16), 'combined'), ...cabinet.facades!.filter(face => face.kind === 'drawer')];

    const raster = Buffer.alloc(dimensions.width * dimensions.height, 255);
    const paint = (left: number, top: number, right: number, bottom: number, shade: number) => {
      for (let y = top; y < bottom; y++) raster.fill(shade, y * dimensions.width + left, y * dimensions.width + right);
    };
    paint(64, 225, 162, 323, 70);
    paint(240, 535, 615, 690, 240);
    paint(248, 543, 607, 609, 181);
    paint(421, 548, 430, 594, 248);
    const bytes = await sharp(raster, { raw: { ...dimensions, channels: 1 } }).png().toBuffer();
    const placed = await placeCompoundPhotoGroupsFromPixels(source, brief, dimensions, bytes);
    expect(placed).toBeDefined();
    const { scene, nodes, relations } = compileCompoundAssembly(placed!.input);
    expect(scene.panels.map(part => part.id)).toEqual(expect.arrayContaining(['floor-left/top', 'floor-right/top']));
    expect(placed?.input.nodes.find(node => node.id === 'floor-right')).toMatchObject({ block: { bays: [
      { zones: [{ front: { kind: 'drawers' } }, { front: { kind: 'open' } }] },
      { zones: [{ front: { kind: 'drawers' } }, { front: { kind: 'open' } }] },
    ] } });
    expect(placed?.input.nodes.find(node => node.id === 'unit-low')).toMatchObject({ block: { bays: [
      { zones: [{ front: { kind: 'open' }, shelves: [] }] },
    ] } });
    expect(relations.find(relation => relation.kind === 'contact' && relation.lowerId === 'unit-low')).toMatchObject({ axis: 'y', gapMm: 0 });
    expect(nodes['floor-left'].bounds.max[1]).toBeCloseTo(425, 3);

    paint(72, 272, 154, 282, 174);
    const withShelf = await sharp(raster, { raw: { ...dimensions, channels: 1 } }).png().toBuffer();
    const visible = await readCompoundGroupPixels(source, readCompoundGroupDimensions(source, brief), withShelf, dimensions);
    expect(visible.assembly.nodes.find(node => node.id === 'unit-low')?.facades).toHaveLength(2);
  });
});
