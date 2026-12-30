import type {JointKit} from '../../studio/library/joint-catalog.js';
import type {Scene,ScenePanel,Vec3} from '../../packages/web-model/src/spec.js';

// Калибровочный стык и условная карта отверстий. Позиции уже в осях нативной выдачи.
export function jointScene({length=300,gap=0,move='both',split=false,thickness=16,block=false}:
  {length?:number;gap?:number;move?:'both'|'one'|'neither';split?:boolean;thickness?:number;block?:boolean}={}){
  const panel=(id:string,min:Vec3,max:Vec3,plane:ScenePanel['plane'],moving:boolean):ScenePanel=>({
    id,name:'Деталь',min,max,plane,role:'loose',holes:[],edges:[],materialId:plane==='xz'?'face':'body',
    moduleId:split&&id==='upright'?'m2':'m',groupId:moving?'tray':undefined,
  });
  const scene:Scene={name:'Учебный пример',units:'mm',bounds:{min:[0,0,0],max:[400,240,length]},
    materials:[{id:'face',name:'Один',color:'#AACC99',thickness:18,kind:'board',unit:'м²'},
      {id:'body',name:'Два',color:'#CEBBCC',thickness,kind:'board',unit:'м²'}],
    modules:[{id:'m',name:'Группа'}],panels:[
      panel('cover',[0,200+gap,0],[400,218+gap,length],'xz',move!=='neither'),
      panel('upright',[20,0,0],[20+thickness,200,length],'yz',move==='both'),
    ]};
  if(block)scene.panels.push(panel('other',[20,0,0],[20+thickness,200,length],'yz',false));
  if(split)scene.modules.push({id:'m2',name:'Дополнение'});
  if(move==='neither')return scene;
  const groups=[{id:'tray',name:'Подвижная группа',moduleId:'m',linearMotion:{origin:[0,0,0],delta:[0,0,-160]}}];
  return {...scene,groups,explicitGroupFrames:true} as Scene;
}

export function teachingKit():JointKit{
  const drills=[
    {panel:'B',entry:[0,0,0],direction:[1,0,0],diameter:5,depth:10,drillMode:2},
    {panel:'B',entry:[10,8,0],direction:[0,-1,0],diameter:8,depth:10,drillMode:2},
    {panel:'A',entry:[0,0,0],direction:[-1,0,0],diameter:5,depth:6,drillMode:2},
  ] as const;
  const record={Name:'Пробная деталь',DatumMode:2,ParamType:2,ParamOffset:16,MinX:-6,MinY:-4,MinZ:-4,MaxX:14,MaxY:8,MaxZ:4,
    RotHoleIndex:-1,RotEdgeIndex:-1,Holes:drills.map(({entry:[X,Y,Z],direction:[DirX,DirY,DirZ],diameter,depth})=>
      ({X,Y,Z,DirX,DirY,DirZ,Radius:diameter/2,Depth:depth,DrillMode:2 as const}))};
  const mounts=([['start',27],['end',-31]] as const).map(([anchor,z])=>({
    catalog:'F1',anchor,origin:[0,0,z],rotation:[0,0,0,1],drills:drills.map(d=>({...d,entry:[d.entry[0],d.entry[1],z]})),
  }));
  return {kind:'pero-face-edge-joints',version:1,units:'mm',releaseAllowed:false,containsHardwareMeshes:false,
    frame:{origin:'startAtEdgeMidThickness',X:'faceToEdge',Y:'edgeOuterNormalOnCupSide',Z:'XcrossY',
      anchors:{start:0,center:.5,end:1},quaternion:'xyzw'},
    catalog:[{id:'F1',record}],schemes:[{id:'J1',scheme:{owners:2,axes:6,faceMm:18,edgeMm:16,cupOnPositiveY:true,mounts}}]} as JointKit;
}
export const joint={face:'cover',edge:'upright',scheme:'J1',cup:'x+'} as const;
