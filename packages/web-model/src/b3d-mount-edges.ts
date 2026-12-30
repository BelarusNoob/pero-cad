import {badNative,nativeChild,nativeValue,type NativeNode} from './native-artifact.js';

const invalid=()=>badNative('некорректный блок Edges каталога фурнитуры.');

// Только Edges каталога 3001. Для исходной библиотеки число путей в заголовке
// может быть неточным, поэтому читаем записи до конца блока.
function scan(data:Buffer,native=false){
  if(!Buffer.isBuffer(data)||data.length<4)return invalid();
  const declared=data.readUInt32LE(0);
  if((declared===0)!==(data.length===4)||(!native&&declared>Math.floor((data.length-4)/24)))return invalid();
  let at=4, segments=0, paths=0, repeated=0;
  while(at<data.length){
    if(at+8>data.length)return invalid();
    const kind=data.readUInt32LE(at);
    if(kind>4)return invalid();
    // В начале дуги и окружности дополнительно записаны центр и нормаль.
    at+=4+(kind===2||kind===3?48:0);
    if(at+4>data.length)return invalid();
    const points=data.readUInt32LE(at);
    if(kind===0?points!==1:points<2||(kind===1&&points!==2))return invalid();
    at+=4+points*24;
    if(at>data.length)return invalid();
    segments+=kind===0?1:points-1;
    paths++;
    // Повторно сохранённая копия может иметь служебные точки в самом конце.
    // Каждая из них в точности повторяет последнюю вершину предыдущего пути.
    repeated=kind===0&&paths>1&&data.subarray(at-24,at).equals(data.subarray(at-56,at-32))?repeated+1:0;
  }
  return {declared,paths,segments,repeated};
}

function counted(data:Buffer,count:number){
  const copy=Buffer.from(data);
  copy.writeUInt32LE(count,0);
  return copy;
}

// Для записи в B3D используем фактическое количество путей.
export function catalogPathEdges(data:Buffer):Buffer{
  return counted(data,scan(data).paths);
}

// Для внутренней проверки библиотеки штатный декодер 10.13 ожидает сумму
// отрезков и опорных точек. В файл этот промежуточный блок не записываем.
export function catalogEdges10(data:Buffer):Buffer{
  return counted(data,scan(data).segments);
}

// Только после полной сверки PERO_MOUNT_SPEC. Обычный импорт файлов 10.13
// и вложенные сетки 10000 сохраняют свои правила чтения заголовков.
export function mountedCatalogMesh(node:NativeNode):NativeNode{
  const edges=nativeChild(node,'Edges');
  if(!edges)return node;
  const data=edges.value;
  if(!Buffer.isBuffer(data))return invalid();
  const {declared,paths,segments,repeated}=scan(data,true);
  // В ранней пробной выдаче счётчик равнялся сумме сегментов и опорных точек.
  const early=declared===segments&&nativeValue(node,'RotEdgeIndex')===paths&&
    nativeValue(node,'RotHoleIndex')===nativeChild(node,'Holes')?.children.length&&!!nativeChild(node,'Color');
  if(declared!==paths&&!early){
    // Наблюдавшиеся записи БАЗИС 10.6.2. После сохранения индекс вращения
    // сохраняет число исходных путей. Заголовок включает служебные позиции,
    // а при следующем сохранении добавляется блок одинаковых точек.
    const holes=nativeChild(node,'Holes')?.children.length??0;
    const extra=4*holes+1;
    const tri=nativeValue(node,'TriData');
    if(holes<1||declared!==paths+extra||nativeValue(node,'RotEdgeIndex')!==paths-repeated||
      nativeValue(node,'RotHoleIndex')!==holes||!Buffer.isBuffer(tri)||tri.length<4||
      nativeValue(node,'RotTriIndex')!==tri.readUInt32LE(0)||repeated%(4*extra)!==0||
      nativeChild(node,'Color')||nativeChild(node,'Symmetrize'))return invalid();
  }
  return {...node,children:node.children.map(c=>c===edges?{...edges,value:counted(data,segments)}:c)};
}
