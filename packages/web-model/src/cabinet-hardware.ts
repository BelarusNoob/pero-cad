import { arc, line, rectangle, roundedRect } from './contours.js';
import { geometryBounds, identity } from './frames.js';
import {
  material, modelError, type Frame, type Group, type Module, type ScenePanel, type Solid, type Vec2, type Vec3,
} from './spec.js';

const HALF = Math.SQRT1_2;
type Geometry = Solid['geometry'];

export interface Hardware {
  groups: Group[];
  solids: Solid[];
}

function add(
  hardware: Hardware, group: Group, key: string, name: string, role: string,
  materialId: string, frame: Frame, geometry: Geometry, sku?: string,
) {
  const id = group.id + '/' + key;
  hardware.solids.push({
    id, groupId: group.id, moduleId: group.moduleId, name, role, materialId,
    frame, geometry, ...geometryBounds(geometry, frame), ...(sku ? { sku } : {}),
  });
  return id;
}

function cuboid(
  hardware: Hardware, group: Group, key: string, name: string, role: string,
  min: Vec3, size: Vec3, sku?: string,
) {
  return add(hardware, group, key, name, role, 'metal-zinc', { origin: min, rotation: identity },
    { kind: 'extrusion', height: size[2], contours: [rectangle(size[0], size[1])] }, sku);
}

function mountGroup(hardware: Hardware, id: string, moduleId: string, name: string, source?: string): Group {
  const group: Group = {
    id, moduleId, name,
    ...(source ? { properties: { BAZIS_AUTO_REPRESENTATION: 'parametric_proxy', BAZIS_AUTO_SOURCE: source } } : {}),
  };
  hardware.groups.push(group);
  return group;
}

const handleStock = (id: string) => material(id).kind === 'metal' || id === 'component-wood-pull' || id === 'component-tonal-pull';

function addKnobPull(hardware: Hardware, front: ScenePanel, spec: NonNullable<Module['frontHandle']>, parentId?: string) {
  const [x, y, z] = front.min;
  const [width, height, thickness] = front.max.map((value, i) => value - front.min[i]);
  const { length, projection, postDiameter, screwDiameter, materialId, section } = spec;
  const headWidth = section === 'round' || spec.orientation === 'horizontal' ? length : spec.barDiameter;
  const headHeight = section === 'round' || spec.orientation === 'vertical' ? length : spec.barDiameter;
  const headDepth = spec.barDepth ?? Math.min(length * .4, projection * .5);
  const neck = projection - headDepth, stem = postDiameter / 2;
  const [cx, cy] = [spec.xRatio * width, spec.yRatio * height];
  if (spec.centers !== 0 || !handleStock(materialId) || neck < 6 || headDepth < 3 || screwDiameter >= postDiameter ||
      postDiameter + 4 > Math.min(headWidth, headHeight) || cx - headWidth / 2 < 1 || cy - headHeight / 2 < 1 ||
      cx + headWidth / 2 > width - 1 || cy + headHeight / 2 > height - 1)
    throw modelError('MODEL_INVALID', front.name + ' — проверьте диаметр кнопки, просвет под головкой и место её крепления.');

  const group = mountGroup(hardware, front.id + '-handle', front.moduleId, front.name + ' · ручка-кнопка');
  group.parentId = parentId;
  const role = spec.article ? 'hardware' : 'handle', direction: Frame['rotation'] = [1, 0, 0, 0];
  const origin: Vec3 = [x + cx, y + cy, z];
  if (section === 'round') {
    const r = length / 2, fillet = Math.min(headDepth / 3, (r - stem) / 2);
    const bottomCentre: [number, number] = [r - fillet, neck + fillet];
    const topCentre: [number, number] = [r - fillet, projection - fillet];
    add(hardware, group, 'knob', 'Ручка-кнопка', role, materialId, { origin, rotation: direction }, {
      kind: 'turned', profile: [line([0, 0], [stem, 0]), line([stem, 0], [stem, neck]), line([stem, neck], [r - fillet, neck]),
        arc([r - fillet, neck], [r, neck + fillet], bottomCentre), line([r, neck + fillet], [r, projection - fillet]),
        arc([r, projection - fillet], [r - fillet, projection], topCentre), line([r - fillet, projection], [0, projection]),
        line([0, projection], [0, 0])],
    }, spec.article);
  } else {
    add(hardware, group, 'stem', 'Ручка-кнопка · ножка', role, materialId, { origin, rotation: direction },
      { kind: 'revolution', height: neck, bottomRadius: stem, topRadius: stem });
    add(hardware, group, 'knob', 'Ручка-кнопка · головка', role, materialId, {
      origin: [origin[0] - headWidth / 2, origin[1] + headHeight / 2, z - neck], rotation: direction,
    }, { kind: 'extrusion', height: headDepth, contours: [roundedRect(headWidth, headHeight, Math.min(2, headDepth / 3))] }, spec.article);
  }
  front.holes.push({ face: 'max', center: [cx, cy], diameter: screwDiameter, depth: thickness });
}

// Круглый прокат с одной монтажной плоскостью на скрытой стороне скобы.
function roundSection(radius:number,halfSeat:number,horizontal:boolean) {
  const land=Math.sqrt(radius*radius-halfSeat*halfSeat);
  const point=(u:number,v:number):Vec2=>horizontal?[u,v]:[-v,u];
  const a=point(-land,-halfSeat),b=point(0,-radius),c=point(radius,0);
  const d=point(0,radius),e=point(-land,halfSeat),center:Vec2=[0,0];
  return {land,contour:[arc(a,b,center),arc(b,c,center),arc(c,d,center),arc(d,e,center),line(e,a)]};
}

export function isRoundPull(geometry:Geometry) {
  if(geometry.kind!=='extrusion')return geometry.kind==='revolution';
  const outline=geometry.contours[0];
  return outline.length===5&&outline.filter(s=>s.type==='line').length===1&&
    outline.filter(s=>s.type==='arc'&&s.center[0]===0&&s.center[1]===0).length===4;
}

export function addBarPull(
  hardware: Hardware, front: ScenePanel, spec: NonNullable<Module['frontHandle']>, parentId?: string,
) {
  if (spec.kind === 'knob') return addKnobPull(hardware, front, spec, parentId);
  const {
    length, centers, projection, barDiameter, postDiameter, screwDiameter, materialId, orientation, xRatio, yRatio, section,
  } = spec;
  const [x, y, z] = front.min;
  const width = front.max[0] - x, height = front.max[1] - y;
  const thickness = front.max[2] - z, barR = barDiameter / 2, footR = postDiameter / 2;
  const barDepth = section === 'round' ? barDiameter : spec.barDepth ?? Math.min(barR, 6);
  const [cx, cy] = [xRatio * width, yRatio * height];
  const horizontal = orientation === 'horizontal';
  const halfWidth = horizontal ? length / 2 : Math.max(barR, footR);
  const halfHeight = horizontal ? Math.max(barR, footR) : length / 2;
  if (!handleStock(materialId) || centers <= 0 || projection <= Math.max(barDiameter, barDepth) ||
      centers + postDiameter > length || screwDiameter >= postDiameter ||
      cx - halfWidth < 1 || cy - halfHeight < 1 ||
      cx + halfWidth > width - 1 || cy + halfHeight > height - 1)
    throw modelError('MODEL_INVALID', front.name + ' — проверьте габариты ручки, положение ножек и диаметр крепежа.');

  const group = mountGroup(hardware, front.id + '-handle', front.moduleId, front.name + ' · ручка');
  group.parentId = parentId;
  const role = spec.article ? 'hardware' : 'handle';
  const barCenterZ = z - projection + barDepth / 2;
  // Вылет задан до наружной поверхности. Ножки оканчиваются на ближней к фасаду грани.
  let postHeight = projection - barDepth;
  const barStart: Vec3 = horizontal ? [x + cx - length / 2, y + cy, barCenterZ] :
    [x + cx, y + cy - length / 2, barCenterZ];
  let grip: Geometry;
  if (section === 'rectangular') {
    const [u, v] = horizontal ? [barDepth, barDiameter] : [barDiameter, barDepth];
    if (horizontal) barStart[1] -= barR;
    else barStart[0] -= barR;
    barStart[2] += barDepth / 2;
    grip = { kind: 'extrusion', height: length, contours: [roundedRect(u, v, Math.min(0.7, barDepth / 4, barR))] };
  } else {
    // В эскизном профиле площадка занимает до половины диаметра, не шире ножки.
    const round=roundSection(barR,Math.min(footR,barR/2),horizontal);
    grip={kind:'extrusion',height:length,contours:[round.contour]};
    postHeight = projection - barR - round.land;
  }
  add(hardware, group, 'bar', 'Ручка · перекладина', role, materialId, {
    origin: barStart, rotation: horizontal ? [0, HALF, 0, HALF] : [-HALF, 0, 0, HALF],
  }, grip, spec.article);
  for (const [i, side] of [-1, 1].entries()) {
    const u = cx + (horizontal ? side * centers / 2 : 0);
    const v = cy + (horizontal ? 0 : side * centers / 2);
    add(hardware, group, 'post-' + i, 'Ручка · ножка ' + (i + 1), role, materialId, {
      origin: [x + u, y + v, z], rotation: [1, 0, 0, 0],
    }, { kind: 'revolution', height: postHeight, bottomRadius: footR, topRadius: footR });
    front.holes.push({ face: 'max', center: [u, v], diameter: screwDiameter, depth: thickness });
  }
}

interface RunnerPosition {
  drawerKey: string;
  left: number;
  right: number;
  y: number;
  z: number;
  sideThickness: number;
  length: number;
}

export function addRunnerPair(
  hardware: Hardware, module: Module, spec: NonNullable<NonNullable<Module['drawerBox']>['runner']>,
  position: RunnerPosition,
) {
  const families = { 'blum-movento': 'Blum MOVENTO', 'blum-tandem': 'Blum TANDEM', generic: 'Направляющие' };
  const family = spec.family === 'generic' && spec.brand ? 'Направляющие ' + spec.brand : families[spec.family];
  const label = family + ' · комплект ' + spec.nominalLength + ' мм';
  const group = mountGroup(hardware, module.id + '/' + position.drawerKey + 'runners', module.id, label, family);
  const role = spec.article ? 'hardware' : 'hardware_proxy';
  const { left, right, y, z, sideThickness, length } = position;
  const widths = [left + sideThickness + 2, right - sideThickness - 13];
  for (const [i, x] of widths.entries()) {
    cuboid(hardware, group, 'fixed-' + i, label + ' · неподвижный профиль', role,
      [x, y + 1, z], [11, 4, spec.nominalLength], i === 0 ? spec.article : undefined);
    cuboid(hardware, group, 'intermediate-' + i, label + ' · промежуточный профиль', role,
      [x + 0.5, y + 4, z], [10, 3, spec.nominalLength - 4]);
    cuboid(hardware, group, 'moving-' + i, label + ' · подвижный профиль', role,
      [x + 1, y + 6, z], [9, 4, length]);
  }
}

export function addHangers(
  hardware: Hardware, module: Module, sideThickness: number, topY: number, backZ: number, depth: number,
  coverUnderside?: number, innerFaces?: readonly [number, number],
) {
  const profile = module.hanging;
  if (!profile) return;
  const label = 'CAMAR ' + profile.series + ' / ' + profile.railSeries;
  const [left, right] = innerFaces ?? [sideThickness, module.width - sideThickness];
  if (module.plinth || right - left < 110 || topY - module.plinth < 125 ||
      backZ - 37 < depth * 0.55)
    throw modelError('MODEL_INVALID', module.name + ' — проверьте место для навесов в верхних задних углах.');
  const hangerTop = Math.min(topY - 21, coverUnderside ?? Infinity);
  for (const [i, x] of [left + 3, right - 24].entries()) {
    const key = i === 0 ? 'left' : 'right';
    const group = mountGroup(hardware, module.id + '/hanger-' + key, module.id, label, 'CAMAR');
    const role = profile.article ? 'hardware' : 'hardware_proxy';
    cuboid(hardware, group, 'body', 'Навес ' + label, role, [x, hangerTop - 34, backZ - 30], [21, 34, 30], profile.article);
    cuboid(hardware, group, 'rail', 'Планка CAMAR ' + profile.railSeries, role,
      [x - 2, hangerTop - 27, depth], [25, 24, 2.5]);
  }
}
