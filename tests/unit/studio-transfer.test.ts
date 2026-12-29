import { expect,it } from 'vitest';
import { makeCopy,checkCopies } from '../../studio/library/transfer.js';
import type { Snapshot } from '../../studio/agent/workspace.js';

const input:Parameters<typeof makeCopy>[0]={
  ref:'N:one:1',issues:['Кромка требует сверки.'],
  parts:[
    {id:'P:one:2',role:'side',material:'D:1',plane:'yz',thickness:18,min:[0,0,0],max:[18,260,280]},
    {id:'P:one:3',role:'shelf',material:'D:2',plane:'xz',thickness:18,min:[18,50,0],max:[400,68,280]},
    {id:'P:one:4',role:'side',material:'D:1',plane:'yz',thickness:18,min:[400,0,0],max:[418,260,280]},
  ],
};
const request={ref:input.ref,prefix:'first',origin:[150,40,25],material:'oak',
  changes:[{axis:'x' as const,at:80,delta:200},{axis:'z' as const,at:120,delta:-30}],
  finishes:{'D:1':'green'}};

function copy(){
  return makeCopy(input,request);
}

it('связывает новые ID с исходной группой и переводит XYZ в параметры Scene.panel',()=>{
  const planned=copy();
  expect(planned.parts.map(p=>p.id)).toEqual(['first-2','first-3','first-4']);
  expect(planned.parts[0]).toMatchObject({plane:'yz',width:260,height:250,origin:[150,40,25],material:'green'});
  expect(planned.parts[1]).toMatchObject({plane:'xz',width:582,height:250,origin:[168,90,25],material:'oak'});
  expect(planned.parts[2]).toMatchObject({origin:[750,40,25]});
  expect(planned.size).toEqual([618,260,250]);
  expect(planned.contacts).toHaveLength(2);
  expect(planned.issues).toContain(input.issues[0]);
  expect(input.parts[1].max).toEqual([400,68,280]);
  expect(planned.targets[1]).toMatchObject({source:'P:one:3',id:'first-3',material:'oak'});
});

it('при сверке видит потерю позиции, материала или самой панели',()=>{
  const planned=copy();
  const actual={result:{scene:{panels:planned.targets.map(t=>({id:t.id,plane:t.plane,materialId:t.material}))}},
    artifact:{readback:{parts:planned.targets.map(t=>({id:t.id,thickness:t.thickness,
      bounds:{min:[...t.min],max:[...t.max]}}))}}} as unknown as Snapshot;
  expect(()=>checkCopies([planned],actual)).not.toThrow();
  const target=actual.result.scene.panels[0];
  target.contours=[[{type:'line',start:[0,0],end:[260,0]},
    {type:'line',start:[260,0],end:[200,250]},
    {type:'line',start:[200,250],end:[0,250]},
    {type:'line',start:[0,250],end:[0,0]}]];
  expect(checkCopies([planned],actual)).toContainEqual(expect.stringMatching(/first-2.*стык/));
  target.contours=[[{type:'line',start:[0,0],end:[260,0]},
    {type:'line',start:[260,0],end:[260,250]},
    {type:'line',start:[260,250],end:[0,250]},
    {type:'line',start:[0,250],end:[0,0]}]];
  target.holes=[];
  target.edges=[];
  expect(checkCopies([planned],actual)).not.toContainEqual(expect.stringMatching(/first-2.*стык/));
  actual.artifact.readback.parts[1].bounds.max[0]++;
  expect(()=>checkCopies([planned],actual)).toThrow(/first-3/);
  actual.artifact.readback.parts[1].bounds.max[0]--;
  actual.result.scene.panels[1].materialId='changed';
  expect(()=>checkCopies([planned],actual)).toThrow(/first-3/);
  actual.result.scene.panels[1].materialId='oak';
  actual.artifact.readback.parts.pop();
  expect(()=>checkCopies([planned],actual)).toThrow(/first-4/);
});

it('не допускает неоднозначную установку или неверную привязку к материалу',()=>{
  const run=(patch:object)=>makeCopy(input,{...request,...patch});
  expect(()=>run({origin:[1,2]})).toThrow();
  expect(()=>run({ref:'N:other:2'})).toThrow();
  expect(()=>run({finishes:{'D:17':'oak'}})).toThrow();
  expect(()=>run({prefix:''})).toThrow();
});
