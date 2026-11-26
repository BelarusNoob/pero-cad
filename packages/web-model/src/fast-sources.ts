import sharp from 'sharp';
import type { WebTurnInput } from './planner.js';
import { material, materialOptions } from './spec.js';
import { explicitSourceRoles, type SourceNote } from './reference-context.js';
import { specifiedStorageInventory } from './storage-inventory.js';
import { drawingWords, ocrLines, recognizeWords, type OcrWord } from './local-ocr.js';
import { readDimensionedViews, type DimensionedView, type DrawingEnvelope } from './fast-drawing.js';
import { attachFastDrawingRods } from './fast-casework-rods.js';
import { storageOrder } from './storage-order.js';
import { normalizeDeclaredArticles } from './fast-stock.js';

export type FastSources = {
  notes:SourceNote[];
  views:(DimensionedView & {image:number})[];
  hints:{image:number;text:string}[];
  sizes:{width:number;height:number}[];
  roles:(SourceNote['role']|undefined)[];
};
const folded=(s:string)=>s.normalize('NFKC').toLowerCase().replaceAll('ё','е');
const number='(\\d+(?:[.,]\\d+)?)';
const triple=new RegExp(number+'\\s*[×хx*«=]\\s*'+number+'\\s*[×хx*«=]\\s*'+number,'giu');

export function cleanCardLines(lines:readonly string[]):string[] {
  const flat=lines.join(' ').replace(/[\u00a0\u202f]/gu,' ').replace(/(\d)\s*(?:[×хx*«=])\s*(?=\d)/giu,'$1 × ')
    .replace(/(?<=\d)\s*\]\s+(?=\p{L})/gu,' ').replace(/(?<=\d)\s+(?:ым|мп)(?=\s|[.,;]|$)/giu,' мм');
  const pieces=flat.split(/\s+(?:[\d$§А-Я]{1,2}[.)]\s*)?(?=(?:корпус|фасад|спинка|задняя стенка|вставки и ручки|фурнитура|(?:внутреннее )?наполнение)\s*[:—–])|\s+(?=(?:корпус|спинка|задняя стенка|фасад)\s+(?:(?:бел\p{L}*|натуральн\p{L}*)\s+)?(?:ЛДСП|МДФ|ХДФ)(?!\p{L}))|\s+(?=наполнение\s+(?:одн|дв|\d))|(?=ПРИМЕЧАНИЕ)/giu)
    .map(line=>line.trim()).filter(Boolean);
  for (let i=pieces.length-2;i>=0;i--) {
    if (/^внутреннее$/iu.test(pieces[i]) && /^наполнение/iu.test(pieces[i+1])) {
      pieces.splice(i,2,pieces[i]+' '+pieces[i+1]);
    }
  }
  return pieces.map(line=>{
    const normalized=folded(line);
    const matches=materialOptions().flatMap(material=>{
      const match=/\b(EGGER)\s+([A-Z])(\d{3,5})\s+(ST\d+)\s+(.+?)\s+\d+\s*мм/iu.exec(material.name);
      if(!match)return [];
      const decor=folded(match[5]).split(/\s+/u).filter(Boolean);
      return decor.length>=2 && decor.every(word=>normalized.includes(word)) && normalized.includes(match[3])
        ? [{id:material.id,code:match[2].toUpperCase()+match[3]+' '+match[4].toUpperCase()}] : [];
    });
    if(matches.length===1) {
      // Use a catalogue identity only when both the printed base number and decor name corroborate it.
      return line.replace(/(?:EGGER|ЕГГЕР)\s+[A-ZА-Я\d]{3,7}\s+[$A-ZА-Я\d]{2,7}/iu,'EGGER '+matches[0].code);
    }
    return normalizeDeclaredArticles(line);
  });
}

export function printedEnvelopes(lines:readonly string[]):DrawingEnvelope[] {
  const result:DrawingEnvelope[]=[];
  const seen = new Set<string>();
  for(const line of lines) for(const fragment of line.split(/[;\n]|\.(?!\d)/u)) {
    for(const match of fragment.matchAll(triple)){
      const before=folded(fragment.slice(0,match.index)).slice(-130);
      const writtenOrder = /[(\s]([швгwhd])\s*[хx×/*]\s*([швгwhd])\s*[хx×/*]\s*([швгwhd])[)\s]*[–—:\-]*\s*$/iu.exec(before);
      const prefix = writtenOrder ? before.slice(0, writtenOrder.index) : before;
      const label = /(?:(лев\p{L}*|прав\p{L}*|центр\p{L}*|верхн\p{L}*|нижн\p{L}*|left|right)\s+)?(блок|шкаф|стеллаж|комод|тумб|корпус|габарит|издели|wardrobe|cabinet)\p{L}*\s*(№\s*\d+)?[()\s–—:\-]*$/iu.exec(prefix);
      if(!label) continue;
      const after = folded(fragment.slice(match.index+match[0].length));
      const declaredAfter = /^\s*(?:мм|mm|см|cm|м)?\s*\(\s*([швгwhd])\s*[хx×/*]\s*([швгwhd])\s*[хx×/*]\s*([швгwhd])\s*\)/iu.exec(after);
      if (writtenOrder && declaredAfter && writtenOrder.slice(1).join('')!==declaredAfter.slice(1).join('')) continue;
      const order = declaredAfter ?? writtenOrder;
      const unit=/^\s*(см|м(?!м)|cm)(?!\p{L})/iu.exec(after)?.[1];
      const k=unit==='м'?1000:unit?10:1;
      const axes = order ? order.slice(1).join('').replaceAll('ш','w').replaceAll('в','h').replaceAll('г','d') : 'whd';
      if(!['w','h','d'].every(axis=>axes.includes(axis)))continue;
      const dimensions = match.slice(1,4).map(v=>Number(v.replace(',','.'))*k);
      const [widthMm,heightMm,depthMm]=['w','h','d'].map(axis=>dimensions[axes.indexOf(axis)]);
      if([widthMm,heightMm,depthMm].some(v=>v<50||v>30_000))continue;
      const key=[label[1],label[2],label[3],widthMm,heightMm,depthMm].join('|');
      if(seen.has(key))continue;
      seen.add(key);
      result.push({widthMm,heightMm,depthMm});
    }
  }
  return result;
}

function cardNote(image:number,lines:string[]):SourceNote {
  return {image,role:'specification',subject:'Карточка изделия',requirements:lines,layout:[],measured:[],uncertainty:[],transcribed:true};
}

/** Material swatches can be both an image reference and an exact, printed component specification. */
export function finishSampleNote(index: number, rows: readonly string[], filename: string): SourceNote | undefined {
  const title = (filename + ' ' + rows.filter(line => /образец|отделк|поверхност|swatch|finish/iu.test(line)).join(' ')).toLowerCase();
  if (!/образ(?:ец|цы)|выкрас|sample|swatch/iu.test(title)) return;
  const roles = [
    { caption: 'Фасад', name: /фасад|лицев\p{L}*\s+поверхност|door\s+(?:finish|sample)|front\s+(?:finish|surface)/iu, field: 'frontMaterial' as const },
    { caption: 'Корпус', name: /корпу[сз]|carcass/iu, field: 'boardMaterial' as const },
    { caption: 'Спинка', name: /спинк|задн\p{L}*\s+стенк|back\s+panel/iu, field: 'backMaterial' as const },
  ].filter(role => role.name.test(title));
  if (roles.length !== 1 || /част[ьи]|частично|прав\p{L}*\s+(?:фасад|двер)|лев\p{L}*\s+(?:фасад|двер)/iu.test(title)) return;
  const role = roles[0];
  const labelled = rows.map(line => line.trim()).filter(line => /ЛДСП|МДФ|ХДФ|\bMDF\b|\bHDF\b/iu.test(line));
  const found = new Set(labelled.map(line => storageOrder('',[cardNote(index,[role.caption+': '+line])])[role.field]));
  if (found.size !== 1 || found.has(undefined)) return;
  const stock = material([...found][0]!);
  return {...cardNote(index,[role.caption + ': ' + stock.name]), role:'detail', subject:'Подписанный образец отделки'};
}

async function mightHaveFinishCaption(bytes: Buffer, filename: string): Promise<boolean> {
  if (/образец|выкрас|swatch|sample/iu.test(filename)) return true;
  const { data } = await sharp(bytes,{limitInputPixels:40_000_000}).resize({width:96,height:72,fit:'inside'})
    .flatten({background:'white'}).removeAlpha().toColourspace('srgb').raw().toBuffer({resolveWithObject:true});
  let paper = 0;
  for (let i=0;i<data.length;i+=3) {
    const lo = Math.min(data[i],data[i+1],data[i+2]);
    if(lo>227 && Math.max(data[i],data[i+1],data[i+2])-lo<22) paper++;
  }
  return paper/(data.length/3)>.40;
}

async function readCard(bytes:Buffer,index:number,filename:string) {
  const meta=await sharp(bytes).metadata();
  const scale=Math.min(6,2100/Math.max(meta.width??800,meta.height??600));
  const passes=await Promise.all([recognizeWords(bytes),recognizeWords(bytes,{scale})]);
  const variants=passes.map(words=>cleanCardLines(ocrLines(words)));
  const identified = (lines: string[]) => {
    const order=storageOrder('',[cardNote(index,lines)]);
    return [order.boardMaterial,order.frontMaterial,order.backMaterial].filter(Boolean).length;
  };
  // A dense text pass can discard pairs of widely separated label/value columns entirely.
  if (!variants.some(lines => identified(lines)>=2)) {
    const sparse = await recognizeWords(bytes,{mode:11});
    const swatch = finishSampleNote(index,ocrLines(sparse.filter(word=>word.confidence>=65)),filename);
    if (swatch) return swatch;
    variants.push(cleanCardLines(ocrLines(sparse)));
  }
  // Prefer an independent pass that recognizes the complete technical terms. Never fabricate a missing word.
  const terms=/реечная\s+панель|настенное\s+зеркало|торцев\p{L}*\s+ручк\p{L}*|внутреннее\s+наполнение|открывание\s+нажатием/giu;
  const score=(lines:string[])=>Object.keys(specifiedStorageInventory('',[cardNote(index,lines)])).length*5+
    printedEnvelopes(lines).length*3+identified(lines)*5+(lines.join(' ').match(/\b[UWHF]\d{3,5}\s+ST\d+\b/giu)?.length??0)*2+
    (lines.join(' ').match(terms)?.length??0);
  const best=variants.sort((a,b)=>score(b)-score(a))[0];
  // Keep the stronger independent reading of a single clause when one scale lost a material identifier.
  const headings=['корпус','спинка','задняя стенка','фасад','вставки','фурнитура','внутреннее','наполнение','примечание'];
  const heading=(line:string)=>headings.find(h=>folded(line).replace(/^[\d.$)\s]+/u,'').startsWith(h));
  const combined=[...new Set(best.filter(line=>!heading(line)))];
  for(const head of headings){
    const readings = variants.map(lines=>lines.filter(line=>heading(line)===head)).filter(lines=>lines.length);
    if(readings.length) {
      const strongest = readings.reduce((a,b)=>score(b)>score(a) || (score(a)===score(b) && b.length>a.length) ? b : a);
      combined.push(...new Set(strongest));
    }
  }
  if(!combined.length)combined.push(...best);
  return cardNote(index,combined);
}

async function namedRole(bytes:Buffer,name:string,declared:SourceNote['role']|undefined) {
  if(declared)return declared;
  if(/спецификац|карточк|характерист|материал|смета|specification/iu.test(name))return 'specification';
  if(/черт[её]ж|эскиз|схема|drawing|sketch/iu.test(name))return 'layout';
  if(/рендер|образец|визуализац|render|finish/iu.test(name))return 'appearance';
  const {data,info}=await sharp(bytes,{limitInputPixels:40_000_000}).resize({width:225,height:160,fit:'inside'})
    .flatten({background:'white'}).greyscale().raw().toBuffer({resolveWithObject:true});
  let white=0, dark=0, textRows=0, ruled=0;
  for(let y=0;y<info.height;y++){
    let run=0, lightInk=0, lightRuns=0, priorLight=false;
    for(let x=0;x<info.width;x++){
      const pix=data[y*info.width+x];if(pix>=245)white++;
      if(pix<65)dark++;
      const light=pix>115;
      if(light){lightInk++;if(!priorLight)lightRuns++;}
      priorLight=light;
      if(pix<212)run++;else run=0;
      if(run===Math.ceil(info.width*.42))ruled++;
    }
    if(lightRuns>=4 && lightInk<info.width*.55)textRows++;
  }
  if(white/data.length>.74)return ruled>=3?'layout':'specification';
  // Dark screenshots need an OCR content check; a dark finish alone is never a specification.
  if(dark/data.length>.68 && textRows>=4)return 'check-text';
  return undefined;
}

export async function collectFastSources(input:WebTurnInput):Promise<FastSources> {
  const declaration=explicitSourceRoles(input), n=input.images.length;
  const notes:SourceNote[]=[], drawings:{image:number;words:OcrWord[]}[]=[], hints:{image:number;text:string}[]=[];
  const roles:FastSources['roles']=new Array(n), sizes:FastSources['sizes']=new Array(n);
  let next=0;
  async function worker() {
    while(next<n){
      const i=next++, image=input.images[i], index=i+1, bytes=Buffer.from(image.data,'base64');
      const meta=await sharp(bytes,{limitInputPixels:40_000_000}).metadata();
      const rotated=(meta.orientation??0)>=5;
      sizes[i]={width:(rotated?meta.height:meta.width)??0,height:(rotated?meta.width:meta.height)??0};
      const localRole=await namedRole(bytes,image.name??'',declaration(image.sourceImageNumber??index));
      roles[i]=localRole==='check-text'?undefined:localRole;
      try{
        if(roles[i]==='layout'){
          const words=await drawingWords(bytes);drawings.push({image:index,words});
        }else if(roles[i]==='specification'||localRole==='check-text'){
          const note=await readCard(bytes,index,image.name??'');
          const detectedText=note.requirements.join(' ');
          const technical=[/материал|material/iu,/фасад|front/iu,/корпус|carcass/iu,/фурнитур|hardware/iu,/мдф|лдсп|хдф|mdf|hdf/iu]
            .filter(term=>term.test(detectedText)).length;
          if(note.requirements.length && (localRole!=='check-text'||technical>=2)){
            roles[i]=note.role;
            notes.push(note);
            hints.push({image:index,text:note.requirements.join('\n')});
          }
        }else if(await mightHaveFinishCaption(bytes,image.name??'')){
          const words=await recognizeWords(bytes,{mode:11});
          const note=finishSampleNote(index,ocrLines(words.filter(w=>w.confidence>=65)),image.name??'');
          if(note){
            roles[i]='detail';
            notes.push(note);
            hints.push({image:index,text:note.subject + '. Форма и число створок заданы на общем виде. ' + note.requirements.join('\n')});
          }
        }
      }catch(error){
        input.onActivity?.({stage:'reference',title:'Использую исходное изображение №'+index,detail:'Локальное чтение не дало надёжных подписей.'});
      }
    }
  }
  await Promise.all(Array.from({length:Math.min(2,n)},worker));
  const envelopes=printedEnvelopes([input.text,...notes.flatMap(note=>note.requirements)]);
  const boardId=storageOrder(input.text,notes).boardMaterial;
  const boardThickness=boardId ? material(boardId).thickness : undefined;
  const inventory=specifiedStorageInventory(input.text,notes);
  const written = [input.text, ...notes.flatMap(note => note.requirements)].join('\n');
  // A written clearance or explicit requirement for unrounded dimensions outranks drawing label precision.
  const strictClearance = /без\s+округлен|без\s+округлён|no\s+rounding|(?:проем|проём|просвет|зазор|прол[её]т|между\s+полками|clearance)\p{L}*[^.;\n]{0,40}\d|\d+(?:[,.]\d+)?\s*(?:мм|mm)\s+(?:между\s+полками|clearance)/iu.test(written);
  const views:FastSources['views']=[];
  for(const {image,words} of drawings.sort((a,b)=>a.image-b.image)){
    const bytes=Buffer.from(input.images[image-1].data,'base64');
    let result=await readDimensionedViews(bytes,words,{envelopes,stockThicknessMm:boardThickness,allowIntegerLabelRounding:!strictClearance});
    if(inventory.rods && result.length)result=await attachFastDrawingRods(bytes,result,inventory.rods);
    views.push(...result.map(view=>({...view,image})));
    const fact=result.map((view,i)=>'Вид '+(i+1)+': наружный '+view.widthMm+' × '+view.heightMm+' мм; проёмы '+view.columns.map(c=>c.clearWidthMm).join('/')+' мм.').join(' ');
    if(fact)hints.push({image,text:fact});
  }
  return {notes:notes.sort((a,b)=>a.image-b.image),views,hints:hints.sort((a,b)=>a.image-b.image),sizes,roles};
}
