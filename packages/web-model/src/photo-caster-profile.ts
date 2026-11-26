import { Quaternion, Vector3 } from 'three';
import { rectangle } from './contours.js';
import type { FreeSolid, Segment, Vec2, Vec3 } from './spec.js';

export type HoodedCaster = { diameterMm: number; treadWidthMm: number; axleSpanMm?: number; trailMm: number; plateWidthMm: number;
  coverInsetMm?: number; hoodOuterRadiusMm?: number; cap?: {radiusMm:number; projectionMm:number};
  plateHoles?: {pitchMm:number;diameterMm:number} };
export type VisibleCasterAxle = { xMm: number; zMm: number; directionDeg: number };
type CasterPart = { offset: Vec3; name: string; suffix: string; rotation: Quaternion; geometry: FreeSolid['geometry']; materialId: string };

const rotation = (x:number,y:number,angle:number) => new Quaternion().setFromAxisAngle(new Vector3(x,y,0), angle);
const line = (start:Vec2,end:Vec2):Extract<Segment,{type:'line'}>=>({type:'line',start,end});
const arc = (start:Vec2,end:Vec2,center:Vec2,ccw:boolean):Extract<Segment,{type:'arc'}>=>({type:'arc',start,end,center,clockwise:!ccw});
const roundPoint = (radius:number,angle:number):Vec2=>[radius*Math.cos(angle),radius*Math.sin(angle)];

function treadMeridian(radius:number,tread:number,axleRadius:number,seatDepth:number,cap:HoodedCaster['cap'],reverse:boolean):Segment[] {
  const bevel = Math.min(1.8,tread*.18), offset=cap?.projectionMm??0,length=tread+offset;
  const a:Vec2=[radius-bevel,offset],b:Vec2=[radius,offset+bevel],c:Vec2=[radius,length-bevel],d:Vec2=[radius-bevel,length];
  const capStart:Vec2=[cap?.radiusMm??0,0],capEnd:Vec2=[cap?.radiusMm??0,offset];
  const rim:Vec2=[axleRadius+.12,length],seat:Vec2=[axleRadius+.12,length-seatDepth];
  const loop=[...(cap?[line([0,0],capStart),line(capStart,capEnd),line(capEnd,a)]:[line([0,0],a)]),
    arc(a,b,[radius-bevel,offset+bevel],true),line(b,c),arc(c,d,[radius-bevel,length-bevel],true),
    line(d,rim),line(rim,seat),line(seat,[0,length-seatDepth]),line([0,length-seatDepth],[0,0])];
  if(!reverse)return loop;
  const mirror=([r,z]:Vec2):Vec2=>[r,length-z];
  return loop.map(segment=>segment.type==='arc'?{...segment,start:mirror(segment.start),end:mirror(segment.end),
    center:mirror(segment.center),clockwise:!segment.clockwise}:{...segment,start:mirror(segment.start),end:mirror(segment.end)});
}

function axleCarrier(radius:number,ceiling:number):Segment[] {
  const left:Vec2=[-radius,0],right:Vec2=[radius,0],upperRight:Vec2=[radius*.64,ceiling],upperLeft:Vec2=[-radius*.64,ceiling];
  return [arc(left,right,[0,0],true),line(right,upperRight),line(upperRight,upperLeft),line(upperLeft,left)];
}

function coverSection(inner:number,outer:number):Segment[] {
  const begin=-Math.PI/12,end=Math.PI-begin;
  const a=roundPoint(outer,begin),b=roundPoint(outer,end),c=roundPoint(inner,end),d=roundPoint(inner,begin);
  return [arc(a,b,[0,0],true),line(b,c),arc(c,d,[0,0],false),line(d,a)];
}

/** Build two individual treads, a nonrotating plate and a hood on an offset swivel. All offsets are cabinet-local. */
export function hoodedCasterParts(axle:VisibleCasterAxle, profile:HoodedCaster, mountingHeight:number, fixedPivot?:Vec2) {
  const heading=axle.directionDeg*Math.PI/180, along=[Math.cos(heading),Math.sin(heading)], trailing=[-along[1],along[0]];
  const {diameterMm,treadWidthMm,trailMm,plateWidthMm,cap}=profile;
  const span=profile.axleSpanMm??treadWidthMm;
  const capDepth=cap?.projectionMm??0;
  const radius=diameterMm/2,gap=profile.axleSpanMm===undefined?treadWidthMm*.25:span-treadWidthMm-2*capDepth,
    tread=(span-gap)/2-capDepth;
  const axisPose=rotation(0,1,Math.PI/2-heading),upright=rotation(1,0,-Math.PI/2);
  const pivot:Vec2=fixedPivot??[axle.xMm+trailMm*trailing[0],axle.zMm+trailMm*trailing[1]];
  const atAxle=(offset:number):Vec3=>[axle.xMm+along[0]*offset,radius,axle.zMm+along[1]*offset];
  const plateThickness=Math.min(2.1,plateWidthMm*.062),inner=radius+.7,outer=profile.hoodOuterRadiusMm??inner+2.1;
  const rimStandout=profile.coverInsetMm??Math.min(2.8,tread*.25);
  const stemRadius=Math.min(plateWidthMm*.19,(outer-trailMm)/2),stemY=radius+Math.sqrt(outer**2-trailMm**2)-.8;
  if(![diameterMm,treadWidthMm,span,trailMm,plateWidthMm,rimStandout,outer,axle.xMm,axle.zMm,axle.directionDeg,mountingHeight,
       ...(cap?[cap.radiusMm,capDepth]:[])].every(Number.isFinite)||
     Math.min(radius,tread,plateWidthMm,stemRadius,mountingHeight-plateThickness-stemY)<=0 || gap<=0 || trailMm<0 || trailMm>=outer ||
     outer-inner<1 || profile.hoodOuterRadiusMm!==undefined&&outer>radius*1.3 || radius+outer>=mountingHeight-plateThickness ||
     rimStandout<0||span-2*rimStandout<=0||cap&&(cap.radiusMm<=0||cap.radiusMm>=radius-Math.min(1.8,tread*.18)||capDepth<=0)||
     Math.abs(trailing[0]*trailMm)>plateWidthMm/2 || Math.abs(trailing[1]*trailMm)>plateWidthMm/2)return;
  const hole=profile.plateHoles;
  if(hole&&(![hole.pitchMm,hole.diameterMm].every(Number.isFinite)||hole.diameterMm<2||hole.pitchMm<=hole.diameterMm+1||
     hole.pitchMm+hole.diameterMm+2>plateWidthMm))return;
  const bores=hole?[-1,1].flatMap(x=>[-1,1].map(y=>[{
    type:'circle' as const,center:[(plateWidthMm+x*hole.pitchMm)/2,(plateWidthMm+y*hole.pitchMm)/2] as Vec2,radius:hole.diameterMm/2,
  }])):[];
  const polymer='component-caster-tread',cover='component-caster-housing',metal='metal-stainless';
  const axleRadius=Math.min(5,radius*.19),seatDepth=Math.min(3,tread*.35),bearing=Math.min(11,radius*.44),play=Math.min(.2,gap*.10);
  const parts:CasterPart[]=[
    ...[-span/2,gap/2].map((offset,i):CasterPart=>({offset:atAxle(offset),name:'Колесо '+(i+1),suffix:'wheel-'+(i+1),
      rotation:axisPose,geometry:{kind:'turned',profile:treadMeridian(radius,tread,axleRadius,seatDepth,cap,i===1)},materialId:polymer})),
    {offset:atAxle(-gap/2-seatDepth+.12),name:'Ось колёс роликовой опоры',suffix:'axle',rotation:axisPose,
      geometry:{kind:'revolution',height:gap+2*seatDepth-.24,bottomRadius:axleRadius,topRadius:axleRadius},materialId:metal},
    {offset:atAxle(-gap/2+play),name:'Опора оси роликовой опоры',suffix:'carrier',rotation:axisPose,
      geometry:{kind:'extrusion',height:gap-2*play,contours:[axleCarrier(bearing,outer-.6),[{type:'circle',center:[0,0],radius:axleRadius+.12}]]},materialId:cover},
    {offset:atAxle(-span/2+rimStandout),name:'Дуговой кожух роликовой опоры',suffix:'cover',rotation:axisPose,
      geometry:{kind:'extrusion',height:span-2*rimStandout,contours:[coverSection(inner,outer)]},materialId:cover},
    {offset:[pivot[0],stemY,pivot[1]],name:'Поворотный шток роликовой опоры',suffix:'stem',rotation:upright,
      geometry:{kind:'revolution',height:mountingHeight-stemY-plateThickness,bottomRadius:stemRadius,topRadius:stemRadius},materialId:cover},
    {offset:[pivot[0]-plateWidthMm/2,mountingHeight-plateThickness,pivot[1]+plateWidthMm/2],name:'Монтажная пластина роликовой опоры',
      suffix:'plate',rotation:upright,geometry:{kind:'extrusion',height:plateThickness,contours:[rectangle(plateWidthMm,plateWidthMm),...bores]},materialId:metal},
  ];
  // Only the cylindrical tread touches the floor. The edge radius and
  // the molded hub lower their profile before they reach the outside face.
  const contact=span/2-capDepth-Math.min(1.8,tread*.18);
  return {parts,pivot,contactExtent:[Math.abs(along[0])*contact,Math.abs(along[1])*contact] as const};
}
