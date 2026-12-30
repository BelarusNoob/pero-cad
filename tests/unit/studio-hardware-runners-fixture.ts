import type {KernelScene} from '../../studio/kernel/runtime/result.js';
import {deliverArtifact} from '../../studio/kernel/delivery.js';
import type {Snapshot} from '../../studio/agent/workspace.js';
import type {RunnerCard} from '../../studio/library/runner-catalog.js';

export const drawer={leftSide:'a',rightSide:'b',rear:'back',bottom:'floor',facade:'face',
  leftSupport:'l',rightSupport:'r',backSupport:'spine'};

export async function section(card:RunnerCard,exporter:string,width=500,height=140,support=18):Promise<Snapshot>{
  const {box,baseOffsetYMm:y,facadeOffsetZMm:lip,facadeThicknessMm:front,facadeInsetMm:f}=card;
  const {gapMm:g,wallMm:t,depthMm:d,bottomMm:b,riseMm:h}=box;
  const top=y+height+card.reservedAboveWallMm;
  const rear=card.physicalDepthMm;
  const edge=support+width;
  const inner=support+g+t;
  const schema:KernelScene={name:'Контрольный ящик',units:'mm',modules:[{id:'m',name:'Секция'}],
    materials:[{id:'board',name:'Плита',color:'#AB8060'}],panels:[],
    groups:[{moduleId:'m',id:'motion',name:'Ход ящика',linearMotion:{origin:[0,y,0],delta:[0,0,-box.travelMm]}}],
    explicitGroupFrames:true};
  type Panel=KernelScene['panels'][number];
  function add(id:string,plane:Panel['plane'],min:Panel['min'],max:Panel['max'],mobile=false){
    const [u,v]={xy:[0,1],yz:[1,2],xz:[0,2]}[plane];
    const x=max[u]-min[u],z=max[v]-min[v];
    schema.panels.push({id,moduleId:'m',name:'Панель '+id,materialId:'board',plane,min,max,edges:[],holes:[],
      ...(mobile?{groupId:'motion'}:{}),
      contours:[[{type:'line',start:[0,0],end:[x,0]},{type:'line',start:[x,0],end:[x,z]},
        {type:'line',start:[x,z],end:[0,z]},{type:'line',start:[0,z],end:[0,0]}]]});
  }
  add('l','yz',[0,-support,0],[support,top+support,rear]);
  add('r','yz',[edge,-support,0],[edge+support,top+support,rear]);
  add('base','xz',[support,-support,0],[edge,0,rear]);
  add('cap','xz',[support,top,0],[edge,top+support,rear]);
  add('spine','xy',[0,-support,rear],[edge+support,top+support,rear+4]);
  add('a','yz',[support+g,y,-lip],[inner,y+height,d-lip],true);
  add('b','yz',[edge-g-t,y,-lip],[edge-g,y+height,d-lip],true);
  add('floor','xz',[inner,y+h,-lip],[edge-g-t,y+h+b,d-lip-t],true);
  add('back','xy',[inner,y+h,d-lip-t],[edge-g-t,y+height,d-lip],true);
  add('face','xy',[support-f,-f,-front-lip],[edge+f,top+f,-lip],true);
  return {id:'sample',parentId:null,program:{source:'пример',params:{}},
    result:{scene:schema,status:'calculated',info:{partCount:10},proof:{
      protocol:1,runtime:'vm',image:'demo',inputHash:'in',sceneHash:'shape',elapsedMs:1}},
    artifact:await deliverArtifact(schema,exporter)};
}
