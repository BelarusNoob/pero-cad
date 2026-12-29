import { expect,it,vi } from 'vitest';
import type { Model,Api } from '@earendil-works/pi-ai';
import { createDesigner } from '../../studio/agent/loop.js';
import type { Workspace } from '../../studio/agent/workspace.js';
import type { SnapshotData } from '../../studio/library/snapshot.js';

const model:Model<Api> = {id:'test',provider:'private',api:'openai-responses',baseUrl:'https://example.test',
  name:'Test',reasoning:true,contextWindow:10000,maxTokens:4000,input:['text','image'],
  cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};

it('передаёт в построение только подтверждённую установку, сохраняет ID измерения и источника',async()=>{
  const data:SnapshotData={
    version:1,sketches:[],sources:[],codebook:[{edge:false,brand:null,base:null,designation:null,decor:null,
      structure:null,matching:null,sheet:null,paint:null,tags:[]}],dict:{role:['shelf'],fit:[]},
    records:[{key:'one',model:{key:'one',panels:[[0,0,3,18,0,0,[30,60,90],[390,18,260],390,260]],
      objects:[],motion:[],panelMarks:[0],edges:[[]],groups:[
        {at:0,parent:null,p:[0],internal:1,f:[],box:null,n:[1,1],r:0,m:[]} ]},
      nodes:[],indexable:[0],assignments:[[0,0,0,18,0,null,null,null,null,[],[0],[],null,[0,0,0,1],3,0]]}],
  };
  const build=vi.fn();
  const agent=createDesigner({provider:{model,streamFn:()=>{throw new Error('Без сети');}},
    library:{snapshot:{data,image:async()=>Buffer.alloc(0)}},
    workspace:{build,inspect:()=>({})} as unknown as Workspace});
  const get=(name:string)=>agent.state.tools.find(t=>t.name===name)!;
  const placement={ref:'N:one:0',origin:[100,200,300],material:'oak',prefix:'a',changes:[{axis:'x',at:100,delta:200}]};
  const preview=await get('preview_node').execute('call',placement);
  expect(JSON.stringify(preview.content)).toContain('590');
  expect(build).not.toHaveBeenCalled();
  await get('build_model').execute('call',{source:'example',copies:[placement]});
  expect(build.mock.calls[0][0].copies[0]).toMatchObject({
    parts:[{width:590,height:260,origin:placement.origin,material:'oak',id:'a-0'}],
    targets:[{source:'P:one:0',id:'a-0'}],
  });
  await expect(get('build_model').execute('call',{source:'example',copies:[{...placement,ref:'N:hidden:0'}]})).rejects.toThrow();
  expect(build).toHaveBeenCalledOnce();
});
