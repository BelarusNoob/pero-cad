import type {Snapshot} from '../agent/workspace.js';
import type {BoringAudit} from './boring-audit.js';

export type ConnectionPanel={sourceId:string;name:string;holes:number;bearingContacts?:number};
export type ConnectionGroup={
  moduleId:string;moduleName:string;groupId:string|null;name:string;
  kind:'fixed'|'slide'|'rotation';components:ConnectionPanel[][];
};
export type ConnectionReport={
  coverage:BoringAudit['coverage'];panels:number;linkedOwners:number;unknownHoles:number;
  crossGroupOwners:number;groups:ConnectionGroup[];notes:string[];
};

type ProgramScene=Snapshot['result']['scene'];
type Readback=Snapshot['artifact']['readback'];
type SourcePart=Pick<ProgramScene['panels'][number],'id'|'name'|'moduleId'|'groupId'>;
type Movement=Pick<Readback['slides'][number],'id'|'movingIds'>;
type ConnectionSnapshot={
  result:{scene:{
    modules:ProgramScene['modules'];groups?:ProgramScene['groups'];panels:SourcePart[];
    solids?:(SourcePart&{geometry:{kind:'turned'}})[];
  }};
  artifact:{
    scene:{panels:Pick<Snapshot['artifact']['scene']['panels'][number],'id'|'sourcePartId'>[]};
    readback:Pick<Readback,'complete'|'verified'>&{
      parts:Pick<Readback['parts'][number],'id'|'type'>[];slides:Movement[];rotations:Movement[];
    };
  };
};

const text=(value:unknown)=>typeof value==='string'&&value.trim().length>0;
const positive=(n:number)=>Number.isSafeInteger(n)&&n>0;
function unavailable(note:string):ConnectionReport{
  return {coverage:'unavailable',panels:0,linkedOwners:0,unknownHoles:0,crossGroupOwners:0,groups:[],notes:[note]};
}

type Vertex={panel:ConnectionPanel;group:ConnectionGroup;parent:number;size:number};

// Порядок при импорте и имена деталей не определяют их соответствие.
// Сверяем ID программы, нативный номер из проверенного импорта и фактическое
// членство в группах движения. Тела вращения учитываются только при этой сверке.
function inventory(snapshot:ConnectionSnapshot){
  const scene=snapshot.result?.scene;
  const {scene:native,readback}=snapshot.artifact??{};
  if(!scene?.panels?.length||!readback?.verified||!native?.panels||
     native.panels.length!==scene.panels.length||!readback.parts||!readback.slides||!readback.rotations)return;
  const fixed=new Map<string,ConnectionGroup>();
  const moving=new Map<string,ConnectionGroup>();
  for(const m of scene.modules){
    if(!text(m.id)||!text(m.name)||fixed.has(m.id))return;
    fixed.set(m.id,{moduleId:m.id,moduleName:m.name,groupId:null,name:m.name,kind:'fixed',components:[]});
  }
  for(const g of scene.groups??[]){
    const family=fixed.get(g.moduleId);
    if(!family||!text(g.id)||!text(g.name)||moving.has(g.id)||!!g.linearMotion===!!g.rotationMotion)return;
    moving.set(g.id,{...family,groupId:g.id,name:g.name,kind:g.linearMotion?'slide':'rotation',components:[]});
  }
  const motionByPart=new Map<string,string>();
  const seen=new Set<string>();
  for(const [kind,rows] of [['slide',readback.slides],['rotation',readback.rotations]] as const){
    for(const row of rows){
      if(moving.get(row.id)?.kind!==kind||seen.has(row.id)||!row.movingIds.length)return;
      seen.add(row.id);
      for(const id of row.movingIds){
        if(motionByPart.has(id))return;
        motionByPart.set(id,row.id);
      }
    }
  }
  if(seen.size!==moving.size)return;

  const sourceIds=new Map<number,string>();
  const sourceSet=new Set<string>();
  for(const p of native.panels){
    const uid=Number(p.id?.slice(4));
    if(!positive(uid)||p.id!=='b3d-'+uid||sourceIds.has(uid)||!p.sourcePartId||sourceSet.has(p.sourcePartId))return;
    sourceIds.set(uid,p.sourcePartId);
    sourceSet.add(p.sourcePartId);
  }
  const measured=new Map(readback.parts.map(p=>[p.id,p.type]));
  if(measured.size!==readback.parts.length)return;
  const lookup=new Map<string,Vertex>();
  for(const p of [...scene.panels,...scene.solids??[]]){
    const group=p.groupId===undefined?fixed.get(p.moduleId):moving.get(p.groupId);
    const solid='geometry'in p;
    if(!group||group.moduleId!==p.moduleId||motionByPart.get(p.id)!==p.groupId||
       measured.get(p.id)!==(solid?2001:4002))return;
    motionByPart.delete(p.id);
    measured.delete(p.id);
    if(solid)continue;
    if(!text(p.id)||!text(p.name)||!sourceSet.delete(p.id))return;
    lookup.set(p.id,{group,panel:{sourceId:p.id,name:p.name,holes:0},parent:lookup.size,size:1});
  }
  if(measured.size||motionByPart.size||sourceSet.size)return;
  return {lookup,sourceIds,vertices:[...lookup.values()]};
}

// Обход по каждому отверстию, без попарного перебора панелей или осей.
function components(vertices:Vertex[]){
  function root(i:number):number{
    while(vertices[i].parent!==i){
      vertices[i].parent=vertices[vertices[i].parent].parent;
      i=vertices[i].parent;
    }
    return i;
  }
  function link(a:Vertex,b:Vertex){
    let u=root(a.parent),v=root(b.parent);
    if(u===v)return;
    if(vertices[u].size<vertices[v].size)[u,v]=[v,u];
    vertices[v].parent=u;
    vertices[u].size+=vertices[v].size;
  }
  function groups(){
    const result=new Set<ConnectionGroup>();
    const sets=new Map<number,ConnectionPanel[]>();
    for(const {group,panel,parent} of vertices){
      const id=root(parent);
      let members=sets.get(id);
      if(!members){
        members=[];
        sets.set(id,members);
        group.components.push(members);
        result.add(group);
      }
      members.push(panel);
    }
    return [...result];
  }
  return {link,groups};
}

type Owner={fastId:number;indices:Set<number>;first:Map<ConnectionGroup,Vertex>;linked:boolean};

export function connectionReport(audit:BoringAudit,snapshot:ConnectionSnapshot,expected:number,
  seats?:readonly {key:string;panel:string;host:string;seated:boolean}[]):ConnectionReport{
  const invalid='Не удалось сверить номера отверстий и панелей с выбранной сборкой.';
  if(!audit||audit.coverage==='unavailable'||!expected)
    return unavailable('Нет подтверждённых данных о присадке для проверки связей.');
  if(!positive(expected)||expected!==audit.holes.length||!positive(audit.owners)||
     !['checked','partial'].includes(audit.coverage))return unavailable(invalid);
  const parts=inventory(snapshot);
  if(!parts||parts.vertices.length!==audit.panels)return unavailable('Состав панелей или движений не совпал с редакцией.');
  const graph=components(parts.vertices);
  const owners=new Map<number,Owner>();
  let matched=0,known=0;
  for(const h of audit.holes){
    if(!positive(h.ownerId)||!positive(h.fastId)||parts.sourceIds.has(h.ownerId)||
       !Number.isSafeInteger(h.holeIndex)||h.holeIndex<0)return unavailable(invalid);
    let owner=owners.get(h.ownerId);
    if(!owner){
      owner={fastId:h.fastId,indices:new Set(),first:new Map(),linked:false};
      owners.set(h.ownerId,owner);
    }
    if(owner.fastId!==h.fastId||owner.indices.has(h.holeIndex))return unavailable(invalid);
    owner.indices.add(h.holeIndex);
    if(h.status!=='matched')continue;
    matched++;
    if(h.sourceId===null)continue;
    const target=parts.lookup.get(h.sourceId);
    if(!target||parts.sourceIds.get(h.panelId)!==h.sourceId)return unavailable(invalid);
    target.panel.holes++;
    known++;
    const first=owner.first.get(target.group);
    if(!first)owner.first.set(target.group,target);
    else if(first!==target){
      owner.linked=true;
      graph.link(first,target);
    }
  }
  if(matched!==audit.matched||owners.size>audit.owners)return unavailable(invalid);
  const unknownHoles=expected-known;
  let linkedOwners=0,crossGroupOwners=0;
  for(const owner of owners.values()){
    if(owner.linked)linkedOwners++;
    if(owner.first.size>1)crossGroupOwners++;
  }
  const partial=audit.coverage!=='checked'||unknownHoles>0||owners.size!==audit.owners||!snapshot.artifact.readback.complete;
  // Опирание не добавляет ребра жёсткого крепления. Метка относится к
  // конкретной плите той же проверенной группы, независимо от её имени.
  if(!partial&&seats?.length){
    const unique=new Set(seats.map(s=>s.key));
    if(unique.size===seats.length&&seats.every(s=>s.seated&&s.host!==s.panel&&parts.lookup.has(s.panel)&&
        parts.lookup.get(s.host)?.group===parts.lookup.get(s.panel)?.group)){
      for(const row of seats){
        const panel=parts.lookup.get(row.panel)!.panel;
        panel.bearingContacts=(panel.bearingContacts??0)+1;
      }
    }
  }
  const notes:string[]=[];
  if(partial)notes.push('Проверка неполная. Учтены только отверстия с подтверждённой привязкой к панели.');
  if(crossGroupOwners)notes.push('Крепления между разными группами или модулями учтены отдельно.');
  notes.push('Здесь видны связи по присадке одного крепления в разные панели. Возможны пазы, клей и другие способы соединения.');
  if(parts.vertices.some(v=>v.group.kind!=='fixed'))
    notes.push('Совместное движение панелей не доказывает их крепление. Петли и направляющие нужно проверять отдельно.');
  return {coverage:partial?'partial':'checked',panels:audit.panels,linkedOwners,unknownHoles,
    crossGroupOwners,groups:graph.groups(),notes};
}
