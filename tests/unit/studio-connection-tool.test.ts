import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {setup,turn} from './studio-mount-fixture.js';

it.skipIf(!hasB3dExporter)('показывает агенту отдельный фасад с ручками и связанные части той же монтажной сборки',async()=>{
  const {snapshot,history,prior,library}=await setup();
  const agent=turn(snapshot,library,history,prior);
  const a=await agent.run('inspect_panels','by-owner',{});
  expect(a.connections).toMatchObject({coverage:'checked',separateGroups:2,linkedOwners:1});
  expect(a.connections.isolatedIds).toContain('face');
  for(const tool of ['joint_catalog','hardware_catalog']){
    const data=await agent.run(tool,'read-'+tool,{});
    expect(data.assembly.check).toMatchObject({state:'saved',sha256:a.sha256,connections:a.connections});
  }
  expect(a.withoutCatalogIds??[]).not.toContain('face');
  const face=await agent.run('inspect_panels','detail',{view:'connections',sha256:a.sha256,sourceId:'face'});
  expect(face).toMatchObject({total:1,sha256:prior.sha256});
  expect(face.rows[0]).toMatchObject({sourceId:'face',groupId:'motion',kind:'slide',holes:2,
    inComponent:1,inGroup:5});
  const shell=await agent.run('inspect_panels','by-id',{view:'connections',sha256:a.sha256,sourceId:'l'});
  const mate=await agent.run('inspect_panels','mate',{view:'connections',sha256:a.sha256,sourceId:'base'});
  expect(shell.rows[0]).toMatchObject({kind:'fixed',inComponent:2,inGroup:5});
  expect(shell.rows[0].component).toBe(mate.rows[0].component);
  const paged=await agent.run('inspect_panels','paged',{view:'connections',limit:3});
  const next=await agent.run('inspect_panels','next',{view:'connections',offset:paged.next,limit:10,sha256:a.sha256});
  expect(paged.rows).toHaveLength(3);
  expect(next.rows).toHaveLength(7);
  expect(new Set([...paged.rows,...next.rows].map(p=>p.sourceId)).size).toBe(10);
  expect(await agent.run('inspect_panels','uid',{view:'connections',panelId:face.rows[0].panelId}))
    .toMatchObject({rows:face.rows});
  const replacement=await agent.run('mount_hardware','swap',{placements:[{key:'B',id:'two'}]});
  expect(replacement.panelSummary.connections.isolatedIds).toContain('face');
  expect(replacement.panelSummary.sha256).not.toEqual(a.sha256);
  await expect(agent.run('inspect_panels','stale',{view:'connections',sha256:a.sha256})).rejects.toThrow(/изменился/);
  const updated=await agent.run('inspect_panels','again',{view:'connections',sourceId:'face'});
  expect(updated.sha256).toBe(replacement.sha256);
  expect(updated.rows).toEqual(face.rows);
  const later=await agent.run('joint_catalog','latest',{});
  expect(later.assembly.check).toMatchObject({state:'ready',sha256:updated.sha256,
    connections:replacement.panelSummary.connections});
});

it.skipIf(!hasB3dExporter)('не делает выводов о соединении по геометрии, отсутствующему файлу и неподтверждённым байтам',async()=>{
  const {snapshot,history,prior,library}=await setup();
  const early=turn(snapshot,library);
  const table=await early.run('inspect_panels','before',{view:'connections'});
  expect(table).toMatchObject({rows:[],total:null});
  const broken=turn(snapshot,library,history,{...prior,sha256:'f'.repeat(64)});
  const bad=await broken.run('inspect_panels','bad',{view:'connections'});
  expect(bad).toMatchObject({state:'invalid',rows:[],total:null});
  expect(bad).not.toHaveProperty('connections');
});
