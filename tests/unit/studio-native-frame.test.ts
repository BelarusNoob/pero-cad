import { describe, expect, it } from 'vitest';
import { Quaternion, Vector3 } from 'three';
import { nativeFrame } from '../../studio/kernel/native-frame.js';
import { readbackB3d } from '../../studio/kernel/readback.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import { exportB3dBytesForTest,hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import { parseKernelResult, type KernelScene } from '../../studio/kernel/runtime/result.js';

type Panel=KernelScene['panels'][number];
type XYZ=Panel['min'];

function rectangle(w:number,h:number):NonNullable<Panel['contours']>[0] {
  return [
    {type:'line',start:[0,0],end:[w,0]},
    {type:'line',start:[w,0],end:[w,h]},
    {type:'line',start:[w,h],end:[0,h]},
    {type:'line',start:[0,h],end:[0,0]},
  ];
}

function sample():KernelScene {
  const panel={moduleId:'body',materialId:'oak'};
  const pocket={name:'Выборка',diameter:6,depth:4,face:'min' as const};
  const width=100;
  return {
    units:'mm',name:'Асимметричная сборка',modules:[{id:'body',name:'Корпус'}],
    materials:[{id:'oak',name:'Дуб',color:'#AB8966'},{id:'strip',name:'Шпон',color:'#79532F'}],
    panels:[
      {...panel,id:'front',name:'Фасад',plane:'xy',groupId:'door',min:[-50,10,0],max:[50,110,18],
        contours:[[
          {type:'line',start:[0,0],end:[width,0]},
          {type:'arc',start:[width,0],end:[0,width],center:[0,0],clockwise:false},
          {type:'line',start:[0,width],end:[0,0]},
        ],[{type:'circle',center:[23,48],radius:7}]],
        holes:[{...pocket,center:[16,12]}],
        edges:[{contourIndex:0,segmentIndex:1,materialId:'strip',thickness:.8,width:20}]},
      {...panel,id:'lid',name:'Крышка',plane:'xz',groupId:'tray',min:[10,125,35],max:[110,143,105],
        contours:[rectangle(width,70)],holes:[{...pocket,center:[25,30],face:'max'}],edges:[]},
      {...panel,id:'wall',name:'Боковина',plane:'yz',min:[260,10,0],max:[278,110,70],
        contours:[rectangle(width,70)],edges:[],holes:[
          {...pocket,center:[30,25]},{...pocket,center:[80,30],name:'Изнутри',face:'max'},
        ]},
      {...panel,id:'trim',name:'Накладка',plane:'xy',min:[20,30,40],max:[30,90,80],
        frame:{origin:[20,30,40],rotation:[.5,.5,.5,.5],width:60,height:40,thickness:10},
        contours:[rectangle(60,40)],holes:[{...pocket,center:[10,15]}],edges:[]},
      {...panel,id:'sweep',name:'Гиб',plane:'xy',min:[100,0,80],max:[200,150,180],
        bend:{center:[200,180],outerRadius:100,thickness:16,startDegrees:180,arcDegrees:90},
        holes:[{...pocket,center:[40,60],face:'max'}],edges:[]},
    ],
    solids:[{...panel,id:'leg',name:'Опора',min:[340,18,213],max:[370,32,227],
      frame:{origin:[340,25,220],rotation:[0,Math.SQRT1_2,0,Math.SQRT1_2]},
      geometry:{kind:'turned',profile:rectangle(7,30)}}],
    explicitGroupFrames:true,groups:[
      {id:'door',moduleId:'body',name:'Дверца',rotationMotion:{origin:[-49,10,0],axis:[1,20,3],angleDegrees:84}},
      {id:'tray',moduleId:'body',name:'Лоток',linearMotion:{origin:[50,100,50],delta:[10,5,-70]}},
    ],
  };
}

function attached(frame:NonNullable<Panel['frame']>,point:XYZ) {
  return new Vector3(...point).applyQuaternion(new Quaternion(...frame.rotation)).add(new Vector3(...frame.origin));
}

describe('Стороны изделия при выдаче в БАЗИС',()=>{
  it('учитывает крайние точки панелей и тел, переносит контуры и сохраняет номера сегментов',()=>{
    const source=sample();
    const [front,lid,wall]=nativeFrame(source).panels;
    expect(front.min).toEqual([270,10,0]);
    expect(front.max).toEqual([370,110,18]);
    expect(front.contours![0][1]).toEqual({
      type:'arc',start:[0,0],end:[100,100],center:[100,0],clockwise:true,
    });
    expect(front.contours![1][0]).toMatchObject({center:[77,48],radius:7});
    expect(front.edges).toEqual(source.panels[0].edges);
    expect(front.holes[0]).toMatchObject({center:[84,12],face:'min'});
    expect(lid.holes[0]).toMatchObject({center:[75,30],face:'max'});
    expect(lid.contours![0][0].start).toEqual([100,0]);
    expect(wall.min).toEqual([42,10,0]);
    expect(wall.contours).toEqual(source.panels[2].contours);
    expect(wall.holes).toMatchObject([{center:[30,25],face:'max'},{center:[80,30],face:'min'}]);
  });

  it('каждую копию общего контура отражает ровно один раз',()=>{
    const source=sample();
    const [front]=source.panels;
    source.panels.push({...front,id:'second',min:[100,10,0],max:[200,110,18]});
    const result=nativeFrame(source);
    expect(result.panels[0].contours![0][1]).toMatchObject({start:[0,0],clockwise:true});
    expect(result.panels.at(-1)!.contours).toEqual(result.panels[0].contours);
    expect(front.contours![0][1]).toMatchObject({start:[100,0],clockwise:false});
  });

  it('меняет начало повёрнутой панели и её локальную ось, у точёного тела сохраняет профиль и ось вращения',()=>{
    const source=sample(),copy=nativeFrame(source),trim=copy.panels[3];
    expect(trim.frame?.origin).toEqual([300,90,40]);
    expect(trim.frame?.rotation).toEqual([.5,-.5,-.5,.5]);
    expect(trim.holes[0].center).toEqual([50,15]);
    const tip=attached(trim.frame!,[50,15,4]);
    expect(tip.toArray()).toEqual([296,40,55]);
    const leg=copy.solids![0];
    expect(leg.geometry).toEqual(source.solids![0].geometry);
    expect(leg.min).toEqual([-50,18,213]);
    expect(leg.frame.origin).toEqual([-20,25,220]);
    const axis=new Vector3(0,0,1).applyQuaternion(new Quaternion(...leg.frame.rotation));
    expect(axis.distanceTo(new Vector3(-1,0,0))).toBeLessThan(1e-10);
  });

  it('отражает направление обхода развёртки и центр выборки гиба без смены пласти',()=>{
    const panel=nativeFrame(sample()).panels[4];
    expect(panel.bend).toEqual({center:[120,180],outerRadius:100,thickness:16,startDegrees:-90,arcDegrees:90});
    expect(panel.holes[0].center[0]).toBeCloseTo(50*Math.PI-40,10);
    expect(panel.holes[0].center[1]).toBe(60);
    expect(panel.holes[0].face).toBe('max');
  });

  it('отражает векторы и поворот вокруг произвольной мировой оси при любой доле хода',()=>{
    const source=sample(),groups=nativeFrame(source).groups!;
    expect(groups[1].linearMotion).toEqual({origin:[270,100,50],delta:[-10,5,-70]});
    const old=source.groups![0].rotationMotion!,next=groups[0].rotationMotion!;
    expect(next).toEqual({origin:[369,10,0],axis:[-1,20,3],angleDegrees:-84});
    const move=(point:Vector3,m:typeof old,t:number)=>{
      const pivot=new Vector3(...m.origin);
      return point.clone().sub(pivot).applyAxisAngle(new Vector3(...m.axis).normalize(),
        m.angleDegrees*Math.PI*t/180).add(pivot);
    };
    for(const t of [0,.25,.5,.75,1]){
      const original=move(new Vector3(50,40,0),old,t);
      const actual=move(new Vector3(270,40,0),next,t);
      expect(actual.distanceTo(new Vector3(320-original.x,original.y,original.z))).toBeLessThan(1e-9);
    }
  });

  it('обратимо, не меняет задание, работает для одной асимметричной детали и сцены только из тел',()=>{
    const source=sample(),initial=structuredClone(source);
    const copy=nativeFrame(source);
    expect(parseKernelResult(Buffer.from(JSON.stringify({ok:true,scene:copy}))).scene).toEqual(copy);
    expect(nativeFrame(copy)).toEqual(initial);
    copy.panels[0].edges[0].width=55;
    expect(source).toEqual(initial);
    const emptyPanels={...source,panels:[],groups:undefined,explicitGroupFrames:undefined};
    expect(nativeFrame(emptyPanels).solids![0].frame.origin[0]).toBe(370);
    source.panels.splice(1);
    delete source.solids;
    expect(nativeFrame(source).panels[0].holes[0].center[0]).toBe(84);
  });
});

describe.skipIf(!hasB3dExporter)('Обратное чтение преобразованного B3D',()=>{
  function read(scene:KernelScene) {
    const expected=scene as KernelScene & Scene;
    return readbackB3d(exportB3dBytesForTest(expected),expected);
  }

  it('восстанавливает вход выборки, материал на дуге и ориентацию подвижных групп',()=>{
    const source=sample();
    const before=read(source),after=read(nativeFrame(source));
    expect(after.rotations[0]).toMatchObject({axis:[-1,20,3],angleDegrees:-84});
    expect(after.slides[0]).toMatchObject({delta:[-10,5,-70]});
    for(const part of after.parts) {
      const was=before.parts.find(p=>p.id===part.id)!;
      expect(part.bounds.min[0]).toBeCloseTo(320-was.bounds.max[0],5);
      expect(part.bounds.max[0]).toBeCloseTo(320-was.bounds.min[0],5);
      for(const [i,cut] of part.cuts.entries()){
        const old=was.cuts[i];
        const from=old.entry??old.calculated!.entry;
        const to=cut.entry??cut.calculated!.entry;
        expect(to[0]).toBeCloseTo(320-from[0],5);
        expect(to[1]).toBeCloseTo(from[1],5);
        expect(to[2]).toBeCloseTo(from[2],5);
      }
    }
    const front=after.parts.find(p=>p.id==='front')!;
    expect(front.edges[0].material).toBe('Шпон');
    expect(front.segments[front.edges[0].nativeIndex].type).toBe('arc');
  });

  it('сохраняет сквозную выборку после отражения с дробным сдвигом',()=>{
    const source=sample(),wall=source.panels[2];
    wall.min[0]=238.1;
    wall.max[0]=wall.min[0]+18;
    wall.holes[0].depth=18;
    const value=read(nativeFrame(source));
    expect(value.parts.find(p=>p.id==='wall')!.cuts[0].face).toBeNull();
  });
});
