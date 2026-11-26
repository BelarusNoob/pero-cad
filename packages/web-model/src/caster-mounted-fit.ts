import { casterPhotoOutlines, outlineExtent } from './caster-photo-shape.js';
import type { VisibleCasterView } from './caster-mounted-view.js';
import { hoodedCasterParts, type HoodedCaster, type VisibleCasterAxle } from './photo-caster-profile.js';
import type { MeasuredCasterFit } from './photo-casters.js';
import type { Vec2 } from './spec.js';

type MountedBody={width:number;height:number;depth:number;lift:number};
type Row={view:VisibleCasterView;ordinal:0|1;direction:0|1;x:number;y:number;scale:number};
type Pivots=readonly [Vec2,Vec2];
type PositionReview={prior:readonly [VisibleCasterAxle,VisibleCasterAxle]; fresh:ReadonlySet<VisibleCasterView>};
const rad=(angle:number)=>angle*Math.PI/180;
const ordered=(values:number[])=>[...values].sort((a,b)=>a-b);

export function axleAtPivot([x,z]:Vec2, directionDeg:number, trail:number):VisibleCasterAxle {
  return {xMm:x+Math.sin(rad(directionDeg))*trail,zMm:z-Math.cos(rad(directionDeg))*trail,directionDeg};
}

function completes(body:MountedBody,profile:HoodedCaster,pivots:Pivots,axles:readonly VisibleCasterAxle[]) {
  const half=profile.plateWidthMm/2;
  return axles.every((axle,i)=>{
    const mounted=hoodedCasterParts(axle,profile,body.lift),[x,z]=pivots[i];
    if(!mounted||x<half||x>body.width-half||z<half||z>body.depth-half)return false;
    const [dx,dz]=mounted.contactExtent;
    return axle.xMm>=dx&&axle.xMm+dx<=body.width&&axle.zMm>=dz&&axle.zMm+dz<=body.depth;
  });
}

function sampleRows(views:readonly VisibleCasterView[]) {
  const evidence:{row:Row;held:boolean}[]=[];
  for(const view of views){
    const front=view.camera.frame;
    const height=(Math.hypot(front[0][0]-front[3][0],front[0][1]-front[3][1])+
      Math.hypot(front[1][0]-front[2][0],front[1][1]-front[2][1]))/2;
    const scale=Math.max(2.1,height*.011);
    view.wheels.forEach((scans,index)=>scans.forEach(({left,right,y},i)=>{
      const ordinal=index===0?0:1;
      if(left!==undefined)evidence.push({row:{view,ordinal,direction:0,x:left,y,scale},held:i%3===1});
      if(right!==undefined)evidence.push({row:{view,ordinal,direction:1,x:right,y,scale},held:i%3===1});
    }));
  }
  return evidence;
}

/** An upright case and the observed original pads constrain the two independently rotating front forks. */
export function fitMountedCastors(body:MountedBody,base:HoodedCaster,old:Pivots,views:readonly VisibleCasterView[], diameterKnown=false,
  positionReview?:PositionReview):MeasuredCasterFit|undefined {
  if(!views.length||base.axleSpanMm===undefined||base.hoodOuterRadiusMm===undefined||base.coverInsetMm===undefined)return;
  const marks=sampleRows(views),fit=marks.filter(mark=>!mark.held).map(mark=>mark.row),check=marks.filter(mark=>mark.held).map(mark=>mark.row);
  if(fit.length<15||check.length<8)return;
  const diameter=base.diameterMm;
  const start=[old[0][0],old[0][1],positionReview?.prior[0].directionDeg??-35,old[1][0],old[1][1],
    positionReview?.prior[1].directionDeg??-15,base.axleSpanMm,base.coverInsetMm,base.hoodOuterRadiusMm,diameter];
  const windows=[diameter*.64,diameter*.68,95,diameter*.64,diameter*.68,95,diameter*.34,diameter*.052,diameter*.072,diameterKnown?0:diameter*.022];
  const steps=[6,6,17,6,6,17,6,1.2,1.25,1.5];
  function configuration(parameters:number[]) {
    const [x0,z0,b0,x1,z1,b1,axleSpanMm,coverInsetMm,hoodOuterRadiusMm,diameterMm]=parameters;
    const profile=positionReview?base:
      {...base,axleSpanMm,coverInsetMm,hoodOuterRadiusMm,diameterMm,treadWidthMm:base.treadWidthMm+axleSpanMm-base.axleSpanMm!};
    const pivots:Pivots=[[x0,z0],[x1,z1]];
    const axles:[VisibleCasterAxle,VisibleCasterAxle]=[axleAtPivot(pivots[0],b0,profile.trailMm),axleAtPivot(pivots[1],b1,profile.trailMm)];
    if(x0>x1||!completes(body,profile,pivots,axles))return;
    return {profile,axles};
  }
  function residuals({profile,axles}:NonNullable<ReturnType<typeof configuration>>,rows:readonly Row[]) {
    const outlines=views.map(view=>axles.map(axle=>casterPhotoOutlines(view.camera.project,profile,axle,body.lift)));
    return rows.map(row=>{
      const bounds=outlineExtent(outlines[views.indexOf(row.view)][row.ordinal],row.y,0);
      return bounds?Math.abs(row.x-bounds[row.direction])/row.scale:4;
    });
  }
  const cost=(value:number)=>value<=1?value**2:2*value-1;
  function score(parameters:number[]) {
    const trial=configuration(parameters);
    if(!trial)return Infinity;
    const errors=residuals(trial,fit);
    return errors.reduce((sum,error)=>sum+cost(error),0)/errors.length+
      .006*parameters.reduce((sum,value,i)=>sum+((value-start[i])/(windows[i]||1))**2,0);
  }
  let best=start,loss=score(start);
  // This explores mirrored physical swivel headings against both originals, within the available fixing surface.
  for(const angles of [[-65,-40],[-51,-6],[-34,30],[23,-18],[43,24],[55,40]]){
    const value=[...start];value[2]=angles[0];value[5]=angles[1];
    const result=score(value);if(result<loss){best=value;loss=result;}
  }
  const axes=positionReview?[0,3,1,4,2,5]:[0,3,1,4,2,5,6,7,8,9];
  for(const factor of [1,.65,.42,.21])for(const axis of axes)for(const sign of [-1,1]){
    const candidate=[...best];candidate[axis]+=steps[axis]*factor*sign;
    if(Math.abs(candidate[axis]-start[axis])>windows[axis])continue;
    const result=score(candidate);if(result<loss){best=candidate;loss=result;}
  }
  const result=configuration(best);
  if(!result||!Number.isFinite(loss)||loss>1.45)return;
  const held=ordered(residuals(result,check));
  if(held[Math.floor(held.length*.66)]>1.35||held.filter(error=>error<=2).length<held.length*.70)return;
  if(positionReview){
    const prior=configuration(start);
    const fresh=check.filter(row=>positionReview.fresh.has(row.view));
    const original=views.filter(view=>!positionReview.fresh.has(view));
    if(!prior||fresh.length<8||!original.length||[0,1].some(i=>fresh.filter(row=>row.ordinal===i).length<3))return;
    const error=(model:NonNullable<ReturnType<typeof configuration>>,rows:readonly Row[])=>
      Math.sqrt(residuals(model,rows).reduce((sum,value)=>sum+value**2,0)/rows.length);
    const before=error(prior,fresh),after=error(result,fresh);
    if(before-after<.15||after>before*.82||original.some(view=>{
      const rows=check.filter(row=>row.view===view);
      return rows.length<4||error(result,rows)>.15+error(prior,rows);
    }))return;
  }
  return {profile:result.profile,frontAxles:result.axles};
}
