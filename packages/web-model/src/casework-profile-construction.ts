import { facadeMilling, type ProfiledFront } from './casework-front-relief.js';
import { rectangle } from './contours.js';
import { parametricCornerOpening } from './front-corners.js';
import { frontMilling as millingOnFront, validateMilling } from './milling.js';
import { compileScene } from './scene.js';
import { material, modelError, webSpecSchema, type Hole, type Module, type WebSpec } from './spec.js';

type Placement = Pick<Module, 'id' | 'name' | 'x' | 'y' | 'z' | 'yaw' | 'width' | 'height' | 'depth'>;

const mountBrand = /навес\p{L}*[^.!?\n]{0,22}\bcamar\b/iu;
export const scheduledWallHangers=(authored:string)=>mountBrand.test(authored) &&
  /(?:навес\p{L}*|креплен\p{L}*\s+к\s+стене)[^.!?\n]{0,40}camar|\bcamar\b[^.!?\n]{0,35}навес/iu.test(authored);
const runnerBrand = /направляющ\p{L}*[^.!?\n]{0,35}\bblum\b/iu;
const boardBox = /(?:короб\p{L}*|внутренн\p{L}*\s+ящик)\p{L}*[^.!?\n]{0,36}(?<!\p{L})лдсп(?!\p{L})/iu;
const noPull = /(?:без\s+(?:(?:накладн|выступающ)\p{L}*\s+)?ручек|ручк\p{L}*\s+не\s+(?:нужн|стави|предусматр))/iu;
const handleMaterials = { brass: 'metal-brass', steel: 'metal-stainless', black: 'metal-aluminum-graphite',
  wood: 'component-wood-pull', unclear: 'component-tonal-pull' };
const lengthMm = (value: RegExpExecArray | null) => value ? Number(value[1].replace(',', '.')) *
  (value[2] === 'см' ? 10 : value[2] === 'м' ? 1000 : 1) : undefined;

function barPostPlacement(name: string, handle: NonNullable<Module['frontHandle']>, signed: number | undefined,
  relief: NonNullable<Module['frontMilling']>, width: number, heights: number[], thickness: number) {
  const faces = heights.map(height => {
    const contour = [rectangle(width, height)], milling = millingOnFront(relief, width, height, thickness, name);
    validateMilling(milling, contour, thickness, [], name);
    return { height, contour, milling };
  });
  const fits = (centers: number) => centers > handle.postDiameter && centers + handle.postDiameter <= handle.length &&
    faces.every(({height, contour, milling}) => {
      const holes: Hole[] = [-1, 1].map(sign => ({ face: 'max', depth: thickness, diameter: handle.screwDiameter,
        center: handle.orientation === 'horizontal' ? [width / 2 + sign * centers / 2, height / 2] :
          [width / 2, height / 2 + sign * centers / 2] }));
      try { validateMilling(milling, contour, thickness, holes, name); return true; }
      catch { return false; }
    });
  if (signed !== undefined) return fits(signed) ? signed : undefined;
  if (fits(handle.centers)) return handle.centers;
  // Candidate post centres sit just outside a belt's occupied span on the line through the handle.
  const clearance = Math.max(...relief.profile.map(([offset])=>Math.abs(offset))) + handle.screwDiameter / 2 + .3;
  const candidates = [handle.postDiameter+1, handle.length-handle.postDiameter, ...heights.flatMap(height=>
    Array.from({length:relief.count}, (_, i) => {
      const extent = handle.orientation === 'horizontal' ? width : height;
      const next = extent / 2 - relief.inset - i * relief.spacing;
      return [2*(next-clearance), 2*(next+clearance)];
    }).flat())].map(value=>Math.round(value*10)/10);
  return candidates.sort((a,b)=>Math.abs(a-handle.centers)-Math.abs(b-handle.centers)).find(fits);
}

export function profiledRunnerCount(text: string): number | undefined {
  const numbers = new Set([...text.matchAll(/(?:направляющ\p{L}*[^.!?\n]{0,36})\s+(\d{1,2})\s*(?:к[-–]?т|комплект)/giu)].map(match => Number(match[1])));
  return numbers.size === 1 ? [...numbers][0] : undefined;
}

export function buildProfiledCabinet(body: Placement, profile: ProfiledFront, stock: { board: string; front: string; back?: string },
  authored: string, isWall: boolean, shelves: number, assumptions: Set<string>, frontCorners?: Module['frontCorners']): WebSpec {
  const horizontal = profile.arrangement === 'x', drawers = profile.kind === 'drawers' ? profile.count : 0;
  const boardThickness = material(stock.board).thickness;
  const opening = parametricCornerOpening({ ...body, frontCorners }, boardThickness);
  const availableWidth = opening ? opening.right - opening.left : body.width;
  const frontWidth = (horizontal ? availableWidth / profile.count : availableWidth) - 4;
  let frontHeight = (horizontal ? body.height : body.height / profile.count) - 4;
  if (opening) {
    const inside = body.height - 2 * boardThickness;
    const drawerHeight = shelves ? Math.min(inside * .52, (horizontal ? 1 : drawers) * 210) : inside;
    frontHeight = !drawers ? body.height - boardThickness - 4 : !horizontal && drawers > 1 ? drawerHeight / drawers - 4 :
      drawerHeight + boardThickness - 4;
    assumptions.add('Прямые фасады установлены между неподвижными радиусными боковинами. Проём по ширине ' +
      Math.round(availableWidth * 100) / 100 + ' мм.');
  }
  const thickness = material(stock.front).thickness;
  if (material(stock.front).kind !== 'front' || Math.min(frontWidth, frontHeight) < 60)
    throw modelError('MODEL_INVALID', 'Не хватает места под наблюдаемый рельеф. Уточните материал или габарит фасадного поля.');
  const frontMilling = facadeMilling(profile.relief, frontWidth, frontHeight, thickness);
  const readLength = /(?:длина\s+ручк\p{L}*|ручк\p{L}*\s+длин(?:ой|ою))\s*[:=—–-]?\s*(\d+(?:[.,]\d+)?)\s*(мм|см|м)(?!\p{L})/iu.exec(authored);
  const signedLength = lengthMm(readLength);
  const observedPull = noPull.test(authored) ? undefined : profile.pull;
  let frontHandle: Module['frontHandle'];
  if (observedPull) {
    const knob = observedPull.kind === 'knob';
    const side = observedPull.orientation === 'vertical' ? frontHeight : frontWidth;
    const capacity = knob && observedPull.section === 'round' ? Math.min(frontWidth, frontHeight) : side;
    const length = signedLength ?? Math.min(capacity - 14, knob ? 64 : Infinity, Math.round(side * observedPull.lengthRatio));
    if (length < 12 || length > capacity - 12)
      throw modelError('MODEL_INVALID', 'Указанная ручка не помещается на отдельном фасаде. Уточните длину ручки.');
    const barDiameter = Math.min(13, Math.max(7, Math.round(Math.min(frontWidth, frontHeight) * .05)));
    const knobWidth = observedPull.section === 'round' ? length : Math.min(length, Math.max(14, length * .65));
    if (knob && knobWidth > 100) throw modelError('MODEL_INVALID', 'Поперечник кнопки выходит за диапазон параметрической ручки.');
    const headDepth = knob ? Math.max(6, Math.min(14, length * .38)) : barDiameter;
    frontHandle = { ...(knob && { kind: 'knob' as const }), length, centers: knob ? 0 : length * .76,
      projection: knob ? headDepth + 12 : Math.max(16, barDiameter + 8), barDiameter: knob ? knobWidth : barDiameter,
      section: observedPull.section, barDepth: headDepth, postDiameter: knob ? Math.max(6, Math.min(13, knobWidth * .4)) : Math.min(8, barDiameter),
      screwDiameter: 4.5, orientation: observedPull.orientation, materialId: handleMaterials[observedPull.finish], xRatio: .5, yRatio: .5 };
    if (opening && !knob) {
      const centers = lengthMm(/(?:межосев(?:ое|ым)\s+(?:расстояни\p{L}*\s+)?|между\s+центрами\s+ручк\p{L}*\s*|межцентровое\s+(?:расстояни\p{L}*\s+)?)[=:—–-]?\s*(\d+(?:[.,]\d+)?)\s*(мм|см|м)(?!\p{L})/iu.exec(authored));
      const heights = drawers > 1 && !horizontal ? [frontHeight, frontHeight + boardThickness] : [frontHeight];
      const placed = barPostPlacement(body.name, frontHandle, centers, frontMilling, frontWidth, heights, thickness);
      if (placed === undefined)
        throw modelError('MODEL_INVALID', body.name + ' — крепление ручки пересекает пояс фрезеровки. Уточните межосевое расстояние или расположение ручки.');
      if (centers === undefined && placed !== frontHandle.centers)
        assumptions.add('Межосевое расстояние ручек ' + placed + ' мм выбрано с учётом фрезерованных поясов.');
      frontHandle.centers = placed;
    }
    assumptions.add('Отделка ручек выбрана по референсу. Сечение, вылет и присадка требуют сверки по каталогу.');
    if (signedLength === undefined) assumptions.add('Длина ручки принята ' + length + ' мм по доле фасада, видимой на снимке.');
  }
  // A technical schedule can explicitly supply wall hangers even when the photograph hides them.
  const cam = isWall && scheduledWallHangers(authored);
  const blum = drawers > 0 && runnerBrand.test(authored);
  const nominalLength = Math.floor((body.depth - thickness - material(stock.back ?? 'back-hdf').thickness - 17) / 50) * 50;
  const boxMaterial = boardBox.test(authored) ? 'board-plain-white-15' : undefined;
  const runner = blum && nominalLength >= 180 ? { family: 'generic', brand: 'BLUM', nominalLength } as const : undefined;
  assumptions.add('Количество и расположение замкнутых поясов определены по виду фасада. Глубина и сечение фрезеровки приняты для эскиза.');
  if (cam) assumptions.add('Навесы CAMAR указаны в ТЗ. В эскизе показана компоновка типовых навесов; серию и присадку согласуют отдельно.');
  if (blum) {
    const qty=profiledRunnerCount(authored)??drawers, noun=qty%10===1&&qty%100!==11?'комплект':qty%10>=2&&qty%10<=4&&!(qty%100>=12&&qty%100<=14)?'комплекта':'комплектов';
    assumptions.add('По ТЗ — '+qty+' '+noun+' направляющих BLUM. В модели показаны типовые профили; серия, артикул и присадка требуют выбора.');
  }
  const spec = webSpecSchema.parse({ version: 1, name: body.name, panels: [], assumptions: [...assumptions].slice(0,20), modules: [{
    id: body.id, name: body.name, x: body.x, y: body.y, z: body.z, yaw: body.yaw,
    width: body.width, height: body.height, depth: body.depth, plinth: 0, topStyle: 'cover-fronts', doors: drawers ? 0 : profile.count, drawers, shelves,
    ...(drawers > 0 && { drawerLayout: horizontal ? 'side-by-side' : 'stacked', partitions: horizontal ? drawers - 1 : 0 }),
    boardMaterial: stock.board, frontMaterial: stock.front, backMaterial: stock.back, frontMilling, frontHandle,
    ...(frontCorners && {frontCorners}),
    ...(drawers && (boxMaterial || runner) && { drawerBox: { materialId: boxMaterial, bottomMaterialId: boxMaterial, runner } }),
    ...(cam && { hanging: { family: 'camar' } }),
  }] });
  const scene = compileScene(spec);
  const fronts = scene.panels.filter(panel => panel.role === (drawers ? 'drawer-front' : 'front'));
  const motions = scene.motions?.filter(motion => motion.kind === (drawers ? 'drawer' : 'door')) ?? [];
  if (fronts.length !== profile.count || motions.length !== profile.count ||
      fronts.some(panel => panel.milling?.filter(cut => cut.id.startsWith('belt-')).length !== profile.relief.rings))
    throw modelError('MODEL_INVALID', 'Пояса фрезеровки и независимые движения не совпали с подтверждённой фасадной разметкой.');
  return spec;
}
