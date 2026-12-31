import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import type {TrialFile} from '../../studio/agent/archive.js';
import {mountMemory} from '../../studio/agent/mount-memory.js';
import {section} from './studio-hardware-runners-fixture.js';
import {exporter,joints,runner,setup,turn} from './studio-mount-fixture.js';

const test=it.skipIf(!hasB3dExporter);

async function fixture(saved=true){
  const {snapshot,history,library,prior}=await setup();
  const original=mountMemory(library,()=>{},history,prior);
  const rail=(await original.forJoints(snapshot,[])).file;
  const joined=(await original.forHardware(snapshot,[],false)).file;
  if(!rail||!joined||!('joints' in joined))throw Error('Для проверки нужны оба слоя.');
  const visible:string[]=[],cleared:string[]=[];
  const files:(TrialFile|undefined)[]=[];
  let current=snapshot;
  const memory=mountMemory(library,file=>files.push(file),history,saved?prior:undefined,
    id=>cleared.push(id),file=>visible.push(file.sha256),()=>current);
  return {snapshot,library,prior,history,rail,joined,memory,visible,cleared,files,select:(value:typeof snapshot)=>{current=value;}};
}

test('повторная сверка не убирает фурнитуру с экрана, внутренние оси остаются доступны отдельно',async()=>{
  const {snapshot,prior,rail,joined,memory,visible,files}=await fixture();
  const shown=()=>memory.displayPanels(snapshot).summary;
  memory.begin('runners');
  expect(memory.preview(snapshot)).toBeUndefined();
  expect(memory.display(snapshot)).toMatchObject({state:'saved',file:{sha256:prior.sha256}});
  expect(memory.runners(rail,[])).toMatch(/join_panels/);
  expect(memory.preview(snapshot)).toMatchObject({state:'pending',file:{sha256:rail.sha256}});
  expect(memory.panels(snapshot).summary.catalogHoles).toBe(2);
  expect(shown()).toMatchObject({state:'saved',sha256:prior.sha256,catalogHoles:6});
  memory.begin('joints');
  expect(memory.joints(joined,[])).toMatch(/mount_hardware/);
  expect(memory.access(snapshot)?.accessState).toBe('pending');
  expect(memory.panels(snapshot).summary).toMatchObject({state:'pending',sha256:joined.sha256,catalogHoles:4});
  expect(shown()).toMatchObject({state:'saved',sha256:prior.sha256,catalogHoles:6});
  expect(()=>memory.forFinish(snapshot)).toThrow();
  expect(files.filter(Boolean)).toHaveLength(0);
  expect(visible).toEqual([]);
  memory.begin('hardware');
  memory.hardware(prior,[]);
  expect(visible).toEqual([prior.sha256]);
  expect(files.at(-1)?.sha256).toBe(prior.sha256);
  expect(shown()).toMatchObject({state:'ready',sha256:prior.sha256,catalogHoles:6});
});

test('после adopt и ошибочной попытки сохраняет экран, но не восстанавливает выдачу на скачивание',async()=>{
  const {snapshot,prior,history,library,joined,memory,files,visible}=await fixture(false);
  memory.adopt(prior,history);
  memory.begin('joints');
  memory.joints(joined,[]);
  memory.begin('hardware');
  expect(memory.preview(snapshot)).toBeUndefined();
  expect(memory.display(snapshot)).toMatchObject({state:'ready',file:{sha256:prior.sha256}});
  expect(memory.displayPanels(snapshot).summary.catalogHoles).toBe(6);
  expect(memory.panels(snapshot).summary.state).toBe('sketch');
  expect(files.at(-1)).toBeUndefined();
  expect(visible).toEqual([]);
  const changed=turn(snapshot,library,[...history],prior);
  await changed.run('mount_hardware','move',{placements:[{key:'A',uMm:-32}]});
  const revised=changed.file;
  if(!revised||!('hardware' in revised))throw Error('Нет пересчитанного варианта');
  expect(revised.sha256).not.toBe(prior.sha256);
  memory.begin('hardware');
  memory.hardware(revised,[]);
  expect(visible).toEqual([revised.sha256]);
  expect(memory.display(snapshot)?.file.sha256).toBe(revised.sha256);
  expect(memory.displayPanels(snapshot).summary.sha256).toBe(revised.sha256);
});

test('показывает первое наращивание по шагам и явно снимает указанные слои',async()=>{
  const {snapshot,rail,joined,prior,memory,visible,cleared,files}=await fixture(false);
  expect(memory.display(snapshot)).toBeUndefined();
  expect(memory.displayPanels(snapshot).summary.state).toBe('sketch');
  memory.begin('runners');
  memory.runners(rail,[]);
  expect(memory.display(snapshot)?.file.sha256).toBe(rail.sha256);
  memory.begin('joints');
  memory.joints(joined,[]);
  expect(memory.display(snapshot)?.file.sha256).toBe(joined.sha256);
  memory.begin('hardware');
  memory.hardware(prior,[]);
  memory.begin('hardware');
  expect(memory.clearHardware(snapshot,[])).toContain('join_panels');
  expect(memory.display(snapshot)?.file.sha256).toBe(prior.sha256);
  memory.begin('joints');
  memory.joints(joined,['hardware']);
  expect(memory.display(snapshot)?.file.sha256).toBe(joined.sha256);
  expect(visible).toEqual([rail.sha256,joined.sha256,prior.sha256,joined.sha256]);
  memory.begin('hardware');
  memory.hardware(prior,[]);
  memory.begin('hardware');
  expect(memory.clearHardware(snapshot,['runners','joints'])).toBeUndefined();
  expect(cleared).toEqual([snapshot.id]);
  expect(files.at(-1)).toBeUndefined();
  expect(memory.display(snapshot)).toBeUndefined();
  expect(memory.displayPanels(snapshot).summary.state).toBe('sketch');
});

test('при перепроектировании показывает новые промежуточные файлы и не переиспользует прежнее вложение',async()=>{
  const {snapshot,memory,library,select,visible,files}=await fixture();
  const next=await section(library.runners!.templates[0],exporter,630);
  next.id='another';
  next.parentId=snapshot.id;
  select(next);
  expect(memory.display(next)).toBeUndefined();
  memory.replan();
  expect(memory.display(snapshot)).toBeUndefined();
  expect(memory.displayPanels(next).summary.state).toBe('sketch');
  const source=turn(next,library);
  await source.run('assess_runner','r2',runner);
  const rail=source.file;
  await source.run('join_panels','j2',joints);
  const joined=source.file;
  if(!rail||!('runnerAxes' in rail)||!joined||!('joints' in joined))throw Error('Нет слоёв.');
  memory.begin('runners');
  expect(memory.runners(rail,[])).toContain('join_panels');
  expect(memory.display(next)).toMatchObject({state:'pending',file:{sha256:rail.sha256}});
  memory.begin('joints');
  expect(memory.display(next)?.file.sha256).toBe(rail.sha256);
  expect(memory.joints(joined,[])).toContain('mount_hardware');
  expect(memory.displayPanels(next).summary).toMatchObject({state:'pending',sha256:joined.sha256,catalogHoles:4});
  expect(memory.display(snapshot)).toBeUndefined();
  expect(files.filter(Boolean)).toHaveLength(0);
  expect(visible).toEqual([rail.sha256,joined.sha256]);
});

test('повторно проверяет контрольные суммы экрана и не даёт подменить файл через возвращаемую копию',async()=>{
  const {snapshot,prior,memory}=await fixture();
  const view=memory.display(snapshot);
  if(!view||!('hardware' in view.file))throw Error('Нет копии.');
  view.file.b3d[0]^=1;
  view.file.hardware.items[0].id='changed';
  expect(memory.display(snapshot)?.file).toEqual(prior);
  memory.begin('hardware');
  expect(memory.displayPanels(snapshot).summary.coverage).toBe('checked');
  prior.b3d[0]^=1;
  expect(()=>memory.display(snapshot)).toThrow(/сборк/iu);
  expect(memory.displayPanels(snapshot)).toMatchObject({summary:{state:'invalid',coverage:'unavailable'},panels:[]});
  prior.b3d[0]^=1;
  snapshot.artifact.b3d[0]^=1;
  expect(()=>memory.display(snapshot)).toThrow(/сборк/iu);
  expect(memory.displayPanels(snapshot).summary.state).toBe('invalid');
});

test('не показывает и не публикует неверную новую сборку даже при совпадающем ID редакции',async()=>{
  const {snapshot,prior,memory,visible,files}=await fixture();
  for(const damaged of [{...prior,sourceSha:'c'.repeat(64)},{...prior,revisionId:'other'},
    {...prior,hardware:{...prior.hardware,axes:999}},{...prior,sha256:'f'.repeat(64)}]){
    memory.begin('hardware');
    expect(()=>memory.hardware(damaged,[])).toThrow();
    expect(memory.display(snapshot)?.file.sha256).toBe(prior.sha256);
    expect(memory.preview(snapshot)).toBeUndefined();
    expect(files.at(-1)).toBeUndefined();
  }
  expect(visible).toEqual([]);
});
