import { readConstructionInstructions } from './construction-evidence.js';
import { photoCaseworkHardware } from './fast-casework-hardware.js';
import { pocketFrontPlane } from './fast-casework-niche-pocket.js';
import type { FastPerception } from './fast-perception.js';
import type { SourceNote } from './reference-context.js';
import { material } from './spec.js';
import { storageOrder } from './storage-order.js';

type Block = FastPerception['blocks'][number];
type Box = Block['bbox'];
const span = (box:Box) => box[2]-box[0];
const centreY = (box:Box) => (box[1]+box[3])/2;
const sharesLane = (a:Box,b:Box) => Math.min(a[2],b[2])-Math.max(a[0],b[0])>=span(a)*.65;

function statedLengths(text:string,expression:RegExp) {
  const values=new Set([...text.matchAll(expression)].map(([,literal,unit])=>
    Number(literal.replace(',','.'))*(/^(?:см|cm)$/iu.test(unit??'')?10:1)));
  return values.size===1?[...values][0]:undefined;
}

function runnerDepth(text:string,series:string|undefined) {
  const stated=statedLengths(text,/(?:монтажн|номинальн)\p{L}*\s+длин\p{L}*\s+(?:направляющ|рельс)\p{L}*\s*[:=—–-]?\s*(\d+(?:[,.]\d+)?)\s*(мм|см|mm|cm)(?!\p{L})/giu);
  if(stated)return stated;
  if(series==='BOYARD СТАРТ')return statedLengths(text,/\b(?:DB8181[A-Z]*|SB\d{2}[A-Z]+(?:\.\d+)?)\/(\d{3})\b/giu);
  if(series==='BLUM TANDEM')return statedLengths(text,/\b(?:550|560)[FH](\d{3})0[A-Z]\b/giu);
}

/** Estimate space for an observed coat bench with an independently identified wall pocket. */
export function seatedCaseworkDepth(layout:FastPerception,block:Block,brief:string,notes:readonly SourceNote[]) {
  const parts=layout.accessories.filter(part=>part.parentId===block.id);
  const seats=parts.filter(part=>part.kind==='seat');
  const doors=block.faces.filter(face=>face.kind==='door'&&face.bbox[3]-face.bbox[1]>(block.bbox[3]-block.bbox[1])*.56);
  if(seats.length!==1||!doors.length)return;
  const [seat]=seats;
  const cards=notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal);
  const written=[brief,...cards.flatMap(note=>note.requirements)].join('\n');
  const inBay=block.faces.some(face=>face.kind==='open'&&sharesLane(seat.bbox,face.bbox)&&centreY(face.bbox)<centreY(seat.bbox));
  const clothing=parts.some(part=>part.kind==='hooks'&&sharesLane(part.bbox,seat.bbox)&&centreY(part.bbox)<centreY(seat.bbox))||
    /верхн\p{L}*\s+одежд|крючк\p{L}*\s+для\s+одежд|вешал\p{L}*\s+для\s+куртк/iu.test(written);
  if(!inBay||!clothing)return;
  const pocket=readConstructionInstructions(written).pocket;
  const observed=block.pockets?.filter(part=>part.shape==='inset'&&sharesLane(seat.bbox,part.opening)&&centreY(part.opening)<centreY(seat.bbox)&&
    (part.wallFront||part.back||part.evidence==='brief'))??[];
  if(observed.length!==1&&!pocket)return;

  const order=storageOrder(brief,cards), hardware=photoCaseworkHardware([written]);
  const front=order.frontMaterial?material(order.frontMaterial).thickness:22;
  const back=order.backMaterial?material(order.backMaterial).thickness:3;
  const lining=order.boardMaterial?material(order.boardMaterial).thickness:19;
  // Published bench depths are 340 mm for IKEA TJUSIG (50152703) and 380 mm for MUSKAN (50345957).
  const writtenSeat=statedLengths(written,/глубин\p{L}*\s+сидень\p{L}*\s*[:=—–-]?\s*(\d+(?:[,.]\d+)?)\s*(мм|см|mm|cm)(?!\p{L})/giu);
  const useful=writtenSeat??360;
  const hasDrawer=block.faces.some(face=>face.kind==='drawer');
  const runner=hasDrawer?runnerDepth(written,hardware.drawers?.name):undefined;
  // TANDEM calls for NL+3 inside the body. Reserve space in the sketch for other specified runners without selecting a SKU.
  const drawerSpace=runner?runner+front+back+(hardware.drawers?.name==='BLUM TANDEM'?3:10):0;
  const setback=pocket?.setbackMm??observed.find(part=>part.evidence==='brief')?.setbackMm;
  if(setback!==undefined&&setback<lining+10)return;
  const start=Math.max(drawerSpace,useful+front+back+lining+8+(setback??0));
  for(let depth=Math.ceil(start/10)*10;depth<=Math.ceil((start+Math.max(160,setback??0))/10)*10;depth+=10){
    const rear=depth-back-lining;
    const plane=pocketFrontPlane(rear,front,lining,setback,writtenSeat,new Set(),true);
    if(plane===undefined||plane-front-8<useful)continue;
    const assembly=runner?` Учтена монтажная длина направляющих ${runner} мм.`:
      hasDrawer&&hardware.drawers?` Монтажную длину ${hardware.drawers.name} уточните по выбранному типоразмеру.`:'';
    return {valueMm:depth,basis:`Эскиз по полезной глубине сиденья ${useful} мм с учётом переднего зазора, двух слоёв облицовки и кармана.${assembly} Глубину корпуса нужно сверить по боковому замеру.`};
  }
}
