import { readCaseworkFeedback, type CaseworkFeatureAddress, type CaseworkTopologyFeedback } from './casework-feedback.js';
import { discardDisplacedProjectingPulls, observesPullOnFace } from './casework-pull-localization.js';
import { isDeepStrictEqual } from 'node:util';
import { fitConnectedFixedBank, fitFixedBand, fitScopedShoeBay, hasUniqueFixedBank, locateRoundFixture, photographDoorProfiles, readContinuousDoorPair, readFixedDoorPair,
  registerGroupedFrontBand, registerRequestedFixedBank, type FixedDoorPair, type TopologyBox, type TopologyRaster } from './fast-appearance-topology.js';
import { preservePhotoFaceFinishes } from './fast-appearance-materials.js';
import type { FastPerception } from './fast-perception.js';
import type { SourceNote } from './reference-context.js';
import { verifiedReferenceCounts } from './reference-intent.js';
import type { WebSpec } from './spec.js';

type Block = FastPerception['blocks'][number];
type Face = Block['faces'][number];
type Addon = FastPerception['accessories'][number];
type Box = TopologyBox;
type FrontChange = CaseworkTopologyFeedback['fronts'][number];
type SourceEvidence = {brief:string;notes:readonly SourceNote[]};
export type CaseworkEditTargets = {
  fronts: {from:FrontChange['from'];to:FrontChange['to'];boxes:Box[];afterBoxes:Box[];count:number;
    position?: FrontChange['position']; replaceOverhang?: true; requestedFrom?: FrontChange['from']; withHandles?: true;
    continuousPair?: true; reviewedFixedBank?: 'bounds'|'finish'|'both'; beforeCount?:number; afterCount?:number}[];
  fixtures: {oldIds:string[];newIds:string[];boxes:Box[];count:number}[];
  pulls: Box[];
  shoe: {id:string;bbox:Box}[];
};
export type CaseworkEditScopeInput = {beforeSpec:WebSpec;candidateSpec:WebSpec;beforeLayout:FastPerception;afterLayout:FastPerception;targets:CaseworkEditTargets};

const count = (rows:readonly {count?:number}[]) => rows.reduce((n,part)=>n+(part.count??1),0);
const area = (b:Box) => (b[2]-b[0])*(b[3]-b[1]);
const overlap = (a:Box,b:Box) => Math.max(0,Math.min(a[2],b[2])-Math.max(a[0],b[0]))*Math.max(0,Math.min(a[3],b[3])-Math.max(a[1],b[1]));
const union = (boxes:Box[]):Box => [Math.min(...boxes.map(b=>b[0])),Math.min(...boxes.map(b=>b[1])),Math.max(...boxes.map(b=>b[2])),Math.max(...boxes.map(b=>b[3]))];
const same = isDeepStrictEqual;
const requestedRoleBasis = 'Тип детали указан в поправке пользователя.';

function restoreSavedDoorPair(block:Block,p:TopologyRaster,layout:FastPerception,brief:string,evidence:SourceEvidence) {
  if(!layout.sources.some(source=>source.image===layout.visualImage&&source.role==='appearance'))return;
  const referencesPulls=brief.split(/[.;!?\n]+/u).some(part=>readCaseworkFeedback(part).mentionsHandles&&
    /референс|фото|снимк|изображен|образец|reference|photo/iu.test(part));
  if(!referencesPulls)return;
  const written=evidence.notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal)
    .flatMap(note=>[...note.requirements,...note.layout]).join('\n');
  const sourceText=evidence.brief+'\n'+written+'\n'+brief;
  const pair=readContinuousDoorPair(block,p,sourceText);
  const signed=verifiedReferenceCounts(brief).doors??layout.confirmedCounts?.doors??verifiedReferenceCounts(sourceText).doors;
  const current=count(layout.blocks.flatMap(item=>item.faces).filter(face=>face.kind==='door'||face.kind==='mirror'));
  if(pair&&pair.before.every(face=>(face.count??1)===1)&&
    (signed===undefined||current-pair.before.length+pair.after.length===signed))return pair;
}

export function atCaseworkPosition(box:Box, frame:Box, position:FrontChange['position']) {
  const middle=(box[0]+box[2])/2, x=(middle-frame[0])/(frame[2]-frame[0]), height=frame[3]-frame[1];
  return !(position.x==='right'&&x<.52||position.x==='left'&&x>.48||
    position.y==='top'&&(box[1]-frame[1])>height*.21||position.y==='bottom'&&(frame[3]-box[3])>height*.32);
}

function matchingFronts(block:Block,kind:FrontChange['from'],change:FrontChange) {
  const slots=block.faces.filter(f=>f.kind===kind&&atCaseworkPosition(f.bbox,block.bbox,change.position));
  if(!slots.length||change.position.y!=='top')return slots;
  const edge=Math.min(...slots.map(f=>f.bbox[1])), span=block.bbox[3]-block.bbox[1];
  return slots.filter(f=>Math.abs(f.bbox[1]-edge)<=span*.06);
}

function frontArea(slots:Face[], change:FrontChange) {
  if(!slots.length)return;
  if(change.from==='open'&&change.to==='door'&&slots.length!==1&&change.count===undefined)return;
  if(change.count!==undefined&&count(slots)!==change.count)return;
  return slots;
}

/** A completed change can already be present in a previous raster-derived layout. */
function alreadyHasFronts(block:Block,change:FrontChange,previous:Face[]) {
  const matching=matchingFronts(block,change.to,change);
  if(!matching.length)return false;
  if(change.to==='fixed'){
    if(previous.length)return false;
    if(count(matching)!==(change.count??1))return !!change.count&&hasUniqueFixedBank(block,matching,change.count);
    const ordered=[...matching].sort((a,b)=>a.bbox[1]-b.bbox[1]);
    return ordered.slice(1).every((face,i)=>{
      const [l,t,r]=face.bbox,other=ordered[i].bbox, edge=Math.min(r,other[2])-Math.max(l,other[0]);
      return Math.abs(t-other[3])<=Math.max(6,(block.bbox[3]-block.bbox[1])*.018)&&edge>=.78*Math.max(r-l,other[2]-other[0]);
    });
  }
  if(count(matching)!==(change.count??1))return false;
  if(change.from!=='open'||change.to!=='door'||change.position.y!=='top')return !previous.length&&matching.every(face=>face.basis===requestedRoleBasis);
  return previous.every(open=>matching.some(door=>open.bbox[1]>=door.bbox[3]-6&&
    Math.min(open.bbox[2],door.bbox[2])-Math.max(open.bbox[0],door.bbox[0])>=.77*(open.bbox[2]-open.bbox[0])));
}

function existingUpperPanel(block:Block,change:FrontChange) {
  if(!change.replaceOverhang||change.from!=='open'||change.to!=='door'||change.position.y!=='top'||!change.position.x)return;
  const candidates=matchingFronts(block,'fixed',change).filter(face=>{
    const [,top,right,bottom]=face.bbox, height=bottom-top;
    if (height>(block.bbox[3]-block.bbox[1])*.43) return false;
    const next=block.faces.filter(other=>other.kind==='open'&&Math.abs(other.bbox[1]-bottom)<=Math.max(10,height*.12)&&
      Math.min(right,other.bbox[2])-Math.max(face.bbox[0],other.bbox[0])>(right-face.bbox[0])*.76);
    return next.length===1;
  });
  if(candidates.length===1&&(change.count===undefined||change.count===1))return candidates;
}

function withinAddress(box:Box, frame:Box, {position}:CaseworkFeatureAddress) {
  const middleX=(frame[0]+frame[2])/2, middleY=(frame[1]+frame[3])/2;
  const dx=(frame[2]-frame[0])*.015, dy=(frame[3]-frame[1])*.015;
  return !(position.x==='left'&&box[2]>middleX+dx||position.x==='right'&&box[0]<middleX-dx||
    position.y==='top'&&box[3]>middleY+dy||position.y==='bottom'&&box[1]<middleY-dy);
}

function exactPullTargets(block:Block, address:CaseworkFeatureAddress): Set<Face> | undefined {
  if(address.ambiguous)return;
  const accepted=block.faces.filter(face=>face.kind===(address.face??'door')&&withinAddress(face.bbox,block.bbox,address));
  if(!accepted.length||address.single&&accepted.length!==1||accepted.some(face=>(face.count??1)!==1))return;
  return new Set(accepted);
}

function unselectedShoeParts(layout:FastPerception, block:Block, address:CaseworkFeatureAddress) {
  const outside=({bbox}: {bbox:Box})=>!withinAddress(bbox,block.bbox,address);
  return {faces:block.faces.filter(outside),accessories:layout.accessories.filter(outside),
    pockets:block.pockets?.filter(p=>outside({bbox:p.opening}))};
}

function observedCounterpart<T extends {bbox:Box}>(box:Box, rows:T[]):T|undefined {
  const found=rows.map(row=>({row,score:overlap(box,row.bbox)/Math.max(area(box),area(row.bbox))})).filter(p=>p.score>=.52).sort((a,b)=>b.score-a.score);
  if(!found.length||found[1]&&found[0].score-found[1].score<.12)return;
  return found[0].row;
}

function sameCalibratedProfile(old:Face['pull'],measured:Face['pull']) {
  return old?.kind==='bar'&&measured?.kind==='bar'&&old.sameFinish===true&&measured.sameFinish===true&&
    old.evidence==='visual'&&measured.evidence==='visual'&&old.bbox&&measured.bbox&&
    overlap(old.bbox,measured.bbox)>=.93*Math.max(area(old.bbox),area(measured.bbox));
}

function sameShoeDatum(old:Addon,newShelf:Addon,raster:TopologyRaster) {
  if(old.id!==newShelf.id)return false;
  const [l,t,r,b]=old.bbox,[x,y,z,k]=newShelf.bbox;
  const yTolerance=Math.max(1.25*(b-t),2*1000/raster.height);
  const xTolerance=2*1000/raster.width;
  return Math.abs(l-x)<=xTolerance&&Math.abs(r-z)<=xTolerance&&Math.abs(t-y)<=yTolerance&&Math.abs(b-k)<=yTolerance;
}

function distinctId(base:string, reserved:Set<string>) {
  const head=base.slice(0,25);
  for(let n=1;;n++){
    const id=n===1?head:head+'-'+n;
    if(!reserved.has(id)){reserved.add(id);return id;}
  }
}

function observedShoe(layout:FastPerception, block:Block, observation:FastPerception, fixed:Face[]) {
  const shelf=observation.accessories.filter(item=>item.kind==='shelf'&&item.use==='shoe');
  if(shelf.length!==1||!fixed.length)return;
  const band=union(fixed.map(face=>face.bbox));
  const lanes=block.faces.filter(face=>face.kind==='open'&&face.bbox[3]>band[3]&&overlap(face.bbox,shelf[0].bbox)>0);
  const lower=block.faces.filter(face=>face.kind==='open'&&face.bbox[1]>=band[3]-11&&
    Math.min(face.bbox[2],band[2])-Math.max(face.bbox[0],band[0])>(band[2]-band[0])*.6);
  if(lanes.length>2||lower.length!==2)return;
  const box=union(lower.map(face=>face.bbox)), y=Math.round((shelf[0].bbox[1]+shelf[0].bbox[3])/2);
  if(y<=box[1]+8||y>=box[3]-8)return;
  lower.sort((a,b)=>a.bbox[1]-b.bbox[1]);
  lower[0].bbox=[box[0],band[3],box[2],y];lower[1].bbox=[box[0],y,box[2],box[3]];
  const old=layout.accessories.filter(a=>a.parentId===block.id&&a.kind==='shelf'&&overlap(a.bbox,box)>.5*area(a.bbox));
  const id=old[0]?.id??distinctId(`${block.id}-shoe`,new Set(layout.accessories.map(a=>a.id)));
  layout.accessories=layout.accessories.filter(item=>!old.includes(item));
  layout.accessories.push({...shelf[0],id,parentId:block.id,projection:'flush',use:'shoe'});
  return {id,bbox:box};
}

function replaceGroupedDrawers(layout:FastPerception,block:Block,group:Face,expected:number,raster:TopologyRaster,
  brief:string,evidence:SourceEvidence):CaseworkEditTargets['fronts'][number]|undefined {
  const registered=registerGroupedFrontBand(block,group,raster);
  if(!registered||registered.after.length!==expected)return;
  const {above,below,after}=registered;
  const [left,top,right,bottom]=group.bbox;
  // The saved observation may only mark the first face. The old physical bank
  // can occupy the space between both saved openings.
  const oldBand:Box=[left,Math.min(top,above.bbox[3]),right,Math.max(bottom,below.bbox[1])];
  above.bbox[3]=after[0].bbox[1];
  below.bbox[1]=after.at(-1)!.bbox[3];
  for(const face of after){face.basis=requestedRoleBasis;delete face.finish;}
  block.faces=block.faces.flatMap(face=>face===group?after:[face]);

  const finishProbe=structuredClone(layout);
  preservePhotoFaceFinishes(finishProbe,raster,evidence.brief+'\n'+brief,evidence.notes);
  const finishes=after.map(face=>finishProbe.blocks[0].faces[block.faces.indexOf(face)].finish).filter(stock=>stock!==undefined);
  // A contiguous bank has one stock. Require independent support on multiple
  // leaves before assigning the same finish to a less legible surface.
  const finish=finishes.length>=Math.max(2,expected-1)&&finishes.every(stock=>stock===finishes[0])?finishes[0]:undefined;
  for(const face of after)face.finish=finish??group.finish;
  return {from:'drawer',to:'fixed',boxes:[oldBand],afterBoxes:after.map(face=>face.bbox),count:expected,
    beforeCount:expected,afterCount:expected,reviewedFixedBank:finish?'both':'bounds'};
}

export function applyScopedCaseworkTopology(base:FastPerception, demand:CaseworkTopologyFeedback, pulls:boolean, brief:string,
  raster?:TopologyRaster, observation?:FastPerception, approvedPair?:FixedDoorPair,
  sourceEvidence?:SourceEvidence):
  {layout:FastPerception;targets:CaseworkEditTargets;confirmDoorPair?:FixedDoorPair}|{unresolved:string;addressed?:true} {
  const layout=structuredClone(base), [block]=layout.blocks;
  const targets:CaseworkEditTargets={fronts:[],fixtures:[],pulls:[],shoe:[]};
  const current=observation?.blocks[0];
  const allowedCounts=new Set<keyof NonNullable<FastPerception['confirmedCounts']>>();
  const recordFrontCounts=(change:FrontChange)=>{
    for(const value of [change.from,change.to]){
      if(value==='drawer')allowedCounts.add('drawers');
      if(value==='door')allowedCounts.add('doors');
      if(value==='flap')allowedCounts.add('flaps');
    }
  };
  const pullAddress=pulls?demand.pullAddress:undefined;
  const chosen=pullAddress&&exactPullTargets(block,pullAddress);
  if(pullAddress&&!chosen)return {addressed:true,unresolved:'Выберите точную створку или ящик в редакторе. Сохранённая разметка не отделяет этот захват однозначно.'};
  const lacksDoorLeaves=!block.faces.some(face=>face.kind==='door'||face.kind==='mirror');
  const confirmDoorPair=pulls&&!pullAddress&&raster&&lacksDoorLeaves&&!demand.fronts.some(change=>change.from==='fixed'&&change.to==='door') ?
    readFixedDoorPair(block,raster,brief):undefined;
  const doorPair=approvedPair??confirmDoorPair;
  for(const change of demand.fronts){
    const previous=matchingFronts(block,change.from,change);
    const oldPanel=!previous.length?existingUpperPanel(block,change):undefined;
    const slots=frontArea(previous,change)??oldPanel;
    if(!slots&&change.to==='fixed'&&change.count&&raster&&(!previous.length||change.from==='fixed')){
      const signed=[sourceEvidence?.brief,...(sourceEvidence?.notes??[]).filter(note=>note.role==='specification'&&
        note.transcribed&&!note.needsOriginal).flatMap(note=>note.requirements),brief].join('\n');
      const measured=registerRequestedFixedBank(block,matchingFronts(block,'fixed',change),change.count,raster,signed);
      if(measured){
        const previousBank=new Set(measured.before);
        const first=block.faces.find(face=>previousBank.has(face));
        const replacement=measured.after.map(face=>({...face,basis:requestedRoleBasis}));
        if(measured.openings){
          measured.openings.above.bbox[3]=replacement[0].bbox[1];
          measured.openings.below.bbox[1]=replacement.at(-1)!.bbox[3];
        }
        block.faces=block.faces.flatMap(face=>face===first?replacement:previousBank.has(face)?[]:[face]);
        recordFrontCounts(change);
        targets.fronts.push({from:'fixed',to:'fixed',boxes:measured.before.map(face=>face.bbox),
          afterBoxes:replacement.map(face=>face.bbox),count:count(replacement),beforeCount:count(measured.before),
          afterCount:count(replacement),requestedFrom:change.from,reviewedFixedBank:'bounds'});
        continue;
      }
    }
    const approved=block.faces.filter(f=>f.kind===change.to&&f.basis===requestedRoleBasis&&atCaseworkPosition(f.bbox,block.bbox,change.position));
    if(approved.length&&count(approved)===(change.count??1)&&(!slots || change.position.y==='top'&&
      Math.min(...slots.map(f=>f.bbox[1]))>Math.min(...approved.map(f=>f.bbox[1]))+(block.bbox[3]-block.bbox[1])*.12)||
      alreadyHasFronts(block,change,previous)){
      if(change.to==='fixed'&&change.count&&raster&&sourceEvidence){
        const fixed=matchingFronts(block,'fixed',change);
        if(fixed.length===change.count&&fixed.every(face=>(face.count??1)===1)&&hasUniqueFixedBank(block,fixed,change.count)){
          const boxes=fixed.map(face=>[...face.bbox] as Box);
          const written=[sourceEvidence.brief,brief,...sourceEvidence.notes.filter(note=>note.role==='specification'&&
            note.transcribed&&!note.needsOriginal).flatMap(note=>note.requirements)].join('\n');
          const registered=fitConnectedFixedBank(block,fixed,raster,written);
          const candidate=structuredClone(layout);
          preservePhotoFaceFinishes(candidate,raster,sourceEvidence.brief+'\n'+brief,sourceEvidence.notes);
          let stockChanged=false;
          for(const face of fixed){
            const checked=candidate.blocks[0].faces[block.faces.indexOf(face)].finish;
            if(checked&&checked!==face.finish){face.finish=checked;stockChanged=true;}
          }
          if(registered||stockChanged)targets.fronts.push({from:'fixed',to:'fixed',boxes,afterBoxes:fixed.map(face=>face.bbox),
            count:change.count,requestedFrom:change.from,reviewedFixedBank:registered?(stockChanged?'both':'bounds'):'finish'});
        }
      }
      recordFrontCounts(change);
      continue;
    }
    if(!slots){
      return {unresolved:'Не удалось однозначно привязать замену фасадов к существующему отсеку.'};
    }
    if(change.from==='drawer'&&change.to==='fixed'&&slots.some(face=>(face.count??1)>1&&face.repeat!=='y')){
      const measured=slots.length===1&&change.count===(slots[0].count??1)&&raster&&sourceEvidence&&
        replaceGroupedDrawers(layout,block,slots[0],change.count,raster,brief,sourceEvidence);
      if(!measured)return {addressed:true,unresolved:'На исходном виде не удалось разделить глухие панели. Уточните, идут ли они одна над другой или рядом, или приложите крупный план отсека.'};
      recordFrontCounts(change);
      targets.fronts.push({...measured,position:change.position});
      continue;
    }
    const boxes=slots.map(face=>[...face.bbox] as Box);
    for(const face of slots){
      const counterpart=observedCounterpart(face.bbox,current?.faces.filter(f=>f.kind===change.to)??[]);
      face.kind=change.to;delete face.pull;
      face.basis=requestedRoleBasis;
      if(change.to==='door') face.finish=counterpart?.finish??block.faces.find(item=>item.kind==='door'&&item!==face&&item.finish)?.finish??face.finish;
    }
    if(raster&&change.to==='fixed')fitFixedBand(slots,raster);
    recordFrontCounts(change);
    targets.fronts.push({from:oldPanel?'fixed':change.from,to:change.to,boxes,afterBoxes:slots.map(f=>f.bbox),count:count(slots),
      ...(oldPanel&&{requestedFrom:change.from}),
      ...((change.position.x||change.position.y)&&{position:change.position}),...(change.replaceOverhang&&{replaceOverhang:true})});
  }
  if(doorPair){
    const matched=doorPair.map(({bbox})=>block.faces.filter(face=>face.kind==='fixed'&&(face.count??1)===1&&same(face.bbox,bbox)));
    if(matched.some(group=>group.length!==1)||matched[0][0]===matched[1][0])
      return {addressed:true,unresolved:'Сохранённые полотна больше не совпадают с подтверждённой парой. Уточните две детали с ручками.'};
    matched.forEach(([face],index)=>{
      face.kind='door';face.basis=requestedRoleBasis;
      face.pull={kind:'bar',form:'projecting',sameFinish:true,bbox:doorPair[index].pull,evidence:'visual',
        basis:'Отдельный накладной профиль с видимой гранью и тенью у общего стыка.'};
    });
    const boxes=doorPair.map(item=>item.bbox);
    targets.fronts.push({from:'fixed',to:'door',boxes,afterBoxes:boxes,count:2,withHandles:true});
    allowedCounts.add('doors');
  }
  for(const change of demand.fixtures){
    const replaced=layout.accessories.filter(a=>a.parentId===block.id&&a.kind===change.from&&atCaseworkPosition(a.bbox,block.bbox,change.position));
    if(!replaced.length){
      const approved=layout.accessories.filter(a=>a.parentId===block.id&&a.kind==='light'&&a.fixture==='round-flush'&&atCaseworkPosition(a.bbox,block.bbox,change.position));
      if(approved.length&&(change.count===undefined||approved.length===change.count)){
        allowedCounts.add('hooks');
        continue;
      }
    }
    if(!replaced.length||change.count!==undefined&&count(replaced)!==change.count||replaced.some(part=>(part.count??1)!==1))
      return {unresolved:'Для встроенных светильников нужны отдельные места в существующей нише. Не удалось сопоставить все прежние крепления.'};
    const cluster=union(replaced.map(a=>a.bbox));
    const duplicates=layout.accessories.filter(a=>a.parentId===block.id&&a.kind==='light'&&a.fixture!=='round-flush'&&overlap(cluster,a.bbox)>.12*area(a.bbox));
    const reserved=new Set(layout.accessories.map(a=>a.id));
    const sameSource=observation?.accessories.filter(a=>a.kind==='light'&&a.fixture==='round-flush')??[];
    const added:Addon[]=replaced.map(part=>{
      const observed=observedCounterpart(part.bbox,sameSource);
      const circle=raster&&locateRoundFixture(part.bbox,raster);
      const ring=observed?.lightPattern==='ring'||raster&&locateRoundFixture(circle??observed?.bbox??part.bbox,raster,'ring');
      return { id:distinctId(part.id+'-light',reserved),kind:'light',fixture:'round-flush',projection:'flush',parentId:block.id,
        bbox:circle??observed?.bbox??part.bbox, count:1, ...(ring&&{lightPattern:'ring'}),
        basis:'Назначение подтверждено пользователем; центр привязан к видимому круглому элементу.' };
    });
    const removed=[...replaced,...duplicates];
    layout.accessories=layout.accessories.filter(a=>!removed.includes(a));
    layout.accessories.push(...added);
    targets.fixtures.push({oldIds:removed.map(part=>part.id),newIds:added.map(part=>part.id),boxes:added.map(part=>part.bbox),count:added.length});
    allowedCounts.add('hooks');
  }
  if(pulls){
    const continued=!pullAddress&&raster&&sourceEvidence&&restoreSavedDoorPair(block,raster,layout,brief,sourceEvidence);
    if(continued&&!targets.fronts.some(edit=>edit.afterBoxes.some(box=>continued.before.some(face=>
      overlap(box,face.bbox)>.5*area(face.bbox))))){
      block.faces=block.faces.filter(face=>!continued.before.includes(face)).concat(continued.after);
      targets.fronts.push({from:'door',to:'door',boxes:continued.before.map(face=>face.bbox),
        afterBoxes:continued.after.map(face=>face.bbox),count:continued.after.length,beforeCount:continued.before.length,
        afterCount:continued.after.length,withHandles:true,continuousPair:true});
      allowedCounts.add('doors');
    }
    if(chosen&&[...chosen].some(face=>face.kind!==(pullAddress?.face??'door')))
      return {addressed:true,unresolved:'Выбранный фасад в том же запросе меняет назначение. Уточните, на какой детали нужен захват.'};
    const known=new Map(block.faces.map(f=>[f.bbox,f.pull]));
    const misplaced=raster?discardDisplacedProjectingPulls(block.faces,chosen):[];
    const matched=raster?photographDoorProfiles(block,raster,brief,chosen):[];
    for(const face of block.faces)if(matched.includes(face.bbox)&&sameCalibratedProfile(known.get(face.bbox),face.pull))
      face.pull=known.get(face.bbox);
    const checked=new Set([...matched,...misplaced.map(face=>face.bbox)]);
    targets.pulls.push(...[...checked].filter(box=>!same(known.get(box),block.faces.find(face=>face.bbox===box)?.pull)));
    if((!matched.length||chosen)&&current){
      const candidates=current.faces.filter(face=>!!face.pull?.bbox&&(!chosen||(face.count??1)===1));
      for(const door of chosen??block.faces.filter(face=>face.kind==='door')){
        if(checked.has(door.bbox))continue;
        const same=observedCounterpart(door.bbox,candidates.filter(face=>face.kind===door.kind));
        if(!same?.pull?.bbox||!observesPullOnFace(door.bbox,same.pull.bbox))continue;
        checked.add(door.bbox);
        if(isDeepStrictEqual(same.pull,door.pull))continue;
        door.pull=structuredClone(same.pull);targets.pulls.push(door.bbox);
      }
    }
    if(chosen&&[...chosen].some(face=>!checked.has(face.bbox)))
      return {unresolved:'На выбранной детали не различим точный профиль захвата. Приложите крупный вид или выберите ручку в редакторе.'};
    if(!targets.pulls.length&&!matched.length&&!block.faces.some(face=>face.kind==='door'&&face.pull?.sameFinish&&face.pull.bbox))
      return {unresolved:'По исходному виду нужно уточнить место и протяжённость захватов.'};
  }
  if(demand.shoe){
    const address=demand.shoeAddress;
    const inside=(bbox:Box)=>!address||withinAddress(bbox,block.bbox,address);
    const fixed=block.faces.filter(face=>face.kind==='fixed'&&inside(face.bbox));
    const saved=layout.accessories.filter(item=>item.kind==='shelf'&&item.use==='shoe'&&inside(item.bbox));
    const scopedShoeError={addressed:true as const,unresolved:'Выберите конкретную полку или открытый отсек в редакторе. Сохранённая разметка не отделяет выбранную область однозначно.'};
    if(address&&(address.ambiguous||!fixed.length||!address.position.x&&!address.position.y&&saved.length!==1||address.single&&saved.length>1))return scopedShoeError;
    const before=address&&structuredClone(unselectedShoeParts(layout,block,address));
    const prior=raster&&saved.length===1?structuredClone({faces:block.faces,accessories:layout.accessories}):undefined;
    const shelf=raster&&fitScopedShoeBay(layout,block,fixed,raster);
    let measured=!!shelf;
    if(shelf&&prior&&sameShoeDatum(saved[0],shelf,raster!)){
      block.faces=prior.faces;layout.accessories=prior.accessories;
    }else if(shelf){
      const box=union(block.faces.filter(face=>face.kind==='open'&&face.bbox[3]>shelf.bbox[3]-7&&
        face.bbox[1]>=Math.min(...fixed.map(f=>f.bbox[3]))-4&&
        Math.min(face.bbox[2],shelf.bbox[2])-Math.max(face.bbox[0],shelf.bbox[0])>(shelf.bbox[2]-shelf.bbox[0])*.65).map(f=>f.bbox));
      if(!saved.some(item=>same(item.bbox,shelf.bbox)))targets.shoe.push({id:shelf.id,bbox:box});
    }else if(observation){
      const scopedView=address?{...observation,accessories:observation.accessories.filter(item=>inside(item.bbox))}:observation;
      const layoutChange=observedShoe(layout,block,scopedView,fixed);
      measured=!!layoutChange;
      if(layoutChange&&!saved.some(item=>same(item.bbox,layout.accessories.find(a=>a.id===layoutChange.id)?.bbox)))targets.shoe.push(layoutChange);
    }
    if(address&&(!same(before,unselectedShoeParts(layout,block,address))||targets.shoe.some(item=>!inside(item.bbox))))return scopedShoeError;
    if(address&&!measured)return {unresolved:'Уточните среднюю полку в выбранной обувной секции или приложите её крупный вид.'};
    if(!targets.shoe.length&&!saved.length)return {unresolved:'Уточните положение полки в открытой обувной секции или приложите её крупный вид.'};
  }
  if(allowedCounts.size){
    const counts={doors:count(block.faces.filter(f=>f.kind==='door'||f.kind==='mirror')),drawers:count(block.faces.filter(f=>f.kind==='drawer')),
      flaps:count(block.faces.filter(f=>f.kind==='flap')),hooks:count(layout.accessories.filter(a=>a.kind==='hooks'))};
    const confirmed={...layout.confirmedCounts};
    for(const kind of allowedCounts)confirmed[kind]=counts[kind];
    layout.confirmedCounts=confirmed;
  }
  return {layout,targets,...(!approvedPair&&confirmDoorPair&&{confirmDoorPair})};
}
