import { rotateY, yawMatrix } from '@bazis/geometry';
import { Ray, Triangle, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { buildProfiledCabinet } from '../src/casework-profile-construction.js';
import type { ProfiledFront } from '../src/casework-front-relief.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { readGlbTriangles } from '../src/glb-artifact.js';
import { compileWebModel } from '../src/index.js';
import { nativeChild, nativeContour, nativeValue, readNativeArtifact } from '../src/native-artifact.js';
import type { Module, Segment, Vec3 } from '../src/spec.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { verifyGlbParts } from '../src/verify-glb.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

const body = { id: 'rounded-unit', name: 'Радиусная тумба', width: 1140, height: 294, depth: 350,
  x: 110, y: 740, z: 520, yaw: 0 } as const;
const relief: ProfiledFront = { kind: 'drawers', count: 2, arrangement: 'x',
  relief: {rings:3, style:'stepped', corners:'square'},
  pull: {kind:'bar', section:'rectangular', orientation:'horizontal', lengthRatio:.36, finish:'brass'},
  basis: 'Раздельные прямые фасады с тремя замкнутыми поясками.' };
const stock = { board: 'board-enamel-ivory', front: 'front-enamel-ivory' };
const mm = (segment: Segment) => segment.type === 'arc' ? Math.hypot(segment.start[0] - segment.center[0], segment.start[1] - segment.center[1]) : 0;
const placement = (yaw: Module['yaw'] = 0) => ({...body, yaw});
const physical = (spec: ReturnType<typeof buildProfiledCabinet>) => {
  const { scene, glb } = compileWebModel(spec);
  verifyGlbParts(glb, scene);
  const independent = Array.from(readGlbTriangles(glb, scene));
  const nativeBytes = hasB3dExporter ? exportB3dBytesForTest(scene) : undefined;
  if (nativeBytes) verifyB3dParts(nativeBytes, scene);
  expect(scene.motionWarnings ?? []).toEqual([]);
  return {scene, independent, native: nativeBytes ? readNativeArtifact(nativeBytes) : undefined};
};

it('компилирует две неподвижные асимметричные щёки, два ящика, две ручки и шесть поясков в GLB и B3D', () => {
  const signed: Module['frontCorners'] = {radiusMm:64, sides:['left','right'], sideRadiiMm:{left:64,right:109},
    cheekMaterialId:'front-enamel-ivory'};
  const spec = buildProfiledCabinet(placement(), relief, stock,
    'Навесы CAMAR. Направляющие BLUM 2 комплекта. Внутренний ящик ЛДСП. Длина ручки 180 мм.', true, 0, new Set(), signed);
  expect(spec.modules[0].frontCorners).toEqual(signed);
  expect(spec.modules[0].frontHandle?.length).toBe(180);
  const {scene, independent, native} = physical(spec);
  const cheeks = scene.solids!.filter(part => part.role === 'front-corner');
  expect(cheeks).toHaveLength(2);
  expect(cheeks.map(part => part.materialId)).toEqual(['front-enamel-ivory','front-enamel-ivory']);
  const faces = scene.panels.filter(part => part.role === 'drawer-front');
  expect(faces.map(face => [face.min[0]-body.x,face.max[0]-body.x,face.milling?.length])).toEqual([
    [68,545.5,3],[549.5,1027,3],
  ]);
  expect(faces.every(face => face.min[2] === body.z && !face.frame && !face.bend)).toBe(true);
  const [left, right] = cheeks;
  expect([left.max[0]-body.x,right.min[0]-body.x]).toEqual([66,1029]);
  expect(Math.min(...scene.panels.map(part => part.min[1]))).toBe(body.y);
  expect(Math.max(...scene.panels.map(part => part.max[1]))).toBe(body.y + body.height);
  expect(Math.max(...scene.panels.map(part => part.max[2]))).toBe(body.z+body.depth);
  const hangers = scene.solids!.filter(part => /\/hanger-(?:left|right)\/body$/u.test(part.id));
  expect(hangers).toHaveLength(2);
  const boxes = scene.panels.filter(part => part.role === 'drawer');
  expect(hangers.every(hanger=>hanger.min[0]>=left.max[0]+2.99 && hanger.max[0]<=right.min[0]-2.99 &&
    boxes.every(part=>part.min.some((min,axis)=>Math.min(part.max[axis],hanger.max[axis])-Math.max(min,hanger.min[axis])<=.001)))).toBe(true);

  for (const [i, motion] of scene.motions!.entries()) {
    expect(motion.kind).toBe('drawer');
    const move = motion.tracks[0];
    if (move.type !== 'slide') throw Error('В модели нужен прямой ход ящика.');
    expect(move.offset).toEqual([0,0,-300]);
    expect(move.partIds).toContain(faces[i].id);
    expect(move.partIds.filter(id => /-handle\//u.test(id))).toHaveLength(3);
    expect(move.partIds).not.toContain(faces[1-i].id);
    const moving = new Set(motion.tracks.flatMap(track => track.partIds));
    // The lateral separation follows from exported triangles, and is invariant throughout the linear slide.
    const worldX = independent.filter(part => part.partId && moving.has(part.partId)).flatMap(part => part.triangle.map(point => point[0]));
    expect(Math.min(...worldX)).toBeGreaterThan(left.max[0] + 1.9);
    expect(Math.max(...worldX)).toBeLessThan(right.min[0] - 1.9);
  }
  expect(scene.motions).toHaveLength(2);
  const fixed = new Set(cheeks.map(part => part.id));
  const mesh = independent.filter(item => item.partId && fixed.has(item.partId))
    .map(item => new Triangle(...item.triangle.map(point => new Vector3(...point)) as [Vector3,Vector3,Vector3]));
  // Section rays at three angles verify that the perimeter itself is curved throughout the cabinet height.
  for (const [sign,edge,radius] of [[1,body.x,64],[-1,body.x+body.width,109]]) {
    for (const theta of [.23,.62,1.18]) for (const floor of [5,102,body.height-6]) {
      const outward = new Vector3(-sign*Math.cos(theta),0,-Math.sin(theta));
      const origin = new Vector3(edge+sign*radius,body.y+floor,body.z+radius).addScaledVector(outward,radius+10);
      const ray = new Ray(origin,outward.clone().negate());
      const first = Math.min(...mesh.flatMap(t => {const hit=ray.intersectTriangle(t.a,t.b,t.c,false,new Vector3()); return hit?[origin.distanceTo(hit)]:[];}));
      expect(first).toBeGreaterThanOrEqual(9.98);
      expect(first).toBeLessThan(10.35);
    }
  }
  if (native) {
    expect(cheeks.map(part => nativeContour(native.get(part.id)!.node,'Contour').map(mm).filter(Boolean))).toEqual([[64],[109]]);
    for (const face of faces) {
      const base = native.get(face.id)!;
      const cuts = nativeChild(base.node,'Cuts')?.children ?? [];
      const belts = cuts.filter(cut => String(nativeValue(cut,'Sign')).startsWith('PERO_MILLING_V1:belt-'));
      expect(belts).toHaveLength(3);
      expect(belts.every(cut => nativeContour(cut,'Trajectory').length === 4 && nativeContour(cut,'Contour').length >= 5)).toBe(true);
      expect(nativeValue(base.node,'Mat')).toMatch(/эмаль/iu);
    }
  }
});

it('переносит односторонний радиус и раздельные фасады при вертикальной раскладке и повороте модуля', () => {
  const base = {...placement(90),width:670,height:654,depth:361};
  const spec = buildProfiledCabinet(base, {...relief,arrangement:'y'}, stock, 'Два выдвижных ящика.', false, 0, new Set(),
    {radiusMm:83.5,sides:['right']});
  const {scene,native} = physical(spec);
  const shapes = scene.solids!.filter(part => part.role === 'front-corner');
  expect(shapes).toHaveLength(1);
  const wanted = shapes[0];
  expect(wanted.materialId).toBe(stock.board);
  expect(wanted.id).toContain('/round-right');
  if (native) expect(nativeContour(native.get(wanted.id)!.node,'Contour').map(mm).filter(Boolean)).toEqual([83.5]);
  const faces = scene.panels.filter(part => part.role === 'drawer-front');
  const frontX = (point: Vec3) => rotateY([point[0]-base.x,point[1]-base.y,point[2]-base.z],yawMatrix(270))[0];
  for (const panel of faces) {
    expect(Math.min(frontX(panel.min),frontX(panel.max))).toBeCloseTo(2);
    expect(Math.max(frontX(panel.min),frontX(panel.max))).toBeCloseTo(base.width - 83.5 - 4);
    expect(panel.milling).toHaveLength(3);
  }
  expect(faces[1].min[1]-faces[0].max[1]).toBeCloseTo(4);
  expect(scene.motions!.every(motion => motion.tracks[0].type === 'slide' && motion.tracks[0].offset[0]<0)).toBe(true);
});

it('экспортирует две физически раздельные дуги, когда раздельные детали заданы явно', () => {
  const separate: Module['frontCorners'] = { radiusMm: 33, sides: ['right'], separateStock: true };
  const spec = buildProfiledCabinet(placement(), { ...relief, arrangement: 'y' }, stock, '', false, 0, new Set(), separate);
  const { scene, native, independent } = physical(spec);
  const corners = scene.solids!.filter(part => part.role === 'front-corner');
  expect(corners.map(part => part.id)).toEqual([body.id + '/side-r/round-right', body.id + '/corner-stile-right/round-right']);
  const [side, front] = corners;
  expect(side.min[2]).toBeCloseTo(front.max[2]);
  for (const corner of corners) {
    expect(independent.some(triangle => triangle.partId === corner.id)).toBe(true);
    if (native) {
      const radii = nativeContour(native.get(corner.id)!.node, 'Contour').map(mm).filter(Boolean);
      expect(radii).toHaveLength(1);
      expect(radii[0]).toBeCloseTo(33, 6);
    }
  }
  expect(scene.motions?.filter(motion => motion.kind === 'drawer')).toHaveLength(2);
});

it('строит отдельно наблюдавшуюся ширину правой щеки и явно заданный радиус по обычному входу', () => {
  const brief = 'Подвесная тумба 1140 × 294 × 350 мм. Низ на высоте 740 мм от пола. Радиус правого перехода 65 мм.';
  const { spec } = compileFastCasework({ brief, notes:[], layout:{ visualImage:1,sources:[{image:1,role:'appearance'}],accessories:[],
    finishes:{body:stock.board,front:stock.front}, blocks:[{id:'unit',kind:'cabinet',name:body.name,bbox:[80,100,900,689],
      mounting:{support:'wall',evidence:'brief'},
      faces:[{kind:'drawer',count:2,repeat:'x',bbox:[80,110,780,684]}],
      profiledFront:{image:1,regions:[[80,110,780,684]],features:relief},
      frontCorners:{round:true,kind:'front-to-side',radiusMm:65,sides:['right'],evidence:'brief',quote:'Радиус правого перехода 65 мм.',
        photoProfile:{image:1,widthPx:1000,columns:[80,110,780,900]}},
    }] } });
  const actual = spec.modules[0];
  expect(actual).toMatchObject({width:1140,height:294,depth:350,y:740,drawers:2});
  expect(actual.frontCorners).toMatchObject({radiusMm:65,sides:['right'],sideWidthsMm:{right:165}});
  expect(actual.frontCorners?.sideWidthsMm?.left).toBeUndefined();
  const {scene,native} = physical(spec);
  const [corner] = scene.solids!.filter(part=>part.role==='front-corner');
  expect(corner.max[0]-corner.min[0]).toBeCloseTo(165);
  expect(Math.max(...scene.panels.filter(p=>p.role==='drawer-front').map(p=>p.max[0]))).toBeCloseTo(corner.min[0]-2);
  if(native) expect(nativeContour(native.get(corner.id)!.node,'Contour').map(mm).filter(Boolean)).toEqual([65]);
});

it('исключает попадание крепёжных отверстий в пояс после сужения распашных фасадов', () => {
  const wide = {...placement(),width:700,height:654,depth:361};
  const doorProfile = {...relief,kind:'doors'} as const;
  const signed = {radiusMm:63,sides:['left','right']} as Module['frontCorners'];
  const spec = buildProfiledCabinet(wide, doorProfile, stock, '', false, 0, new Set(), signed);
  const {scene} = physical(spec);
  expect(scene.panels.filter(part => part.role === 'front').map(part => [part.milling?.length,part.holes.length])).toEqual([[3,2],[3,2]]);
  expect(scene.motions?.map(motion => motion.kind)).toEqual(['door','door']);
  expect(spec.assumptions.some(value=>value.includes('Межосевое расстояние'))).toBe(true);
  expect(() => buildProfiledCabinet(wide, doorProfile, stock, 'Межосевое расстояние 74 мм.', false, 0, new Set(), signed))
    .toThrow(/пересекает пояс фрезеровки/u);
});

it('возвращает конструктивную ошибку для явно заданных щёк, которые убирают рабочий пролёт', () => {
  expect(() => buildProfiledCabinet({...placement(),width:410}, relief, stock, '', false, 0, new Set(),
    {radiusMm:164,sides:['left','right']})).toThrow(/не хватает места под наблюдаемый рельеф/iu);
  expect(() => buildProfiledCabinet(placement(), relief, stock, '', false, 0, new Set(),
    {radiusMm:500,sides:['left']})).toThrow(/заданный радиус не оставляет рабочего проёма/u);
});
