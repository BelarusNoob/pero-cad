import { expect, it } from 'vitest';
import { stretch, type Blank, type Stretch, type XYZ } from '../../studio/kernel/stretch.js';

const zero:XYZ=[0,0,0];
const panel=(id:string,min:XYZ,max:XYZ,plane:Blank['plane'],thickness=18):Blank=>({id,min,max,plane,thickness});
function layout(){
  return [
    panel('floor',[0,0,0],[400,18,300],'xz'),
    panel('left',[0,18,0],[18,218,300],'yz'),
    panel('right',[382,18,0],[400,218,300],'yz'),
    panel('rear',[18,18,288],[382,218,300],'xy',12),
  ];
}

it('меняет размер по трём исходным осям и сохраняет стыки, толщины и исходник',()=>{
  const parts=layout(), origin:XYZ=[1000,30,-100];
  const changes:Stretch[]=[
    {axis:'x',at:100,delta:200},{axis:'x',at:340,delta:-28},
    {axis:'y',at:60,delta:-30},{axis:'z',at:200,delta:60},
  ];
  const result=stretch(parts,origin,changes);
  expect(result.size).toEqual([572,188,360]);
  expect(result.parts).toEqual([
    panel('floor',[1000,30,-100],[1572,48,260],'xz'),
    panel('left',[1000,48,-100],[1018,218,260],'yz'),
    panel('right',[1554,48,-100],[1572,218,260],'yz'),
    panel('rear',[1018,48,248],[1554,218,260],'xy',12),
  ]);
  expect(result.contacts).toHaveLength(5);
  expect(result.contacts).toContainEqual({a:'floor',b:'left',axis:'y',area:18*360});
  expect(result.contacts).toContainEqual({a:'right',b:'rear',axis:'x',area:170*12});
  expect(result).toEqual(stretch(layout(),origin,[...changes].reverse()));
  expect(parts).toEqual(layout());
});

it('при простом переносе сохраняет локальные смещения, не считает касание ребром стыком',()=>{
  const pair=[panel('a',[-100,0,0],[0,18,200],'xz'),panel('b',[0,18,0],[100,36,200],'xz')];
  expect(stretch(pair,[50,-20,1],[])).toEqual({parts:[
    panel('a',[-50,-20,1],[50,-2,201],'xz'),panel('b',[50,-2,1],[150,16,201],'xz'),
  ],contacts:[],size:[200,36,200]});
});

it('отклоняет секущую внутри толщины с указанием конкретной детали',()=>{
  expect(()=>stretch(layout(),zero,[{axis:'x',at:390,delta:1}])).toThrow(/right/);
});

it('не теряет стык при разрезе по общей границе',()=>{
  expect(()=>stretch(layout(),zero,[{axis:'x',at:18,delta:20}])).toThrow(/стык|контакт/i);
});

it('выявляет исходные пересечения даже без правок',()=>{
  const parts=layout();
  parts.push(panel('shelf',[10,80,0],[350,98,280],'xz'));
  expect(()=>stretch(parts,zero,[])).toThrow(/пересеч/i);
});

it('отвергает объёмное пересечение, появившееся после уменьшения зазора',()=>{
  const pair=[panel('a',[0,0,0],[80,18,200],'xz'),panel('b',[100,0,0],[200,18,200],'xz')];
  expect(()=>stretch(pair,zero,[{axis:'x',at:90,delta:-30}])).toThrow(/пересеч/i);
});

it('отклоняет секущую вне исходного узла, неизвестную ось и недопустимые числа',()=>{
  expect(()=>stretch(layout(),zero,[{axis:'x',at:401,delta:-20}])).toThrow(/границ/i);
  expect(()=>stretch(layout(),zero,[{axis:'u',at:200,delta:20} as unknown as Stretch])).toThrow(/секущ/i);
  expect(()=>stretch(layout(),zero,[{axis:'x',at:4,delta:NaN}])).toThrow(/секущ/i);
  expect(()=>stretch(layout(),[0,Infinity,0],[])).toThrow(/перенос/i);
  expect(()=>stretch(layout(),[999999,0,0],[])).toThrow(/координат/i);
  expect(()=>stretch(layout(),zero,[{axis:'x',at:50,delta:-500}])).toThrow(/размер/i);
});

it('не принимает пустой узел, повтор идентификатора или неподтверждённую толщину',()=>{
  expect(()=>stretch([],zero,[])).toThrow(/пуст/i);
  expect(()=>stretch([...layout(),layout()[0]],zero,[])).toThrow(/идентификатор/i);
  expect(()=>stretch([{...layout()[0],thickness:20}],zero,[])).toThrow(/толщин/i);
  expect(()=>stretch([{...layout()[0],plane:'uv'} as unknown as Blank],zero,[])).toThrow(/плоскост/i);
});

it('не допускает сдвиг панели сквозь соседнюю даже без наложения в конце',()=>{
  const pair=[panel('a',[0,0,0],[80,18,200],'xz'),panel('b',[100,0,0],[200,18,200],'xz')];
  expect(()=>stretch(pair,zero,[{axis:'x',at:90,delta:-220}])).toThrow(/порядок/i);
});

it('при погрешности до 0,001 мм сохраняет стык и заданную толщину',()=>{
  const parts=[panel('a',[0,0,0],[80,18.001,200],'xz'),panel('b',[0,18.001,0],[18,120,200],'yz')];
  const result=stretch(parts,[100000,100000,100000],[]);
  expect(result.parts[0].max[1]).toBe(100018);
  expect(result.contacts).toEqual([{a:'a',b:'b',axis:'y',area:18*200}]);
});

it('возвращает новые массивы координат и сохраняет характеристики исходной детали',()=>{
  const source={...layout()[0],role:'shelf',material:'wood'};
  const {parts}=stretch([source],zero,[{axis:'z',at:50,delta:30}]);
  expect(parts[0]).toMatchObject({role:'shelf',material:'wood'});
  parts[0].min[0]=100;
  expect(source.min[0]).toBe(0);
});
