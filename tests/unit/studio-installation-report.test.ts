import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {setup,turn,pulls,runner,joints} from './studio-mount-fixture.js';
import {installationReport,readInstallation} from '../../studio/agent/installation-report.js';

it.skipIf(!hasB3dExporter)('сверяет комплект по точным установкам на выбранной панели и сохраняет старую сборку',async()=>{
  const {library,snapshot,prior,history}=await setup({
    one:{datum:'От оси',needs:[{title:'Ответная часть',count:2,samePanel:['two']},{title:'Винт',note:'Подобрать длину.'}]},
    rail:{needs:[{title:'Проверить крепёж',count:4}]},
  });
  const reader=turn(snapshot,library,history,prior);
  const old=await reader.run('hardware_catalog','c1',{});
  expect(old.installation).toMatchObject({sha256:prior.sha256});
  expect(old.installation.rows).toHaveLength(2);
  expect(old.installation.rows).toContainEqual(expect.objectContaining({
    title:'Ручка',article:'H-1',count:2,
    needs:[{title:'Ответная часть',count:4,candidates:0},{title:'Винт',note:'Подобрать длину.'}],
  }));
  expect(old.installation.rows).toContainEqual(expect.objectContaining({
    article:'ED-25',count:1,needs:[{title:'Проверить крепёж',count:4}],
  }));
  const change=await reader.run('mount_hardware','m2',{placements:[{key:'B',id:'two'}]});
  const read=await reader.run('hardware_catalog','c2',{});
  expect(change.installation).toEqual(read.installation);
  expect(change.installation.sha256).not.toBe(prior.sha256);
  expect(change.installation.sha256).toBe(reader.file?.sha256);
  expect(change.installation.rows).toContainEqual(expect.objectContaining({
    title:'Ручка',article:'H-1',count:1,
    needs:[{title:'Ответная часть',count:2,candidates:1},{title:'Винт',note:'Подобрать длину.'}],
  }));
  const back=await reader.run('mount_hardware','m3',{placements:pulls});
  expect(back.installation).toEqual(old.installation);
  expect(reader.file?.b3d.equals(prior.b3d)).toBe(true);
});

it.skipIf(!hasB3dExporter)('не связывает установки с одноимённой деталью на другой панели',async()=>{
  const {library,snapshot,prior,history}=await setup({
    one:{needs:[{title:'Фиксатор',count:1,samePanel:['two']}]},
  });
  const face=snapshot.result.scene.panels.find(p=>p.id==='face')!;
  const base=snapshot.result.scene.panels.find(p=>p.id==='base')!;
  base.name=face.name;
  const reader=turn(snapshot,library,history,prior);
  const changed=await reader.run('mount_hardware','other',{
    placements:[{...pulls[1],panel:'base',id:'two',side:'bottom',uMm:0,vMm:0,angleDeg:0}],
  });
  expect(changed.installation.rows).toEqual([expect.objectContaining({
    title:'Ручка',count:1,panel:face.name,needs:[{title:'Фиксатор',count:1,candidates:0}],
  })]);
});

it.skipIf(!hasB3dExporter)('не домысливает количество или требование для старой карточки',async()=>{
  const {library,snapshot,prior,history}=await setup({
    one:{needs:[{title:'Сверить исполнение',samePanel:['two']}]},
  });
  const reader=turn(snapshot,library,history,prior);
  const changed=await reader.run('mount_hardware','mixed',{placements:[{key:'A',id:'two'}]});
  expect(changed.installation.rows).toHaveLength(1);
  expect(changed.installation.rows[0].needs).toEqual([{title:'Сверить исполнение',candidates:1}]);
  const legacy=await setup();
  const old=await turn(legacy.snapshot,legacy.library,legacy.history,legacy.prior).run('hardware_catalog','old',{});
  expect(old).not.toHaveProperty('installation');
});

it.skipIf(!hasB3dExporter)('сразу показывает потребность пары, обновляет привязку после закрепления корпуса',async()=>{
  const {library,snapshot}=await setup({rail:{needs:[{title:'Проверить крепёж',count:4}]}});
  const agent=turn(snapshot,library);
  const a=await agent.run('assess_runner','r-fresh',runner);
  const expected={sha256:a.trial.sha256,rows:[{maker:'Механика',article:'ED-25',title:'Профиль',
    count:1,needs:[{title:'Проверить крепёж',count:4}]}]};
  expect(a.trial.installation).toEqual(expected);
  const j=await agent.run('join_panels','j-fresh',joints);
  expect(j.sha256).not.toEqual(a.trial.sha256);
  expect(j.installation).toEqual({...expected,sha256:j.sha256});
  expect((await agent.run('hardware_catalog','c-fresh',{})).installation).toEqual(j.installation);
});

it.skipIf(!hasB3dExporter)('отмечает спорную принадлежность кандидата, отбрасывает замечания чужой сборки и испорченное содержимое',async()=>{
  const kit={needs:[{title:'Проверить ответную часть',count:1,samePanel:['two']}]};
  const {library,snapshot,prior,history}=await setup({one:kit,twin:kit},true);
  const agent=turn(snapshot,library,history,prior);
  await agent.run('mount_hardware','m-extra',{placements:[{...pulls[1],id:'twin'},
    {...pulls[0],key:'C',id:'two',uMm:0,vMm:32}]});
  const trial=agent.file!,cards=library.hardware!;
  const report=installationReport(snapshot,trial,cards);
  expect(report?.rows).toHaveLength(2);
  for(const row of report!.rows)expect(row.needs[0]).toMatchObject({count:1,candidates:1,ambiguous:true});
  expect(readInstallation(report,trial.sha256)).toEqual(report);
  expect(readInstallation(report,'a'.repeat(64))).toBeUndefined();
  expect(readInstallation({...report,rows:[{title:'лишнее'}]},trial.sha256)).toBeUndefined();
  expect(installationReport(snapshot,{...trial,sha256:'b'.repeat(64)},cards)).toBeUndefined();
  expect(installationReport(snapshot,{...trial,revisionId:'иная'},cards)).toBeUndefined();
});
