import { expect, it } from 'vitest';
import { buildKitchenLayout } from '../src/kitchen-layout.js';
import { compileWebModel } from '../src/index.js';
import { installKitchenIslandScreen } from '../src/kitchen-island-screen.js';
import { readIslandScreen } from '../src/kitchen-island-screen-optics.js';
import type { GlassQuad } from '../src/kitchen-glazing-optics.js';

it('находит светлую панель с двумя кромками и прилегающей столешницей на обеих сторонах кадра',()=>{
  const width=820,height=700;
  const glazing:GlassQuad=[[280,75],[610,75],[610,161],[280,161]];
  for(const mirror of [false,true]){
    const pixels=new Uint8Array(width*height).fill(91);
    const paint=(left:number,top:number,right:number,bottom:number,color:number)=>{
      for(let y=top;y<bottom;y++)for(let x=left;x<right;x++)pixels[y*width+(mirror?width-1-x:x)]=color;
    };
    paint(156,303,324,378,212);
    const quad=mirror?[...glazing].map(([x,y])=>[width-1-x,y] as const):glazing;
    const bounds=mirror?[quad[1],quad[0],quad[3],quad[2]] as const:glazing;
    const side=mirror?'right':'left';
    expect(readIslandScreen({pixels,width,height},bounds,side)).toBeUndefined();

    paint(78,378,505,398,181);
    paint(83,398,410,590,170);
    const observed=readIslandScreen({pixels,width,height},bounds,side);
    expect(observed?.aspect).toBeGreaterThan(1.6);
    expect(observed?.aspect).toBeLessThan(2.6);
    expect(observed?.heightInIsland).toBeCloseTo(.38,1);

    // A uniform worktop and fascia without the two upper edges do not describe a panel.
    paint(156,303,324,378,91);
    expect(readIslandScreen({pixels,width,height},bounds,side)).toBeUndefined();
  }
});

it.each([0,90,180] as const)('ставит прочитанную панель на остров и проверяет свободный монтаж варочной при yaw %s',yaw=>{
  const {spec}=buildKitchenLayout({name:'Кухня',plans:[
    {id:'island',name:'Остров',kind:'island',origin:[150,0,500],yaw,height:900,depth:815,length:1460,purpose:'Варочная'},
  ]},[{runId:'island',worktop:{materialId:'worktop-quartz-light-20'},modules:[
    {id:'one',name:'Варочная',width:730,kind:'open',equipment:{kind:'cooktop'}},
    {id:'two',name:'Рабочая зона',width:730,kind:'doors'},
  ]}]);
  const base=compileWebModel(spec).scene;
  expect(base.solids?.some(body=>body.role==='island-screen')).toBe(false);
  const fitted=installKitchenIslandScreen(spec,'island',{aspect:1.7,heightInGlazing:.90,fromTall:.45,widthInWorktop:.40,heightInIsland:.39});
  const {scene,glb}=compileWebModel(fitted);
  const pane=scene.solids!.find(part=>part.role==='island-screen')!;
  const surface=scene.panels.find(part=>part.role==='countertop')!;
  expect(pane.min[1]).toBeCloseTo(surface.max[1]);
  expect(pane.max[1]-pane.min[1]).toBeCloseTo(351);
  expect(Math.min(pane.max[0]-pane.min[0],pane.max[2]-pane.min[2])).toBeCloseTo(18);
  expect(scene.solids!.filter(part=>part.role==='appliance-envelope').some(part=>[0,2].every(axis=>
    Math.min(pane.max[axis],part.max[axis])-Math.max(pane.min[axis],part.min[axis])>.15))).toBe(false);
  expect(scene.motions?.some(motion=>motion.tracks.some(track=>track.partIds.includes(pane.id)))).toBe(false);
  expect(glb.subarray(0,4).toString('ascii')).toBe('glTF');
});
