import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {readB3dMeshGeometry} from '../../packages/web-model/src/b3d-triangle-mesh.js';
import {requireBodyVolume} from '../../packages/web-model/src/b3d-catalog-body.js';
import {nativeValue} from '../../packages/web-model/src/native-artifact.js';
import {framePoint,identity,multiplyRotation} from '../../packages/web-model/src/frames.js';
import type {Frame,Scene,ScenePanel,Vec2,Vec3} from '../../packages/web-model/src/spec.js';
import type {HardwareDefinition} from '../library/hardware-catalog.js';
import {runnerMembers,runnerObjects,type RunnerSiteContext} from './runner-site-context.js';
import {closedOutline,signedClearance} from './contour-clearance.js';
import {epsilon,inverse,minus,vector} from './joint-native-layout.js';
import {openPassage} from './clip-sites-geometry.js';

const mm=z.number().finite();
const triple=z.tuple([mm,mm,mm]);
const point=z.object({centerMm:triple,normal:triple.refine(v=>Math.abs(Math.hypot(...v)-1)<1e-8),
  apertureMm:mm.positive(),wallMm:mm.positive()}).strict();
const side=z.object({side:z.enum(['left','right']),part:z.number().int().safe().nonnegative(),
  sha256:z.string().regex(/^[a-f0-9]{64}$/u),points:z.array(point).min(1)}).strict();
export const clipProfile=z.object({sides:z.array(side).length(2)}).strict().refine(({sides:[a,b]})=>
  !!a&&!!b&&a.side!==b.side&&a.part!==b.part);
export type ClipProfile=z.infer<typeof clipProfile>;
export type ClipReading={
  side:'left'|'right';sideMm:number;frontMm:number;apertureMm:number;wallMm:number;gapMm:number;onMaterial:boolean;
};

function check(ok:unknown):asserts ok{
  if(!ok)throw Error('Не удалось сверить проходы крепления клипс с сеткой и дном ящика.');
}
const same=(v:Vec3,w:Vec3)=>Math.hypot(...minus(v,w))<=epsilon;
const round=(v:number)=>Math.abs(v)<epsilon?0:Math.round(v*1e6)/1e6;
const up:Vec3=[0,1,0];

function checkedSides(definition:HardwareDefinition,profile:ClipProfile){
  const parsed=clipProfile.safeParse(profile);
  check(parsed.success&&'box'in definition.fit);
  return parsed.data.sides.map(s=>{
    const p=definition.parts[s.part];
    check(p?.type===10000&&p.anchor===s.side&&p.bind==='moving'&&p.travelMm===undefined);
    const raw=Buffer.from(p.triData,'base64'),edges=Buffer.from(p.edges,'base64');
    check(raw.toString('base64')===p.triData&&createHash('sha256').update(raw).digest('hex')===s.sha256);
    // В исходном блоке каждая грань и каждый отрезок занимают не меньше
    // места, чем после декодирования. Лимит чтения задаётся самими записями.
    const mesh=readB3dMeshGeometry({name:'Obj',value:undefined,children:[
      {name:'Type',value:10000,children:[]},{name:'TriData',value:raw,children:[]},
      {name:'Edges',value:edges,children:[]},
    ]},{origin:[0,0,0],rotation:identity},{triangles:raw.length,edgeSegments:edges.length,bytes:raw.length+edges.length});
    requireBodyVolume(mesh);
    for(const [i,point]of s.points.entries()){
      check(same(vector(p.rotation,point.normal),up));
      for(let j=0;j<i;j++){
        const a=framePoint(p,point.centerMm),other=s.points[j],b=framePoint(p,other.centerMm);
        check(Math.hypot(a[0]-b[0],a[2]-b[2])>=(point.apertureMm+other.apertureMm)/2);
      }
      check(openPassage(mesh,point));
    }
    return {s,p,mesh,raw};
  });
}

export function verifyClipProfile(definition:HardwareDefinition,profile:ClipProfile):void{
  checkedSides(definition,profile);
}

function drawerMotion(scene:Scene,id:string,travel:number){
  const tracks=scene.motions?.flatMap(m=>m.tracks.filter(t=>t.partIds.includes(id)).map(t=>({m,t})));
  check(tracks?.length===1);
  const [{m,t}]=tracks;
  check(m.kind==='drawer'&&m.base===0&&!scene.estimatedMotionIds?.includes(m.id)&&
    t.type==='slide'&&same(t.offset,[0,0,-travel]));
  return m;
}

function bottomMaterial(panel:ScenePanel,{audit,scene}:RunnerSiteContext){
  const {frame,holes}=panel,outline=panel.contours?.flat();
  check(frame&&frame.thickness>0&&!panel.bend&&!panel.milling?.length&&outline?.length&&closedOutline(outline)&&
    !scene.importWarnings?.some(w=>w.partId===panel.id));
  const n=vector(frame.rotation,[0,0,1]);
  check(Math.abs(Math.abs(n[1])-1)<epsilon&&Math.abs(panel.max[1]-panel.min[1]-frame.thickness)<epsilon);
  const lower=n[1]>0?'min':'max';
  const drillings=audit.holes.filter(h=>h.status==='matched'&&'b3d-'+h.panelId===panel.id);
  // Контакт определяем на нижней пласти. Выборка с противоположной
  // стороны не делает эту точку пустой, если не прошла плиту насквозь.
  return (pt:Vec3)=>{
    const [x,y]=vector(inverse(frame.rotation),minus(pt,frame.origin));
    const q:Vec2=[x,y];
    if(signedClearance(q,outline)<=epsilon)return false;
    if(holes.some(h=>(h.face===lower||h.depth>=frame.thickness-epsilon)&&
      Math.hypot(x-h.center[0],y-h.center[1])<=h.diameter/2+epsilon))return false;
    return !drillings.some(h=>{
      const delta=minus(pt,h.entry),d=h.direction;
      const along=delta[0]*d[0]+delta[1]*d[1]+delta[2]*d[2];
      return along>=-epsilon&&along<=h.depthMm+epsilon&&
        Math.hypot(delta[0]-along*d[0],delta[1]-along*d[1],delta[2]-along*d[2])<=h.diameterMm/2+epsilon;
    });
  };
}

function sameFrame(a:Frame,b:Frame){
  return same(a.origin,b.origin)&&same(vector(a.rotation,up),vector(b.rotation,up))&&
    same(vector(a.rotation,[1,0,0]),vector(b.rotation,[1,0,0]));
}

export function measureClipSites(profile:ClipProfile,context:RunnerSiteContext):ClipReading[]{
  const {definition,partIds,scene,bindings,nativeMeshes}=context;
  const objects=context.objects??runnerObjects(context.b3d);
  check('box'in definition.fit&&partIds.length===definition.parts.length&&
    runnerMembers(objects,definition).some(ids=>ids.every((uid,i)=>uid===partIds[i])));
  const travel=definition.fit.box.travelMm;
  const floors=scene.panels.filter(p=>p.sourcePartId===bindings.bottom);
  check(bindings.bottom&&floors.length===1);
  const [floor]=floors,material=bottomMaterial(floor,context);
  const motion=drawerMotion(scene,floor.id,travel);
  const result:ClipReading[]=[];
  for(const {s,p,mesh,raw}of checkedSides(definition,profile)){
    const uid=partIds[s.part],node=objects.get(uid),id='b3d-'+uid,anchor=context.anchors[s.side];
    const actual=nativeMeshes.filter(m=>m.id===id);
    check(node&&anchor&&actual.length===1&&drawerMotion(scene,id,travel)===motion);
    const bytes=nativeValue(node.node,'TriData'),body=actual[0];
    check(Buffer.isBuffer(bytes)&&raw.equals(bytes)&&sameFrame(body.frame,node.world)&&sameFrame(body.frame,{
      origin:framePoint(anchor,p.origin),rotation:multiplyRotation(anchor.rotation,p.rotation),
    })&&mesh.primitives.length===body.primitives.length&&mesh.primitives.every((t,i)=>
      isDeepStrictEqual(t.positions,body.primitives[i].positions)));
    for(const point of s.points){
      check(same(vector(body.frame.rotation,point.normal),up));
      const [x,y,z]=framePoint(body.frame,point.centerMm);
      // В БАЗИСе X растёт влево. Отступ относится к своему краю дна, а не
      // к монтажной плоскости стойки. Ось служит для замера, сверления нет.
      result.push({side:s.side,sideMm:round(s.side==='left'?floor.max[0]-x:x-floor.min[0]),
        frontMm:round(z-floor.min[2]),apertureMm:round(point.apertureMm),wallMm:round(point.wallMm),
        gapMm:round(floor.min[1]-y),onMaterial:material([x,floor.min[1],z])});
    }
  }
  return result;
}
