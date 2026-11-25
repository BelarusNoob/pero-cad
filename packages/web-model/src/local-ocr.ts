import { spawn } from 'node:child_process';
import sharp from 'sharp';

export type OcrWord = {text:string;left:number;top:number;width:number;height:number;rotation:0|90|270;confidence:number;line:string};
export type OcrOptions = {rotation?:0|90|270;numeric?:boolean;mode?:6|11;scale?:number;allowSpacing?:boolean};

// A thin dimension or extension line can join several numeric labels in a single OCR word.
// Keep the original coordinate system and suppress long rulings on a separate OCR copy.
async function removeRulings(input:Buffer):Promise<Buffer> {
  const {data,info}=await sharp(input,{limitInputPixels:40_000_000}).rotate().flatten({background:'white'}).greyscale().raw().toBuffer({resolveWithObject:true});
  const {width,height}=info, output=Buffer.from(data),limit=Math.max(20,Math.round(Math.max(width,height)*.022));
  function strip(start:number,length:number,step:number) {
    let first=-1,last=-1;
    for(let i=0;i<=length+1;i++){
      if(i<length && data[start+i*step]<232) {if(first===-1) first=i; last=i;}
      else if(first>=0 && i-last>1) {
        if(last-first>=limit) for(let j=first;j<=last;j++)output[start+j*step]=255;
        first=-1;
      }
    }
  }
  for(let y=0;y<height;y++)strip(y*width,width,1);
  for(let x=0;x<width;x++)strip(x,height,width);
  return sharp(output,{raw:{width,height,channels:1}}).png().toBuffer();
}

const waiting: (()=>void)[]=[];
let occupied=0;
async function tesseract(picture: Buffer, args: string[]): Promise<string> {
  if(occupied>=3) await new Promise<void>(ok=>waiting.push(ok)); else occupied++;
  try {return await runOcr(picture,args);} finally {
    const next=waiting.shift();
    if(next)next();else occupied--;
  }
}
async function runOcr(picture: Buffer, args: string[]): Promise<string> {
  return new Promise((resolve,reject)=>{
    const proc=spawn(process.env.PERO_OCR_BIN || 'tesseract',['stdin','stdout',...args,'tsv'],{
      windowsHide:true,stdio:['pipe','pipe','ignore'],timeout:15_000,env:{...process.env,OMP_THREAD_LIMIT:'1'},
    });
    const out:Buffer[]=[];
    proc.once('error',reject);
    proc.stdout.on('data',(chunk:Buffer)=>out.push(chunk));
    proc.stdin.on('error',()=>{ /* An OCR process may exit before the end of a bad image. */ });
    proc.once('close',code=>code===0 ? resolve(Buffer.concat(out).toString('utf8')) : reject(Error('Local OCR unavailable.')));
    proc.stdin.end(picture);
  });
}

/** Local OCR boxes are converted back to original, EXIF-oriented pixels for CAD dimension binding. */
export async function recognizeWords(input:Buffer,options:OcrOptions={}):Promise<OcrWord[]> {
  const rotation=options.rotation??0, numeric=options.numeric??false;
  const original=await sharp(input,{limitInputPixels:40_000_000}).rotate().flatten({background:'white'}).greyscale().png().toBuffer({resolveWithObject:true});
  const ow=original.info.width,oh=original.info.height;
  const scale=options.scale??Math.min(numeric?3:4.5, (numeric?2600:1700)/Math.max(ow,oh));
  const width=Math.max(1,Math.round(ow*scale)),height=Math.max(1,Math.round(oh*scale));
  const enlarged=await sharp(original.data).resize({width,height,fit:'fill',kernel:'lanczos3'}).sharpen({sigma:.65}).png().toBuffer();
  const picture=rotation ? await sharp(enlarged).rotate(rotation).png().toBuffer() : enlarged;
  const args=['-l',numeric?'eng':'rus+eng','--oem','1','--psm',String(options.mode??(numeric?11:6)),'--dpi','300'];
  if (numeric && !options.allowSpacing) args.push('-c','tessedit_char_whitelist=0123456789.,');
  const raw=await tesseract(picture,args), words:OcrWord[]=[];
  for(const line of raw.split(/\r?\n/u).slice(1)){
    const [level,page,block,para,ln,,sl,st,sw,sh,score,...content]=line.split('\t');
    const text=content.join(' ').trim();
    if(level!=='5'||!text)continue;
    const [l,t,w,h,confidence]=[sl,st,sw,sh,score].map(Number);
    if(![l,t,w,h,confidence].every(Number.isFinite)||w<=0||h<=0)continue;
    const [x,y,rw,rh]=rotation===90?[t,height-l-w,h,w]:rotation===270?[width-t-h,l,h,w]:[l,t,w,h];
    words.push({text,left:x*ow/width,top:y*oh/height,width:rw*ow/width,height:rh*oh/height,
      rotation,confidence,line:[page,block,para,ln].join('.')});
  }
  return words;
}

export async function drawingWords(input:Buffer):Promise<OcrWord[]> {
  const clean=await removeRulings(input);
  const sets=await Promise.all([
    recognizeWords(clean,{numeric:true}),recognizeWords(clean,{numeric:true,rotation:90,allowSpacing:true}),
    recognizeWords(input,{numeric:true,rotation:90}),
  ]);
  const result:OcrWord[]=[];
  for(const word of sets.flat()){
    if(!/\d/u.test(word.text))continue;
    if(result.some(old=>old.rotation===word.rotation && old.text===word.text &&
        Math.abs(old.left-word.left)<4 && Math.abs(old.top-word.top)<4))continue;
    result.push(word);
  }
  return result;
}

export function ocrLines(words:readonly OcrWord[]):string[] {
  const lines=new Map<string,string[]>();
  for(const word of words){
    const list=lines.get(word.line)??[];
    list.push(word.text);lines.set(word.line,list);
  }
  return [...lines.values()].map(line=>line.join(' '));
}
