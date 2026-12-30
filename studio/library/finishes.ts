import {defaultDecorCatalog,decorTextureParams,type DecorCategory,type DecorEntry} from '../../packages/web-model/src/decor-catalog.js';
import {getTextureAsset} from '../../packages/web-model/src/texture-library.js';

export type DecorChoice={id:string;rotationDeg?:number;scaleMm?:number;scaleMmY?:number};
export type ResolvedDecor={name:string;color:string;texture:{image:string;rotationDeg:number;scaleMm:number;scaleMmY:number};
  product?:{manufacturer:string;article:string;decor:string}};
export type FinishItem={id:string;name:string;brand?:string;code?:string;category:DecorCategory;color:string};

// Средние значения каналов sRGB четырёх встроенных изображений. Шаг плитки
// без явного размера совпадает с textureProjection в web-model/src/glb.ts.
const builtins=new Map<string,{category:DecorCategory;color:string;scaleMm:number}>([
  ['oak-veneer',{category:'wood',color:'#93704A',scaleMm:390}],
  ['pale-oak-grain',{category:'wood',color:'#D9C3AC',scaleMm:390}],
  ['cast-concrete',{category:'concrete_metal',color:'#B3B2AD',scaleMm:220}],
  ['light-travertine-grain',{category:'stone',color:'#DDD0BE',scaleMm:390}],
]);

function item({id,name,brand,code,category,look}:DecorEntry):FinishItem{
  return {id,name,brand,code,category,color:look.color};
}

function catalog(){
  try{return defaultDecorCatalog();}catch{return undefined;}
}

// Публичные карточки содержат только сведения для выбора отделки. Локальные
// файлы из необязательных внешних директорий не относятся к встроенным образцам.
export function finishItems(){
  const facades=catalog()?.entries().map(item)??[];
  const textures:FinishItem[]=[];
  for(const [id,ref] of builtins){
    const asset=assetFor(id);
    if(asset?.id===id)textures.push({id,name:asset.name,category:ref.category,color:ref.color});
  }
  return {facadeCount:facades.length,items:[...textures,...facades]};
}

function scale(value:number){
  if(!Number.isFinite(value)||value<.001||value>1_000_000)throw Error('Шаг рисунка должен быть от 0,001 до 1 000 000 мм.');
  return value;
}

function assetFor(id:string){
  try{return getTextureAsset(id);}catch{return undefined;}
}

export function availableFinish(id:string){
  if(!builtins.has(id)&&!catalog()?.find(id))return false;
  return assetFor(id)?.id===id;
}

export function readDecor(choice:DecorChoice){
  if(!choice||typeof choice.id!=='string')throw Error('Нужен точный ID из material_catalog.');
  const id=choice.id;
  const builtin=builtins.get(id);
  const facades=builtin?undefined:catalog();
  if(!builtin&&!facades?.entries().length)throw Error('Каталог декоров фасадов недоступен. Проверьте его подключение.');
  const entry=facades?.find(id);
  if(!entry&&!builtin)throw Error('Декор с таким ID не найден. Проверьте material_catalog.');
  const asset=assetFor(id);
  if(!asset||asset.id!==id)throw Error('Изображение выбранного декора недоступно или повреждено.');
  const info:FinishItem=entry?item(entry):{id,name:asset.name,category:builtin!.category,color:builtin!.color};
  const defaults=entry?decorTextureParams(entry):{scaleMm:builtin!.scaleMm,scaleMmY:builtin!.scaleMm,rotationDeg:0};
  const angle=choice.rotationDeg===undefined?defaults.rotationDeg:choice.rotationDeg;
  if(!Number.isFinite(angle))throw Error('Укажите конечный угол в градусах.');
  if(!/^#[0-9A-Fa-f]{6}$/.test(info.color))throw Error('В карточке декора не удалось подтвердить цвет.');
  const resolved:ResolvedDecor={
    name:entry?[entry.brand,entry.code,entry.name].join(' '):info.name,
    color:info.color,
    texture:{image:id,rotationDeg:((angle%360)+360)%360,
      scaleMm:scale(choice.scaleMm===undefined?defaults.scaleMm:choice.scaleMm),
      scaleMmY:scale(choice.scaleMmY===undefined?defaults.scaleMmY:choice.scaleMmY)},
    ...(entry?{product:{manufacturer:entry.brand,article:entry.code,decor:entry.name}}:{}),
  };
  return {item:info,resolved,asset};
}

export function resolveDecor(choice:DecorChoice):ResolvedDecor{
  return readDecor(choice).resolved;
}
