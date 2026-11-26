import { expect, it } from 'vitest';
import { compileFastCasework } from '../src/fast-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import { makeGlb } from '../src/glb.js';
import { reviewBuiltArtifact } from '../src/review-built-artifact.js';
import { compileScene } from '../src/scene.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { verifyGlbParts } from '../src/verify-glb.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

const full:[number,number,number,number]=[100,100,900,900];
const relief={rings:2,style:'stepped',corners:'rounded'} as const;
const painted='front-enamel-ivory';

function verify(scene:ReturnType<typeof compileScene>) {
  verifyGlbParts(makeGlb(scene),scene);
  if(hasB3dExporter)verifyB3dParts(exportB3dBytesForTest(scene),scene);
}

it.each([430,350])('машинно обрабатывает ящики подвесного корпуса с освещённой нишей глубиной %i мм',depth=>{
  const layout:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'}],blocks:[{
    id:'console',kind:'cabinet',bbox:full,dimensions:{widthMm:1100,heightMm:520,depthMm:depth},
    mounting:{support:'wall',floorElevationMm:800,evidence:'brief'},faces:[
      {kind:'drawer',count:2,repeat:'y',bbox:[100,100,540,900],finish:painted},
      {kind:'open',bbox:[540,100,900,900]},
    ],profiledFront:{image:1,regions:[[100,100,540,900]],features:{kind:'drawers',count:2,arrangement:'y',relief,
      pull:{kind:'bar',section:'round',orientation:'horizontal',lengthRatio:.28,finish:'brass'},basis:'На двух выдвижных фронтах замкнутые пояса.'}},
  }],accessories:[{id:'niche-light',parentId:'console',kind:'light',projection:'flush',bbox:[573,131,877,142]}]};
  const brief='Подвесная консоль, корпус 1100 × 520 × '+depth+' мм, низ корпуса на высоте 800 мм. '+
    'Навесы CAMAR. Направляющие BLUM, 2 комплекта. Ниша с подсветкой 3000 K. Длина ручек 128 мм.';
  const result=compileFastCasework({layout,brief,requestText:brief}),scene=compileScene(result.spec);
  expect(result.spec.modules[0]).toMatchObject({width:1100,height:520,depth,y:800,hanging:{family:'camar'}});
  const facades=scene.panels.filter(panel=>panel.role==='drawer-front');
  expect(facades).toHaveLength(2);
  expect(facades.every(panel=>panel.materialId===painted&&panel.milling?.length===2&&panel.holes.length===2)).toBe(true);
  const moving=scene.motions!.filter(motion=>motion.kind==='drawer');
  expect(moving).toHaveLength(2);
  expect(moving.every(motion=>motion.tracks.some(track=>track.partIds.some(id=>id.endsWith('/solid'))))).toBe(true);
  const rails=scene.solids!.filter(part=>part.name.startsWith('Направляющие BLUM'));
  expect(rails).toHaveLength(12);
  expect(rails.every(part=>!part.sku)).toBe(true);
  const fixed=rails.filter(part=>part.name.includes('неподвижный профиль'));
  const fullStroke=Math.max(...moving.flatMap(motion=>motion.tracks.flatMap(track=>track.type==='slide'?[Math.hypot(...track.offset)]:[])));
  expect(fixed).toHaveLength(4);
  expect(new Set(rails.map(part=>part.groupId)).size).toBe(2);
  expect(fixed.every(part=>part.max[2]-part.min[2]>=fullStroke-.01)).toBe(true);
  expect(fixed.every(part=>part.max[2]<=depth)).toBe(true);
  if(depth===350){
    expect(fullStroke).toBe(300);
    expect(fixed.map(part=>part.max[2]-part.min[2])).toEqual([300,300,300,300]);
    const signed=(addendum:string)=>compileFastCasework({layout,brief:brief+' '+addendum,requestText:brief});
    expect(()=>signed('Длина направляющих 400 мм.')).toThrow(/400 мм не помещаются/iu);
    expect(()=>signed('Нагрузка на ящик 80 кг.')).toThrow(/монтажную карточку.*нагрузкой/iu);
    const explicit=compileScene(signed('Номинальная длина направляющих 300 мм. Ход ящика 250 мм.').spec);
    const tracks=explicit.motions!.filter(motion=>motion.kind==='drawer').flatMap(motion=>motion.tracks);
    expect(tracks.map(track=>track.type==='slide'?Math.hypot(...track.offset):0).sort((a,b)=>a-b)).toEqual([125,125,250,250]);
  }
  expect(scene.solids!.filter(part=>part.role==='handle'&&part.materialId==='metal-brass')).toHaveLength(6);
  const grips=scene.solids!.filter(part=>part.name==='Ручка · перекладина');
  expect(grips.map(part=>Math.round(part.max[0]-part.min[0]))).toEqual([128,128]);
  expect(scene.solids!.some(part=>part.role==='lighting')).toBe(true);
  expect(scene.panels.filter(panel=>panel.role!=='drawer-front').every(panel=>!panel.milling?.length)).toBe(true);
  verify(scene);
});

it('на составном корпусе с цоколем выбирает по рамке одну из двух распашных створок и читает фрезеровку после поворота',async()=>{
  const selected:[number,number,number,number]=[500,100,900,515];
  const layout:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'}],blocks:[{
    id:'body',kind:'cabinet',bbox:full,dimensions:{widthMm:940,heightMm:1320,depthMm:500,plinthMm:80,yaw:270},
    mounting:{support:'plinth',evidence:'brief'},faces:[
      {kind:'door',bbox:[100,100,500,850],finish:'front-graphite',pull:{kind:'bar',form:'projecting',bbox:[440,509,455,690]}},
      {kind:'door',bbox:selected,finish:painted},{kind:'open',bbox:[500,515,900,850]},
    ],profiledFront:{image:1,regions:[[500,100,900,515]],targetFaces:[selected],features:{kind:'doors',count:1,arrangement:'x',relief,
      basis:'На верхней правой дверце два замкнутых фасадных пояса.'}},
  }],accessories:[]};
  const brief='Шкаф с нишей, корпус 940 × 1320 × 500 мм, цоколь 80 мм. Фрезеровка на верхней правой дверце.';
  const ordinary=structuredClone(layout);
  delete ordinary.blocks[0].profiledFront;
  const original=compileScene(compileFastCasework({layout:ordinary,brief,requestText:brief,depthDatum:'closed-panels'}).spec);
  const spec=compileFastCasework({layout,brief,requestText:brief}).spec,scene=compileScene(spec);
  const chosen=scene.panels.find(panel=>panel.role==='front'&&panel.materialId===painted)!;
  expect(chosen.milling?.map(operation=>operation.face)).toEqual(['max','max']);
  expect(scene.panels.filter(panel=>panel.id!==chosen.id)).toEqual(original.panels.filter(panel=>panel.id!==chosen.id));
  expect(scene.solids).toEqual(original.solids);
  expect(scene.motions).toEqual(original.motions);
  expect(scene.panels.find(panel=>panel.role==='plinth')).toBeDefined();
  verify(scene);
  const checked=await reviewBuiltArtifact({text:brief,current:null,history:[],images:[]},
    {kind:'propose',text:brief,spec,caseworkSource:{layout,brief}},scene,makeGlb(scene),{approved:false,alreadyReviewed:false});
  expect(checked.review).toMatchObject({method:'engineering-observations',features:3});
  delete layout.blocks[0].profiledFront!.targetFaces;
  expect(()=>compileFastCasework({layout,brief,requestText:brief})).toThrow(/укажите дверцы с фрезеровкой/iu);
});
