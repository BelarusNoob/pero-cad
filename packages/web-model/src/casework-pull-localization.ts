type Box = readonly [number, number, number, number];
type Pull = { bbox?: Box; evidence?: string; kind: string; form?: string; sameFinish?: boolean };
type Face = { bbox: Box; pull?: Pull; kind?: string; count?: number; repeat?: string };

function fraction(face:Box,pull:Box,axis:0|1) {
  const size=pull[axis+2]-pull[axis];
  return size>0 ? Math.max(0,Math.min(face[axis+2],pull[axis+2])-Math.max(face[axis],pull[axis]))/size : 0;
}

/** A measured grip can straddle a meeting line, but must occupy the receiving leaf's height and edge. */
export function observesPullOnFace(face:Box,pull:Box) {
  return fraction(face,pull,0)>=.26 && fraction(face,pull,1)>=.56;
}

function projectingBox(face:Face) {
  const pull=face.pull;
  return pull?.bbox&&pull.evidence!=='brief'&&pull.kind!=='push'&&pull.kind!=='recessed' ? pull.bbox : undefined;
}

/** Retain the earlier engineering representation of a pair of meeting-edge profiles. */
function retainedTonalPair(face:Face,box:Box) {
  const pull=face.pull, width=(face.bbox[2]-face.bbox[0])/2, seam=face.bbox[0]+width;
  return face.kind==='door'&&face.count===2&&face.repeat==='x'&&pull?.kind==='bar'&&
    !pull.evidence&&pull.form==='projecting'&&pull.sameFinish===true&&observesPullOnFace(face.bbox,box)&&
    box[2]-box[0]<=width*.18&&box[3]-box[1]>2*(box[2]-box[0])&&
    Math.min(Math.abs(box[0]-seam),Math.abs(box[2]-seam))<=Math.max(3,width*.04);
}

/** Record provenance where the same descriptor has a different meaning in an older engineering template. */
export function markObservedTonalProfiles(faces:readonly Face[]) {
  for(const face of faces){
    const box=projectingBox(face);
    if(face.pull&&box&&retainedTonalPair(face,box))face.pull.evidence='visual';
  }
}

export function localizedProjectingPull(face:Face) {
  const box=projectingBox(face);
  return box&&!retainedTonalPair(face,box)?box:undefined;
}

export function photoPullOwner(facade:Box, pull:Box, count:number, axis:0|1) {
  const low=facade[axis], step=(facade[axis+2]-low)/count;
  const scores=Array.from({length:count},(_,index)=>{
    const leaf=[...facade] as [number,number,number,number];
    leaf[axis]=low+index*step;
    leaf[axis+2]=low+(index+1)*step;
    return {index,score:observesPullOnFace(leaf,pull)?fraction(leaf,pull,0)*fraction(leaf,pull,1):0};
  }).sort((a,b)=>b.score-a.score);
  if(scores[0]?.score && (!scores[1]?.score || scores[0].score-scores[1].score>=.12))return scores[0].index;
}

export function specifiesUniformDoorPulls(text:string,kind:'door'|'mirror',count:number) {
  return text.split(/[.;!?\n]/u).some(clause=>{
    if(!/руч(?:к\p{L}*|ек)|\b(?:pulls?|handles?)\b/iu.test(clause)||
       /(?:без|убер\p{L}*|не\s+(?:став|использу|нуж|дела|добав)\p{L}*)\s+(?:(?:все|накладн|выступающ|наружн)\p{L}*\s+){0,2}руч|ручк\p{L}*\s+(?:не\s+(?:на\s+всех|нужн)|нет)|\b(?:no|without)\s+(?:external\s+)?handles?\b/iu.test(clause))return false;
    const mirror=/зеркальн\p{L}*\s+(?:двер|створк)|\bmirror\s+doors?\b/iu.test(clause);
    if((mirror&&kind!=='mirror')||/(?:верхн|нижн|лев|прав)\p{L}*\s+(?:двер|створк)/iu.test(clause))return false;
    if(/(?:на|у)\s+(?:всех|каждой|каждого|обеих|обоих)\s+(?:зеркальн\p{L}*\s+)?(?:двер|створк)|(?:all|both|each)\s+(?:(?:mirror|cabinet)\s+)?(?:doors?|leaves)\b/iu.test(clause))return true;
    const quantity=/(?<![\p{L}\d])(\d+|две|два|три|четыре|пять)\s+(?:(?:зеркальн|распашн|одинаков)\p{L}*\s+){0,2}(?:двер\p{L}*|створк\p{L}*)\s+с\s+(?:(?:торцев|накладн|одинаков|типов)\p{L}*\s+){0,2}ручк/iu.exec(clause)?.[1];
    const words:Record<string,number>={две:2,два:2,три:3,четыре:4,пять:5};
    return quantity!==undefined && (words[quantity.toLowerCase()]??Number(quantity))===count;
  });
}

function sameCluster(a:Box,b:Box) {
  return fraction(a,b,0) >= .86 && fraction(b,a,0) >= .86 &&
    fraction(a,b,1) >= .86 && fraction(b,a,1) >= .86;
}

/** An observed box describes one hardware item. A true pair is measured as two separate items. */
export function discardDisplacedProjectingPulls<T extends Face>(faces:readonly T[],selected?:ReadonlySet<T>): T[] {
  const discard=new Set<T>();
  const claims:{box:Box;items:{face:T;coverage:number}[]}[]=[];
  for(const face of faces){
    const box=localizedProjectingPull(face);
    if(!box)continue;
    if(!observesPullOnFace(face.bbox,box)){discard.add(face);continue;}
    const item={face,coverage:fraction(face.bbox,box,0)*fraction(face.bbox,box,1)};
    const group=claims.find(claim=>sameCluster(claim.box,box));
    if(group)group.items.push(item);else claims.push({box,items:[item]});
  }
  for(const {items:group} of claims){
    if(group.length<=1)continue;
    group.sort((a,b)=>b.coverage-a.coverage);
    const firstUnowned=group[0].coverage-group[1].coverage>=.12?1:0;
    for(const {face} of group.slice(firstUnowned)) discard.add(face);
  }
  const removed=[...discard].filter(face=>!selected||selected.has(face));
  for(const face of removed)delete face.pull;
  return removed;
}
