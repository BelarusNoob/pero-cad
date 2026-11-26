import type { MeasuredCasterFit } from './photo-casters.js';

const mm=String.raw`(-?\d+(?:[.,]\d+)?)\s*мм(?!\p{L})`;
const degrees=String.raw`(-?\d+(?:[.,]\d+)?)\s*(?:°|градус\p{L}*)`;
const decimal=(raw:string)=>Number(raw.replace(',','.'));

/** Explicit measured wheel data for this casing. Photo captions cannot silently supply the mounting coordinates. */
export function requestedCasterFit(text:string):MeasuredCasterFit|undefined {
  const source=text.normalize('NFKC').replaceAll('−','-').replaceAll('ё','е');
  const specification=source.split(/[;!?\n]|\.(?!\d)/u).find(line=>/^\s*(?:ролик\p{L}*|колес\p{L}*|роликов\p{L}*\s+опор\p{L}*)\s*:/iu.test(line));
  if(!specification||/примерно|около|ориентировочн/iu.test(specification))return;
  const read=(pattern:string,where:string,unit=mm)=>{
    const matches=[...where.matchAll(new RegExp(pattern+String.raw`\s*[:=]?\s*`+unit,'giu'))];
    return matches.length===1?decimal(matches[0][1]):undefined;
  };
  const diameterMm=read('диаметр(?:\\s+колеса)?',specification),treadWidthMm=read('(?:осевая\\s+)?ширина\\s+шин',specification);
  const axleSpanMm=read('общая\\s+(?:осевая\\s+)?ширина\\s+(?:пары|узла)',specification);
  const coverInsetMm=read('отступ\\s+кожуха',specification),capRadius=read('радиус\\s+крышки',specification),capProjection=read('выступ\\s+крышки',specification);
  const hoodOuterRadiusMm=read('(?:внешний|наружный)\\s+радиус\\s+кожуха',specification);
  const trailMm=read('вынос\\s+оси',specification),plateWidthMm=read('(?:сторона|ширина)\\s+площадки',specification);
  if(diameterMm===undefined||treadWidthMm===undefined||trailMm===undefined||plateWidthMm===undefined)return;
  const clause=(position:string,side:string)=>source.split(/[!?\n]|\.(?!\d)/u).find(line=>
    new RegExp(String.raw`^\s*`+position+String.raw`\s+`+side+String.raw`\s+ролик\s*:`,'iu').test(line));
  const angle=(line:string)=>read('поворот',line,degrees);
  const front=(side:string)=>{
    const line=clause('передний',side);
    if(!line)return;
    const xMm=read('(?<![\\p{L}\\d])[xх]',line),zMm=read('(?<![\\p{L}\\d])z',line),directionDeg=angle(line);
    if(xMm!==undefined&&zMm!==undefined&&directionDeg!==undefined&&Math.abs(directionDeg)<=360)return {xMm,zMm,directionDeg};
  };
  const rear=(side:string)=>{
    const line=clause('задний',side);
    return line?angle(line):undefined;
  };
  const left=front('левый'),right=front('правый');
  if(!left||!right)return;
  const a=rear('левый'),b=rear('правый');
  return {profile:{diameterMm,treadWidthMm,trailMm,plateWidthMm,...(axleSpanMm!==undefined&&{axleSpanMm}),
    ...(coverInsetMm!==undefined&&{coverInsetMm}),...(hoodOuterRadiusMm!==undefined&&{hoodOuterRadiusMm}),
    ...(capRadius!==undefined&&capProjection!==undefined&&{cap:{radiusMm:capRadius,projectionMm:capProjection}})},frontAxles:[left,right],
    ...(a!==undefined&&b!==undefined&&Math.abs(a)<=360&&Math.abs(b)<=360&&{rearDirections:[a,b]})};
}
