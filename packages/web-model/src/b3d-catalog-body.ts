import type {B3dCatalogEntry} from './b3d-fastener-catalog.js';
import {bodyEdges10} from './b3d-mount-edges.js';
import {readB3dCatalogMeshGeometry,type B3dMeshBudget,type B3dMeshGeometry} from './b3d-triangle-mesh.js';
import {badNative,nativeChild as child,nativeValue as value,type B3dImportProfile} from './native-artifact.js';

const invalid=()=>badNative('не подтверждена объёмная геометрия каталожного тела 3001.');

// Декодер уже проверил каждую исходную грань и исключил грани нулевой площади.
// Проверяем именно трёхмерность, замкнутость поверхности отсюда не следует.
export function requireBodyVolume(mesh:B3dMeshGeometry):void{
  const faces=new Set<string>();
  let x=0,y=0,z=0,nx=0,ny=0,nz=0,area=0;
  for(const {positions:p} of mesh.primitives){
    for(let i=0;i<p.length;i+=9){
      const ax=p[i],ay=p[i+1],az=p[i+2];
      const u=p[i+3]-ax,v=p[i+4]-ay,w=p[i+5]-az;
      const a=p[i+6]-ax,b=p[i+7]-ay,c=p[i+8]-az;
      const dx=v*c-w*b,dy=w*a-u*c,dz=u*b-v*a;
      const length=Math.hypot(dx,dy,dz);
      if(!length)continue;
      if(faces.size<4)faces.add([0,3,6].map(k=>p.subarray(i+k,i+k+3).join(',')).sort().join('/'));
      // Опорная плоскость по наиболее крупной грани устойчивее к погрешности Float32.
      if(length>area){
        area=length;
        x=ax;y=ay;z=az;nx=dx;ny=dy;nz=dz;
      }
    }
  }
  if(faces.size<4)return invalid();
  const {min,max}=mesh.boundsMm;
  const tolerance=area*Math.max(...min.map(Math.abs),...max.map(Math.abs))/1000*2**-21;
  for(const {positions:p} of mesh.primitives){
    for(let i=0;i<p.length;i+=3){
      const distance=Math.abs(nx*(p[i]-x)+ny*(p[i+1]-y)+nz*(p[i+2]-z));
      if(distance>tolerance)return;
    }
  }
  return invalid();
}

// На входе — запись, уже разобранная readFastenerCatalogEntry. Для профиля
// 11.14 поддерживается сама запись из библиотеки, без общего импорта FR3D.
export function readCatalogBody(entry:B3dCatalogEntry,budget:B3dMeshBudget,
  profile:B3dImportProfile|'11.14'):B3dMeshGeometry{
  const {node}=entry;
  const holes=child(node,'Holes'),rotation=child(node,'RotHoleIndex'),tri=value(node,'TriData');
  if((profile!=='10.13'&&profile!=='11.14')||!entry.hasMesh||!Buffer.isBuffer(tri)||tri.length<4||
      value(node,'RotTriIndex')!==tri.readUInt32LE(0)||holes?.children.length||
      ((holes||rotation)&&rotation?.value!==-1))return invalid();
  const geometry=readB3dCatalogMeshGeometry(bodyEdges10(node),budget,'10.13');
  if(geometry.edgesUnconfirmed)return invalid();
  requireBodyVolume(geometry);
  // Границы записи могут включать запас, но не могут отрезать само тело.
  const {min,max}=geometry.boundsMm;
  for(const [i,axis] of ['X','Y','Z'].entries()){
    if(min[i]<Number(value(node,'Min'+axis))-.001||max[i]>Number(value(node,'Max'+axis))+.001)return invalid();
  }
  return geometry;
}
