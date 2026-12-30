import {projectedRange} from '../../packages/web-model/src/contours.js';
import {nativeChild,type B3dImportProfile,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import type {Segment} from '../../packages/web-model/src/spec.js';
import type {PanelBand,PanelSizes} from './panel-sheet-types.js';

type Size=[number,number];
const mm=(v:number)=>Number(v.toFixed(6));

// Каждый отрезок должен покрывать одну целую сторону. Направление записи
// отрезка и порядок обхода не влияют на номер стороны. Ключи 0,1 — U−,U+,
// ключи 2,3 — V−,V+. Лента меняет размер поперёк своего отрезка.
function rectangleSides(contour:Segment[],ranges:[Size,Size]){
  if(contour.length!==4)return;
  const sides:number[]=[];
  for(const s of contour){
    if(s.type!=='line')return;
    const axis=s.start[0]===s.end[0]?0:1;
    if(s.start[axis]!==s.end[axis])return;
    const side=ranges[axis].indexOf(s.start[axis]);
    const other=1-axis;
    if(side<0||Math.min(s.start[other],s.end[other])!==ranges[other][0]||
       Math.max(s.start[other],s.end[other])!==ranges[other][1])return;
    sides.push(axis*2+side);
  }
  if(new Set(sides).size===4)return sides;
}

/** Размеры в локальных U и V исходного контура. Не влияют на B3D и присадку. */
export function panelSizes(node:NativeNode,profile:B3dImportProfile,contour:Segment[],bands:PanelBand[]):PanelSizes|undefined{
  const ranges:[Size,Size]=[projectedRange(contour,[1,0]),projectedRange(contour,[0,1])];
  const u=ranges[0][1]-ranges[0][0],v=ranges[1][1]-ranges[1][0];
  const contourMm:Size=[mm(u),mm(v)];
  if(!contourMm.every(x=>Number.isFinite(x)&&x>0))return;
  const unresolved=(note:string):PanelSizes=>({
    contourMm,finishedMm:null,coreMm:null,blankMm:null,basis:'unresolved',note,
  });
  if(nativeChild(node,'Bent')||nativeChild(node,'BentContour'))
    return unresolved('Только габарит развёртки гнутой панели.');
  const sides=rectangleSides(contour,ranges);
  if(!sides)return unresolved('Только габарит ограничивающего прямоугольника контура.');
  if(['Cuts','Holes','Plastics'].some(name=>nativeChild(node,name)?.children.length))
    return unresolved('Только габарит контура. Влияние дополнительных обработок не проверено.');
  if(!bands.length)return {
    contourMm,finishedMm:[...contourMm],coreMm:[...contourMm],blankMm:[...contourMm],basis:'plain',
    note:'Прямоугольная плита без записей кромки. Настройки раскроя не учтены.',
  };
  // В контрольных B3D 10.13 и 23.15 записанное Clip=false сопровождалось
  // ClipPanel=true в БАЗИСе. Остальные режимы по этому наблюдению не выводим.
  const trim:Size=[0,0],allowance:Size=[0,0];
  const seen=new Set<number>();
  for(const band of bands){
    const side=sides[band.segment];
    if(profile==='25.17'||side===undefined||seen.has(side)||band.clip!==false||
       band.thicknessMm<=0||band.allowanceMm===null||band.allowanceMm<0)
      return unresolved('Только габарит контура. Не подтверждены условия подрезки или припуска.');
    seen.add(side);
    const axis=side<2?0:1;
    trim[axis]+=band.thicknessMm;
    allowance[axis]+=band.allowanceMm;
  }
  const core:Size=[u-trim[0],v-trim[1]];
  const coreMm:Size=[mm(core[0]),mm(core[1])];
  const blankMm:Size=[mm(core[0]+allowance[0]),mm(core[1]+allowance[1])];
  if(![...coreMm,...blankMm].every(x=>Number.isFinite(x)&&x>0))
    return unresolved('Только габарит контура. Проверьте толщины лент и припуски.');
  return {contourMm,finishedMm:[...contourMm],coreMm,blankMm,basis:'trim-assumed',
    note:'Условно при подрезке на толщину кромок. Припуск учтён в заготовке. Перед раскроем нужна сверка.'};
}
