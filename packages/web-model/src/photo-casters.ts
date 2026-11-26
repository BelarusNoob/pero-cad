import { createHash } from 'node:crypto';
import { rotateY, yawMatrix } from '@bazis/geometry';
import { Quaternion, Vector3 } from 'three';
import { rectangle } from './contours.js';
import { modelError, type FreeSolid, type Scene, type Vec3, type WebSpec } from './spec.js';

type Mount = { moduleId: string; height: number; count?: 4;
  placement?: { sideInsetMm:number; frontAxleMm:number; diameterMm:number } };
const compactId = (key: string) => key.length <= 64 ? key :
  key.slice(0, 44) + '-' + createHash('sha256').update(key).digest('hex').slice(0, 16);
const direction = (axis: 'x' | 'y', angle: number) => new Quaternion()
  .setFromAxisAngle(new Vector3(axis === 'x' ? 1 : 0, axis === 'y' ? 1 : 0, 0), angle);

/** Attach four schematic swivel assemblies beneath the actual load-carrying bottom panel. */
export function addPhotoCasters(spec: WebSpec, scene: Scene, placements: readonly Mount[]): WebSpec {
  if (!placements.length) return spec;
  const next = { ...spec, groups: [...spec.groups ?? []], solids: [...spec.solids ?? []], assumptions: [...spec.assumptions] };
  const reserved = new Set([...(spec.solids ?? []).map(part => part.id), ...(spec.groups ?? []).map(group => group.id)]);
  for (const { moduleId, height, placement } of placements) {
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
    const width = gap + 2 * tread + 4, mountDepth = 1.35 * radial;
    const sideInset=placement?Math.max(width/2+3,Math.min(module.width*.25,placement.sideInsetMm)):inset;
    const frontAxle=placement?Math.max(-radial*.55,Math.min(module.depth*.22,placement.frontAxleMm)):inset;
    const frontPlate=placement?Math.max(mountDepth/2+3,frontAxle):inset;
    if(frontPlate-frontAxle>radial*1.7)return fail('видимая ось слишком далеко от опорной площадки.');
    const corners = [sideInset,module.width-sideInset].flatMap(x=>[{x,z:frontPlate,axleZ:frontAxle},{x,z:module.depth-inset,axleZ:module.depth-inset}]);
    for (const [i, {x,z,axleZ}] of corners.entries()) {
      const id = compactId(moduleId + '-caster-' + (i + 1));
      if (reserved.has(id)) fail('роликовая опора уже установлена.');
      reserved.add(id);
      next.groups.push({ id, moduleId, name: 'Роликовая опора ' + (i + 1) });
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
  return next;
}
