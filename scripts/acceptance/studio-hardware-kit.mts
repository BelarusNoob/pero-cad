import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,mkdir,mkdtemp,open,readdir,rename,rm,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {checkDirectory,separate,unchanged,verifiedFile} from '../../apps/api/src/web/catalog-files.js';
import {hardwareIndexMaxBytes,loadHardwareCatalog,readHardwareInstallations,type HardwareInstallation} from '../../studio/library/hardware-catalog.js';

const repository=fileURLToPath(new URL('../../',import.meta.url));
const mountingFile='_mounting.json';
const sha=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const options={mode:0o600,flag:'wx',flush:true};
class KitError extends Error{}
function check(ok:unknown,message:string):asserts ok{
  if(!ok)throw new KitError(message);
}
function directory(raw:string){
  const valid='Укажите абсолютные пути локальных папок без переходов на другие уровни.';
  check(isAbsolute(raw)&&raw===raw.trim()&&!/^[\\/]{2}|[\x00-\x1f]|[\\/]\.{1,2}(?:[\\/]|$)/u.test(raw),valid);
  if(process.platform==='win32'){
    check(/^[a-z]:[\\/]/iu.test(raw)&&!/[:*?"<>|]|[ .](?:[\\/]|$)/u.test(raw.slice(2)),valid);
  }
  const path=resolve(raw);
  check(dirname(path)!==path,valid);
  separate(path,[repository]);
  return path;
}

async function absent(path:string){
  try{await lstat(path);return false;}
  catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return true;
    throw error;
  }
}
async function checkFolder(path:string){
  await checkDirectory(path,[]);
  for(let p=path;dirname(p)!==p;p=dirname(p))
    check(await absent(join(p,'.git')),'Храните закрытые карточки и версии вне репозитория.');
}

// Читаем ровно исходный размер через открытый дескриптор. Перед публикацией
// проверяем, что карточки не были заменены при подготовке комплекта.
async function sourceFile(path:string,limit=32*1024*1024){
  const before=await lstat(path,{bigint:true});
  check(before.isFile()&&before.nlink===1n&&before.size>0&&before.size<=BigInt(limit),
    'Нужны отдельные обычные файлы. Размер каждой карточки до 32 МиБ, требований к монтажу до 1 МиБ.');
  const handle=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  const recheck=async()=>unchanged(before,await lstat(path,{bigint:true}));
  try{
    unchanged(before,await handle.stat({bigint:true}));
    const bytes=Buffer.alloc(Number(before.size));
    for(let offset=0;offset<bytes.length;){
      const {bytesRead}=await handle.read(bytes,offset,bytes.length-offset,offset);
      check(bytesRead>0,'Файл изменился во время чтения.');
      offset+=bytesRead;
    }
    unchanged(before,await handle.stat({bigint:true}));
    await recheck();
    return {bytes,recheck};
  }finally{await handle.close();}
}

export async function buildHardwareKit(input:string,destination:string){
  const source=directory(input),out=directory(destination),parent=dirname(out);
  separate(source,[out]);
  await checkFolder(source);
  await checkFolder(parent);
  const used='Такая версия уже существует. Задайте другое имя новой папки.';
  check(await absent(out),used);
  const names=(await readdir(source)).sort();
  const cards=names.filter(name=>name!==mountingFile);
  check(cards.length>0&&cards.length<=4096,'В исходной папке должно быть от 1 до 4096 карточек.');
  check(cards.every(file=>file!=='index.json'&&/^[a-z0-9]+(?:-[a-z0-9]+)*\.json$/u.test(file)),
    'Оставьте только карточки с именами вида item-1.json и необязательный файл _mounting.json. Не переносите прежний index.json.');
  const stage=await mkdtemp(join(parent,'.pero-hardware-'));
  const identity=await lstat(stage,{bigint:true});
  let moved=false;
  try{
    const items=[],checks=[];
    let installations=new Map<string,HardwareInstallation>();
    if(names.includes(mountingFile)){
      const {bytes,recheck}=await sourceFile(join(source,mountingFile),hardwareIndexMaxBytes);
      checks.push(recheck);
      try{installations=readHardwareInstallations(bytes);}
      catch{throw new KitError('Проверьте формат требований к монтажу и повторы карточек в _mounting.json.');}
    }
    for(const file of cards){
      const {bytes,recheck}=await sourceFile(join(source,file));
      checks.push(recheck);
      const id=file.slice(0,-5),installation=installations.get(id);
      items.push({id,file,bytes:bytes.length,sha256:sha(bytes),...(installation&&{installation})});
      installations.delete(id);
      await writeFile(join(stage,file),bytes,options);
    }
    check(!installations.size,'В _mounting.json указана карточка, которой нет в исходной папке.');
    const index=Buffer.from(JSON.stringify({version:1,kind:'pero-hardware',releaseAllowed:false,items},null,2));
    check(index.length<=hardwareIndexMaxBytes,'Индекс фурнитуры с требованиями к монтажу превышает 1 МиБ.');
    const sha256=sha(index);
    await writeFile(join(stage,'index.json'),index,options);
    const prepared=await loadHardwareCatalog(stage,sha256);
    await checkFolder(source);
    check(JSON.stringify((await readdir(source)).sort())===JSON.stringify(names),'Во время сборки состав карточек изменился.');
    for(const repeat of checks)await repeat();
    await prepared.recheck();

    // Обычное mkdir без recursive не допускает замены даже пустой папки
    // при конкурирующих запусках. Признак готовности пишется последним.
    await checkFolder(parent);
    await mkdir(out,{mode:0o700});
    await checkFolder(out);
    const target=join(out,'hardware-kit');
    check(await absent(target),used);
    await rename(stage,target);
    moved=true;
    const final=await loadHardwareCatalog(target,sha256);
    await final.recheck();
    const pin=join(out,'hardware-sha256'),value=Buffer.from(sha256+'\n');
    await writeFile(pin,value,options);
    await verifiedFile(pin,sha(value),value.length);
    return {count:final.templates.length,sha256};
  }finally{
    // Удаляем только свою временную папку, если она не была перемещена.
    if(!moved){
      await checkDirectory(parent,[]);
      const current=await lstat(stage,{bigint:true});
      if(current.isDirectory()&&current.ino===identity.ino&&current.dev===identity.dev)
        await rm(stage,{recursive:true});
    }
  }
}

async function main(){
  const {values}=parseArgs({options:{
    source:{type:'string',multiple:true},out:{type:'string',multiple:true},help:{type:'boolean'},
  }});
  const usage='node --import tsx scripts/acceptance/studio-hardware-kit.mts --source <папка карточек> --out <новая папка версии>';
  if(values.help){console.log(usage);return;}
  check(values.source?.length===1&&values.out?.length===1,usage);
  const {count,sha256}=await buildHardwareKit(values.source[0],values.out[0]);
  console.log('Проверено карточек — '+count+'\nSHA-256 индекса — '+sha256+'\nЛокальная версия готова для примерки.');
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  main().catch(error=>{
    console.error(error instanceof KitError?error.message:
      'Не удалось подготовить версию. Проверьте права на папки, отсутствие ссылок и формат карточек.');
    process.exitCode=1;
  });
}
