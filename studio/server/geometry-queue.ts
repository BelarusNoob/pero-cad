import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import type {GeometryReview} from '../kernel/geometry-review.js';
import type {BoringAudit} from '../kernel/boring-audit.js';
import type {HardwareMotionReview} from '../kernel/hardware-motion.js';
import type {JointAccessReport} from '../kernel/joint-access.js';
import type {PanelSheet} from '../kernel/panel-sheet.js';

type Artifact={b3d:Buffer;hashes:{b3d:string};geometryReview?:GeometryReview};
type Runner<T>=(bytes:Buffer,signal:AbortSignal)=>Promise<T>;
type Job<T>={stop:AbortController;result:Promise<T>;observers:number};
const worker=fileURLToPath(new URL('./geometry-worker.ts',import.meta.url));
const root=fileURLToPath(new URL('../../',import.meta.url));
const maxBytes=32*1024*1024;
const unavailable=(note='Не удалось проверить сетки архивной редакции.'):GeometryReview=>
  ({coverage:'unavailable',examined:0,notes:[note],findings:[]});

const workerTask=<T>(mode:'geometry'|'boring'|'motion'):Runner<T>=>(bytes,signal)=>new Promise((resolve,reject)=>{
  const env:NodeJS.ProcessEnv={};
  for(const key of ['PATH','SystemRoot','WINDIR','TEMP','TMP','TMPDIR']){
    if(process.env[key])env[key]=process.env[key];
  }
  const child=spawn(process.execPath,['--max-old-space-size=384','--import','tsx',worker,mode],{
    cwd:root,env,timeout:60000,killSignal:'SIGKILL',windowsHide:true,stdio:['pipe','pipe','ignore'],
  });
  let size=0,failed=false;
  const chunks:Buffer[]=[];
  const stop=()=>{failed=true;child.kill('SIGKILL');};
  // Дожидаемся close даже при отмене. Новое задание не должно стартовать, пока старое ещё живо.
  child.once('error',()=>{failed=true;});
  child.once('close',code=>{
    signal.removeEventListener('abort',stop);
    if(failed || code!==0)return reject(Error());
    try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}
    catch{reject(Error());}
  });
  child.stdin.once('error',stop);
  child.stdout.once('error',stop);
  child.stdout.on('data',(chunk:Buffer)=>{
    if(failed)return;
    size+=chunk.length;
    // Сведения о панелях и их торцах идут вместе с присадкой того же B3D.
    if(size>(mode==='boring'?4:1)*1024*1024)stop();
    else chunks.push(chunk);
  });
  signal.addEventListener('abort',stop,{once:true});
  child.stdin.end(bytes);
});

class FileQueue<T extends {coverage:string}> {
  private readonly cache=new Map<string,T>();
  private readonly pending=new Map<string,Job<T>>();
  private tail=Promise.resolve();
  private closed=false;
  constructor(private readonly run:Runner<T>,private readonly unavailable:(note?:string)=>T){}
  protected cacheable(review:T){return review.coverage!=='unavailable';}

  async close(){
    this.closed=true;
    for(const job of this.pending.values())job.stop.abort();
    await this.tail;
    this.cache.clear();
  }

  protected async calculate(b3d:Buffer,key:string,signal?:AbortSignal):Promise<T>{
    if(this.closed || signal?.aborted || !b3d.length || b3d.length>maxBytes)return this.unavailable();
    const cached=this.cache.get(key);
    if(cached)return cached;
    let task=this.pending.get(key);
    if(task?.stop.signal.aborted){
      // Дождаться закрытия прерванного процесса. Его результат не относится к новой вкладке.
      await task.result;
      return this.calculate(b3d,key,signal);
    }
    if(!task){
      // Один файл рассчитывается и один ждёт. В памяти не растёт очередь полных сборок.
      if(this.pending.size>=2)return this.unavailable('Проверка занята. Откройте редакцию повторно чуть позже.');
      const stop=new AbortController();
      const result=this.tail.then(async()=>{
        try{
          stop.signal.throwIfAborted();
          const review=await this.run(b3d,stop.signal);
          stop.signal.throwIfAborted();
          if(this.cacheable(review)){
            if(this.cache.size>=32)this.cache.delete(this.cache.keys().next().value!);
            this.cache.set(key,review);
          }
          return review;
        }catch{return this.unavailable();}
        finally{this.pending.delete(key);}
      });
      task={stop,result,observers:0};
      this.pending.set(key,task);
      this.tail=result.then(()=>{});
    }
    const job=task;
    job.observers++;
    const leave=()=>{if(--job.observers===0)job.stop.abort();};
    signal?.addEventListener('abort',leave,{once:true});
    try{return await job.result;}
    finally{signal?.removeEventListener('abort',leave);}
  }
}

export class GeometryQueue extends FileQueue<GeometryReview> {
  constructor(run:Runner<GeometryReview>=workerTask('geometry')){super(run,unavailable);}

  async get({geometryReview,hashes,b3d}:Artifact,signal?:AbortSignal):Promise<GeometryReview>{
    if(geometryReview?.contacts && geometryReview.motion)return geometryReview;
    const review=await this.calculate(b3d,hashes.b3d,signal);
    // В кэше хранится только результат вычислителя. Сохранённые замечания относятся к своей редакции.
    if(!geometryReview)return review;
    return {...geometryReview,
      contacts:geometryReview.contacts??review.contacts??{
        coverage:'unavailable',examined:0,pairs:[],unconnected:[],
        notes:['Не удалось измерить примыкания архивной редакции.'],
      },
      motion:geometryReview.motion??review.motion??{
        coverage:'unavailable',examined:0,motions:[],findings:[],
        notes:['Не удалось проверить траектории архивной редакции.'],
      },
    };
  }
}

// У примерочной сборки собственный хеш. Не используем замеры из эскиза без фурнитуры.
type AssemblyCheck=BoringAudit&{access?:JointAccessReport;implicitRotation?:boolean;panelSheet?:PanelSheet};
export class BoringQueue extends FileQueue<AssemblyCheck>{
  constructor(){
    super(workerTask('boring'),(note)=>({
      coverage:'unavailable',panels:0,owners:0,matched:0,through:0,banded:0,holes:[],
      notes:[note??'Не удалось проверить присадку пробной сборки.'],
    }));
  }
  protected override cacheable(review:AssemblyCheck){
    // Эскиз без каталожных отверстий имеет собственную проверенную ведомость.
    return super.cacheable(review)||(review.owners===0&&review.panelSheet?.coverage==='checked');
  }
  get({b3d,sha256}:{b3d:Buffer;sha256:string},signal?:AbortSignal){
    return this.calculate(b3d,sha256,signal);
  }
}

const noMotion=(note='Не удалось проверить открывание этой сборки.'):HardwareMotionReview=>({
  coverage:'unavailable',examined:0,tested:0,unverified:0,parts:[],motions:[],findings:[],notes:[note],
});

export class MotionQueue extends FileQueue<HardwareMotionReview>{
  constructor(run:Runner<HardwareMotionReview>=workerTask('motion')){super(run,noMotion);}

  async get({b3d,sha256}:{b3d:Buffer;sha256:string},signal?:AbortSignal):Promise<HardwareMotionReview>{
    if(signal?.aborted || !b3d.length || b3d.length>maxBytes)return noMotion();
    // Проверяем те же байты, которые получит отложенный расчёт. Буфер у вызывающего кода может измениться.
    const bytes=Buffer.from(b3d);
    const key=createHash('sha256').update(bytes).digest('hex');
    if(key!==sha256)return noMotion('Не удалось подтвердить, что файл относится к выбранной сборке.');
    const report=await this.calculate(bytes,key,signal);
    return signal?.aborted ? noMotion() : structuredClone(report);
  }
}
