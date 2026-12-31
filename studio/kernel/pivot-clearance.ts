import type {B3dViewMesh} from '../../packages/web-model/src/b3d-view-mesh.js';
import {framePoint} from '../../packages/web-model/src/frames.js';
import {closedTriangleVolume,closedVolumeIntersection} from '../../packages/web-model/src/compound-geometry-mesh.js';
import type {Vec3} from '../../packages/web-model/src/spec.js';
import {dot,epsilon,minus,StudioJointError} from './joint-native-layout.js';

type Face=readonly [Vec3,Vec3,Vec3];
type Assignment={index:number;meshIds:readonly number[]};

function cross(a:Vec3,b:Vec3):Vec3{
  return [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
}
function unit(p:Vec3):Vec3|undefined{
  const length=Math.hypot(...p);
  if(length>0)return [p[0]/length,p[1]/length,p[2]/length];
}
function normal([a,b,c]:Face){
  return unit(cross(minus(b,a),minus(c,a)));
}

// Для совпадающих плоскостей отмечаем только общую площадь. Контакт
// поверхностей сам по себе не доказывает пересечение двух объёмов.
function commonArea(a:Face,b:Face,n:Vec3){
  for(const face of [a,b])for(let i=0;i<3;i++){
    const axis=unit(cross(n,minus(face[(i+1)%3],face[i])));
    if(!axis)return false;
    const u=a.map(p=>dot(p,axis)),v=b.map(p=>dot(p,axis));
    if(Math.min(Math.max(...u),Math.max(...v))-Math.max(Math.min(...u),Math.min(...v))<=epsilon)return false;
  }
  return true;
}

function section(face:Face,distances:number[],axis:Vec3){
  const ends:number[]=[];
  for(let i=0;i<3;i++){
    const j=(i+1)%3,s=distances[i],t=distances[j];
    if(s===0)ends.push(dot(face[i],axis));
    else if(s*t<0)ends.push(dot(face[i],axis)+dot(minus(face[j],face[i]),axis)*s/(s-t));
  }
  return [Math.min(...ends),Math.max(...ends)];
}

// Координаты в мм. У обеих граней должны быть точки строго с двух сторон
// плоскости другой грани. На прямой пересечения нужен общий открытый отрезок.
export function triangleIntersection(a:Face,b:Face):'cross'|'coplanar'|undefined{
  const na=normal(a),nb=normal(b);
  if(!na||!nb)return;
  const u=a.map(p=>dot(minus(p,b[0]),nb));
  const v=b.map(p=>dot(minus(p,a[0]),na));
  if(u.every(x=>Math.abs(x)<=epsilon)&&v.every(x=>Math.abs(x)<=epsilon))
    return commonArea(a,b,na)?'coplanar':undefined;
  if(Math.min(...u)>=-epsilon||Math.max(...u)<=epsilon||Math.min(...v)>=-epsilon||Math.max(...v)<=epsilon)return;
  const line=unit(cross(na,nb));
  if(!line)return;
  const [l,r]=section(a,u,line),[s,t]=section(b,v,line);
  if(Math.min(r,t)-Math.max(l,s)>epsilon)return 'cross';
}

type Body={index:number;positions:Float64Array;min:Vec3;max:Vec3};
function prepare(mesh:B3dViewMesh,index:number,length:number):Body{
  const min:Vec3=[Infinity,Infinity,Infinity],max:Vec3=[-Infinity,-Infinity,-Infinity];
  const positions=new Float64Array(length);
  let offset=0;
  for(const {positions:p} of mesh.primitives){
    for(let i=0;i<p.length;i+=3){
      // Импортированные вершины в метрах, начало системы сетки в мм.
      const point=framePoint(mesh.frame,[p[i]*1000,p[i+1]*1000,p[i+2]*1000]);
      for(let j=0;j<3;j++){
        const value=point[j];
        if(!Number.isFinite(value))throw new StudioJointError(index,'Не удалось измерить сетку петли.');
        positions[offset++]=value;
        min[j]=Math.min(min[j],value);
        max[j]=Math.max(max[j],value);
      }
    }
  }
  return {index,positions,min,max};
}

// Для узкой проверки оставляем только номера граней в общей области двух
// сеток. Полный список пар треугольников не создаём.
function candidates(a:Body,b:Body){
  const result:number[]=[],p=a.positions;
  outer:for(let i=0;i<p.length;i+=9){
    for(let j=i;j<i+3;j++){
      if(Math.max(p[j],p[j+3],p[j+6])<b.min[j-i]||Math.min(p[j],p[j+3],p[j+6])>b.max[j-i])continue outer;
    }
    result.push(i);
  }
  return result;
}
function face(p:Float64Array,i:number):Face{
  return [[p[i],p[i+1],p[i+2]],[p[i+3],p[i+4],p[i+5]],[p[i+6],p[i+7],p[i+8]]];
}
function touch(a:Float64Array,i:number,b:Float64Array,j:number){
  for(let k=0;k<3;k++,i++,j++){
    if(Math.min(a[i],a[i+3],a[i+6])>Math.max(b[j],b[j+3],b[j+6])||
       Math.max(a[i],a[i+3],a[i+6])<Math.min(b[j],b[j+3],b[j+6]))return false;
  }
  return true;
}

// Без сварки близких вершин: у закрытой ориентированной оболочки каждое
// ребро встречается ровно два раза и в противоположных направлениях.
// Двусторонние дубликаты и разомкнутые сетки не дают объёмного вывода.
function closedShell(p:Float64Array,origin:Vec3){
  if(p.length<36||p.length%9)return;
  const vertices=new Map<string,number>(),edges=new Map<number,number>();
  const points=new Float32Array(p.length);
  const stride=p.length/3;
  let signed=0;
  for(let i=0;i<p.length;i+=9){
    const triangle=face(p,i);
    const ids=triangle.map(v=>{
      const key=v.join(',');
      if(!vertices.has(key))vertices.set(key,vertices.size);
      return vertices.get(key)!;
    });
    for(let k=0;k<3;k++){
      const a=ids[k],b=ids[(k+1)%3];
      if(a===b)return;
      const key=Math.min(a,b)*stride+Math.max(a,b),sign=a<b?1:-1;
      const prior=edges.get(key);
      if(prior!==undefined&&prior!==-sign)return;
      edges.set(key,prior===undefined?sign:0);
    }
    const [a,b,c]=triangle.map(v=>minus(v,origin));
    signed+=dot(a,cross(b,c));
    for(let j=0;j<9;j++)points[i+j]=p[i+j]-origin[j%3];
  }
  if(!Number.isFinite(signed)||!signed)return;
  for(const direction of edges.values())if(direction)return;
  if(signed<0)for(let i=0;i<points.length;i+=9)for(let k=i+3;k<i+6;k++){
    const v=points[k];points[k]=points[k+3];points[k+3]=v;
  }
  return closedTriangleVolume(points);
}

// Включает полное вложение и сдвинутые параллельные тела. Общая система
// отсчёта рядом с деталями уменьшает погрешность преобразования в Float32.
// Неопределённый результат означает отсутствие объёмного доказательства.
export function closedMeshIntersection(a:Float64Array,b:Float64Array):number|undefined{
  const origin:Vec3=[a[0],a[1],a[2]];
  let left:ReturnType<typeof closedTriangleVolume>,right:typeof left;
  try{
    left=closedShell(a,origin);
    if(!left)return;
    right=closedShell(b,origin);
    if(!right)return;
    const limit=Math.min(left.volume(),right.volume());
    if(!Number.isFinite(limit)||limit<=.001)return;
    const volume=closedVolumeIntersection(left,right);
    if(volume===undefined||!Number.isFinite(volume)||volume<-.001||volume>limit+Math.max(.001,limit*1e-7))return;
    return volume>.001?Math.min(limit,volume):0;
  }catch{
    return;
  }finally{
    left?.delete();
    right?.delete();
  }
}

// Возвращаем число пар, для которых пересечение поверхностей не найдено,
// но объём при перекрывающихся габаритах подтвердить или исключить нельзя.
export function verifyPivotClearance(nativeMeshes:readonly B3dViewMesh[],groups:readonly Assignment[]):number{
  if(!groups.length)return 0;
  let unverified=0;
  const owners=new Map<string,number>(),indices=new Set<number>();
  const missing='Не удалось однозначно определить все тела петли после записи.';
  for(const {index,meshIds} of groups){
    if(!meshIds.length||indices.has(index))throw new StudioJointError(index,missing);
    indices.add(index);
    for(const id of meshIds){
      const key='b3d-'+id;
      if(owners.has(key))throw new StudioJointError(index,missing);
      owners.set(key,index);
    }
  }
  const remaining=new Map(owners),bodies:Body[]=[];
  const exhausted='Слишком много граней для полной проверки взаимного положения петель. Проверка не завершена.';
  let triangles=1_200_000,work=4_000_000,solidTriangles=480_000,solidPairs=256;
  for(const mesh of nativeMeshes){
    const index=owners.get(mesh.id);
    if(index===undefined)continue;
    const length=mesh.primitives.reduce((sum,p)=>sum+p.positions.length,0);
    if(!remaining.delete(mesh.id)||!length||mesh.primitives.some(p=>p.positions.length%9))
      throw new StudioJointError(index,missing);
    triangles-=length/9;
    if(triangles<0)throw new StudioJointError(index,exhausted);
    if(groups.length>1)bodies.push(prepare(mesh,index,length));
  }
  if(remaining.size)throw new StudioJointError(remaining.values().next().value!,missing);
  for(let i=1;i<bodies.length;i++)for(let j=0;j<i;j++){
    const a=bodies[i],b=bodies[j];
    if(--work<0)throw new StudioJointError(a.index,exhausted);
    if(a.index===b.index||a.max.some((v,k)=>v<b.min[k]||a.min[k]>b.max[k]))continue;
    const index=Math.max(a.index,b.index),other=Math.min(a.index,b.index);
    work-=(a.positions.length+b.positions.length)/9;
    if(work<0)throw new StudioJointError(index,exhausted);
    const left=candidates(a,b),right=candidates(b,a);
    const collision=()=>new StudioJointError(index,'Пересечение тел петель с позицией '+(other+1)+
      ' в закрытом положении. Увеличьте расстояние между петлями.');
    for(const x of left)for(const y of right){
      if(--work<0)throw new StudioJointError(index,exhausted);
      if(!touch(a.positions,x,b.positions,y))continue;
      if(triangleIntersection(face(a.positions,x),face(b.positions,y))==='cross')throw collision();
    }
    if(a.max.some((v,k)=>Math.min(v,b.max[k])-Math.max(a.min[k],b.min[k])<=epsilon))continue;
    solidTriangles-=(a.positions.length+b.positions.length)/9;
    if(--solidPairs<0||solidTriangles<0)throw new StudioJointError(index,exhausted);
    const volume=closedMeshIntersection(a.positions,b.positions);
    if(volume===undefined)unverified++;
    else if(volume>0)throw collision();
  }
  return unverified;
}
