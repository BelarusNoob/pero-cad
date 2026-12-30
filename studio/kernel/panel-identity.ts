import type {PanelSheet} from './panel-sheet-types.js';
export function linkSheet(sheet:PanelSheet|undefined,source:readonly {id:string;name:string}[],expected?:number):PanelSheet{
  const unavailable={coverage:'unavailable' as const,panels:[]};
  if(!sheet||sheet.coverage==='unavailable'||source.length!==sheet.panels.length)return unavailable;
  const names=new Map(source.map(p=>[p.id,p.name]));
  if(names.size!==source.length)return unavailable;
  const seen=new Set<number>(),panels=[];
  let axes=0;
  // Имена могут совпасть, а экспортёр вправе менять порядок панелей.
  for(const row of sheet.panels){
    if(!row.sourceId||!names.has(row.sourceId)||seen.has(row.panelId))return unavailable;
    seen.add(row.panelId);
    if(sheet.coverage==='checked'){
      if(row.catalogHoles===null||row.edgeHoles===null||row.bands.some(b=>b.holes===null))return unavailable;
      axes+=row.catalogHoles;
    }
    panels.push({...row,name:names.get(row.sourceId)!});
    names.delete(row.sourceId);
  }
  if(sheet.coverage==='checked'&&expected!==undefined&&expected!==axes)return unavailable;
  return {coverage:sheet.coverage,panels};
}
