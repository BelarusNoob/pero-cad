import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {encodeTree,readTree,fileView} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {nativeChild,nativeValue} from '../../packages/web-model/src/native-artifact.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {boringSummary} from '../../studio/kernel/boring-summary.js';
import {panelSheet} from '../../studio/kernel/panel-sheet.js';
import {throughEntries} from '../../studio/agent/through-entries.js';
import {bodySample} from './studio-hardware-body-fixture.js';

const test=it.skipIf(!hasB3dExporter);
test('считает две позиции с присадкой и отдельное тело, не добавляет ось к самой ручке',()=>{
  const bytes=bodySample();
  const audit=auditBoring(bytes);
  expect(audit).toMatchObject({coverage:'checked',owners:2,matched:2,through:2,notes:[]});
  expect(audit.catalogBodies).toEqual([{ownerId:expect.any(Number),fastId:901}]);
  expect(audit.holes.every(h=>h.ownerId!==audit.catalogBodies![0].ownerId)).toBe(true);
  expect(new Set(audit.holes.map(h=>h.ownerId)).size).toBe(2);
  expect(audit.holes.map(h=>h.entry[0]).sort((a,b)=>a-b)).toEqual([72,88]);
  const summary=boringSummary(audit,2);
  expect(summary).toMatchObject({coverage:'checked',through:2,face:2,edge:0});
  const sheet=panelSheet(bytes,audit);
  expect(sheet.coverage).toBe('checked');
  expect(sheet.panels.find(p=>p.sourceId==='cover')).toMatchObject({catalogHoles:2});
  const detail=throughEntries(bytes,audit,summary,sheet.panels);
  expect(detail?.map(d=>d.owner)).toEqual(['Винт учебный','Винт учебный']);
});

test('привязка тела не позволяет скрыть владельца реального канала в отчёте плит',()=>{
  const bytes=bodySample(),audit=auditBoring(bytes);
  const body=audit.catalogBodies?.[0];
  expect(body).toBeDefined();
  const hole=audit.holes[0];
  for(const catalogBodies of [[body!,body!],[{ownerId:body!.ownerId,fastId:hole.fastId}],
    [{ownerId:hole.ownerId,fastId:hole.fastId}],[]])
    expect(panelSheet(bytes,{...audit,catalogBodies}).coverage).not.toBe('checked');
});

test('пустая или повреждённая карточка без отверстий не исключается из сверки',()=>{
  for(const mode of ['empty','corrupt','flat']){
    const tree=readTree(fileView(bodySample()));
    const record=nativeChild(tree.document,'FurnList')!.children.find(n=>nativeValue(n,'FastID')===901)!;
    const mesh=nativeChild(record,'TriData')!.value as Buffer;
    if(mode==='empty')record.children=record.children.filter(n=>!['TriData','Edges','RotTriIndex'].includes(n.name));
    if(mode==='corrupt')mesh.writeUInt32LE(999,137);
    if(mode==='flat')for(let t=0;t<5;t++)for(let v=0;v<3;v++)mesh.writeFloatLE(0,141+t*112+12*v+8);
    const audit=auditBoring(encodeTree(tree));
    expect(audit.coverage,mode).not.toBe('checked');
    expect(audit.catalogBodies?.length??0).toBe(0);
  }
});
