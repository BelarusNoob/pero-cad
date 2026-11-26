import { describe, expect, it } from 'vitest';
import { Ray, Triangle, Vector3 } from 'three';
import { cutDrawerEdgeNotch } from '../src/drawer-edge-notch.js';
import { compileFastCasework } from '../src/fast-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import { makeGlb } from '../src/glb.js';
import { readGlbTriangles } from '../src/glb-artifact.js';
import { addPhotoCasters } from '../src/photo-casters.js';
import { requestedCasterFit } from '../src/photo-caster-instructions.js';
import { compileScene } from '../src/scene.js';
import { freePanelSchema, webSpecSchema } from '../src/spec.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { verifyGlbParts } from '../src/verify-glb.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

describe('Геометрия выемки и роликовых опор', () => {
  it('делает сквозную выемку с заданным расположением и оставляет исходные детали панели', () => {
    const panel = freePanelSchema.parse({ id: 'drawer', name: 'Фасад', plane: 'xy',
      materialId: 'front-sage', uSize: 320, vSize: 144, thickness: 18, role: 'drawer-front' });
    const notch = cutDrawerEdgeNotch(panel, { widthMm: 100, dropMm: 17, centerMm: 158 });
    expect(notch.contours?.[0].filter(segment => segment.type === 'arc')).toHaveLength(4);
    const spec = webSpecSchema.parse({ version: 1, name: 'Проверка выемки', modules: [], panels: [notch] });
    const scene = compileScene(spec), glb = makeGlb(scene);
    const hits = (x: number, y: number) => {
      const ray = new Ray(new Vector3(x, y, -20), new Vector3(0, 0, 1));
      for (const { triangle } of readGlbTriangles(glb)) {
        const face = new Triangle(...triangle.map(point => new Vector3(...point)) as [Vector3, Vector3, Vector3]);
        if (ray.intersectTriangle(face.a, face.b, face.c, false, new Vector3())) return true;
      }
      return false;
    };
    expect(hits(158, 127.2)).toBe(false);
    expect(hits(158, 126.8)).toBe(true);
    expect(hits(106, 143.8)).toBe(true);
    expect(hits(210, 143.8)).toBe(true);
    expect(hits(110, 143.8)).toBe(false);
    expect(hits(206, 143.8)).toBe(false);
    if (hasB3dExporter) expect(() => verifyB3dParts(exportB3dBytesForTest(scene), scene)).not.toThrow();
    expect(() => cutDrawerEdgeNotch(panel, { widthMm: 40, dropMm: 136 })).toThrow(/не оставляет опору/u);
  });

  it.each([0, 90] as const)('ставит четыре физические опоры в уровень пола при повороте %s°', yaw => {
    const spec = webSpecSchema.parse({ version: 1, name: 'Тумба на роликах',
      modules: [{ id: 'body', name: 'Корпус', width: 360, height: 700, depth: 580, y: 60, yaw, drawers: 5 }] });
    const before = compileScene(spec);
    const mounted = addPhotoCasters(spec, before, [{ moduleId: 'body', height: 60 }]);
    const scene = compileScene(mounted);
    const rollers = scene.solids?.filter(part => part.materialId === 'component-caster-tread') ?? [];
    expect(rollers).toHaveLength(8);
    expect(rollers.every(wheel => Math.abs(wheel.min[1]) < 1e-6)).toBe(true);
    const plates = scene.solids!.filter(part => part.name === 'Монтажная пластина роликовой опоры');
    expect(plates.map(plate => Math.round(plate.max[1]))).toEqual([60, 60, 60, 60]);
    expect(scene.bounds.min[1]).toBeCloseTo(0);
    expect(scene.bounds.max[1]).toBeCloseTo(760);
    expect(scene.panels).toEqual(before.panels);
    expect(scene.motions).toEqual(before.motions);
    expect(() => verifyGlbParts(makeGlb(scene), scene)).not.toThrow();
    if (hasB3dExporter) expect(() => verifyB3dParts(exportB3dBytesForTest(scene), scene)).not.toThrow();
  });

  it('собирает одинаковые кожухи с разными поворотами шин и держит площадки на физическом дне',()=>{
    const spec=webSpecSchema.parse({version:1,name:'Передвижной корпус',modules:[{id:'body',name:'Корпус',width:388,height:605,depth:500,y:75,yaw:90}]});
    const before=compileScene(spec),profile={diameterMm:52,treadWidthMm:32,trailMm:17,plateWidthMm:40,
      axleSpanMm:42,coverInsetMm:1.8,hoodOuterRadiusMm:30.4,cap:{radiusMm:22,projectionMm:2.2}};
    const measured={profile,frontAxles:[{xMm:34,zMm:27,directionDeg:-39},{xMm:340,zMm:29,directionDeg:12}] as const};
    const mounted=addPhotoCasters(spec,before,[{moduleId:'body',height:75,measured}]);
    const after=compileScene(mounted),glb=makeGlb(after);
    const covers=after.solids!.filter(part=>part.name.startsWith('Дуговой кожух'));
    const treads=after.solids!.filter(part=>part.materialId==='component-caster-tread');
    expect(covers).toHaveLength(4);
    expect(covers[0].geometry).toEqual(covers[1].geometry);
    expect(covers.every(part=>part.geometry.kind==='extrusion'&&part.geometry.height<profile.axleSpanMm)).toBe(true);
    for(const cover of covers)expect(cover.max[1]).toBeCloseTo(profile.diameterMm/2+profile.hoodOuterRadiusMm,2);
    expect(covers[0].frame.rotation).not.toEqual(covers[1].frame.rotation);
    expect(treads).toHaveLength(8);
    expect(treads.every(part=>part.geometry.kind==='turned'&&Math.abs(part.min[1])<.001&&Math.abs(part.max[1]-52)<.001)).toBe(true);
    const axles=after.solids!.filter(part=>part.name==='Ось колёс роликовой опоры');
    const carriers=after.solids!.filter(part=>part.name==='Опора оси роликовой опоры');
    expect(axles).toHaveLength(4);
    expect(carriers).toHaveLength(4);
    expect(axles[0].frame.rotation).toEqual(treads[0].frame.rotation);
    expect(carriers.every(part=>part.geometry.kind==='extrusion'&&part.geometry.contours.length===2&&part.min[1]>0)).toBe(true);
    expect(after.solids!.filter(part=>part.name.startsWith('Монтажная пластина')).every(part=>Math.abs(part.max[1]-75)<.001)).toBe(true);
    expect(after.panels).toEqual(before.panels);
    verifyGlbParts(glb,after);
    if(hasB3dExporter)verifyB3dParts(exportB3dBytesForTest(after),after);
    const unsupported={...measured,frontAxles:[{xMm:5,zMm:10,directionDeg:-10},measured.frontAxles[1]] as const};
    expect(()=>addPhotoCasters(spec,before,[{moduleId:'body',height:75,measured:unsupported}])).toThrow(/пятно контакта/u);
    const noClearance={...measured,profile:{...profile,hoodOuterRadiusMm:26.2}};
    expect(()=>addPhotoCasters(spec,before,[{moduleId:'body',height:75,measured:noClearance}])).toThrow(/габарит/u);
    const turned=compileScene(addPhotoCasters(spec,before,[{moduleId:'body',height:75,measured:{...measured,rearDirections:[84,-60]}}]));
    expect(turned.solids!.filter(part=>part.name.startsWith('Монтажная пластина')))
      .toEqual(after.solids!.filter(part=>part.name.startsWith('Монтажная пластина')));
    expect(turned.solids!.filter(part=>part.name.startsWith('Дуговой кожух')).slice(2).map(part=>part.frame))
      .not.toEqual(covers.slice(2).map(part=>part.frame));
  });

  it('читает размеры отдельного поворотного узла и двух явно заданных осей без выдуманного положения',()=>{
    const hardware='Ролики: диаметр 52 мм, осевая ширина шин 32 мм, вынос оси 17 мм, сторона площадки 40 мм.';
    const axes='Передний левый ролик: X 34 мм, Z 27 мм, поворот −39°. Передний правый ролик: X 340 мм, Z 29 мм, поворот 12°.';
    expect(requestedCasterFit(hardware)).toBeUndefined();
    expect(requestedCasterFit(hardware+' '+axes)).toMatchObject({profile:{diameterMm:52,treadWidthMm:32,trailMm:17,plateWidthMm:40},
      frontAxles:[{xMm:34,zMm:27,directionDeg:-39},{xMm:340,zMm:29,directionDeg:12}]});
    expect(requestedCasterFit(hardware.slice(0,-1)+', общая осевая ширина пары 45 мм. '+axes)?.profile.axleSpanMm).toBe(45);
    expect(requestedCasterFit(hardware.slice(0,-1)+', наружный радиус кожуха 30,4 мм. '+axes)?.profile.hoodOuterRadiusMm).toBe(30.4);
    expect(requestedCasterFit(hardware.replace('52 мм','около 52 мм')+' '+axes)).toBeUndefined();
  });

  it('сверяет подписанную ширину корпуса с панелями и явно заданную полную ширину со всеми опорами',()=>{
    const layout:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'}],accessories:[],blocks:[{id:'body',kind:'cabinet',
      bbox:[100,100,900,900],faces:[{kind:'drawer',bbox:[100,100,900,300]},
        {kind:'drawer',bbox:[100,300,900,550]},{kind:'drawer',bbox:[100,550,900,900]}]}]};
    const brief='Тумба на роликах. Размер корпуса 420 × 630 × 500 мм. Низ на высоте 70 мм. Фасады вкладные. '+
      'Ролики: диаметр 50 мм, ширина шин 27 мм, вынос оси 17,5 мм, сторона площадки 37 мм. '+
      'Передний левый ролик: X 25 мм, Z 22 мм, поворот -46°. Передний правый ролик: X 380 мм, Z 19 мм, поворот 0°.';
    const made=compileFastCasework({layout,brief,requestText:brief,depthDatum:'closed-panels'}),scene=compileScene(made.spec);
    expect(made.checks).toContainEqual(expect.objectContaining({label:'Ширина корпуса',actual:420}));
    expect(scene.bounds.min[0]).toBeLessThan(-1);
    const closed=brief.replace('Размер корпуса','Размер закрытого корпуса');
    const withClosedBody=compileFastCasework({layout,brief:closed,requestText:closed,depthDatum:'closed-panels'});
    expect(withClosedBody.spec.modules[0]).toMatchObject({width:420,height:630,depth:500,y:70});
    expect(compileScene(withClosedBody.spec).bounds.max[1]).toBe(700);
    const full=brief+' Полная ширина изделия 420 мм.';
    expect(()=>compileFastCasework({layout,brief:full,requestText:full,depthDatum:'closed-panels'})).toThrow(/полная ширина/u);
  });
});
