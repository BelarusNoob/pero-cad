import {nativeChild,nativeValue,type NativeNode} from './native-artifact.js';

// Имя и индекс сверяются с самим назначением. После ручной замены ленты в
// другой программе не подставляем цвет по одному оставшемуся номеру торца.
export function readEdgeColors(node:NativeNode,props:ReadonlyMap<string,string>):Map<number,string>|undefined{
  const raw=props.get('PERO_EDGE_COLORS');
  const bands=nativeChild(node,'Butts')?.children;
  if(!raw||!bands?.length||raw.length>1024*1024)return;
  let parsed:unknown;
  try{parsed=JSON.parse(raw);}catch{return;}
  if(!Array.isArray(parsed)||parsed.length!==bands.length)return;
  const colors=new Map<number,string>();
  for(const [index,row] of parsed.entries()){
    if(!Array.isArray(row)||row.length!==3)return;
    const [segment,name,color]=row;
    const band=bands[index];
    if(band.name!=='Butt'||!Number.isSafeInteger(segment)||segment<0||colors.has(segment)||
       nativeValue(band,'Elem')!==segment||nativeValue(band,'Mat')!==name||typeof name!=='string'||
       typeof color!=='string'||!/^#[0-9A-Fa-f]{6}$/u.test(color))return;
    colors.set(segment,color);
  }
  return colors;
}
