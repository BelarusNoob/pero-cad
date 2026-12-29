import { describe, expect, it } from 'vitest';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import { measureSlides } from '../../studio/kernel/movement.js';
import { readTree, encodeTree } from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import { nativeChild } from '../../packages/web-model/src/native-artifact.js';

function supportSample() {
  const part = (id: string, z: number, groupId?: string) => ({
    id, moduleId:'body', groupId, name:id, plane:'xy', materialId:'oak', role:'loose',
    min:[0,0,z], max:[200,100,z+18], holes:[], edges:[],
  });
  const scene = {
    units:'mm', name:'Движение', modules:[{id:'body',name:'Узел'}],
    materials:[{ id:'oak', name:'Дуб', color:'#996633' }],
    explicitGroupFrames:true, groups:[
      {id:'root',name:'Рама',moduleId:'body',translation:[-3,2,10]},
      {id:'carriage',parentId:'root',name:'Выдвижная группа',moduleId:'body',translation:[12,3,7],
       linearMotion:{origin:[100,50,0], delta:[0,0,-350]}},
      {id:'inside',parentId:'carriage',name:'Вставка',moduleId:'body',translation:[1,-2,7]},
    ], panels:[part('face',0,'carriage'),part('inside-panel',40,'inside'),part('back',440,'root')],
  };
  return scene;
}

describe.skipIf(!hasB3dExporter)('Движения B3D студии', () => {
  it.each(['Shift','Limit','Anim'])('не подтверждает линейный ход с дополнительным полем %s', key => {
    const scene = supportSample() as unknown as Scene;
    const tree = readTree(exportB3dBytesForTest(scene));
    const module = nativeChild(tree.document,'Model')!.children[0];
    const root = nativeChild(module,'Objs')!.children[0];
    const group = nativeChild(root,'Objs')!.children.find(n=>nativeChild(n,'Anim'))!;
    const extra = {name:key,value:3,children:[]};
    tree.tags.set(extra,5);
    (key==='Anim'?group:nativeChild(group,'Anim')!).children.push(extra);
    const changed = encodeTree(tree);
    expect(()=>measureSlides(changed,scene)).toThrow(/движени/);
  });
  it('восстанавливает из байтов смещение и содержимое подгрупп, оставляет опору на месте', () => {
    const scene = supportSample() as unknown as Scene;
    const bytes = exportB3dBytesForTest(scene);
    expect(measureSlides(bytes,scene)).toEqual([
      {id:'carriage',origin:[100,50,0],delta:[0,0,-350],movingIds:['face','inside-panel']},
    ]);
  });
  it('отвергает изменение хода и ошибочную принадлежность деталей при той же геометрии', () => {
    const original = supportSample();
    const bytes = exportB3dBytesForTest(original as unknown as Scene);
    const changed = structuredClone(original);
    changed.groups[1].linearMotion!.delta[2] = -300;
    expect(()=>measureSlides(bytes,changed as unknown as Scene)).toThrow(/ход/);
    const detached = structuredClone(original);
    detached.panels[1].groupId = 'root';
    expect(()=>measureSlides(bytes,detached as unknown as Scene)).toThrow(/состав/);
    const unrelated = structuredClone(original);
    delete unrelated.groups[1].linearMotion;
    expect(()=>measureSlides(bytes,unrelated as unknown as Scene)).toThrow(/движение/);
  });
});
