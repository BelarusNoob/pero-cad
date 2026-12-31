import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {ThroughMount} from '../kernel/through-fit.js';
import {throughNeeds} from './through-mount.js';
import type {HardwareCard,HardwareCatalog} from '../library/hardware-catalog.js';
import type {TrialFile} from './archive.js';
import type {Snapshot} from './workspace.js';

const label=z.string().min(1);
const count=z.number().int().positive().safe();
const requirement=z.object({
  title:label,count:count.optional(),note:label.optional(),
  candidates:z.number().int().nonnegative().safe().optional(),ambiguous:z.literal(true).optional(),
}).strict().refine(row=>!row.ambiguous||!!row.candidates);
const report=z.object({
  sha256:z.string().regex(/^[0-9a-f]{64}$/u),
  rows:z.array(z.object({
    maker:label,article:label,title:label,panel:label.optional(),
    count,needs:z.array(requirement).min(1),
  }).strict()).min(1),
}).strict();
export type InstallationReport=z.infer<typeof report>;
type Group={card:HardwareCard;count:number;source?:string;through?:ThroughMount};
type Need=z.infer<typeof requirement>;

// Доступ к справочнику есть у исполнителя. В архиве оставляем только вывод
// по данной сборке. Изменение библиотеки не переписывает старые отчёты.
export function readInstallation(value:unknown,sha256?:string):InstallationReport|undefined {
  if(value===undefined||!sha256)return;
  const parsed=report.safeParse(value);
  return parsed.success&&parsed.data.sha256===sha256?parsed.data:undefined;
}

export function installationReport(snapshot?:Snapshot,file?:TrialFile,catalog?:HardwareCatalog):InstallationReport|undefined {
  if(!file||!snapshot||!catalog||file.revisionId!==snapshot.id||file.sourceSha!==snapshot.artifact.hashes.b3d||
      !catalog.templates.some(t=>t.installation?.needs.length||t.installation?.through))return;
  if(createHash('sha256').update(file.b3d).digest('hex')!==file.sha256||
      createHash('sha256').update(snapshot.artifact.b3d).digest('hex')!==file.sourceSha)return;
  const names=new Map(snapshot.result.scene.panels.map(p=>[p.id,p.name]));
  const cards=new Map(catalog.templates.map(card=>[card.id,card]));
  const byPanel=new Map<string,Map<string,Group[]>>();
  const groups:Group[]=[];
  if('hardware' in file){
    for(const item of file.hardware.items){
      const card=cards.get(item.id);
      if(!card||'box'in card.fit||('pivot'in card.fit)!==!!item.pivot||
          item.pivot&&!names.has(item.pivot.support)||card.maker!==item.maker||card.article!==item.article||
          card.title!==item.title||card.axes!==item.axes||!names.has(item.panel))continue;
      let sheet=byPanel.get(item.panel);
      if(!sheet){sheet=new Map();byPanel.set(item.panel,sheet);}
      const variants=sheet.get(item.id)??[];
      const prior=variants.find(g=>g.through?.thicknessMm===item.through?.thicknessMm&&
        g.through?.variantId===item.through?.variantId&&g.through?.status===item.through?.status);
      if(prior)prior.count++;
      else{
        const group={card,count:1,source:item.panel,through:item.through};
        groups.push(group);
        variants.push(group);
        sheet.set(item.id,variants);
      }
    }
  }
  const base='hardware' in file?file.basis:file;
  const runner=base&&'joints' in base?base.runner:base;
  if(runner){
    // Назначение прежнего формата хранит паспорт пары и число ящиков.
    // При нескольких совпадениях не приписываем ей конкретный комплект.
    const n=runner.drawerKeys.length;
    const matches=catalog.templates.filter(t=>'box' in t.fit&&t.maker===runner.maker&&t.article===runner.article&&
      t.axes*n===runner.runnerAxes&&t.meshes*n===runner.meshes&&
      (runner.runnerOwners===undefined||t.owners*n===runner.runnerOwners));
    if(matches.length===1)groups.push({card:matches[0],count:n});
  }

  const rows:InstallationReport['rows']=[];
  const claims=new Map<Group,Need>();
  for(const {card,count,source,through} of groups){
    if(!card.installation)continue;
    const needs=card.installation.needs.filter(entry=>!through||!entry.referenceOnly).map(entry=>{
      const need:Need={title:entry.title};
      if(entry.note)need.note=entry.note;
      if(entry.count&&Number.isSafeInteger(entry.count*count))need.count=entry.count*count;
      if(entry.samePanel&&source){
        // Совпадение на панели — повод сверить места, а не доказательство
        // сопряжения. Не связываем разные панели даже при одинаковом имени.
        const panel=byPanel.get(source)!;
        need.candidates=0;
        for(const candidate of entry.samePanel){
          for(const group of panel.get(candidate)??[]){
            need.candidates+=group.count;
            const previous=claims.get(group);
            if(previous)previous.ambiguous=need.ambiguous=true;
            else claims.set(group,need);
          }
        }
      }
      return need;
    });
    if(through&&card.installation.through?.mode==='separate'){
      needs.unshift({...throughNeeds(through),count:card.axes*count});
    }
    if(!needs.length)continue;
    rows.push({maker:card.maker,article:card.article,title:card.title,
      ...(source&&{panel:names.get(source)!}),count,needs});
  }
  return rows.length?{sha256:file.sha256,rows}:undefined;
}
