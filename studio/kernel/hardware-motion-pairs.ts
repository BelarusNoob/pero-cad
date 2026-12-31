import {Box3,Vector3} from 'three';
import type {Motion,MotionTrack} from '../../packages/web-model/src/spec.js';
import {MotionLimit,overlaps,type MotionBody} from './hardware-motion-geometry.js';

export type Owner={motion:Motion;track:MotionTrack};
type Pair=[number,number];

// Внешняя оценка пути, не заключение о пересечении. Для поворота строим
// габарит целых окружностей восьми углов, в том числе при наклонной оси.
function sweptBox(body:MotionBody,driver?:Owner){
  if(!driver)return body.box;
  const {motion,track}=driver;
  if(track.type==='slide'){
    const shift=new Vector3(...track.offset).multiplyScalar(motion.base?-1:1);
    return body.box.clone().translate(shift).union(body.box);
  }
  const axis=new Vector3(...track.axis).normalize(),pivot=new Vector3(...track.pivot);
  const reach=axis.toArray().map(n=>Math.sqrt(Math.max(0,1-n*n)));
  const result=new Box3();
  const {min,max}=body.box;
  for(const x of [min.x,max.x])for(const y of [min.y,max.y])for(const z of [min.z,max.z]){
    const point=new Vector3(x,y,z);
    const center=point.clone().sub(pivot).projectOnVector(axis).add(pivot);
    const radius=point.distanceTo(center);
    const delta=new Vector3(reach[0]*radius,reach[1]*radius,reach[2]*radius);
    result.expandByPoint(center.clone().sub(delta));
    result.expandByPoint(center.add(delta));
  }
  return result;
}

// Сначала по одной потенциальной внешней помехе каждого механизма. Одна
// сложная ветвь не должна занять весь расчёт, пока соседние ещё не начаты.
// Затем взаимно неподвижные пары и детали одной подтверждённой установки.
// Храним только текущую позицию обхода, без таблицы всех пар изделия.
export function* motionPairs(bodies:MotionBody[],drivers:Map<string,Owner>,kits:Map<string,unknown>){
  const n=bodies.length,hardware=bodies.filter(b=>b.hardware).length;
  const owners=bodies.map(b=>drivers.get(b.id));
  const bounds=bodies.map((b,i)=>sweptBox(b,owners[i]));
  const groups=new Map<Motion|undefined,number[]>();
  for(let i=0;i<n;i++){
    const m=owners[i]?.motion;
    if(!groups.has(m))groups.set(m,[]);
    groups.get(m)!.push(i);
  }
  let scans=4_000_000;
  function* candidates(indices:number[],external:boolean):Generator<Pair>{
    for(const i of indices){
      const end=i<hardware?n:hardware;
      for(let j=0;j<end;j++){
        if(--scans<0)throw new MotionLimit();
        // Подвижная пара приписана подвижному участнику, при равном
        // статусе обоих — первому. На выходе фурнитура всегда первая.
        if(!!owners[i]===!!owners[j]?j<=i:!owners[i])continue;
        if(!overlaps(bounds[i],bounds[j]))continue;
        const kit=kits.get(bodies[i].id);
        const internal=kit!==undefined&&kit===kits.get(bodies[j].id);
        const changing=owners[i]?.track!==owners[j]?.track;
        if(external===(changing&&!internal))yield i<j?[i,j]:[j,i];
      }
    }
  }
  for(const external of [true,false]){
    const queue=Array.from(groups).flatMap(([m,indices])=>!m&&external?[]:[candidates(indices,external)]);
    while(queue.length)for(let k=0;k<queue.length;){
      const next=queue[k].next();
      if(next.done)queue.splice(k,1);
      else{k++;yield next.value;}
    }
  }
}
