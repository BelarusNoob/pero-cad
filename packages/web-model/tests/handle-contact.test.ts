import {describe,expect,it} from 'vitest';
import {compileScene} from '../src/scene.js';
import {makeGlb} from '../src/glb.js';
import {checkProductionOverlaps,measureProductionPair} from '../src/production-overlap.js';
import {webSpecSchema} from '../src/spec.js';
import {framePoint} from '../src/frames.js';

describe('Стык ножек скобы с перекладиной',()=>{
  for(const section of ['rectangular','round'])for(const orientation of ['horizontal','vertical']){
    it(section+' / '+orientation+' — прижаты без пересечения, посадка и присадка сохранены',()=>{
      const frontHandle={length:148,centers:128,projection:31,barDiameter:12,barDepth:7,
        postDiameter:10,section,orientation};
      const model=compileScene(webSpecSchema.parse({name:'Фасад',version:1,
        modules:[{id:'m',name:'Тумба',width:530,height:650,depth:420,doors:1,frontHandle}]}));
      const glb=makeGlb(model);
      const bar=model.solids!.find(p=>p.id.endsWith('/bar'))!;
      const posts=model.solids!.filter(p=>p.id.includes('/post-'));
      const front=model.panels.find(p=>p.role==='front')!;
      expect(posts).toHaveLength(2);
      expect(front.holes).toHaveLength(2);
      expect(bar.min[2]).toBeCloseTo(front.min[2]-31,5);
      if(bar.geometry.kind!=='extrusion')throw Error('Для ножек нет плоской посадочной поверхности.');
      const bearing=bar.geometry.contours[0].filter(s=>s.type==='line').map(s=>[
        framePoint(bar.frame,[...s.start,0]),framePoint(bar.frame,[...s.end,0]),
      ]).find(([a,b])=>Math.abs(a[2]-bar.max[2])<1e-6&&Math.abs(b[2]-bar.max[2])<1e-6);
      expect(bearing).toBeDefined();
      const transverse=orientation==='horizontal'?1:0;
      const span=bearing!.map(p=>p[transverse]).sort((a,b)=>a-b);
      expect(span[1]-span[0]).toBeGreaterThan(0);
      for(const post of posts){
        expect(post.frame.origin[transverse]).toBeGreaterThan(span[0]);
        expect(post.frame.origin[transverse]).toBeLessThan(span[1]);
        expect(post.max[2]).toBeCloseTo(front.min[2],5);
        expect(post.min[2]).toBeCloseTo(bar.max[2],5);
        expect(measureProductionPair(model,glb,bar.id,post.id)?.intersectionMm3).toBe(0);
      }
      const axis=orientation==='horizontal'?0:1;
      expect(front.holes[1].center[axis]-front.holes[0].center[axis]).toBeCloseTo(128,5);
      expect(checkProductionOverlaps(model,glb).findings.filter(f=>f.partIds.includes(bar.id))).toHaveLength(0);
    });
  }
});
