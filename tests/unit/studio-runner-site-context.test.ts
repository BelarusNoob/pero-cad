import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {nativeValue} from '../../packages/web-model/src/native-artifact.js';
import {readHardware} from '../../studio/library/hardware-catalog.js';
import {runnerMemberIds,runnerObjects} from '../../studio/kernel/runner-site-context.js';
import {setup} from './studio-mount-fixture.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';

it.skipIf(!hasB3dExporter)('находит назначение в собранном файле среди стяжек и двух ручек и проверяет происхождение',async()=>{
  const {library,prior}=await setup();
  const definition=await readHardware(library.hardware!,'rail');
  const members=runnerMemberIds(prior.b3d,definition,0);
  expect(members).toHaveLength(definition.parts.length);
  const hits=auditBoring(prior.b3d).holes.filter(h=>h.ownerId===members[0]);
  expect(hits).toHaveLength(2);
  expect(hits.every(h=>h.sourceId==='l')).toBe(true);
  const objects=runnerObjects(prior.b3d);
  expect(nativeValue(objects.get(members[0])?.node,'Type')).toBe(3001);
  expect(objects.get(members[0])?.world.origin[2]).toBeCloseTo(35);
  expect(()=>runnerMemberIds(prior.b3d,definition,1)).toThrow();
  expect(()=>runnerMemberIds(prior.b3d,{...definition,article:'other'},0)).toThrow();
  expect(()=>runnerMemberIds(prior.b3d,{...definition,parts:[]},0)).toThrow();
  expect(()=>runnerMemberIds(prior.b3d,definition,-1)).toThrow();
});
