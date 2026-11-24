import { compileScene } from './scene.js';
import { buildStorageComposition } from './storage-composition.js';

type Placement = {partId:string;axis:'x'|'y'|'z';face:'min'|'center'|'max';value:number};

/** Solve a millimetre parameter from an actual CAD face. This also handles offsets relative to moving parents. */
export function alignStorageParameter(candidate: unknown, parent: Record<string, unknown>, key: string, placement: Placement) {
  const scalarFields=['x','y','z','width','height','depth','length','thickness','projection','spacing','bottomOffset','edgeOffset','frontHeight'];
  if (!scalarFields.includes(key)) throw Error('Для привязки требуется линейный размер или координата в миллиметрах.');
  const original=parent[key];
  const axis={x:0,y:1,z:2}[placement.axis];
  const at=(value:number) => {
    parent[key]=value;
    const {spec}=buildStorageComposition(candidate);
    const scene=compileScene(spec), parents=new Map((scene.groups??[]).map(g=>[g.id,g.parentId]));
    const parts=[...scene.panels,...(scene.solids??[])].filter(p=>{
      if(p.id===placement.partId || p.id===placement.partId+'/panel' || p.id===placement.partId+'/solid' || p.moduleId===placement.partId) return true;
      for(let group=p.groupId;group;group=parents.get(group)) if(group===placement.partId) return true;
      return false;
    });
    if(!parts.length) throw Error('Для привязки отсутствует деталь '+placement.partId+'.');
    const min=parts.reduce((v,p)=>Math.min(v,p.min[axis]),Infinity);
    const max=parts.reduce((v,p)=>Math.max(v,p.max[axis]),-Infinity);
    return placement.face==='min' ? min : placement.face==='max' ? max : (min+max)/2;
  };
  // A fit is accepted only after the full rebuild puts the same real face at the requested location.
  try {
    const seeds=typeof original==='number' ? [original] : [0,1,parent.height].filter((v):v is number=>typeof v==='number');
    for(const seed of seeds) {
      let start:number;
      try {start=at(seed);} catch {continue;}
      if(Math.abs(start-placement.value)<=.05) return;
      for(const delta of [1,-1]) {
        try {
          const gradient=(at(seed+delta)-start)/delta;
          if(Math.abs(gradient)<1e-6) continue;
          const solved=Math.round((seed+(placement.value-start)/gradient)*1000)/1000;
          if(Math.abs(at(solved)-placement.value)<=.05) return;
        } catch { /* Another probe may be possible at a physical limit. */ }
      }
    }
    throw Error('Указанный параметр не позволяет совместить грань '+placement.partId+' с отметкой '+placement.value+' мм.');
  } catch (error) {
    if(original===undefined) delete parent[key]; else parent[key]=original;
    throw error;
  }
}
