import { expect, it } from 'vitest';
import { Matrix4, Quaternion, Ray, Vector3 } from 'three';
import { edgeFingerPull } from '../src/edge-recess.js';
import { compileWebModel } from '../src/index.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { reconcilePhotoCaseworkLayout } from '../src/fast-casework-observation.js';
import type { FastPerception } from '../src/fast-perception.js';
import { buildStorageComposition } from '../src/storage-composition.js';
import { webSpecSchema, type Vec3 } from '../src/spec.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

function triangles(bytes: Buffer, requested: ReadonlySet<string>) {
  const jsonEnd = 20 + bytes.readUInt32LE(12), glb = JSON.parse(bytes.toString('utf8', 20, jsonEnd));
  const result: Vector3[] = [];
  function visit(index: number, parent: Matrix4) {
    const n = glb.nodes[index], pose = new Matrix4().compose(new Vector3(...n.translation ?? [0, 0, 0]),
      new Quaternion(...n.rotation ?? [0, 0, 0, 1]), new Vector3(...n.scale ?? [1, 1, 1]));
    const world = pose.premultiply(parent);
    if (requested.has(n.extras?.partId)) for (const primitive of glb.meshes[n.mesh].primitives) {
      const p = glb.accessors[primitive.attributes.POSITION];
      const start = jsonEnd + 8 + glb.bufferViews[p.bufferView].byteOffset;
      for (let i = 0; i < p.count; i++) {
        const offset = start + i * 12;
        result.push(new Vector3(bytes.readFloatLE(offset), bytes.readFloatLE(offset + 4), bytes.readFloatLE(offset + 8))
          .applyMatrix4(world).multiplyScalar(1000));
      }
    }
    for (const child of n.children ?? []) visit(child, world);
  }
  for (const root of glb.scenes[glb.scene].nodes) visit(root, new Matrix4());
  return result;
}

function firstHit(vertices: Vector3[], from: Vec3, direction: Vec3) {
  const ray = new Ray(new Vector3(...from), new Vector3(...direction)), point = new Vector3();
  let hit = Infinity;
  for (let i = 0; i < vertices.length; i += 3)
    if (ray.intersectTriangle(vertices[i], vertices[i + 1], vertices[i + 2], false, point))
      hit = Math.min(hit, point.distanceTo(ray.origin));
  return hit;
}

function nativeRadii(bytes: Buffer) {
  const radii = [];
  let offset = 4;
  for (let i = 0; i < bytes.readUInt32LE(0); i++) {
    const kind = bytes.readUInt8(offset);
    if (kind === 0x12) {
      radii.push(Math.hypot(bytes.readDoubleLE(offset + 17) - bytes.readDoubleLE(offset + 1),
        bytes.readDoubleLE(offset + 25) - bytes.readDoubleLE(offset + 9)));
      offset += 50;
    } else offset += kind === 0x10 ? 33 : 25;
  }
  return radii;
}

it('вынимает вычислимый объём и открывает захват на торец по всей глубине, сохраняя материал позади', () => {
  const cut = edgeFingerPull('left', [120, 240], 100, 18, 8, 50, 'min');
  const { scene, glb } = compileWebModel(webSpecSchema.parse({ version: 1, name: 'Фасад', panels: [{ id: 'leaf', name: 'Дверь', role: 'front',
    plane: 'xy', uSize: 120, vSize: 240, thickness: 20, materialId: 'front-oak-veneer-19', band: true, milling: [cut] }] }));
  const mesh = triangles(glb, new Set(['leaf/panel']));
  expect(firstHit(mesh, [.5, 99, -15], [0, 0, 1])).toBeCloseTo(23, 4);
  expect(firstHit(mesh, [20, 99, -15], [0, 0, 1])).toBeCloseTo(15, 4);
  expect(firstHit(mesh, [.5, 30, -15], [0, 0, 1])).toBeCloseTo(15, 4);
  expect(firstHit(mesh, [-10, 99, 4], [1, 0, 0])).toBeCloseTo(25.12, 4);
  expect(firstHit(mesh, [-10, 99, 10], [1, 0, 0])).toBeCloseTo(10, 4);
  let volume = 0;
  for (let i = 0; i < mesh.length; i += 3) volume += mesh[i].dot(mesh[i + 1].clone().cross(mesh[i + 2])) / 6;
  expect(Math.abs(volume)).toBeCloseTo(120 * 240 * 20 - .84 * 18 * 8 * 100, 0);
  expect(scene.panels[0].edges.map(edge => edge.segmentIndex)).toEqual([0, 1, 2]);
  const invalid = { ...cut, boundary: undefined };
  expect(() => compileWebModel(webSpecSchema.parse({ version: 1, name: 'Фасад', panels: [{ id: 'leaf', name: 'Дверь',
    plane: 'xy', uSize: 120, vSize: 240, thickness: 20, materialId: 'front-oak-veneer-19', milling: [invalid] }] })))
    .toThrow(/фрезеровка выходит на торец/u);
});

it('открывает парные захваты к одному шву и оставляет петли на противоположных рёбрах', () => {
  const { spec } = buildStorageComposition({ name: 'Шкаф', blocks: [{ id: 'case', name: 'Корпус', width: 780, height: 1920, depth: 440,
    finishes: { frontMaterial: 'front-enamel-ivory' }, bays: [{ id: 'b', name: 'Двери', width: 780, zones: [{ id: 'z', name: 'Отсек',
      height: 1920, front: { kind: 'doors', count: 2, pull: { kind: 'recessed', openEdge: 'free', length: 480, width: 22, projection: 8,
        bottomOffset: 150 } } }] }] }] });
  const { scene, glb } = compileWebModel(spec);
  const doors = scene.panels.filter(part => part.role === 'front').sort((a, b) => a.min[0] - b.min[0]);
  expect(doors).toHaveLength(2);
  for (const [i, door] of doors.entries()) {
    const mesh = triangles(glb, new Set([door.id])), edge = i ? door.min[0] : door.max[0], outward = i ? -1 : 1;
    expect(firstHit(mesh, [edge + outward * 1.65, 300, 4], [-outward, 0, 0])).toBeCloseTo(20.13, 4);
    expect(firstHit(mesh, [edge + outward * 1.65, 300, 10], [-outward, 0, 0])).toBeCloseTo(1.65, 4);
    const hinge = scene.motions!.find(motion => motion.tracks.some(track => track.partIds.includes(door.id)))!.tracks[0];
    if (hinge.type !== 'hinge') throw Error('Expected hinged doors');
    expect(hinge.pivot[0]).toBe(i ? door.max[0] : door.min[0]);
    expect(hinge.angleDegrees).toBe(i ? -90 : 90);
  }
  expect(scene.motionWarnings ?? []).toEqual([]);
});

it.each(['зеркальная пара','две правые кромки','разная длина'] as const)('сохраняет руку и сечение от наблюдения до GLB и B3D: %s', shape => {
  const facing = shape !== 'две правые кромки';
  const layout: FastPerception = { visualImage:1,sources:[{image:1,role:'appearance'}],accessories:[],blocks:[{
    id:'cabinet',kind:'cabinet',bbox:[90,100,910,950],dimensions:{widthMm:1240,heightMm:2040,depthMm:480},faces:[
      {kind:'door',bbox:[90,100,498,950],pull:{kind:'recessed',form:'recess',milling:'edge-open',openEdge:'right',bbox:[483,588,498,840]}},
      {kind:'door',bbox:[502,100,910,950],pull:{kind:'recessed',form:'recess',milling:'edge-open',
        openEdge:facing?'left':'right',bbox:[facing?502:895,shape==='разная длина'?660:588,facing?517:910,840]}},
    ],
  }] };
  const grouped=reconcilePhotoCaseworkLayout(layout,'').blocks[0].faces;
  expect(grouped.map(face=>[face.count??1,face.pull?.openEdge])).toEqual(shape==='зеркальная пара'
    ? [[2,'free']] : [[1,'right'],[1,facing?'left':'right']]);
  const {spec}=compileFastCasework({layout,brief:''});
  const {scene,glb}=compileWebModel(spec);
  const doors=scene.panels.filter(panel=>panel.role==='front').sort((a,b)=>a.min[0]-b.min[0]);
  expect(doors).toHaveLength(2);
  const model=hasB3dExporter?exportB3dForTest(scene):undefined;
  const lengths:number[]=[];
  for (const [i,door] of doors.entries()) {
    const cut=door.milling?.[0], span=cut?.path[0];
    if (span?.type!=='line') throw Error('Expected one straight edge cut');
    const left=i===1&&facing, inward=left?1:-1;
    const inside=(left?door.min[0]:door.max[0])+inward*2;
    const other=(left?door.max[0]:door.min[0])-inward*2;
    const y=door.min[1]+(span.start[1]+span.end[1])/2;
    const mesh=triangles(glb,new Set([door.id]));
    expect(firstHit(mesh,[inside,y,door.min[2]-16],[0,0,1])).toBeCloseTo(24,3);
    expect(firstHit(mesh,[other,y,door.min[2]-16],[0,0,1])).toBeCloseTo(16,3);
    const hinge=scene.motions!.find(motion=>motion.tracks.some(track=>track.partIds.includes(door.id)))!.tracks[0];
    expect(hinge).toMatchObject({type:'hinge',pivot:[left?door.max[0]:door.min[0],expect.any(Number),expect.any(Number)]});
    lengths.push(Math.abs(span.end[1]-span.start[1]));
    if (model) {
      const native=model.filter(piece=>child(piece,'Type')?.value===4002 &&
        child(piece,'Params') && child(child(piece,'Params'),'User')?.children.some(property=>
          child(property,'Name')?.value==='PERO_PANEL_ID' && child(property,'Value')?.value===door.id));
      expect(native).toHaveLength(1);
      const route=child(child(native[0],'Cuts').children[0],'Trajectory').value as Buffer;
      expect(Math.sign(route.readDoubleLE(5))).toBe(left?-1:1);
    }
  }
  if (shape==='разная длина') expect(lengths[0]-lengths[1]).toBeGreaterThan(120);
  else expect(lengths[0]).toBeCloseTo(lengths[1],3);
});

const nominal = { width: 920, height: 880, depth: 420 };
const drawers = { kind: 'drawers', count: 4, drawerHeights: [290, 230, 210, 150],
  drawerFrame: { left: 88, right: 88, top: 22, bottom: 0 },
  pull: { kind: 'recessed', openEdge: 'top', length: 560, width: 16, projection: 8 } };

it.each([0, 90] as const)('сохраняет единую истинную дугу корпуса R72 без перекрытия деталей при повороте %s°', yaw => {
  const { spec } = buildStorageComposition({ name: 'Комод', blocks: [{ id: 'case', name: 'Корпус', ...nominal, yaw,
    frontCorners: { radiusMm: 72 }, finishes: { frontMaterial: 'front-oak-veneer-19' },
    bays: [{ id: 'b', name: 'Ящики', width: nominal.width, zones: [{ id: 'bank', name: 'Зона', height: nominal.height, front: drawers }] }] }] });
  const { scene, glb } = compileWebModel(spec);
  const all = [...scene.panels, ...(scene.solids ?? [])];
  const stationary = new Set(all.filter(part => part.role !== 'drawer-front').map(part => part.id));
  expect(scene.panels.filter(part => part.role === 'top' || part.role === 'bottom').every(part =>
    part.contours?.[0].filter(s => s.type === 'arc').length === 2)).toBe(true);
  const radiused = scene.solids!.filter(s => s.role === 'front-corner');
  expect(radiused.length).toBeGreaterThanOrEqual(4);
  for (const piece of radiused) {
    if (piece.geometry.kind !== 'extrusion') throw Error('Expected a radius extrusion');
    for (const arc of piece.geometry.contours[0].filter(s => s.type === 'arc'))
      expect(Math.hypot(arc.start[0] - arc.center[0], arc.start[1] - arc.center[1])).toBeCloseTo(72, 6);
  }
  const world = ([x, y, z]: Vec3): Vec3 => yaw === 0 ? [x, y, z] : [z, y, -x];
  const vertices = triangles(glb, stationary);
  for (const y of [8, 440, 872]) for (const degrees of [185, 192, 203, 214, 225, 236, 247, 255, 265]) {
    const angle = degrees * Math.PI / 180, x = Math.cos(angle), z = Math.sin(angle);
    const distance = firstHit(vertices, world([72 + 82 * x, y, 72 + 82 * z]), world([-x, 0, -z]));
    expect(distance, `${y} mm, ${degrees}°`).toBeGreaterThanOrEqual(9.99);
    expect(distance, `${y} mm, ${degrees}°`).toBeLessThanOrEqual(10.11);
  }
  for (const [i, p] of all.entries()) for (const q of all.slice(i + 1))
    expect(p.min.some((v, axis) => Math.min(p.max[axis], q.max[axis]) - Math.max(v, q.min[axis]) <= .01), p.id + ' / ' + q.id).toBe(true);
  expect(scene.motions?.filter(m => m.kind === 'drawer')).toHaveLength(4);
  expect(scene.panels.filter(p => p.role === 'drawer-front' && p.milling?.[0].boundary === 'edge-open')).toHaveLength(4);
  expect(scene.motionWarnings ?? []).toEqual([]);
  if (hasB3dExporter) {
    const pieces = exportB3dForTest(scene);
    const caps = pieces.filter(object => /Корпус (?:верх|дно)/u.test(String(child(object, 'Name')?.value)));
    expect(caps).toHaveLength(2);
    for (const cap of caps) expect(nativeRadii(child(cap, 'Contour').value as Buffer).map(r => Math.round(r * 1e6) / 1e6)).toEqual([72, 72]);
    const nativeCorner = pieces.filter(object => String(child(object, 'Name')?.value).includes('Радиусный переход'));
    expect(nativeCorner).toHaveLength(radiused.length);
    for (const arc of nativeCorner.flatMap(object => nativeRadii(child(object, 'Contour').value as Buffer))) expect(arc).toBeCloseTo(72, 6);
  }
});

it('сохраняет разные высоты коробок и отдельные верхние фрезеровки по сцене фотографии', () => {
  const upper = { kind: 'recessed', milling: 'edge-open', openEdge: 'top', evidence: 'brief' } as const;
  const layout: FastPerception = { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], accessories: [], blocks: [{
    id: 'dresser', kind: 'cabinet', bbox: [100, 100, 900, 900], dimensions: { widthMm: 840, heightMm: 865, depthMm: 405 },
    frontCorners: { round: true, kind: 'front-to-side', radiusMm: 27, evidence: 'brief' },
    faces: [150, 296, 450, 654].map((top, j) => ({ kind: 'drawer', bbox: [159, top, 841, [296, 450, 654, 899][j]], pull: { ...upper } })),
  }] };
  const { spec } = compileFastCasework({ layout, brief: 'Четыре выдвижных ящика. Фрезерованные захваты по верхней кромке.' });
  const { scene } = compileWebModel(spec);
  expect(spec.modules[0].frontCorners?.radiusMm).toBe(27);
  expect(scene.panels.filter(part => part.role === 'partition')).toHaveLength(0);
  const fronts = scene.panels.filter(part => part.role === 'drawer-front');
  expect(fronts.every(part => part.milling?.[0].boundary === 'edge-open')).toBe(true);
  expect(fronts).toHaveLength(4);
  expect(scene.solids?.filter(part => part.role === 'front-corner').length).toBeGreaterThan(1);
});
