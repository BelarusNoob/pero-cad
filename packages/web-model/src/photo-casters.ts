import { createHash } from 'node:crypto';
import { rotateY, yawMatrix } from '@bazis/geometry';
import { Quaternion, Vector3 } from 'three';
import { rectangle } from './contours.js';
import { hoodedCasterParts, type HoodedCaster, type VisibleCasterAxle } from './photo-caster-profile.js';
import { modelError, type FreeSolid, type Scene, type ScenePanel, type Vec2, type Vec3, type WebSpec } from './spec.js';

export type MeasuredCasterFit = { profile: HoodedCaster; frontAxles: readonly [VisibleCasterAxle,VisibleCasterAxle];
  rearDirections?: readonly [number,number]; rearPivots?: readonly [Vec2,Vec2]; basis?: 'photo' };
type Mount = { moduleId: string; height: number; count?: 4;
  placement?: { sideInsetMm:number; frontAxleMm:number; diameterMm:number }; measured?: MeasuredCasterFit };
const compactId = (key: string) => key.length <= 64 ? key :
  key.slice(0, 44) + '-' + createHash('sha256').update(key).digest('hex').slice(0, 16);
const direction = (axis: 'x' | 'y', angle: number) => new Quaternion()
  .setFromAxisAngle(new Vector3(axis === 'x' ? 1 : 0, axis === 'y' ? 1 : 0, 0), angle);

function coveredByUnderside(polygon:Vec2[],panels:ScenePanel[]) {
  const stops=(axis:0|1,world:0|2)=>{
    const min=Math.min(...polygon.map(point=>point[axis])),max=Math.max(...polygon.map(point=>point[axis]));
    const inner=panels.flatMap(panel=>[panel.min[world],panel.max[world]]).filter(value=>value>min&&value<max);
    return [...new Set([min,...inner,max])].sort((a,b)=>a-b);
  };
  const xs=stops(0,0),zs=stops(1,2);
  return xs.slice(1).every((right,i)=>zs.slice(1).every((back,j)=>{
    const x=(right+xs[i])/2,z=(back+zs[j])/2;
    return panels.some(panel=>x>=panel.min[0]-.01&&x<=panel.max[0]+.01&&z>=panel.min[2]-.01&&z<=panel.max[2]+.01);
  }));
}

/** Attach four schematic swivel assemblies beneath the actual load-carrying bottom panel. */
export function addPhotoCasters(spec: WebSpec, scene: Scene, placements: readonly Mount[]): WebSpec {
  if (!placements.length) return spec;
  const next = { ...spec, groups: [...spec.groups ?? []], solids: [...spec.solids ?? []], assumptions: [...spec.assumptions] };
  const reserved = new Set([...(spec.solids ?? []).map(part => part.id), ...(spec.groups ?? []).map(group => group.id)]);
  for (const { moduleId, height, placement, measured } of placements) {
    const module = spec.modules.find(part => part.id === moduleId);
    const stock = scene.panels.filter(part => part.moduleId === moduleId && part.role === 'bottom');
    const fail = (reason: string): never => { throw modelError('MODEL_INVALID', (module?.name ?? moduleId) + ' — ' + reason); };
    if (!module || !stock.length || module.plinth || !Number.isFinite(height) || height < 25 || height > 180)
      return fail('проверьте доступное основание и высоту роликовых опор.');
    const underside = Math.min(...stock.map(part => part.min[1]));
    const floor = underside - height, radial = placement ? Math.min(height*.425,Math.max(height*.25,placement.diameterMm/2)) : height * .365;
    const tread = height * .16, gap = height * .20, inset = Math.max(22, height * .67);
    if (floor < -.01 || module.width <= 2 * inset + .5 || module.depth <= 2 * inset + .5)
      return fail('роликовые опоры выходят за нижнюю плоскость или опорный контур.');
    const rotation = yawMatrix(module.yaw), yaw = direction('y', module.yaw * Math.PI / 180);
    const wheelPose = yaw.clone().multiply(direction('y', Math.PI / 2)).toArray();
    const blockPose = yaw.clone().multiply(direction('x', -Math.PI / 2)).toArray();
    function part(origin: Vec3, groupId: string, suffix: string, name: string, geometry: FreeSolid['geometry'],
      orientation: FreeSolid['rotation'], materialId: string) {
      const [x, y, z] = rotateY(origin, rotation), id = compactId(groupId + '-' + suffix);
      if (reserved.has(id)) fail('роликовая опора уже установлена.');
      reserved.add(id);
      next.solids.push({ id, groupId, name, role: 'hardware_proxy', materialId, x: module!.x + x, y: floor + y, z: module!.z + z,
        rotation: orientation, geometry });
    }
    function group(index:number) {
      const id=compactId(moduleId+'-caster-'+(index+1));
      if(reserved.has(id))return fail('роликовая опора уже установлена.');
      reserved.add(id);
      next.groups.push({id,moduleId,name:'Роликовая опора '+(index+1)});
      return id;
    }
    if(measured){
      const {profile,frontAxles}=measured,half=profile.plateWidthMm/2;
      const undersideStock=module.frontCorners ? stock : scene.panels.filter(panel=>panel.moduleId===moduleId&&
        ['bottom','side-l','side-r'].includes(panel.role)&&Math.abs(panel.min[1]-underside)<.05);
      const setback=Math.max(half+4,profile.diameterMm/2+4);
      const [left,right]=frontAxles;
      if(left.xMm>=right.xMm||frontAxles.some(axle=>axle.zMm>module.depth*.40))return fail('уточните принадлежность видимых роликов передней стороне корпуса.');
      const visible=frontAxles.map(axle=>hoodedCasterParts(axle,profile,height));
      if(visible.some(item=>!item))return fail('проверьте габарит, вынос поворота и высоту колеса.');
      const rearPivots=measured.rearPivots??visible.map((item):Vec2=>[item!.pivot[0],module.depth-setback-profile.trailMm]);
      const rear:VisibleCasterAxle[]=rearPivots.map(([pivotX,pivotZ],index)=>{
        const directionDeg=measured.rearDirections?.[index]??180,theta=directionDeg*Math.PI/180;
        return {xMm:pivotX+Math.sin(theta)*profile.trailMm,zMm:pivotZ-Math.cos(theta)*profile.trailMm,directionDeg};
      });
      for(const [i,item] of [...visible,...rear.map((axle,index)=>hoodedCasterParts(axle,profile,height,rearPivots[index]))].entries()){
        if(!item)return fail('проверьте высоту и доступное место для задней пары роликов.');
        const axle=[...frontAxles,...rear][i], [px,pz]=item.pivot;
        const feet=[axle.xMm-item.contactExtent[0],axle.zMm-item.contactExtent[1],axle.xMm+item.contactExtent[0],axle.zMm+item.contactExtent[1]];
        const corners:Vec2[]=[px-half,px+half].flatMap(x=>[pz-half,pz+half].map(z=>{
          const [left,,depth]=rotateY([x,0,z],rotation);
          return [left+module.x,depth+module.z] as Vec2;
        }));
        if(feet[0]<0||feet[1]<0||feet[2]>module.width||feet[3]>module.depth||
           !coveredByUnderside(corners,undersideStock))
          return fail('площадка или пятно контакта не помещаются под опорным дном.');
        const id=group(i);
        for(const bit of item.parts)part(bit.offset,id,bit.suffix,bit.name,bit.geometry,yaw.clone().multiply(bit.rotation).toArray(),bit.materialId);
      }
      continue;
    }
    const width = gap + 2 * tread + 4, mountDepth = 1.35 * radial;
    const sideInset=placement?Math.max(width/2+3,Math.min(module.width*.25,placement.sideInsetMm)):inset;
    const frontAxle=placement?Math.max(-radial*.55,Math.min(module.depth*.22,placement.frontAxleMm)):inset;
    const frontPlate=placement?Math.max(mountDepth/2+3,frontAxle):inset;
    if(frontPlate-frontAxle>radial*1.7)return fail('видимая ось слишком далеко от опорной площадки.');
    const corners = [sideInset,module.width-sideInset].flatMap(x=>[{x,z:frontPlate,axleZ:frontAxle},{x,z:module.depth-inset,axleZ:module.depth-inset}]);
    for (const [i, {x,z,axleZ}] of corners.entries()) {
      const id = group(i);
      const wheel: FreeSolid['geometry'] = { kind: 'revolution', height: tread, bottomRadius: radial, topRadius: radial };
      for (const [offset, ordinal] of [[-gap / 2 - tread, 1], [gap / 2, 2]]) {
        part([x + offset, radial, axleZ], id, 'wheel-' + ordinal, 'Колесо ' + ordinal, wheel, wheelPose, 'component-caster-tread');
      }
      const mountingPlate = Math.min(4, height * .08);
      const stem: FreeSolid['geometry'] = {
        kind: 'extrusion', height: height - radial - mountingPlate,
        contours: [rectangle(gap, radial * .55)],
      };
      part([x - gap / 2, radial, z + radial * .275], id, 'stem', 'Стойка роликовой опоры', stem, blockPose, 'metal-aluminum-graphite');
      if(z-axleZ>.1)part([x-gap/2,radial,z+radial*.275],id,'fork','Консоль поворотной опоры',{
        kind:'extrusion',height:Math.min(radial*.38,height-radial-mountingPlate),contours:[rectangle(gap,z-axleZ+radial*.55)],
      },blockPose,'metal-aluminum-graphite');
      part([x - width / 2, height - mountingPlate, z + mountDepth / 2], id, 'plate', 'Монтажная пластина роликовой опоры',
        { kind: 'extrusion', height: mountingPlate, contours: [rectangle(width, mountDepth)] }, blockPose, 'metal-aluminum-graphite');
    }
  }
  next.assumptions.push('Роликовые опоры показаны по месту. Артикул, крепление и допустимая нагрузка требуют согласования.');
  if(placements.some(placement=>placement.measured?.basis==='photo'))
    next.assumptions.push('Чертёж роликовых опор составлен по крупному плану. Скрытая присадка и поворот задних роликов требуют согласования.');
  if(placements.some(placement=>placement.measured&&!placement.measured.basis))
    next.assumptions.push('Передние ролики размещены по заданным осям. Повороты задних роликов в эскизе можно согласовать отдельно.');
  return next;
}
