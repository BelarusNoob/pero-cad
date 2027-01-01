import {it,expect,vi} from 'vitest';
import { captureJpeg, viewDetails, sceneCapture } from '../../apps/frontend/src/scene/screen-capture.js';
import type { CaptureView, LiveArtifact } from '../../apps/frontend/src/live/types.js';

function sample():LiveArtifact {
  return {
    title:'Пример',sha256:'a'.repeat(64),b3d:'',glb:'',issues:[],bounds:{min:[0,0,0],max:[100,100,100]},
    motions:[{id:'door',label:'Дверца',kind:'door',base:0,tracks:[]}],
    parts:['face','side','b3d-3'].map((sourceId,i)=>({
      id:'b3d-'+(i+1),sourceId,name:'Деталь '+(i+1),material:'МДФ',color:'#ffffff',min:[0,0,0],max:[100,100,10],
    })),
  };
}
const state={xray:true,grid:false,dimensions:true,selected:'b3d-1',
  hiddenIds:new Set(['b3d-2','foreign']),transparentIds:new Set(['b3d-3'])};

it('связывает обе подсвеченные детали с положением и не переносит устаревшие номера',()=>{
  const artifact=sample(),positions=new Map([['door',.421875]]);
  const partIds=['b3d-1','b3d-3'] as [string,string];
  const inspection={partIds,positions};
  const frame=viewDetails(artifact,{...state,inspection},positions);
  expect(frame).toMatchObject({inspectionPair:['b3d-1','b3d-3'],motions:[{id:'door',open:.421875}]});
  partIds[1]='unknown';
  expect(viewDetails(artifact,{...state,inspection},positions)).not.toHaveProperty('inspectionPair');
  expect(frame.inspectionPair).toEqual(['b3d-1','b3d-3']);
  partIds[1]='b3d-1';
  expect(viewDetails(artifact,{...state,inspection},positions)).not.toHaveProperty('inspectionPair');
});

it('передаёт видимые признаки и фактическую промежуточную позу лишь этой сцены',()=>{
  const artifact=sample();
  const result=viewDetails(artifact,state,new Map([['door',.375],['foreign',1]]));
  expect(result).toEqual({xray:true,grid:false,dimensions:true,selected:{id:'b3d-1',sourceId:'face',name:'Деталь 1'},
    motions:[{id:'door',open:.375}],hidden:['b3d-2'],transparent:['b3d-3']});
  expect(viewDetails(artifact,{...state,selected:'b3d-3'}).selected).toEqual({id:'b3d-3',name:'Деталь 3'});
  expect(viewDetails(artifact,{...state,selected:'foreign'}).selected).toBeUndefined();
  artifact.parts[1].sourceId='face';
  expect(viewDetails(artifact,state).selected?.sourceId).toBeUndefined();
});

it('не путает сборки одной редакции, игнорирует отозванный вызов и очищает только собственный ref',()=>{
  const slot:{current:CaptureView|undefined}={current:undefined};
  const source=sample(),other=sample();
  const a=sceneCapture(source), b=sceneCapture(other);
  const read=vi.fn(()=>({xray:false,grid:true,dimensions:false,jpeg:'AAAA'}));
  a.current=read;
  const close=a.bind(slot);
  const old=slot.current!;
  expect(old(other)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  expect(old(source)?.jpeg).toBe('AAAA');
  const next=b.bind(slot);
  b.current=()=>({xray:true,grid:false,dimensions:true,jpeg:'BBBB'});
  expect(old(source)).toBeUndefined();
  close();
  expect(slot.current?.(other)?.jpeg).toBe('BBBB');
  next();
  expect(slot.current).toBeUndefined();
});

it('запоминает кадр перед мобильным чатом, не теряет выделение при скрытии и забывает снимок при возврате',()=>{
  const source=sample();
  const reader=sceneCapture(source);
  const slot:{current:CaptureView|undefined}={current:undefined};
  const close=reader.bind(slot);
  let shown=true;
  const info=viewDetails(source,state);
  reader.current=()=>shown?{...info,jpeg:'AAAA'}:{...info,xray:false};
  reader.remember();
  shown=false;
  expect(slot.current?.(source)).toEqual({...info,jpeg:'AAAA'});
  expect(slot.current?.(sample())).toBeUndefined();
  reader.resume();
  expect(slot.current?.(source)).toEqual({...info,xray:false});
  shown=true;
  reader.remember();
  reader.current=undefined;
  expect(slot.current?.(source)).toBeUndefined();
  close();
});

function surfaces(){
  const order:string[]=[];
  const context={isContextLost:()=>false};
  const paint=()=>order.push('paint');
  const output={width:0,height:0,toDataURL:vi.fn(()=>'data:image/jpeg;base64,/9j/2Q=='),
    getContext:()=>({fillStyle:'',fillRect:()=>order.push('fill'),
      drawImage:(src:HTMLCanvasElement)=>order.push(src===canvas?'3d':src===labels?'dimensions':'foreign')})};
  const doc={createElement:()=>output,defaultView:{getComputedStyle:()=>({getPropertyValue:()=>'#f4f3ef'})}};
  const canvas={width:2560,height:1600,clientWidth:1280,clientHeight:800,ownerDocument:doc,isConnected:true} as unknown as HTMLCanvasElement;
  const labels={...canvas};
  return {context,canvas,labels,output,paint,order};
}

it('перерисовывает живой WebGL и синхронно копирует только модель и включённые размеры',()=>{
  const {context,canvas,labels,output,paint,order}=surfaces();
  expect(captureJpeg(canvas,labels,context,paint)).toBe('/9j/2Q==');
  expect(order).toEqual(['fill','paint','3d','dimensions']);
  expect(output).toMatchObject({width:1280,height:800});
  order.length=0;
  canvas.width=480;canvas.height=900;
  expect(captureJpeg(canvas,undefined,context,paint)).toBe('/9j/2Q==');
  expect(output).toMatchObject({width:480,height:900});
  expect(order).toEqual(['fill','paint','3d']);
});

it('при недоступной графике или ошибке кодирования пропускает только снимок',()=>{
  const {context,canvas,labels,output,paint,order}=surfaces();
  expect(captureJpeg(canvas,labels,{isContextLost:()=>true},paint)).toBeUndefined();
  expect(captureJpeg({...canvas,clientWidth:0},labels,context,paint)).toBeUndefined();
  expect(captureJpeg({...canvas,isConnected:false},labels,context,paint)).toBeUndefined();
  expect(order).toEqual([]);
  expect(captureJpeg(canvas,labels,context,()=>{throw Error('GPU');})).toBeUndefined();
  for(const url of ['data:,','data:image/png;base64,AAAA','data:image/jpeg;base64,'+'B'.repeat(1_400_004)]){
    output.toDataURL.mockReturnValue(url);
    expect(captureJpeg(canvas,labels,context,paint)).toBeUndefined();
  }
  output.toDataURL.mockImplementation(()=>{throw Error('SecurityError');});
  expect(captureJpeg(canvas,labels,context,paint)).toBeUndefined();
});
