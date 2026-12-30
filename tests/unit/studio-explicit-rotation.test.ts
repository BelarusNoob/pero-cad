import {describe,expect,it} from 'vitest';
import {encodeTree,readTree,type AssemblyTree} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {field} from '../../packages/web-model/src/approval-b3d-assembly-layout.js';
import {nativeChild,nativeProperties,nativeValue} from '../../packages/web-model/src/native-artifact.js';
import type {Scene,ScenePanel,Vec3} from '../../packages/web-model/src/spec.js';
import {exportB3dBytesForTest,hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {sampleFixture} from '../../packages/web-model/tests/studio-runner-native-fixture.js';
import {installStudioRunners} from '../../studio/kernel/runner-native.js';
import {explicitRotation} from '../../studio/kernel/explicit-rotation.js';

function scene():Scene{
  const panel=(id:string,min:Vec3,max:Vec3,groupId?:string):ScenePanel=>({
    id,name:id,moduleId:'m',materialId:id==='rear'?'thin':'board',role:'loose',
    min,max,plane:groupId?'xy':'yz',groupId,edges:[],holes:[],
  });
  const groups=[
    {id:'turnA',name:'Дверца',moduleId:'m',rotationMotion:{origin:[18,0,0],axis:[0,1,0],angleDegrees:-95}},
    {id:'turnB',name:'Дверца',moduleId:'m',rotationMotion:{origin:[582,0,0],axis:[0,1,0],angleDegrees:105}},
    {id:'slide',name:'Ящик',moduleId:'m',linearMotion:{origin:[10,0,20],delta:[0,0,-240]}},
  ];
  return {
    name:'Проверка',units:'mm',bounds:{min:[0,0,-8],max:[600,500,400]},
    modules:[{id:'m',name:'Секция'}],groups,
    materials:[
      {id:'board',name:'Корпус',color:'#AB8060',kind:'board',unit:'м²',thickness:18},
      {id:'thin',name:'Задник',color:'#BEAC98',kind:'board',unit:'м²',thickness:14},
    ],
    panels:[
      panel('left',[582,0,10],[600,500,400]),panel('right',[0,0,10],[18,500,400]),
      panel('rear',[42,60,272],[558,190,286],'slide'),
      panel('a',[18,228,-8],[299,500,10],'turnA'),panel('b',[301,228,-8],[582,500,10],'turnB'),
    ],
  };
}

function hinges(tree:AssemblyTree){
  const root=field(tree.document,'Model').children[0];
  return field(root,'Objs').children.filter(n=>nativeValue(nativeChild(n,'Anim'),'AnimType')===1);
}
function input(mount:boolean){
  const source=readTree(exportB3dBytesForTest(scene()));
  for(const door of hinges(source)){
    const anim=field(door,'Anim');
    anim.children=anim.children.filter(c=>c.name!=='Shift');
  }
  const base=encodeTree(source);
  if(!mount)return base;
  return installStudioRunners({...sampleFixture(),base,maker:'Пример',article:'Demo/300',
    mounts:[{motionId:'slide',leftSupportId:'left',rightSupportId:'right',rearId:'rear'}]}).b3d;
}

describe.skipIf(!hasB3dExporter)('Запись сдвига двери в B3D студии',()=>{
  it.each([false,true])('добавляет только конечный положительный ноль, монтаж фурнитуры %s',mount=>{
    const bytes=input(mount);
    const copy=Buffer.from(bytes);
    const changed=explicitRotation(bytes);
    expect(bytes.equals(copy)).toBe(true);
    expect(explicitRotation(changed).equals(changed)).toBe(true);
    const tree=readTree(changed);
    const doors=hinges(tree);
    expect(doors).toHaveLength(2);
    for(const door of doors){
      const anim=field(door,'Anim');
      expect(anim.children.map(c=>c.name)).toEqual(['AnimType','AxisStart','AxisEnd','Limit','Shift']);
      const shift=anim.children.pop()!;
      expect(shift.value).toBe(0);
      expect(tree.tags.get(shift)).toBe(5);
      expect(shift.children).toHaveLength(0);
    }
    // После снятия двух новых полей совпадают в том числе байты каталога и скольжений.
    expect(encodeTree(tree).equals(bytes)).toBe(true);
  });

  it('поддерживает часть уже обновлённых поворотов и отказывает при неоднозначном сдвиге',()=>{
    const bytes=input(false);
    const partial=readTree(explicitRotation(bytes));
    field(hinges(partial)[1],'Anim').children.pop();
    expect(explicitRotation(encodeTree(partial)).equals(explicitRotation(bytes))).toBe(true);
    const invalid=readTree(explicitRotation(bytes));
    field(field(hinges(invalid)[0],'Anim'),'Shift').value=0.25;
    expect(()=>explicitRotation(encodeTree(invalid))).toThrow();
  });

  it('не переделывает чужой узел под видом студии',()=>{
    const tree=readTree(input(false));
    const door=hinges(tree)[0];
    expect(nativeProperties(door).has('PERO_GROUP_ID')).toBe(true);
    field(field(field(door,'Params'),'User').children[0],'Name').value='GROUP';
    const foreign=encodeTree(tree);
    const before=Buffer.from(foreign);
    expect(()=>explicitRotation(foreign)).toThrow();
    expect(foreign.equals(before)).toBe(true);
    expect(()=>explicitRotation(sampleFixture().sample)).toThrow();
  });
});
