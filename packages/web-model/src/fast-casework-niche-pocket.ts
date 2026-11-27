import { createHash } from 'node:crypto';
import { rotateY, transformedAabb, yawMatrix } from '@bazis/geometry';
import { axes, inLoop, line, rectangle, sample } from './contours.js';
import { freePanelSchema, modelError, type FreePanel, type Plane, type Scene, type Segment, type Vec3 } from './spec.js';

export type NicheBox = { left: number; right: number; bottom: number; top: number };
export type NichePlacement = { x: number; y: number; z: number; yaw: 0 | 90 | 180 | 270 };
export type NicheOpening = { id: string; bounds: NicheBox };
export type PocketSectionProof = { owner: NichePlacement; moduleId: string; frontFace: number; rearFace: number; thickness: number;
  materialId: string; frontPanelIds: string[]; rearPanelId: string; liners: string[]; sills: { id:string; top:number }[]; seatIds: string[];
  openings: NicheOpening[] };
const EPS = .05;
export const minimumPocketOpening = 20;
const width = (r: NicheBox) => r.right - r.left;
const height = (r: NicheBox) => r.top - r.bottom;
const nearly = (a: number, b: number) => Math.abs(a - b) <= EPS;

export function nichePartId(base: string, suffix: string) {
  const value = `${base}-${suffix}`;
  return value.length <= 64 ? value : value.slice(0, 44) + '-' + createHash('sha256').update(JSON.stringify([base, suffix])).digest('hex').slice(0, 19);
}

export function nichePosition(owner: NichePlacement, point: Vec3): Vec3 {
  const [x, y, z] = rotateY(point, yawMatrix(owner.yaw));
  return [owner.x + x, owner.y + y, owner.z + z];
}

export function overlapOf(a: NicheBox, b: NicheBox) {
  const left = Math.max(a.left, b.left), right = Math.min(a.right, b.right);
  const bottom = Math.max(a.bottom, b.bottom), top = Math.min(a.top, b.top);
  return right - left > EPS && top - bottom > EPS ? { left, right, bottom, top } : undefined;
}

export function pocketFrontPlane(rearFace: number, clearFront: number, thickness: number, setbackMm: number | undefined,
  fixedSeatDepth: number | undefined, assumptions: Set<string>, allowOmission = false) {
  const available = rearFace - clearFront;
  const maximum = available - Math.max(32, fixedSeatDepth ?? 0);
  const minimum = thickness + 10;
  const inferred = Math.min(maximum, thickness + Math.min(95, Math.max(22, Math.round(available * .17))));
  const setback = setbackMm ?? inferred;
  if (!(setback >= minimum && setback <= maximum + EPS)) {
    if (allowOmission && setbackMm === undefined) return;
    throw modelError('MODEL_INVALID', 'Ниша — отступ задней стенки не помещается между передней плоскостью, сиденьем и корпусом. Уточните глубину кармана или сиденья.');
  }
  if (setbackMm === undefined) assumptions.add('Глубина кармана в двойной стенке принята для эскиза по остаточной глубине корпуса.');
  return rearFace - setback;
}

function coverPieces(cover: NicheBox, openings: readonly NicheOpening[]) {
  const y = [...new Set([cover.bottom, cover.top, ...openings.flatMap(({ bounds }) => [bounds.bottom, bounds.top])])].sort((a, b) => a - b);
  const pieces: NicheBox[] = [];
  for (let i = 1; i < y.length; i++) {
    const bottom = y[i - 1], top = y[i];
    if (top - bottom <= EPS) continue;
    const middle = (bottom + top) / 2;
    const holes = openings.filter(({ bounds }) => bounds.bottom < middle && bounds.top > middle)
      .map(({ bounds }) => bounds).sort((a, b) => a.left - b.left);
    let left = cover.left;
    for (const hole of [...holes, { left: cover.right, right: cover.right }]) {
      const right = hole.left;
      if (right - left > EPS) {
        const prior = pieces.find(piece => nearly(piece.top, bottom) && nearly(piece.left, left) && nearly(piece.right, right));
        if (prior) prior.top = top;
        else pieces.push({ left, right, bottom, top });
      }
      left = hole.right;
    }
  }
  return pieces;
}

function internalTo(a: NicheBox, b: NicheBox) {
  return a.left - b.left > EPS && b.right - a.right > EPS && a.bottom - b.bottom > EPS && b.top - a.top > EPS;
}

export function requestedPocketFrontConstruction(brief: string) {
  let choice: 'single' | 'assembled' | undefined;
  for (const clause of brief.split(/[;.!?\n]+/u)) {
    if (!/облицовк|передн\p{L}*\s+(?:стенк|панел|слой)/iu.test(clause)) continue;
    if (/(?:не\s+цельн|из\s+(?:отдельн\p{L}*|нескольких|двух|тр[её]х|четыр[её]х)\s+(?:детал|панел|лист|заготов)|сборн\p{L}*)/iu.test(clause)) choice = 'assembled';
    else if (/(?:цельн\p{L}*|из\s+одн(?:ого|ой)\s+(?:лист|плит|заготов))/iu.test(clause)) choice = 'single';
  }
  return choice;
}

export function pocketOpeningProblem(cover: NicheBox, openings: readonly NicheOpening[], thickness: number) {
  if (!openings.length || openings.some(({ bounds }, index) =>
    !Object.values(bounds).every(Number.isFinite) || bounds.left < cover.left - EPS || bounds.right > cover.right + EPS ||
    bounds.bottom < cover.bottom - EPS || bounds.top > cover.top + EPS ||
    width(bounds) < minimumPocketOpening || height(bounds) < minimumPocketOpening ||
    openings.slice(0, index).some(hole => overlapOf(hole.bounds, bounds))))
    return 'Ниша — проём кармана выходит за облицовку или пересекает соседний проём. Уточните положение отверстия.';
  for (const [i, {bounds:a}] of openings.entries()) for (const {bounds:b} of openings.slice(0,i)) {
    const commonX = Math.min(a.right,b.right)-Math.max(a.left,b.left), commonY = Math.min(a.top,b.top)-Math.max(a.bottom,b.bottom);
    if (commonY > EPS && -commonX < 2*thickness-EPS || commonX > EPS && -commonY < 2*thickness-EPS)
      return 'Ниша — между проёмами не помещаются два откоса. Уточните ширину простенка.';
  }
  if (openings.some(({bounds:b}) => nearly(b.left,cover.left) && nearly(b.right,cover.right) &&
    nearly(b.bottom,cover.bottom) && nearly(b.top,cover.top)))
    return 'Проём кармана занял всю переднюю стенку. Уточните границы облицовки.';
}

export function buildPocketLining(input: {
  id: string; groupId: string; owner: NichePlacement; cover: NicheBox; openings: NicheOpening[];
  frontFace: number; rearFace: number; materialId: string; thickness: number;
  construction?: ReturnType<typeof requestedPocketFrontConstruction>;
}) {
  const { id, groupId, owner, cover, frontFace, rearFace, thickness, materialId, openings } = input;
  const wallEnd = frontFace + thickness, air = rearFace - wallEnd;
  const problem = pocketOpeningProblem(cover, openings, thickness);
  if (problem) throw modelError('MODEL_INVALID', problem);
  if (!(air > EPS)) throw modelError('MODEL_INVALID', 'Ниша — между стенками кармана нет места для откосов.');

  const panels: FreePanel[] = [];
  const yaw = owner.yaw * Math.PI / 360;
  function skin(partId: string, bounds: NicheBox, contours?: Segment[][]) {
    const [x, y, z] = nichePosition(owner, [bounds.left, bounds.bottom, frontFace]);
    panels.push(freePanelSchema.parse({ id: partId, name: 'Передняя стенка кармана', groupId, materialId, role: 'fixed-fascia',
      plane: 'xy', x, y, z, uSize: width(bounds), vSize: height(bounds), thickness,
      ...(owner.yaw && { rotation: [0, Math.sin(yaw), 0, Math.cos(yaw)] }), ...(contours && { contours, outline: 'custom' }) }));
  }
  // When the user has left fabrication open, avoid routing a slender web from one large plate.
  const distinct = openings.every(({ bounds }, i) => openings.slice(0, i).every(({ bounds: prior }) =>
    bounds.right + EPS < prior.left || prior.right + EPS < bounds.left || bounds.bottom - EPS > prior.top || prior.bottom - EPS > bounds.top));
  const solidWeb = (a: NicheBox) => Math.min(a.left - cover.left, cover.right - a.right, a.bottom - cover.bottom, cover.top - a.top) >= thickness - EPS;
  if (input.construction !== 'assembled' && distinct && openings.every(({ bounds }) => internalTo(bounds, cover) &&
      (input.construction === 'single' || solidWeb(bounds)))) {
    const contours = [rectangle(width(cover), height(cover)), ...openings.map(({ bounds }) => {
      const u = bounds.left - cover.left, v = bounds.bottom - cover.bottom;
      return rectangle(width(bounds), height(bounds)).reverse().map(({ start, end }) => line([u + end[0], v + end[1]], [u + start[0], v + start[1]]));
    })];
    skin(id, cover, contours);
  } else {
    if (input.construction === 'single') throw modelError('MODEL_INVALID',
      'При заданных границах проёма облицовка разделяется на несколько деталей. Уточните её перемычки для цельной панели.');
    for (const [i, piece] of coverPieces(cover, openings).entries()) skin(i === 0 ? id : nichePartId(id, `front-${i + 1}`), piece);
  }
  if (!panels.length) throw modelError('MODEL_INVALID', 'Проём кармана занял всю переднюю стенку. Уточните границы облицовки.');

  function reveal(hole: NicheOpening, suffix: string, name: string, from: Vec3, size: Vec3, localNormal: 0 | 1) {
    const world = transformedAabb(from, from.map((value, i) => value + size[i]) as Vec3, owner.yaw, [owner.x, owner.y, owner.z]);
    const normal = localNormal === 0 && owner.yaw % 180 !== 0 ? 2 : localNormal;
    const plane: Plane = normal === 0 ? 'yz' : normal === 1 ? 'xz' : 'xy';
    const [uSize, vSize, stock] = axes[plane].map(i => world.max[i] - world.min[i]);
    const [x, y, z] = world.min;
    panels.push(freePanelSchema.parse({ id: nichePartId(id, `${hole.id}-${suffix}`), name, groupId, materialId, role: 'fixed-fascia',
      plane, x, y, z, uSize, vSize, thickness: stock }));
  }
  for (const opening of openings) {
    const r = opening.bounds;
    if (r.bottom - cover.bottom >= thickness - EPS) reveal(opening, 'sill', 'Нижний откос кармана',
      [r.left, r.bottom - thickness, wallEnd], [width(r), thickness, air], 1);
    if (cover.top - r.top >= thickness - EPS) reveal(opening, 'header', 'Верхний откос кармана',
      [r.left, r.top, wallEnd], [width(r), thickness, air], 1);
    if (r.left - cover.left >= thickness - EPS) reveal(opening, 'left', 'Левый откос кармана',
      [r.left - thickness, r.bottom, wallEnd], [thickness, height(r), air], 0);
    if (cover.right - r.right >= thickness - EPS) reveal(opening, 'right', 'Правый откос кармана',
      [r.right, r.bottom, wallEnd], [thickness, height(r), air], 0);
  }
  return panels;
}

/** Check the built geometry in product coordinates, including recess and load surface contact. */
export function verifyPocketSections(scene: Scene, sections: PocketSectionProof[]) {
  if (!sections.length) return;
  const panels = new Map(scene.panels.map(part=>[part.id,part]));
  const solids = new Map((scene.solids ?? []).map(part=>[part.id,part]));
  const stocks = new Map(scene.materials.map(material=>[material.id,material.baseMaterialId??material.id]));
  const fail = (reason: string): never => { throw modelError('MODEL_INVALID', 'Ниша — ' + reason); };
  for (const section of sections) {
    const { owner, moduleId, frontFace, rearFace, thickness, materialId } = section;
    const inverse = yawMatrix((360-owner.yaw) % 360 as NichePlacement['yaw']);
    function local(part:{min:Vec3;max:Vec3}) {
      const [a,b] = [part.min,part.max].map(p=>rotateY([p[0]-owner.x,p[1]-owner.y,p[2]-owner.z],inverse));
      return { min:a.map((n,i)=>Math.min(n,b[i])), max:a.map((n,i)=>Math.max(n,b[i])) };
    }
    function onPlane(ids: string[], from: number, to: number) {
      return ids.map(id=>{
        const panel = panels.get(id);
        if (!panel) return fail('не найдена деталь облицовки «'+id+'».');
        if (stocks.get(panel.materialId) !== materialId || panel.moduleId !== moduleId)
          return fail('у детали «'+id+'» нарушено назначение облицовки ('+panel.materialId+', '+panel.moduleId+
            ' вместо '+materialId+', '+moduleId+').');
        const box=local(panel);
        if (!nearly(box.min[2],from)||!nearly(box.max[2],to)) return fail('облицовка и откосы не совпадают по плоскостям.');
        return {panel,box};
      });
    }
    const front = onPlane(section.frontPanelIds,frontFace,frontFace+thickness);
    onPlane([section.rearPanelId],rearFace,rearFace+thickness);
    onPlane(section.liners,frontFace+thickness,rearFace);
    for (const {id,top} of section.sills) {
      const part=panels.get(id);
      if(!part||!nearly(local(part).max[1],top)||part.role==='shelf') fail('нижняя плоскость проёма должна быть откосом в толщине стенки.');
    }
    for (const {bounds:r} of section.openings) {
      const x = (r.left+r.right)/2, y=(r.bottom+r.top)/2;
      const filled = front.some(({panel,box})=>{
        if(x<box.min[0]||x>box.max[0]||y<box.min[1]||y>box.max[1])return false;
        if(!panel.contours?.length)return true;
        const [outer,...holes]=panel.contours.map(sample);
        const point:[number,number]=[x-box.min[0],y-box.min[1]];
        return inLoop(point,outer)&&!holes.some(hole=>inLoop(point,hole));
      });
      if(filled) fail('передняя стенка перекрывает видимый проём кармана.');
    }
    for (const id of section.seatIds) {
      const seat=solids.get(id);
      if(!seat||seat.moduleId!==moduleId) return fail('сиденье не привязано к опорной секции.');
      const c=local(seat);
      if(!nearly(c.max[2],frontFace)) fail('задний торец сиденья должен касаться передней стенки кармана.');
      const hasSupport=scene.panels.some(part=>{
        if(part.moduleId!==moduleId||part.plane!=='xz'||!['partition','bottom'].includes(part.role))return false;
        const shelf=local(part);
        return nearly(shelf.max[1],c.min[1])&&[0,2].every(axis=>shelf.min[axis]<=c.min[axis]+EPS&&shelf.max[axis]>=c.max[axis]-EPS);
      });
      if(!hasSupport) fail('сиденье не имеет непрерывной опоры. Уточните его ширину и глубину.');
    }
    const obstacles = new Set([...section.liners,...section.frontPanelIds,section.rearPanelId,...section.seatIds]);
    const drawerIds = new Set(scene.motions?.filter(motion=>motion.kind==='drawer').map(motion=>motion.id));
    if(scene.motionWarnings?.some(warning=>drawerIds.has(warning.motionId)&&obstacles.has(warning.againstId)))
      fail('облицовка или сиденье препятствуют перемещению ящика.');
  }
}
