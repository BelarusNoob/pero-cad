import { describe, expect, it } from 'vitest';
import { axleAtPivot, fitMountedCastors } from '../src/caster-mounted-fit.js';
import { casterPhotoOutlines, outlineExtent } from '../src/caster-photo-shape.js';
import type { VisibleCasterView } from '../src/caster-mounted-view.js';
import type { VisibleCasterAxle } from '../src/photo-caster-profile.js';
import type { Vec2, Vec3 } from '../src/spec.js';

const body={width:600,height:720,depth:500,lift:70};
const profile={diameterMm:52,axleSpanMm:46,treadWidthMm:34,trailMm:17,plateWidthMm:40,
  hoodOuterRadiusMm:32,coverInsetMm:4,cap:{radiusMm:20,projectionMm:1.4}};
const actual=[[46,52],[554,54]] as const;
const previous=[[40,52],[560,54]] as const;
const angles=[-37,-14] as const;
const axles=(pivots:readonly [readonly [number,number],readonly [number,number]])=>pivots.map(([x,z],i)=>
  axleAtPivot([x,z],angles[i],profile.trailMm)) as [VisibleCasterAxle,VisibleCasterAxle];

function view(direct:1|-1,geometry:ReturnType<typeof axles>):VisibleCasterView {
  const project=([x,y,z]:Vec3):Vec2=>[200+.8*x+direct*.32*z,800-.81*y+direct*.09*z];
  const frame=([[0,790,0],[600,790,0],[600,70,0],[0,70,0]] as Vec3[]).map(project);
  const wheels=geometry.map(axle=>{
    const profileOutline=casterPhotoOutlines(project,profile,axle,body.lift);
    const marks=profileOutline.flat().map(point=>point[1]);
    const lo=Math.min(...marks),hi=Math.max(...marks);
    return Array.from({length:10},(_,i)=>{
      const y=lo+(hi-lo)*(.14+i*.073);
      const interval=outlineExtent(profileOutline,y,0);
      return interval?{y,left:interval[0],right:interval[1]}:null;
    }).filter(row=>row!==null);
  }) as VisibleCasterView['wheels'];
  return {camera:{frame,project,rms:0},wheels};
}

describe('локальная проверка настройки положения опор',()=>{
  it('подтверждает перемещение на двух независимых видах с неизменным профилем',()=>{
    const [old,newer]=[view(-1,axles(actual)),view(1,axles(actual))];
    const result=fitMountedCastors(body,profile,previous,[old,newer],true,{prior:axles(previous),fresh:new Set([newer])});
    expect(result?.profile).toEqual(profile);
    expect(result?.frontAxles[0].xMm).toBeCloseTo(axles(actual)[0].xMm,1);
    expect(result?.frontAxles[1].xMm).toBeCloseTo(axles(actual)[1].xMm,1);
  });

  it('отклоняет новую позу, которая требует ухудшить прежний кадр или не добавляет измеримого результата',()=>{
    const old=view(-1,axles(previous));
    const duplicate=view(1,axles(previous));
    expect(fitMountedCastors(body,profile,previous,[old,duplicate],true,
      {prior:axles(previous),fresh:new Set([duplicate])})).toBeUndefined();
    const conflict=view(1,axles([[65,61],[535,65]]));
    expect(fitMountedCastors(body,profile,previous,[old,conflict],true,
      {prior:axles(previous),fresh:new Set([conflict])})).toBeUndefined();
  });
});
