import type {ItemSummary} from '../../live/types.js';

export type CabinetPage='profile'|'expenses'|'my-expenses'|'users'|'models'|'knowledge';
export type Page={viewer:boolean;panel?:'items'|CabinetPage};

// Версия и сборка остаются в query. Переход на страницу меняет только hash.
export function readPage(hash:string):Page{
  if(hash==='#viewer')return {viewer:true};
  const [,mode,panel]=/^#(viewer\/)?(items|profile|expenses|my-expenses|users|models|knowledge)$/.exec(hash)??[];
  return {viewer:!!mode,panel:panel as Page['panel']};
}

export function pageHash({viewer,panel}:Page){
  const path=[viewer&&'viewer',panel].filter(Boolean).join('/');
  return path?'#'+path:'';
}

export function availableItems(items:ItemSummary[],admin:boolean){
  return admin?items:items.filter(i=>i.access==='owner');
}
