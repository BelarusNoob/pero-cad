import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { ImageContent } from '@earendil-works/pi-ai';
import { arr, bool, int, map, num, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { extract } from './extract.js';
import { makeCopy, type Placement } from './transfer.js';
import sharp from 'sharp';
import { search, type Scores } from './search.js';
import { browse } from './browse.js';
import type { loadSnapshot } from './files.js';
import type {RunnerCatalog} from './runner-catalog.js';
import type {JointCatalog} from './joint-catalog.js';
import type {HardwareCatalog} from './hardware-catalog.js';

type Rank<T>=(input:T,signal?:AbortSignal)=>Promise<ReadonlyMap<string,number>>;
export type Library={
  snapshot:Awaited<ReturnType<typeof loadSnapshot>>;
  semantic?:Rank<string>;
  visual?:Rank<ImageContent>;
  visualNote?:string;
  runners?:RunnerCatalog;
  joints?:JointCatalog;
  hardware?:HardwareCatalog;
};

const pagination={
  offset:opt(int({minimum:0,description:'Для следующей страницы передай next.'})),
  limit:opt(int({minimum:1,description:'Число результатов на странице.'})),
};
export const placement=obj({
  ref:str({description:'Узел N: из layout или read_library.'}),
  prefix:str({description:'Уникальная основа ID деталей этой установки.'}),
  origin:arr(num(),{description:'Новый нижний угол габаритов X,Y,Z в мм.',minItems:3,maxItems:3}),
  changes:opt(arr(obj({axis:oneOf(['x','y','z']),at:num(),delta:num()}),
    {description:'Изменения габаритов сечениями. Все at в локальных координатах исходника. delta в мм, отрицательное для уменьшения.'})),
  material:str({description:'ID основного материала установки, объявленного в программе.'}),
  finishes:opt(map(str(),{description:'Замены по коду материала источника D:… в ID материала новой программы.'})),
});

export function prepareCopy(library:Library|undefined,request:Placement){
  if(!library)throw new Error('В текущем диалоге нет снимка базы.');
  return makeCopy(extract(library.snapshot.data,request.ref),request);
}

export function previewTool(library:Library):AgentTool<typeof placement>{
  return {
    name:'preview_node',label:'Примерка узла',parameters:placement,replay:'safe',
    description:'Рассчитать установку и проверить стыки панелей без изменения изделия. Сечение растягивает деталь вдоль плиты и переносит детали за ним. Проверь исходный размер через search_library с copyable. Фурнитура и обработки требуют отдельной работы.',
    execute:async(_id,input)=>{
      const copy=prepareCopy(library,input);
      return result({size:copy.size,targets:copy.targets,contacts:copy.contacts,issues:copy.issues,
        next:'Передай проверенные варианты в build_model.copies. Python получает общий список copies. Добавь панели в Scene циклом for p in copies: s.panel(**p).'});
    },
  };
}

const query=obj({
  copyable:opt(bool({description:'true — предложить раскладки панелей для preview_node. Поле layout содержит ссылку, габариты XYZ и число стыков.'})),
  text:opt(str({description:'Описание предмета, механизма, конструкции или отделки для поиска.'})),
  article:opt(str({description:'Точное обозначение декора или код цвета.'})),
  imageIndex:opt(int({minimum:0,description:'Фотография из последнего сообщения с изображениями. Нумерация с нуля.'})),
  kind:opt(oneOf(['model','node','material','image'])),
  size:opt(obj({width:opt(num()),height:opt(num()),depth:opt(num())},{description:'Примерные габариты в мм. Укажи известные размеры.'})),
  ...pagination,
});
const inspect=obj({ref:str(),...pagination});
const show=obj({ref:str({description:'Ссылка I: на эскиз из выдачи.'})});
function result(content:unknown):AgentToolResult {
  return {content:[{type:'text',text:JSON.stringify(content)}],details:undefined};
}

/** Модель решает, когда и по каким признакам обращаться к библиотеке. */
export function libraryTools(library:Library,attachments:()=>readonly ImageContent[],canView:boolean) {
  const {snapshot,visual,semantic}=library;
  const find:AgentTool<typeof query>={
    name:'search_library',label:'Поиск в базе PERO',parameters:query,replay:'safe',
    description:'Найти изделия, узлы, механизмы, материалы и эскизы PERO. Можно совместить фотографию, текст, код декора и размеры. Сверяй применимость кандидатов.',
    execute:async(_id,{imageIndex,...request},signal)=>{
      signal?.throwIfAborted();
      const scores:Scores={};
      const notes:string[]=[];
      if(imageIndex!==undefined) {
        const image=attachments()[imageIndex];
        if(!image)throw new Error('В сообщении нет выбранной фотографии.');
        if(!visual)throw new Error('Поиск по изображению недоступен.');
        try {scores.visual=await visual(image,signal);}
        catch {throw new Error('Не удалось сопоставить изображение с эскизами.');}
        if(library.visualNote)notes.push(library.visualNote);
      }
      if(request.text){
        if(semantic){
          try {scores.semantic=await semantic(request.text,signal);}
          catch {notes.push('Векторный поиск недоступен. Сверяй совпадения слов и указанных параметров.');}
        }else notes.push('Векторный поиск по описанию не подключён.');
      }
      signal?.throwIfAborted();
      return result({...search(snapshot.data,request,scores),notes});
    },
  };
  const read:AgentTool<typeof inspect>={
    name:'read_library',label:'Проверка данных PERO',parameters:inspect,replay:'safe',
    description:'Перейти по ref из выдачи. M изделие, N узел, P панель и кромки, F фурнитура и оси, D отделка, I связи эскиза. Оси-кандидаты не подтверждают фактическое сверление.',
    execute:async(_id,params)=>result(browse(snapshot.data,params)),
  };
  const view:AgentTool<typeof show>={
    name:'view_sketch',label:'Просмотр эскиза PERO',parameters:show,replay:'safe',
    description:'Получить эскиз из инженерной базы. Эскиз относится к общей записи. Точное совпадение редакции требует сверки.',
    execute:async(_id,{ref},signal)=>{
      signal?.throwIfAborted();
      try{
        if(!ref.startsWith('I:'))throw new Error();
        const meta=browse(snapshot.data,{ref});
        const bytes=await snapshot.image(ref.slice(2));
        // Декодируем изображение заново, чтобы не передавать метаданные и расположение исходного файла.
        const data=await sharp(bytes).rotate().resize(1400,1400,{fit:'inside',withoutEnlargement:true})
          .jpeg({quality:90}).toBuffer();
        signal?.throwIfAborted();
        return {content:[{type:'image',mimeType:'image/jpeg',data:data.toString('base64')},
          {type:'text',text:JSON.stringify(meta)}],details:undefined};
      }catch{throw new Error('Не удалось открыть выбранный эскиз в этом снимке.');}
    },
  };
  return [find,read, ... (canView ? [view] as const : [] as const)] as const;
}
