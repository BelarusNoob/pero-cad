import {z} from 'zod';
import {framePoint} from '../../packages/web-model/src/frames.js';
import {nativeContour,nativeValue,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import {readB3dMeshGeometry,type B3dMeshBudget} from '../../packages/web-model/src/b3d-triangle-mesh.js';
import type {Frame,Segment,Vec3} from '../../packages/web-model/src/spec.js';
import type {HardwareDefinition} from '../library/hardware-catalog.js';
import {runnerObjects,type RunnerSiteContext} from './runner-site-context.js';

const index=z.number().int().safe().nonnegative();
const mark=z.object({contourPart:index,segment:index}).strict();
const site=z.object({ownerPart:index,holeIndex:index,marks:z.tuple([mark,mark])}).strict();
const side=z.object({side:z.enum(['left','right']),profilePart:index,points:z.array(site).min(1)}).strict();
export const railProfile=z.object({
  sides:z.tuple([side,side]),maxAxisOffsetMm:z.number().finite().nonnegative(),
}).strict().refine(p=>p.sides[0].side!==p.sides[1].side);
export type RailProfile=z.infer<typeof railProfile>;
export type RailReading={
  side:'left'|'right';frontMm:number;heightMm:number;panelMm:number;
  diameterMm:number;depthMm:number;markDiameterMm:number;axisOffsetMm:number;matched:boolean;
};

type Side=RailReading['side'];
type Mark={center:Vec3;diameter:number};
type Body={frame:Frame;primitives:readonly {positions:Float32Array}[]};

const epsilon=.000001;
const close=(a:number,b:number)=>Math.abs(a-b)<epsilon;
const same=(a:Vec3,b:Vec3)=>a.length===3&&a.every((v,k)=>close(v,b[k]));
const mm=(v:number)=>Math.round(v*1e6)/1e6||0;
const direction=(f:Frame,p:Vec3)=>framePoint({origin:[0,0,0],rotation:f.rotation},p);
const role=(s:Side)=>s==='left'?'leftSupport':'rightSupport';
const scalar=(name:string,value:NativeNode['value']):NativeNode=>({name,value,children:[]});

function requireSite(ok:unknown):asserts ok{
  if(!ok)throw Error('Не удалось сопоставить разметку неподвижного профиля и сверления в боковых опорах.');
}

function frame(f:Frame){
  requireSite(f.origin.length===3&&f.origin.every(Number.isFinite)&&f.rotation.length===4&&close(Math.hypot(...f.rotation),1));
  return f;
}

function readMark(segments:Segment[],index:number,f:Frame):Mark{
  const c=segments[index];
  requireSite(c?.type==='circle'&&Number.isFinite(c.radius)&&c.radius>0);
  const normal=direction(frame(f),[0,0,1]);
  requireSite(close(Math.abs(normal[0]),1)&&Math.hypot(normal[1],normal[2])<epsilon);
  return {center:framePoint(f,[...c.center,0]),diameter:2*c.radius};
}

function readBody(part:HardwareDefinition['parts'][number],budget:B3dMeshBudget):Body{
  requireSite(part?.type===10000);
  const children=[scalar('Type',10000),scalar('TriData',Buffer.from(part.triData,'base64')),
    scalar('Edges',Buffer.from(part.edges,'base64'))];
  const geometry=readB3dMeshGeometry({name:'Obj',value:undefined,children},frame(part),budget);
  return {frame:part,primitives:geometry.primitives};
}

// Разметка 8100 не вычитает металл из TriData. Проверяем, что проекции
// ограничивают реальный участок профиля. Луч по центру может попасть в
// просвет, поэтому дополнительно проверяем четыре точки окружности.
// Это не заключение о наличии сквозного отверстия в стальном профиле.
function atProfile(body:Body,axis:Vec3,marks:Mark[],inward:number,work:{remaining:number}){
  const distances=marks.map(m=>(m.center[0]-axis[0])*inward);
  const near=Math.min(...distances),far=Math.max(...distances),radius=marks[0].diameter/2;
  const noise=.00005; // округление координат сеток в Float32, мм
  if(near< -noise||far-near<=noise)return false;
  const probes=[[0,0],[radius,0],[0,radius],[-radius,0],[0,-radius]].map(([u,v])=>
    ({y:axis[1]+u,z:axis[2]+v,low:Infinity,high:-Infinity}));
  for(const {positions:p} of body.primitives){
    requireSite(p.length%9===0&&(work.remaining-=p.length/9)>=0);
    const at=(i:number)=>framePoint(body.frame,[p[i]*1000,p[i+1]*1000,p[i+2]*1000]);
    for(let i=0;i<p.length;i+=9){
      const a=at(i),b=at(i+3),c=at(i+6);
      const u=b[1]-a[1],v=b[2]-a[2],m=c[1]-a[1],n=c[2]-a[2],det=u*n-v*m;
      if(Math.abs(det)<1e-10)continue;
      for(const sample of probes){
        const y=sample.y-a[1],z=sample.z-a[2],s=(y*n-z*m)/det,t=(z*u-y*v)/det;
        if(s< -1e-8||t< -1e-8||s+t>1+1e-8)continue;
        const x=(a[0]-axis[0]+s*(b[0]-a[0])+t*(c[0]-a[0]))*inward;
        if(x<near-noise||x>far+noise)continue;
        sample.low=Math.min(sample.low,x);
        sample.high=Math.max(sample.high,x);
        // Грани должны быть по разные стороны середины двух проекций.
        const center=(near+far)/2;
        if(sample.high-sample.low>noise&&sample.low<center&&sample.high>center)return true;
      }
    }
  }
  return false;
}

function errorMm(axis:Vec3,marks:Mark[]){
  return Math.max(...marks.map(m=>Math.hypot(m.center[1]-axis[1],m.center[2]-axis[2])));
}

function verifiedMarks(definition:HardwareDefinition,profile:RailProfile){
  const {sides,maxAxisOffsetMm}=railProfile.parse(profile);
  const reference=new Map<string,Mark[]>();
  const {parts,fit}=definition;
  requireSite('box'in fit&&fit.supportThicknessMm.length);
  const budget:B3dMeshBudget={triangles:800_000,edgeSegments:120_000,bytes:88*1024*1024};
  const work={remaining:2_000_000},pending=new Set<string>(),used=new Set<string>();
  for(const [i,p]of parts.entries())if(p.type===3001){
    requireSite(p.record.Holes.length===p.targets.length);
    p.targets.forEach((v,j)=>{if(v==='leftSupport'||v==='rightSupport')pending.add(i+'/'+j);});
  }
  const curves=new Map<number,Segment[]>();
  for(const {side,profilePart,points}of sides){
    const fixed=(i:number)=>{
      const p=parts[i];
      requireSite(p?.anchor===side&&p.bind==='fixed'&&p.travelMm===undefined);
      return p;
    };
    const body=readBody(fixed(profilePart),budget);
    const inward=side==='left'?1:-1;
    for(const {ownerPart,holeIndex,marks}of points){
      const p=fixed(ownerPart);
      requireSite(p.type===3001&&pending.delete(ownerPart+'/'+holeIndex)&&p.targets[holeIndex]===role(side));
      const h=p.record.Holes[holeIndex];
      requireSite(h?.DrillMode===2&&Number.isFinite(h.Radius)&&h.Radius>0&&h.Depth>0&&fit.supportThicknessMm.every(t=>t>h.Depth));
      const entry=framePoint(frame(p),[h.X,h.Y,h.Z]);
      requireSite(close(entry[0],0)&&same(direction(p,[h.DirX,h.DirY,h.DirZ]),[-inward,0,0]));
      const pair=marks.map(({contourPart,segment})=>{
        requireSite(!used.has(contourPart+'/'+segment));
        used.add(contourPart+'/'+segment);
        const part=fixed(contourPart);
        requireSite(part.type===8100);
        const segments=curves.get(contourPart)??nativeContour({name:'Obj',value:undefined,
          children:[scalar('Contour',Buffer.from(part.contour,'base64'))]},'Contour',4096);
        curves.set(contourPart,segments);
        return readMark(segments,segment,part);
      });
      requireSite(marks[0].contourPart!==marks[1].contourPart&&close(pair[0].diameter,pair[1].diameter)&&
        pair[0].diameter/2>h.Radius+maxAxisOffsetMm&&errorMm(entry,pair)<=maxAxisOffsetMm+epsilon&&
        atProfile(body,entry,pair,inward,work));
      reference.set(ownerPart+'/'+holeIndex,pair);
    }
  }
  requireSite(!pending.size);
  return reference;
}

export function verifyRailProfile(definition:HardwareDefinition,profile:RailProfile):void{
  verifiedMarks(definition,profile);
}

export function measureRailSites(profile:RailProfile,context:RunnerSiteContext):RailReading[]{
  const {definition,partIds,bindings,anchors,audit,nativeMeshes,scene}=context;
  const reference=verifiedMarks(definition,profile);
  requireSite(partIds.length===definition.parts.length&&new Set(partIds).size===partIds.length&&
    audit.coverage==='checked'&&audit.matched===audit.holes.length);
  const objects=context.objects??runnerObjects(context.b3d);
  const moving=new Set(scene.motions?.flatMap(m=>m.tracks.flatMap(t=>t.partIds)));
  const work={remaining:2_000_000},curves=new Map<number,Segment[]>();
  function actual(i:number,type:number){
    const uid=partIds[i],obj=objects.get(uid);
    requireSite(obj&&nativeValue(obj.node,'Type')===type&&nativeValue(obj.node,'ID')===uid&&!moving.has('b3d-'+uid));
    return obj;
  }
  const rows:RailReading[]=[];
  for(const {side,profilePart,points}of profile.sides){
    const anchor=frame(anchors[side]);
    const targets=scene.panels.filter(p=>p.sourcePartId===bindings[role(side)]);
    const [panel]=targets;
    requireSite(targets.length===1&&panel.frame&&!moving.has(panel.id));
    const thickness=panel.max[0]-panel.min[0],left=side==='left',sign=left?1:-1;
    const plane=left?panel.min[0]:panel.max[0];
    requireSite(thickness>0&&close(panel.frame.thickness,thickness)&&close(anchor.origin[0],plane));
    const n=actual(profilePart,10000),id='b3d-'+partIds[profilePart];
    const found=nativeMeshes.filter(m=>m.id===id);
    const [body]=found,source=definition.parts[profilePart];
    const data=nativeValue(n.node,'TriData');
    requireSite(found.length===1&&body.primitives.length&&source.type===10000&&Buffer.isBuffer(data)&&
      data.equals(Buffer.from(source.triData,'base64'))&&same(body.frame.origin,n.world.origin));
    // Широкая грань может оставаться за кругами даже при сдвиге
    // самого металла. Сверяем монтажный кадр по началу и двум осям.
    const axes:Vec3[]=[[1,0,0],[0,1,0]];
    const placement=same(framePoint(anchor,source.origin),n.world.origin)&&axes.every(axis=>
      same(direction(n.world,axis),direction(anchor,direction(source,axis)))&&
      same(direction(n.world,axis),direction(body.frame,axis)));
    for(const {ownerPart,holeIndex,marks}of points){
      const owner=actual(ownerPart,3001),p=definition.parts[ownerPart];
      requireSite(p.type===3001);
      const h=p.record.Holes[holeIndex];
      const matches=audit.holes.filter(h=>h.ownerId===partIds[ownerPart]&&h.holeIndex===holeIndex);
      const [hit]=matches;
      const start:Vec3=[h.X,h.Y,h.Z];
      // В итоговом B3D ось X направлена влево при взгляде со стороны фасада.
      requireSite(matches.length===1&&hit.status==='matched'&&hit.sourceId===panel.sourcePartId&&
        'b3d-'+hit.panelId===panel.id&&hit.side==='face'&&!hit.through&&hit.drillMode===2&&
        nativeValue(owner.node,'FastID')===hit.fastId&&close(hit.depthMm,h.Depth)&&close(hit.diameterMm,2*h.Radius)&&
        close(hit.entry[0],plane)&&same(hit.direction,[sign,0,0])&&
        same(direction(owner.world,[h.DirX,h.DirY,h.DirZ]),hit.direction)&&
        same(framePoint(owner.world,start),hit.entry)&&same(framePoint(anchor,framePoint(p,start)),hit.entry));
      const pair=marks.map(({contourPart,segment})=>{
        const {node,world}=actual(contourPart,8100);
        const segments=curves.get(contourPart)??nativeContour(node,'Contour',4096);
        curves.set(contourPart,segments);
        return readMark(segments,segment,world);
      });
      const offset=errorMm(hit.entry,pair),markDiameterMm=pair[0].diameter;
      const expected=reference.get(ownerPart+'/'+holeIndex)!;
      const samePlanes=pair.every(({center,diameter},i)=>close(diameter,expected[i].diameter)&&
        close(center[0],framePoint(anchor,expected[i].center)[0]));
      const matched=placement&&samePlanes&&close(markDiameterMm,pair[1].diameter)&&markDiameterMm>hit.diameterMm+2*offset&&
        offset<=profile.maxAxisOffsetMm+epsilon&&atProfile(body,hit.entry,pair,-sign,work);
      rows.push({side,frontMm:mm(hit.entry[2]-panel.min[2]),heightMm:mm(hit.entry[1]-panel.min[1]),
        panelMm:mm(thickness),diameterMm:mm(hit.diameterMm),depthMm:mm(hit.depthMm),
        markDiameterMm:mm(markDiameterMm),axisOffsetMm:mm(offset),matched});
    }
  }
  return rows;
}
