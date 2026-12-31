import {createHash} from 'node:crypto';
import {z} from 'zod';
import {framePoint} from '../../packages/web-model/src/frames.js';
import {nativeChild,nativeValue} from '../../packages/web-model/src/native-artifact.js';
import type {ScenePanel,Vec3} from '../../packages/web-model/src/spec.js';
import type {HardwareDefinition,HardwareInstallation} from '../library/hardware-catalog.js';
import {epsilon,minus,vector} from './joint-native-layout.js';
import {measureClipSites} from './clip-sites.js';
import {measureRailSites} from './rail-sites.js';
import {runnerObjects,runnerMembers,type RunnerSiteContext} from './runner-site-context.js';

const mm=z.number().finite();
const positive=mm.positive();
const side=z.enum(['left','right']);
const label=z.string().min(1).refine(v=>!!v.trim()&&!/[\p{C}\p{Zl}\p{Zp}]/u.test(v));
const shaft={side,diameterMm:positive,depthMm:positive,matched:z.boolean()};
const hook=z.object({...shaft,sideMm:positive,bottomMm:positive}).strict();
const rail=z.object({...shaft,frontMm:mm,heightMm:mm,panelMm:positive,markDiameterMm:mm.nonnegative(),
  axisOffsetMm:mm.nonnegative()}).strict().refine(r=>!r.matched||r.markDiameterMm>0);
const clip=z.object({side,sideMm:mm,frontMm:mm,apertureMm:positive,wallMm:positive,gapMm:mm,onMaterial:z.boolean()}).strict();
const unique=(points:string[])=>new Set(points).size===points.length;
const drawer=z.object({index:z.number().int().safe().nonnegative(),name:label,bottomThicknessMm:positive.optional(),
  clips:z.array(clip),rails:z.array(rail),hooks:z.array(hook)}).strict().refine(d=>
    (!!d.clips.length||!!d.rails.length)&&
    unique(d.clips.map(c=>[c.side,c.sideMm,c.frontMm].join('/')))&&
    unique(d.rails.map(r=>[r.side,r.frontMm,r.heightMm].join('/')))&&
    unique(d.hooks.map(h=>[h.side,h.sideMm,h.bottomMm].join('/'))));
export const runnerSites=z.object({sha256:z.string().regex(/^[a-f0-9]{64}$/u),article:label,
  drawers:z.array(drawer).min(1),notes:z.array(label),releaseAllowed:z.literal(false)}).strict().refine(({drawers})=>
    drawers.every((d,i)=>d.index===i&&d.clips.length===drawers[0].clips.length&&
      d.rails.length===drawers[0].rails.length&&d.hooks.length===drawers[0].hooks.length));
export type RunnerSites=z.infer<typeof runnerSites>;
export type HookReading=z.infer<typeof hook>;

type Input=Pick<RunnerSiteContext,'b3d'|'scene'|'nativeMeshes'|'audit'>&{
  definition:HardwareDefinition&{installation?:HardwareInstallation};
  placements:readonly Pick<RunnerSiteContext,'bindings'|'anchors'>[];
};
type Context=RunnerSiteContext&{objects:ReturnType<typeof runnerObjects>};
const near=(x:number,y:number)=>Math.abs(x-y)<=epsilon;
const same=(a:Vec3,b:Vec3)=>Math.hypot(...minus(a,b))<=epsilon;
const round=(n:number)=>Math.round(n*1e6)/1e6||0;

function check(ok:unknown):asserts ok{
  if(!ok)throw Error('Не удалось сверить установку направляющих и отверстия выбранного ящика.');
}
function panel({scene,bindings}:Context,role:string){
  const found=scene.panels.filter(p=>p.sourcePartId===bindings[role]);
  check(bindings[role]&&found.length===1&&found[0].frame);
  return found[0];
}

function motion({scene,definition}:Context,floor:ScenePanel,rear:ScenePanel){
  check('box'in definition.fit&&floor.groupId&&floor.groupId===rear.groupId);
  const travel=definition.fit.box.travelMm;
  const group=(id:string)=>{
    const tracks=scene.motions?.flatMap(m=>m.tracks.filter(t=>t.partIds.includes(id)).map(t=>({m,t})));
    check(tracks?.length===1);
    const [{m,t}]=tracks;
    check(m.kind==='drawer'&&m.base===0&&!scene.estimatedMotionIds?.includes(m.id)&&
      t.type==='slide'&&same(t.offset,[0,0,-travel]));
    return m;
  };
  const shared=group(floor.id);
  check(group(rear.id)===shared&&shared.id==='import-motion-'+rear.groupId);
  return shared;
}

// У заднего зацепа проверяем отверстие в пласти, а не физическую посадку
// металлического язычка. Совпадения FastID у разных ящиков недостаточно.
function measureHooks({objects,definition,partIds,audit,anchors}:Context,rear:ScenePanel):HookReading[]{
  const frame=rear.frame!;
  const normal=vector(frame.rotation,[0,0,1]);
  check(near(Math.abs(normal[2]),1)&&near(frame.thickness,rear.max[2]-rear.min[2]));
  const group=objects.get(Number(rear.groupId!.slice('b3d-'.length)));
  check(group);
  const children=nativeChild(group.node,'Objs')?.children??[];
  const attached=new Set(children.flatMap(n=>nativeChild(n,'Anim')?[]:nativeChild(n,'Objs')?.children??[]));
  const rows:HookReading[]=[];
  for(const [index,part]of definition.parts.entries()){
    if(part.type!==3001)continue;
    check(part.targets.length===part.record.Holes.length);
    for(const [holeIndex,role]of part.targets.entries()){
      if(role!=='rear')continue;
      const side=part.anchor;
      check((side==='left'||side==='right')&&part.bind==='moving'&&part.travelMm===undefined);
      const anchor=anchors[side],uid=partIds[index],owner=objects.get(uid),h=part.record.Holes[holeIndex];
      const hits=audit.holes.filter(s=>s.ownerId===uid&&s.holeIndex===holeIndex);
      const [hit]=hits;
      const start:Vec3=[h.X,h.Y,h.Z],direction:Vec3=[h.DirX,h.DirY,h.DirZ];
      check(anchor&&owner&&attached.has(owner.node)&&hits.length===1&&hit.status==='matched'&&
        hit.sourceId===rear.sourcePartId&&'b3d-'+hit.panelId===rear.id&&hit.side==='face'&&
        hit.face===(normal[2]>0?'N+':'N-')&&!hit.through&&hit.drillMode===2&&h.DrillMode===2&&
        nativeValue(owner.node,'FastID')===hit.fastId&&near(hit.depthMm,h.Depth)&&near(hit.diameterMm,2*h.Radius)&&
        near(hit.effectiveDepthMm,h.Depth)&&near(hit.entry[2],rear.max[2])&&same(hit.direction,[0,0,-1])&&
        same(vector(owner.world.rotation,direction),hit.direction)&&same(framePoint(owner.world,start),hit.entry));
      const left=rear.max[0]-hit.entry[0],right=hit.entry[0]-rear.min[0],bottom=hit.entry[1]-rear.min[1];
      check((side==='left'?left<right:right<left)&&Math.min(left,right,bottom,rear.max[1]-hit.entry[1])>=h.Radius-epsilon);
      const matched=same(framePoint(anchor,framePoint(part,start)),hit.entry)&&
        same(vector(anchor.rotation,vector(part.rotation,direction)),hit.direction);
      rows.push({side,sideMm:round(side==='left'?left:right),bottomMm:round(bottom),diameterMm:round(hit.diameterMm),
        depthMm:round(hit.depthMm),matched});
    }
  }
  return rows.sort((a,b)=>a.side===b.side?0:a.side==='left'?-1:1);
}

export function measureRunnerSites(input:Input):RunnerSites|undefined{
  const {definition,b3d,placements,audit}=input;
  const {rails,clips}=definition.installation??{};
  if(!rails&&!clips)return;
  const objects=runnerObjects(b3d),members=runnerMembers(objects,definition);
  check(members.length===placements.length&&members.length&&audit.matched===audit.holes.length&&
    (audit.coverage==='checked'||!audit.owners&&!audit.holes.length));
  const used=new Set<string>();
  const drawers=placements.map(({bindings,anchors},index)=>{
    const context:Context={...input,bindings,anchors,objects,partIds:members[index]};
    const floor=panel(context,'bottom'),rear=panel(context,'rear');
    const movement=motion(context,floor,rear);
    check(!used.has(movement.id));
    used.add(movement.id);
    const name=movement.label.replace(/[\s\p{C}]+/gu,' ').trim()||'Ящик '+(index+1);
    return {index,name,bottomThicknessMm:round(floor.frame!.thickness),
      clips:clips?measureClipSites(clips,context):[],rails:rails?measureRailSites(rails,context):[],
      hooks:measureHooks(context,rear)};
  });
  const notes:string[]=[];
  if(!rails)notes.push('В паспорте нет схемы замера боковых профилей.');
  if(!clips)notes.push('В паспорте нет схемы замера проходов в клипсах.');
  if(drawers.some(d=>!d.hooks.length))notes.push('Нет подтверждённых осей под зацепы в задней стенке.');
  if(drawers.some(d=>d.hooks.length))notes.push('Совпадение осей отверстий с картой не подтверждает посадку задних зацепов.');
  notes.push('Сверьте крепёж, доступ инструмента и работу под нагрузкой до изготовления.');
  return runnerSites.parse({sha256:createHash('sha256').update(b3d).digest('hex'),
    article:definition.article,drawers,notes,releaseAllowed:false});
}
