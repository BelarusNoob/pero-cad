import type { Scene } from './spec.js';
import { axes } from './contours.js';

type Expected={size:number[];doors:number;drawers:number;shelves:number;thickness:number};
export function checkBenchmark(scene: Scene, expected:Expected) {
  const tests={
    bounds:expected.size.length===3&&expected.size.every((n,i)=>Math.abs(n-scene.bounds.max[i]+scene.bounds.min[i])<=.1),
    doors:scene.panels.filter(p=>p.role==='front').length===expected.doors,
    drawers:scene.panels.filter(p=>p.role==='drawer-front').length===expected.drawers,
    shelves:scene.panels.filter(p=>p.role==='shelf').length===expected.shelves,
    opening:(scene.motions??[]).filter(m=>m.kind==='door').length===expected.doors &&
      (scene.motions??[]).filter(m=>m.kind==='drawer').length===expected.drawers,
    hardware:!scene.motionWarnings?.length,
    stock:scene.panels.filter(p=>p.role==='side-l'||p.role==='side-r'||p.role==='side').filter(p=>{
      const axis=axes[p.plane][2];
      const t=p.bend?.thickness??p.frame?.thickness??(p.max[axis]-p.min[axis]);
      return Math.abs(t-expected.thickness)<.01 && scene.materials.find(m=>m.id===p.materialId)?.thickness===expected.thickness;
    }).length===2,
  };
  return Object.entries(tests).filter(([,ok])=>!ok).map(([field])=>field);
}

/** Нормированные оси швов и полок на контрольном фасаде. Критерий один для всех моделей. */
export function compareElevation(scene:Scene,target:{frontCentres?:number[];shelfCentres?:number[]}) {
  const fronts=!!target.frontCentres;
  const expected=target.frontCentres??target.shelfCentres;
  const axis=fronts?0:1;
  const [width,height]=scene.bounds.max.map((v,i)=>v-scene.bounds.min[i]);
  const panels=scene.panels.filter(p=>p.role===(fronts?'front':'shelf'));
  if(!expected?.length||panels.length!==expected.length)return false;
  const centres=panels.map(p=>((p.min[axis]+p.max[axis])/2-scene.bounds.min[axis])/(fronts?width:height)).sort((a,b)=>a-b);
  return centres.every((n,i)=>Math.abs(n-expected[i])<=.025)&&panels.every(p=>fronts?
    Math.abs((p.max[0]-p.min[0])/width-1/expected.length)<=.025&&(p.max[1]-p.min[1])/height>=.95:
    (p.max[0]-p.min[0])/width>=.9);
}

export type BenchmarkResult={profile:string;caseId:string;geometry:boolean;reference:boolean;edits:number;ms:number;tokens:number};
export function rankProfiles(rows:BenchmarkResult[],cases:string[]) {
  const groups=new Map<string,Map<string,BenchmarkResult>>();
  for (const row of rows) {
    const set=groups.get(row.profile)??new Map<string,BenchmarkResult>();
    if(set.has(row.caseId))throw Error('Повтор сценария для '+row.profile);
    set.set(row.caseId,row);groups.set(row.profile,set);
  }
  return [...groups].flatMap(([profile,byCase])=>{
    if(!cases.length||cases.some(key=>!byCase.has(key)))return [];
    const metrics=cases.map(key=>byCase.get(key)!);
    return [{profile,geometry:metrics.filter(m=>m.geometry).length,
      reference:metrics.filter(m=>m.geometry&&m.reference).length,
      edits:metrics.reduce((s,m)=>s+m.edits,0),ms:metrics.reduce((s,m)=>s+m.ms,0),
      tokens:metrics.reduce((s,m)=>s+m.tokens,0)}];
  }).sort((a,b)=>b.geometry-a.geometry||b.reference-a.reference||a.edits-b.edits||a.ms-b.ms||a.tokens-b.tokens);
}
