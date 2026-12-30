import type {AgentTool,AgentToolResult} from '@earendil-works/pi-agent-core';
import {bool,int,obj,oneOf,opt,str} from '@earendil-works/pi-schema';
import sharp from 'sharp';
import {availableFinish,finishItems,readDecor} from '../library/finishes.js';

const parameters=obj({
  q:opt(str({description:'Любые фрагменты бренда, названия, кода или ID через пробел'})),
  brand:opt(str({description:'Производитель'})),name:opt(str({description:'Фрагмент названия'})),
  code:opt(str({description:'Точный артикул'})),
  category:opt(oneOf(['wood','plain','stone','concrete_metal','other'])),
  offset:opt(int({minimum:0})),limit:opt(int({minimum:1,maximum:20})),
  id:opt(str({description:'Точный ID отдельной карточки'})),
  preview:opt(bool({description:'Показать образец выбранного ID'})),
});
const fold=(s:string)=>s.trim().toLowerCase().replaceAll('ё','е');
const response=(value:unknown):AgentToolResult=>({content:[{type:'text',text:JSON.stringify(value)}],details:undefined});

export function finishCatalog(images:boolean):AgentTool<typeof parameters>{
  return {
    name:'material_catalog',label:'Поиск декора',parameters,replay:'safe',
    description:'Поиск по локальному каталогу фасадов и встроенным фактурам. Без фильтра вернёт первую страницу и производителей. Для продолжения передай next как offset. По id вернёт точные параметры. Назначение в geometry_help с темой material.',
    execute:async(_id,{id,preview,brand,name,code,category,q='',offset=0,limit=8},signal)=>{
      signal?.throwIfAborted();
      if(id!==undefined){
        const {item,resolved,asset}=readDecor({id});
        const data=response({item:{...item,available:true},resolved});
        if(preview&&images){
          const sample=await sharp(asset.bytes,{limitInputPixels:4096*4096,failOn:'warning'})
            .resize(224,224,{fit:'inside',withoutEnlargement:true}).jpeg({quality:86}).toBuffer();
          signal?.throwIfAborted();
          data.content.push({type:'image',mimeType:'image/jpeg',data:sample.toString('base64')});
        }
        return data;
      }
      const {items,facadeCount}=finishItems();
      const words=fold(q).split(/\s+/).filter(Boolean);
      const matching=items.filter(row=>{
        if(category&&category!==row.category||brand&&fold(row.brand??'')!==fold(brand)||
           code&&fold(row.code??'')!==fold(code)||name&&!fold(row.name).includes(fold(name)))return false;
        const text=fold([row.id,row.brand,row.code,row.name].join(' '));
        return words.every(word=>text.includes(word));
      });
      const page=matching.slice(offset,offset+Math.min(20,Math.max(1,limit))).map(row=>{
        signal?.throwIfAborted();
        return {...row,available:availableFinish(row.id)};
      });
      const brands=!offset&&!brand&&!name&&!code&&!category&&!words.length?
        [...new Set(items.flatMap(v=>v.brand?[v.brand]:[]))]:undefined;
      const note=!facadeCount?'Каталог фасадов недоступен. Показаны доступные встроенные образцы.':
        page.some(v=>!v.available)?'У части карточек нет проверенного изображения. Не назначай их в модели.':undefined;
      return response({items:page,total:matching.length,facadeCount,brands,note,
        next:offset+page.length<matching.length?offset+page.length:undefined});
    },
  };
}
