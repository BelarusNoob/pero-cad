import { axes, rectangle } from './contours.js';
import { nichePartId, nichePosition, type NicheBox, type NichePlacement } from './fast-casework-niche-pocket.js';
import { freeSolidSchema, material, modelError, type FreePanel, type FreeSolid, type Segment, type Vec3 } from './spec.js';

export type RoundNicheSocket = { center: Vec3; radius: number };

const coverMaterial = 'front-glass-clear-6';
const round = (mm: number) => Math.round(mm * 1000) / 1000;

export function mountRoundNicheLight(input: {
  id: string; groupId: string; frame: NichePlacement; cover: NicheBox; observed: NicheBox;
  face: number; stock: number; kelvin: number; diameterMm?: number; pattern?:'ring'; existing: readonly RoundNicheSocket[];
}) {
  const { id, groupId, frame, cover, observed, face, stock, kelvin } = input;
  const x=(observed.left+observed.right)/2, y=(observed.bottom+observed.top)/2;
  const gap=Math.min(x-cover.left,cover.right-x,y-cover.bottom,cover.top-y)-4;
  const seen=Math.min(observed.right-observed.left,observed.top-observed.bottom)/2;
  const wanted=input.diameterMm === undefined ? seen : input.diameterMm/2;
  const radius=round(input.diameterMm === undefined ? Math.min(wanted,gap) : wanted);
  const lens=material(coverMaterial).thickness, emitter=Math.min(8,stock-lens-.5);
  const center=nichePosition(frame,[x,y,face]);
  if (!(radius>=8&&radius<=gap+.001&&radius>=wanted*.75&&emitter>2) ||
      input.existing.some(other=>Math.hypot(...other.center.map((v,i)=>v-center[i])) < other.radius+radius+4-.001))
    throw modelError('MODEL_INVALID', 'Круглый светильник выходит за пределы опорной панели или пересекает соседний вырез.');
  const halfYaw=frame.yaw*Math.PI/360;
  const solid=(id:string,name:string,role:string,materialId:string,z:number,depth:number,outer:number,inner?:number):FreeSolid=>{
    const [X,Y,Z]=nichePosition(frame,[x,y,z]);
    const circles=inner===undefined?[outer]:[outer,inner];
    return freeSolidSchema.parse({id,name,role,groupId,materialId,x:round(X),y:round(Y),z:round(Z),
      rotation:[0,Math.sin(halfYaw),0,Math.cos(halfYaw)],
      geometry:{kind:'extrusion',height:depth,contours:circles.map(radius=>[{type:'circle',center:[0,0],radius}])}});
  };
  const sheet=solid(nichePartId(id,'cover'),'Прозрачная накладка светильника','light-cover',coverMaterial,face,lens,radius);
  const name=`Круглый встроенный светильник · ${kelvin} К`;
  const outer=round(radius*.86);
  if(input.pattern!=='ring')return {socket:{center,radius},solids:[
    sheet,solid(id,name,'lighting','component-light-diffuser',face+lens,emitter,outer),
  ]};
  const depth=round(Math.min(1.4,emitter/3));
  return {socket:{center,radius},solids:[
    sheet,
    solid(id,'Корпус круглого светильника','light-housing','component-light-housing',face+lens+depth,round(emitter-depth),outer),
    solid(nichePartId(id,'ring'),name,'lighting','component-light-ring',face+lens,depth,outer,round(outer*.67)),
  ]};
}

/** Apply circular through-cutouts to the actual backing panel after placement and yaw are resolved. */
export function cutRoundNicheSockets(panel: FreePanel, sockets: readonly RoundNicheSocket[]): FreePanel {
  const [u,v]=axes[panel.plane], origin=[panel.x??0,panel.y??0,panel.z??0];
  const cutouts=sockets.map(({center,radius}):Segment[]=>[{type:'circle',center:[round(center[u]-origin[u]),round(center[v]-origin[v])],radius}]);
  return {...panel,outline:'custom',contours:[...(panel.contours??[rectangle(panel.uSize,panel.vSize)]),...cutouts]};
}
