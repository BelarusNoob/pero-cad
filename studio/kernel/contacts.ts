import {readCompoundContactSurfaces} from '../../packages/web-model/src/compound-geometry-mesh.js';
import {glbParts,glbTriangles,readGlbArtifact,type WorldTriangle} from '../../packages/web-model/src/glb-artifact.js';
import type {Scene} from '../../packages/web-model/src/spec.js';

export type ContactReport={
  coverage:'checked'|'partial'|'unavailable';
  examined:number;
  notes:string[];
  pairs:{partIds:[string,string];axis:'x'|'y'|'z';areaMm2:number;gapMm:number}[];
  unconnected:string[];
  islands?:string[][];
};

const axes=['x','y','z'] as const;
const epsilon=1e-6;
type Part=Scene['panels'][number]|NonNullable<Scene['solids']>[number];
const clearance=0.1;

// Для выводов об отделении используем только заведомо разнесённые габариты.
// Близкие детали объединяем даже при касании ребром или в области выреза.
function connections(parts:Part[],scene:Scene){
  const roots=parts.map((_,i)=>i);
  function root(i:number){
    while(roots[i]!==i){roots[i]=roots[roots[i]];i=roots[i];}
    return i;
  }
  function separated(){
    const moving=new Set(scene.motions?.flatMap(motion=>motion.tracks.flatMap(track=>track.partIds)));
    const groups=new Map<number,Part[]>();
    for(const [i,p] of parts.entries()){
      const key=root(i);
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key)!.push(p);
    }
    // Смешанная группа (например, корпус с примкнувшим фасадом) остаётся
    // точкой сравнения, но как изолированный блок её не показываем.
    const stationary=[...groups.values()].filter(group=>group.some(p=>!moving.has(p.id)));
    const fixed=stationary.filter(group=>group.every(p=>!moving.has(p.id)));
    const unconnected=fixed.filter(group=>stationary.length>1&&group.length===1).map(group=>group[0].sourcePartId!);
    const islands=fixed.filter(group=>group.length>1).map(group=>group.map(p=>p.sourcePartId!));
    const multiple=stationary.filter(group=>group.length>1).length>1;
    return {unconnected,...(multiple&&islands.length?{islands}:{})};
  }
  return {join(i:number,j:number){roots[root(i)]=root(j);},separated};
}

// Проверяем размер индекса до материализации мировых треугольников. Одна
// сетка GLB может использоваться во множестве разных экземпляров.
const maxScans=80_000,maxPairs=4096,maxOperations=2_000_000;
type Mesh={count:number;low:number[];high:number[];uncertainLow:boolean[];uncertainHigh:boolean[]};

function extremeFaces(triangles:WorldTriangle[],part:Part):Mesh|undefined{
  const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
  for(const tri of triangles)for(const p of tri)for(let k=0;k<3;k++){
    min[k]=Math.min(min[k],p[k]);
    max[k]=Math.max(max[k],p[k]);
  }
  if(min.some((v,k)=>!(v<max[k])||Math.abs(part.min[k]-v)>.25||Math.abs(part.max[k]-max[k])>.25))return;
  const mesh={count:triangles.length,low:[0,0,0],high:[0,0,0],uncertainLow:[false,false,false],uncertainHigh:[false,false,false]};
  // Плоская хорда цилиндра или гиба может оказаться крайней гранью сетки.
  // Вершина дуги в самой модели при этом дальше. Допускаем только округление Float32.
  for(let k=0;k<3;k++){
    const precision=epsilon+Math.max(Math.abs(min[k]),Math.abs(max[k]))*2**-23;
    mesh.uncertainLow[k]=Math.abs(min[k]-part.min[k])>precision;
    mesh.uncertainHigh[k]=Math.abs(max[k]-part.max[k])>precision;
  }
  // Учитываем только треугольники крайних граней. Геометрический модуль допускает
  // отклонение 0,1 мм, поэтому отдельно исключаем попадание наклонной полоски в этот допуск.
  for(const [a,b,c] of triangles)for(let k=0;k<3;k++){
    const u=(k+1)%3,v=(k+2)%3;
    const projected=(b[u]-a[u])*(c[v]-a[v])-(b[v]-a[v])*(c[u]-a[u]);
    if(Math.abs(projected)<=1e-8)continue;
    const from=Math.min(a[k],b[k],c[k]),to=Math.max(a[k],b[k],c[k]);
    if(to-min[k]<=clearance){
      mesh.low[k]++;
      if(to-min[k]>epsilon)mesh.uncertainLow[k]=true;
    }
    if(max[k]-from<=clearance){
      mesh.high[k]++;
      if(max[k]-from>epsilon)mesh.uncertainHigh[k]=true;
    }
  }
  return mesh;
}

function triangleCounts(glb:Buffer,parts:Part[]){
  if(glb.length<20||glb.length>64*1024*1024||glb.readUInt32LE(12)>8*1024*1024)return;
  const asset=readGlbArtifact(glb);
  if(asset.doc.nodes.length>24_000||asset.doc.scenes[asset.doc.scene??0].nodes.length>24_000||
     asset.doc.nodes.reduce((n,node)=>n+(node.children?.length??0),0)>24_000)return;
  const source=new Map(parts.map(p=>[p.id,p]));
  const counts=new Map<string,Mesh>();
  let total=0;
  for(const entry of glbParts(asset)){
    if(!entry.id||counts.has(entry.id))return;
    let count=0;
    for(const primitive of entry.primitives){
      const size=asset.doc.accessors[primitive.indices??primitive.attributes.POSITION]?.count;
      if(!Number.isSafeInteger(size)||size<3||size%3!==0)return;
      count+=size/3;
      if(count>16_384)return;
    }
    total+=count;
    if(total>120_000)return;
    const part=source.get(entry.id);
    if(!part)return;
    const mesh=extremeFaces([...glbTriangles(asset,entry)],part);
    if(!mesh)return;
    counts.set(entry.id,mesh);
  }
  return counts;
}

function sweep(parts:Part[]){
  let best=0,bestRatio=0;
  for(const axis of axes.keys()){
    let min=Infinity,max=-Infinity,length=0;
    for(const part of parts){
      min=Math.min(min,part.min[axis]);max=Math.max(max,part.max[axis]);
      length+=part.max[axis]-part.min[axis];
    }
    const ratio=(max-min)/length;
    if(ratio>bestRatio){best=axis;bestRatio=ratio;}
  }
  parts.sort((a,b)=>a.min[best]-b.min[best]);
  return best;
}

function missing(note:string):ContactReport{
  return {coverage:'unavailable',examined:0,notes:[note],pairs:[],unconnected:[]};
}

export function measureContacts(scene:Scene,glb:Buffer):ContactReport{
  const count=scene.panels.length+(scene.solids?.length??0);
  if(!count||count>4096)return missing('Состав сборки выходит за пределы проверки.');
  const parts=[...scene.panels,...scene.solids??[]];
  const ids=new Set<string>(),sources=new Set<string>();
  for(const p of parts){
    if(!p.sourcePartId?.trim()||sources.has(p.sourcePartId)||ids.has(p.id))
      return missing('Не удалось однозначно определить детали сборки.');
    ids.add(p.id);
    sources.add(p.sourcePartId);
  }
  const partial=!!(scene.unresolvedB3dFasteners||scene.unresolvedB3dBendThickness||
    scene.unresolvedB3dSectionFill||scene.unresolvedB3dSweepBodies||scene.importWarnings?.length||
    scene.estimatedMotionIds?.length);
  try{
    const counts=triangleCounts(glb,parts);
    if(!counts)return missing('Сетка неполна или превышен предел проверки примыканий.');
    return compare(scene,parts,readCompoundContactSurfaces(scene,glb),counts,partial);
  }catch{return missing('Не удалось проверить поверхности деталей B3D.');}
}

function compare(scene:Scene,parts:Part[],area:ReturnType<typeof readCompoundContactSurfaces>,counts:Map<string,Mesh>,partial:boolean):ContactReport{
  const notes=partial?['Для части модели геометрия или движение не подтверждены.']:[];
  const scanAxis=sweep(parts);
  const groups=connections(parts,scene);
  const pairs:ContactReport['pairs']=[];
  let examined=0,scans=0,work=0,limited=false,uncertain=false;
  check:for(const [i,a] of parts.entries())for(let j=i+1;j<parts.length;j++){
    const b=parts[j];
    if(b.min[scanAxis]-a.max[scanAxis]>clearance)break;
    if(++scans>maxScans){limited=true;break check;}
    const overlap=a.min.map((min,k)=>Math.min(a.max[k],b.max[k])-Math.max(min,b.min[k]));
    if(overlap.some(delta=>delta < -clearance))continue;
    groups.join(i,j);
    for(const [axis,name] of axes.entries()){
      if(Math.abs(overlap[axis])>epsilon||overlap.some((size,k)=>k!==axis&&size<=epsilon))continue;
      const [first,second]=a.min[axis]<b.min[axis]?[a,b]:[b,a];
      const gapMm=second.min[axis]-first.max[axis];
      if(Math.abs(gapMm)>epsilon)continue;
      // Верхняя оценка числа проверок пар треугольников. При обычном
      // контакте только часть сетки лежит на крайней грани.
      const m=counts.get(first.id)!,n=counts.get(second.id)!;
      if(m.uncertainHigh[axis]||n.uncertainLow[axis]){uncertain=true;continue;}
      work+=m.count+n.count+m.high[axis]*n.low[axis];
      if(work>maxOperations || examined>=maxPairs){limited=true;break check;}
      const areaMm2=area(first.id,second.id,axis,1);
      examined++;
      if(areaMm2>0)pairs.push({axis:name,partIds:[first.sourcePartId!,second.sourcePartId!],areaMm2,gapMm:0});
    }
  }
  if(limited){
    notes.push('Достигнут предел проверки пар деталей.');
    partial=true;
  }
  if(uncertain)notes.push('На границе кривой или наклонной поверхности точная площадь не подтверждена.');
  return {coverage:partial||uncertain?'partial':'checked',examined,notes,pairs,...(partial?{unconnected:[]}:groups.separated())};
}
