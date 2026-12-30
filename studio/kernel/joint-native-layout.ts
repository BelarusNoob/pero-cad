import {Matrix4, Quaternion, Vector3} from 'three';
import {projectedRange} from '../../packages/web-model/src/contours.js';
import {framePoint,identity,multiplyRotation,unitQuaternion} from '../../packages/web-model/src/frames.js';
import {nativeChild,nativeContour,nativeFrame,nativeProperties,nativeValue,type NativeNode}
  from '../../packages/web-model/src/native-artifact.js';
import type {Frame,Segment,Vec3} from '../../packages/web-model/src/spec.js';
import type {JointScheme} from '../library/joint-catalog.js';

export type CupSide='x+'|'x-'|'y+'|'y-'|'z+'|'z-'|'n+'|'n-';
export type StudioJointPlacement={
  face:string;edge:string;scheme:string;cup:CupSide;anchorCup?:CupSide;
};
export class StudioJointError extends Error {
  constructor(readonly index:number,reason:string){
    super('Стык '+(index+1)+'. '+reason);
    this.name='StudioJointError';
  }
}

// Только погрешность преобразования координат. Технологические допуски здесь не назначаются.
export const epsilon=1e-6;
const basis:Frame={origin:[0,0,0],rotation:identity};
const close=(a:number,b:number)=>Math.abs(a-b)<epsilon;
export const vector=(rotation:Frame['rotation'],p:Vec3)=>framePoint({origin:[0,0,0],rotation},p);
export const dot=(a:Vec3,b:Vec3)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
export const minus=(a:Vec3,b:Vec3):Vec3=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const reverse=(p:Vec3):Vec3=>[-p[0],-p[1],-p[2]];
export const inverse=([a,b,c,w]:Frame['rotation']):Frame['rotation']=>[-a,-b,-c,w];
type Host={node:NativeNode;world:Frame};
type Panel=Host&{module:Host;motion?:Host;uid:number};
type Surface={panel:Panel;thickness:number;normal:Vec3;outline:Segment[];u:Vec3;v:Vec3};

export function readJointLayout(model:NativeNode,catalog:NativeNode){
  const ids=new Set<number>(),panels=new Map<string,Panel>();
  let max=255;
  function take(n:NativeNode,field:string){
    const value=nativeValue(n,field);
    if(typeof value!=='number'||!Number.isSafeInteger(value)||value<1||ids.has(value))throw Error();
    ids.add(value);
    max=Math.max(max,value);
    return value;
  }
  for(const entry of catalog.children)take(entry,'FastID');
  const walk=(node:NativeNode,parent:Frame,module?:Host,motion?:Host)=>{
    const uid=take(node,'ID'),type=nativeValue(node,'Type');
    const local=nativeFrame(node);
    const world={origin:framePoint(parent,local.origin),
      rotation:unitQuaternion(multiplyRotation(parent.rotation,local.rotation),'Поворот')};
    const here={node,world};
    if(type===4002){
      const props=nativeProperties(node);
      const key=props.get('PERO_ORIGIN_PART_ID')??props.get('PERO_PANEL_ID');
      if(!key||!module||panels.has(key))throw Error();
      panels.set(key,{...here,module,motion,uid});
      return;
    }
    const list=nativeChild(node,'Objs');
    if(!list)return;
    const active=nativeChild(node,'Anim')?here:motion;
    for(const child of list.children)walk(child,world,module??here,active);
  };
  for(const root of model.children)walk(root,basis);
  return {panels,max};
}

// Координаты плоскостей в произвольном базисе, в том числе у повёрнутого модуля.
// Для дуг учитываем экстремумы, а не только их концы.
function range(s:Surface,axis:Vec3,segments=s.outline){
  const [a,b]=projectedRange(segments,[dot(s.u,axis),dot(s.v,axis)]);
  const offset=dot(s.panel.world.origin,axis);
  const height=dot(s.normal,axis)*s.thickness;
  return [a+offset+Math.min(0,height),b+offset+Math.max(0,height)];
}

export function jointFrame(layout:ReturnType<typeof readJointLayout>,spec:StudioJointPlacement,
  scheme:JointScheme,index:number){
  function check(ok:unknown,reason:string):asserts ok {if(!ok)throw new StudioJointError(index,reason);}
  function surface(key:string,mm:number,role:string):Surface{
    const panel=layout.panels.get(key);
    check(panel,'Укажите существующую плоскую панель для роли «'+role+'».');
    const {node,world}=panel;
    const t=nativeValue(node,'Thick');
    check(!nativeChild(node,'Bent')&&!nativeChild(node,'BentContour'),'Для гнутой панели не определена монтажная плоскость.');
    check(typeof t==='number'&&close(t,mm),'Толщина панели «'+role+'» должна быть '+mm+' мм. Выберите совместимую схему.');
    return {panel,thickness:t,normal:vector(world.rotation,[0,0,1]),outline:nativeContour(node,'Contour',1024),
      u:vector(world.rotation,[1,0,0]),v:vector(world.rotation,[0,1,0])};
  }
  const a=surface(spec.face,scheme.faceMm,'пласть');
  const b=surface(spec.edge,scheme.edgeMm,'торец');
  check(a.panel.motion===b.panel.motion,'Панели движутся независимо. Выберите две детали одного жёсткого узла.');
  const host=a.panel.motion??a.panel.module;
  check(host.node!==a.panel.node&&[1005,4001].includes(Number(nativeValue(host.node,'Type'))),
    'Не найдена общая группа для крепежа.');
  check(Math.abs(dot(a.normal,b.normal))<1e-8,'Выберите перпендикулярные панели.');
  // X экрана направлен вправо, нативный X БАЗИСа при взгляде на фасад — влево.
  const sides:Record<StudioJointPlacement['cup'],Vec3>={
    'x+':[-1,0,0],'x-':[1,0,0],'y+':[0,1,0],'y-':[0,-1,0],'z+':[0,0,1],'z-':[0,0,-1],
    'n+':b.normal,'n-':reverse(b.normal),
  };
  check(Object.hasOwn(sides,spec.cup),'Укажите сторону второй панели в мировых осях студии.');
  const facing=dot(b.normal,sides[spec.cup]);
  check(Math.abs(facing)>1-1e-8,'Сторона чашки должна быть нормалью к пласти второй панели.');
  const y=facing>0?b.normal:reverse(b.normal);
  const reference=spec.anchorCup??spec.cup;
  check(Object.hasOwn(sides,reference)&&Math.abs(dot(b.normal,sides[reference]))>1-1e-8,
    'Предыдущая привязка неприменима в этих осях. Уточните отступы для новой ориентации.');
  const reversed=dot(y,sides[reference])<0;
  const [a0,a1]=range(a,a.normal),[b0,b1]=range(b,a.normal);
  const positive=close(a1,b0);
  check(positive||close(b1,a0),'Между пластью и торцом есть зазор или наложение. Проверьте порядок и положение панелей.');
  const x=positive?a.normal:reverse(a.normal),plane=positive?a1:-a0;
  const z=new Vector3().crossVectors(new Vector3(...x),new Vector3(...y)).normalize().toArray() as Vec3;
  const [ay,by]=range(a,y),[lo,hi]=range(b,y);
  const [az,bz]=range(a,z),[low,high]=range(b,z);
  const start=Math.max(az,low),end=Math.min(bz,high);
  check(end-start>epsilon&&ay<=lo+epsilon&&by>=hi-epsilon,'Пласть не перекрывает толщину торца на общем участке.');
  const actual=b.outline.some(s=>{
    if(s.type!=='line')return false;
    const [u,v]=range(b,x,[s]),[l,h]=range(b,z,[s]);
    return close(u,plane)&&close(v,plane)&&l<=start+epsilon&&h>=end-epsilon;
  });
  check(actual,'По всей длине стыка нужен непрерывный прямой торец.');
  // На пласти не допускаем вырез посередине предполагаемого стыка.
  // Само наличие материала у отверстий дополнительно проверяется после записи.
  for(const s of a.outline){
    const [u,v]=range(a,y,[s]),[l,h]=range(a,z,[s]);
    check(v<=lo+epsilon||u>=hi-epsilon||h<=start+epsilon||l>=end-epsilon,
      'Контур первой панели может прерывать участок стыка. Уточните место соединения.');
  }
  const origin=x.map((v,i)=>plane*v+(lo+hi)/2*y[i]+start*z[i]) as Vec3;
  const rotation=new Quaternion().setFromRotationMatrix(
    new Matrix4().makeBasis(new Vector3(...x),new Vector3(...y),new Vector3(...z))).normalize().toArray() as Frame['rotation'];
  return {host,reversed,origin,rotation,length:end-start};
}
