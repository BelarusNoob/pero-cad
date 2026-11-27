import sharp from 'sharp';
import { ocrLines, recognizeWords, type OcrWord } from './local-ocr.js';
import type { WebTurnInput } from './planner.js';
import type { SourceNote } from './reference-context.js';

const obscured=/\[(?:\.{3}|неразборчиво)\]/iu;
const wholeHeading=/^\s*\[(?:\.{3}|неразборчиво)\]\s*$/iu;
const obscuredPrefix=/^\s*\[(?:\.{3}|неразборчиво)\](?:\s*\([^()\r\n]{1,180}\))?\s*$/iu;
const maskedPrice=/\[(?:\.{3}|неразборчиво)\]\s*(?:₽|RUB|BYN|руб\p{L}*\.?)\s*[.]?\s*$/iu;
const title=/^(?:материалы\s+и\s+исполнение|техническое\s+(?:задание|описание)|спецификация(?:\s+изделия)?|technical\s+(?:specification|description)|materials\s+and\s+finishes?)\s*[:.]?$/iu;
const plain=(line:string)=>line.normalize('NFKC').toLowerCase().trim().replace(/^\d+[.)]\s*/u,'').replace(/[^\p{L}\p{N}]+/gu,' ').trim();

function recoverableText(note:SourceNote) {
  if(note.role!=='specification'||!note.transcribed||!note.needsOriginal||!note.requirements.length||note.uncertainty.length)return;
  const clippedPrefix=note.requirements.length>2&&obscuredPrefix.test(note.requirements[0])&&!/\d/u.test(note.requirements[0])&&
    title.test(note.requirements[1].trim());
  const missingTitle=!clippedPrefix&&note.requirements.length>1&&wholeHeading.test(note.requirements[0]);
  const body=[...note.requirements.slice(missingTitle||clippedPrefix?1:0),...note.layout];
  if(body.some(line=>obscured.test(line.replace(maskedPrice,''))))return;
  const missingPrice=body.some(line=>maskedPrice.test(line));
  if(missingTitle||clippedPrefix||missingPrice)return {missingTitle,clippedPrefix,missingPrice};
}

/** Restore a verified heading and carry unknown printed prices without marking construction data as read. */
export function withVerifiedKitchenCardHeading(note:SourceNote,lines:readonly string[],clippedMargin=false):SourceNote {
  const text=recoverableText(note);
  if(!text)return note;
  let subject=note.subject, requirements=note.requirements;
  if(text.missingTitle||text.clippedPrefix){
    const meaningful=lines.filter(line=>(line.match(/\p{L}/gu)?.length??0)>3||/\d/u.test(line));
    const heading=meaningful[0]?.trim();
    if(!heading||!title.test(heading))return note;
    if(text.clippedPrefix&&(!clippedMargin||plain(heading)!==plain(note.requirements[1])))return note;
    // Match the next literal row as well, to ensure the transcript starts here.
    const next=plain(meaningful[1]??''), followedBy=plain(note.requirements[text.clippedPrefix?2:1]);
    if(!next||followedBy!==next&&!followedBy.startsWith(next+' '))return note;
    subject=heading;
    requirements=text.clippedPrefix?note.requirements.slice(1):[heading,...note.requirements.slice(1)];
  }
  const {needsOriginal:_,...literal}=note;
  return {...literal,subject,requirements,...(text.missingPrice&&{uncertainty:['Сумма из технической карточки не прочитана.']})};
}

/** A tiny coloured strip cut by the edge of the image is separate from the first printed row. */
export async function verifiedClippedCardMargin(image:Buffer,words:readonly OcrWord[]) {
  const headings=[...new Set(words.map(word=>word.line))].flatMap(line=>{
    const items=words.filter(word=>word.line===line);
    return title.test(items.map(word=>word.text).join(' '))?[items]:[];
  });
  if(headings.length!==1)return false;
  const heading=headings[0],top=Math.min(...heading.map(word=>word.top));
  const glyph=Math.min(...heading.map(word=>word.height));
  const clipped=Math.floor(glyph*.60),margin=Math.floor(top)-1;
  if(clipped<1||margin<glyph||margin>glyph*6||words.some(word=>word.top<top-1&&
    (/\d/u.test(word.text)||word.top+word.height>clipped+1)))return false;
  const {data,info}=await sharp(image,{limitInputPixels:40_000_000}).rotate().flatten({background:'white'})
    .toColourspace('srgb').raw().toBuffer({resolveWithObject:true});
  if(info.channels!==3||margin>=info.height)return false;
  let colourRun=0,stripLeft=info.width,stripRight=-1;
  for(let y=0;y<margin;y++){
    let longest=0,run=0,ink=0,inkLeft=info.width,inkRight=-1;
    for(let x=0;x<info.width;x++){
      const start=3*(y*info.width+x),r=data[start],g=data[start+1],b=data[start+2];
      const saturation=Math.max(r,g,b)-Math.min(r,g,b);
      if(saturation>35){
        longest=Math.max(longest,++run);
        if(y===0){stripLeft=Math.min(stripLeft,x);stripRight=x;}
      }else run=0;
      if(Math.min(r,g,b)<220||saturation>35){ink++;inkLeft=Math.min(inkLeft,x);inkRight=x;}
    }
    if(ink>1&&(y>=clipped||inkLeft<stripLeft-glyph||inkRight>stripRight+glyph))return false;
    if(y===0)colourRun=longest;
  }
  return colourRun>=Math.max(12,4*glyph);
}

export async function recoverKitchenCardHeadings(input:WebTurnInput,notes:readonly SourceNote[]) {
  return Promise.all(notes.map(async note=>{
    const source=input.images[note.image-1];
    const text=recoverableText(note);
    if(!text?.missingTitle&&!text?.clippedPrefix)return withVerifiedKitchenCardHeading(note,[]);
    if(!source)return note;
    const image=Buffer.from(source.data,'base64'),words=await recognizeWords(image,{mode:11}).catch(()=>[]);
    const clippedMargin=text.clippedPrefix&&await verifiedClippedCardMargin(image,words).catch(()=>false);
    return withVerifiedKitchenCardHeading(note,ocrLines(words),clippedMargin);
  }));
}
