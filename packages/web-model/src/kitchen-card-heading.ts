import { ocrLines, recognizeWords } from './local-ocr.js';
import type { WebTurnInput } from './planner.js';
import type { SourceNote } from './reference-context.js';

const obscured=/\[(?:\.{3}|неразборчиво)\]/iu;
const wholeHeading=/^\s*\[(?:\.{3}|неразборчиво)\]\s*$/iu;
const maskedPrice=/\[(?:\.{3}|неразборчиво)\]\s*(?:₽|RUB|BYN|руб\p{L}*\.?)\s*[.]?\s*$/iu;
const title=/^(?:материалы\s+и\s+исполнение|техническое\s+(?:задание|описание)|спецификация(?:\s+изделия)?|technical\s+(?:specification|description)|materials\s+and\s+finishes?)\s*[:.]?$/iu;
const plain=(line:string)=>line.normalize('NFKC').toLowerCase().trim().replace(/^\d+[.)]\s*/u,'').replace(/[^\p{L}\p{N}]+/gu,' ').trim();

function recoverableText(note:SourceNote) {
  if(note.role!=='specification'||!note.transcribed||!note.needsOriginal||!note.requirements.length||note.uncertainty.length)return;
  const missingTitle=note.requirements.length>1&&wholeHeading.test(note.requirements[0]);
  const body=[...note.requirements.slice(missingTitle?1:0),...note.layout];
  if(body.some(line=>obscured.test(line.replace(maskedPrice,''))))return;
  const missingPrice=body.some(line=>maskedPrice.test(line));
  if(missingTitle||missingPrice)return {missingTitle,missingPrice};
}

/** Restore a verified heading and carry unknown printed prices without marking construction data as read. */
export function withVerifiedKitchenCardHeading(note:SourceNote,lines:readonly string[]):SourceNote {
  const text=recoverableText(note);
  if(!text)return note;
  let subject=note.subject, requirements=note.requirements;
  if(text.missingTitle){
    const meaningful=lines.filter(line=>(line.match(/\p{L}/gu)?.length??0)>3||(line.match(/\d/gu)?.length??0)>=3);
    const heading=meaningful[0]?.trim();
    if(!heading||!title.test(heading))return note;
    // Match the next literal row as well, to ensure the transcript starts here.
    const next=plain(meaningful[1]??''), followedBy=plain(note.requirements[1]);
    if(!next||followedBy!==next&&!followedBy.startsWith(next+' '))return note;
    subject=heading;
    requirements=[heading,...note.requirements.slice(1)];
  }
  const {needsOriginal:_,...literal}=note;
  return {...literal,subject,requirements,...(text.missingPrice&&{uncertainty:['Сумма из технической карточки не прочитана.']})};
}

export async function recoverKitchenCardHeadings(input:WebTurnInput,notes:readonly SourceNote[]) {
  return Promise.all(notes.map(async note=>{
    const source=input.images[note.image-1];
    const text=recoverableText(note);
    if(!text?.missingTitle)return withVerifiedKitchenCardHeading(note,[]);
    if(!source)return note;
    const words=await recognizeWords(Buffer.from(source.data,'base64'),{mode:11}).catch(()=>[]);
    return withVerifiedKitchenCardHeading(note,ocrLines(words));
  }));
}
