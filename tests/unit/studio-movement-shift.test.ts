import {describe, expect, it} from 'vitest';
import {encodeTree, readTree} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {field} from '../../packages/web-model/src/approval-b3d-assembly-layout.js';
import {importB3d} from '../../packages/web-model/src/b3d-import.js';
import type {NativeNode} from '../../packages/web-model/src/native-artifact.js';
import type {Scene, ScenePanel} from '../../packages/web-model/src/spec.js';
import {exportB3dBytesForTest, hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {measureMotions} from '../../studio/kernel/movement.js';

const rotationMotion={origin:[100,50,0],axis:[0,1,0],angleDegrees:-95};
const linearMotion={origin:[220,50,0],delta:[0,0,-300]};
function sample():Scene {
  const panel=(id:string,x:number,groupId:string):ScenePanel=>({
    id,name:id,moduleId:'m',materialId:'oak',role:'loose',plane:'xy',groupId,
    min:[x,0,0],max:[x+100,100,18],edges:[],holes:[],
  });
  const groups=[
    {id:'turn',name:'Дверца',moduleId:'m',rotationMotion},
    {id:'slide',name:'Ящик',moduleId:'m',linearMotion},
  ];
  return {
    name:'Проверка',units:'mm',bounds:{min:[0,0,0],max:[320,100,18]},
    modules:[{id:'m',name:'Секция'}],groups,
    materials:[{id:'oak',name:'Дуб',color:'#AB8060',kind:'board',unit:'м²',thickness:18}],
    panels:[panel('door',0,'turn'),panel('face',220,'slide')],
  };
}

function variant(source:Buffer,change:string){
  const tree=readTree(source);
  const root=field(tree.document,'Model').children[0];
  const [door,drawer]=field(root,'Objs').children.map(n=>field(n,'Anim'));
  // Испытание обеих форм записи не зависит от того, какой экспортёр установлен.
  door.children=door.children.filter(c=>c.name!=='Shift');
  const shift:NativeNode={name:'Shift',value:0,children:[]};
  tree.tags.set(shift,5);
  if(change!=='legacy')door.children.push(shift);
  if(change==='negativeZero')shift.value=-0;
  if(change==='nonzero')shift.value=Number.EPSILON;
  if(change==='integer')tree.tags.set(shift,4);
  if(change==='duplicate')door.children.push(shift);
  if(change==='order')door.children.splice(3,0,door.children.pop()!);
  if(change==='extra'){
    const extra={...shift,name:'Duration'};
    tree.tags.set(extra,5);
    door.children.push(extra);
  }
  if(change==='nested')shift.children.push(field(door,'Limit'));
  if(change==='drawer')drawer.children.push(shift);
  return encodeTree(tree);
}

describe.skipIf(!hasB3dExporter)('Нулевой осевой сдвиг поворотной группы студии',()=>{
  it('открывает архивную и новую запись с той же осью, знаком угла и ходом соседнего ящика',()=>{
    const scene=sample(),source=exportB3dBytesForTest(scene);
    for(const format of ['legacy','explicit']){
      const file=variant(source,format);
      expect(measureMotions(file,scene)).toEqual({
        rotations:[{id:'turn',movingIds:['door'],...rotationMotion}],
        slides:[{id:'slide',movingIds:['face'],...linearMotion}],
      });
      const preview=importB3d(file,'Пример');
      expect(preview.motions).toMatchObject([
        {kind:'door',tracks:[{type:'hinge',pivot:[100,50,0],axis:[0,1,0],angleDegrees:-95}]},
        {kind:'drawer',tracks:[{type:'slide',offset:[0,0,-300]}]},
      ]);
    }
  });

  it('отклоняет любой другой Shift и сдвиг внутри линейного движения',()=>{
    const scene=sample(),source=exportB3dBytesForTest(scene);
    for(const change of ['negativeZero','nonzero','integer','duplicate','order','extra','nested','drawer']){
      const file=variant(source,change);
      expect(()=>measureMotions(file,scene),change).toThrow(/Проверка B3D/);
      expect(()=>importB3d(file,'Пример'),change).toThrow(/Проверка B3D/);
    }
  });
});
