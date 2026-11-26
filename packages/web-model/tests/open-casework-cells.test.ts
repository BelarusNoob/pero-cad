import { expect, it } from 'vitest';
import { compileFastCasework } from '../src/fast-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import { makeGlb } from '../src/glb.js';
import { compileScene } from '../src/scene.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

type Face = FastPerception['blocks'][number]['faces'][number];
const all:Face['bbox']=[100,100,900,900];
const group=(count:number,repeat?:'x'|'y',bbox=all):Face=>({kind:'open',count,repeat,bbox});

function compiled(faces:Face[],options:{width?:number;height?:number;topTier?:number;photo?:boolean;accessories?:FastPerception['accessories']}={}){
  const layout:FastPerception={visualImage:1,sources:[{image:1,role:options.photo?'appearance':'drawing'}],accessories:options.accessories??[],
    blocks:[{id:'case',name:'Открытые отсеки',kind:'cabinet',bbox:all,dimensions:{widthMm:options.width??900,
      heightMm:options.height??850,depthMm:420,topTierMm:options.topTier},faces}]};
  return compileScene(compileFastCasework({layout,brief:'Шкаф с открытыми ячейками.'}).spec);
}
const shelves=(scene:ReturnType<typeof compiled>)=>scene.panels.filter(p=>p.role==='shelf');
const dividers=(scene:ReturnType<typeof compiled>)=>scene.panels.filter(p=>p.id.includes('-cell-divider-'));

it.each([false,true])('две открытые ячейки по Y дают одну полку и ноль створок, фото %s',photo=>{
  const scene=compiled([group(2,'y')],{photo});
  const [shelf]=shelves(scene);
  expect(shelves(scene)).toHaveLength(1);
  expect(shelf.min[1]).toBe(417);
  expect(shelf.max[1]).toBe(433);
  expect(scene.panels.some(p=>p.role==='front'||p.role==='drawer-front')).toBe(false);
  expect(scene.motions??[]).toHaveLength(0);
  expect(makeGlb(scene).toString('ascii',0,4)).toBe('glTF');
  if(hasB3dExporter){
    const native=exportB3dForTest(scene).filter(p=>child(p,'Name')?.value==='Полка между открытыми ячейками');
    expect(native).toHaveLength(1);
    expect(child(native[0],'Thick').value).toBe(16);
  }
});

it('X-стойки остаются в своём ярусе под полной верхней дверцей',()=>{
  const facade:Face={kind:'door',bbox:[100,100,900,420]};
  const scene=compiled([facade,group(3,'x',[100,420,900,900])],{height:1500,photo:true});
  expect(dividers(scene)).toHaveLength(2);
  for(const d of dividers(scene)) {
    expect(d.min[1]).toBe(16);
    expect(d.max[1]).toBe(900);
    expect(d.max[0]-d.min[0]).toBeCloseTo(16,4);
  }
  expect(scene.panels.filter(p=>p.role==='front')).toHaveLength(1);
  expect(scene.motions?.map(p=>p.kind)).toEqual(['door']);
  expect(shelves(scene)).toHaveLength(0);
});

it.each(['x','y'] as const)('повтор %s сохраняет соседнюю закрытую секцию',axis=>{
  const scene=compiled([{kind:'door',bbox:[100,100,400,900]},group(3,axis,[405,100,900,900])],{width:1200,height:960,photo:true});
  const [door]=scene.panels.filter(p=>p.role==='front');
  expect(scene.motions?.length).toBe(1);
  const parts=axis==='x'?dividers(scene):shelves(scene);
  expect(parts).toHaveLength(2);
  expect(parts.every(p=>p.min[0]>door.max[0])).toBe(true);
});

it('сохраняет проверенные высоты ячеек и материализует совпадающую отметку обувной полки один раз',()=>{
  const scene=compiled([
    group(2,'y'),{kind:'open',bbox:[100,100,900,400],openingCell:true},{kind:'open',bbox:[100,414,900,900],openingCell:true},
  ],{height:1200,photo:true,accessories:[
    {id:'shoe',parentId:'case',kind:'shelf',use:'shoe',projection:'flush',bbox:[100,400,900,414]},
    {id:'same-edge',parentId:'case',kind:'shelf',projection:'flush',bbox:[100,400,900,414]},
  ]});
  expect(shelves(scene).map(p=>p.name)).toEqual(['Обувная полка']);
  expect(shelves(scene)[0].min[1]).toBe(729);
  expect(scene.motions??[]).toHaveLength(0);
});

it.each(['x','y'] as const)('число больше старого лимита строится при достаточной ширине или высоте %s',axis=>{
  const scene=compiled([group(28,axis),group(28,axis)],{width:2400,height:1240});
  expect((axis==='x'?dividers(scene):shelves(scene))).toHaveLength(27);
  expect(scene.motions??[]).toHaveLength(0);
});

it.each(['x','y'] as const)('хранит повтор %s внутри отдельной открытой антресоли',axis=>{
  const scene=compiled([group(3,axis,[100,100,900,500])],{height:1200,topTier:600});
  const parts=axis==='x'?dividers(scene):shelves(scene);
  expect(parts).toHaveLength(2);
  expect(parts.every(p=>p.min[1]>=616&&p.max[1]<=1184)).toBe(true);
  expect(scene.motions??[]).toHaveLength(0);
});

it('без указанной оси строит только единственную физически возможную раскладку',()=>{
  expect(()=>compiled([group(2)])).toThrow(/укажите направление 2 ячеек/iu);
  expect(shelves(compiled([group(3)],{width:100}))).toHaveLength(2);
  expect(()=>compiled([group(28,'x')])).toThrow(/28 ячеек не помещаются/u);
  expect(()=>compiled([group(202,'x')])).toThrow(/допустимых 200 дополнительных панелей/u);
});

it('не создаёт открытый ряд на месте сохранённого закрытого фасада',()=>{
  const door:Face={kind:'door',bbox:[150,150,450,810]};
  expect(()=>compiled([door,group(3,'x')])).toThrow(/ряд накладывается на ранее указанный закрытый фасад/iu);
});
