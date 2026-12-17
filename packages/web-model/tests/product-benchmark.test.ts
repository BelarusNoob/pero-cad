import {it,expect} from 'vitest';
import {compileScene} from '../src/scene.js';
import {webSpecSchema} from '../src/spec.js';

it('отдаёт приоритет точности, затем сходству и только потом скорости и расходу',async()=>{
  const {rankProfiles}=await import('../src/product-benchmark.js');
  const a={profile:'a',caseId:'one',geometry:true,reference:true,edits:0,ms:600000,tokens:8000};
  const b={...a,profile:'b',geometry:false,ms:500,tokens:12};
  const c={...a,profile:'c',reference:false,ms:500};
  const rows=[a,b,c,...[a,b,c].map(r=>({...r,caseId:'two'}))];
  expect(rankProfiles(rows,['one','two']).map(r=>r.profile)).toEqual(['a','c','b']);
  expect(rankProfiles([a],['one','two'])).toEqual([]);
  expect(()=>rankProfiles([a,a],['one'])).toThrow();
});

it('отбраковывает правильный внешний габарит с неверными фасадами',async()=>{
  const {checkBenchmark,compareElevation}=await import('../src/product-benchmark.js');
  const scene=compileScene(webSpecSchema.parse({name:'Шкаф',version:1,modules:[
    {id:'m',name:'Шкаф',width:600,height:720,depth:400,shelves:1,doors:2},
  ]}));
  const expected={size:[600,720,400],doors:2,drawers:0,shelves:1,thickness:16};
  expect(checkBenchmark(scene,expected)).toEqual([]);
  expect(checkBenchmark(scene,{...expected,doors:3})).toContain('doors');
  expect(checkBenchmark(scene,{...expected,size:[600,720,401]})).toContain('bounds');
  const bad=structuredClone(scene);
  const side=bad.panels.find(p=>p.role==='side-l')!;
  side.max[0]+=6;
  expect(checkBenchmark(bad,expected)).toContain('stock');
  expect(compareElevation(scene,{frontCentres:[.25,.75]})).toBe(true);
  const door=scene.panels.find(p=>p.role==='front')!;
  door.min[0]+=100;
  expect(compareElevation(scene,{frontCentres:[.25,.75]})).toBe(false);
});
