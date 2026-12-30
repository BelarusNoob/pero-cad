import {describe, expect, it} from 'vitest';
import {encodeTree, readTree} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {field} from '../../packages/web-model/src/approval-b3d-assembly-layout.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {nativeChild, nativeValue, type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import {exportB3dBytesForTest, hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {installStudioRunners} from '../../studio/kernel/runner-native.js';
import {studioRunnerFixture} from './studio-runner-native-fixture.js';

function stationary() {
  return exportB3dBytesForTest({
    name:'Корпус', units:'mm', bounds:{min:[0,0,0],max:[400,500,300]},
    modules:[{id:'m',name:'Узел'}],
    materials:[{id:'oak',kind:'board',name:'Дуб',unit:'м²',thickness:18,color:'#ae875a'}],
    panels:[
      {id:'a',name:'Опора',moduleId:'m',materialId:'oak',role:'side',plane:'yz',
        min:[0,0,0],max:[18,500,300],holes:[],edges:[]},
      {id:'b',name:'Дно',moduleId:'m',materialId:'oak',role:'bottom',plane:'xz',
        min:[18,0,0],max:[400,18,300],holes:[],edges:[]},
    ],
  });
}

// Два экземпляра с общей записью каталога и при наличии ящика третий экземпляр внутри него.
function example(base:Buffer) {
  const tree=readTree(base);
  const node=(name:string,children:NativeNode[]=[],tag=0,value?:NativeNode['value'])=>{
    const n={name,value,children};
    tree.tags.set(n,tag);
    return n;
  };
  const atom=(name:string,value:number|string,tag=5)=>node(name,[],tag,value);
  const point=(x:number,y:number,z:number)=>[atom('X',x),atom('Y',y),atom('Z',z)];
  const hole=(direction:number)=>node('Hole',[
    ...point(0,0,0),atom('DirX',direction),atom('DirY',0),atom('DirZ',0),
    atom('Radius',4),atom('Depth',10),atom('DrillMode',2,3),
  ]);
  const name='Учебный шкант';
  const record=node('F900',[
    atom('Name',name,6),atom('FastID',900,4),atom('DatumMode',3,3),atom('ParamType',3,3),atom('ParamOffset',18),
    atom('MinX',-10),atom('MinY',-4),atom('MinZ',-4),atom('MaxX',10),atom('MaxY',4),atom('MaxZ',4),
    node('Holes',[hole(-1),hole(1)]),atom('RotHoleIndex',-1,4),atom('RotEdgeIndex',-1,4),
  ]);
  const mount=(id:number,z:number)=>node('Obj',[
    atom('Type',3001,4),atom('Name',name,6),atom('ID',id,4),
    node('Trans',[...point(18,9,z),atom('Rx',0),atom('Ry',0),atom('Rz',0),atom('Rw',1)]),
    node('Params'),atom('FastID',900,4),atom('SalonType',0,3),
  ]);
  const root=field(tree.document,'Model').children[0],parts=field(root,'Objs').children;
  const catalog=field(tree.document,'FurnList').children;
  catalog.push(record);
  const first=mount(901,60),second=mount(902,220);
  parts.push(first,second);
  const moving=parts.find(n=>nativeChild(n,'Anim'));
  if(moving)field(moving,'Objs').children.push(mount(903,125));
  return {tree,first,second,record,catalog,root};
}

const read=(data:Buffer)=>importB3dWithNativeMeshes(data,'Сборка');

describe.skipIf(!hasB3dExporter)('Чтение соединений в файле студии',()=>{
  it('считает владельцев 3001, сохраняя исходные панели, сетки и движения двухступенчатых направляющих',()=>{
    const fixture=studioRunnerFixture(true);
    for(const source of [fixture.base,installStudioRunners(fixture).b3d]){
      const original=read(source);
      const {tree}=example(source);
      const after=read(encodeTree(tree));
      expect(after).toEqual({...original,scene:{...original.scene,unresolvedB3dFasteners:3}});
    }
  });

  it('учитывает крепёж без сеток и в статическом модуле без движения',()=>{
    const source=stationary();
    const before=read(source);
    const {tree,root}=example(source);
    expect(nativeValue(root,'Type')).toBe(4001);
    expect(read(encodeTree(tree))).toEqual({...before,scene:{...before.scene,unresolvedB3dFasteners:2}});
  });

  it('не принимает подмену каталога, типов и владельцев, лишние поля или использование осей направляющих',()=>{
    const source=installStudioRunners(studioRunnerFixture()).b3d;
    for(const change of ['id','other','missing','clash','orphan','name','hole','radius','mesh','params','type','runner','frame']){
      const {tree,first,second,record,catalog}=example(source);
      const holes=field(record,'Holes').children;
      switch(change){
        case 'id': field(first,'ID').value=902; break;
        case 'other': field(first,'ID').value=101; break;
        case 'missing': field(first,'FastID').value=990; break;
        case 'clash': field(second,'ID').value=900; break;
        case 'orphan': catalog.push(record); break;
        case 'name': field(record,'Name').value='Другой'; break;
        case 'hole': holes.pop(); break;
        case 'radius': field(holes[1],'Radius').value=0; break;
        case 'mesh': record.children.push(field(tree.header,'Thumbnail')); break;
        case 'params': field(first,'Params').children.push(field(second,'Name')); break;
        case 'type': tree.tags.set(field(first,'Type'),5); break;
        case 'runner': field(first,'FastID').value=nativeValue(catalog[0],'FastID'); break;
        case 'frame': field(field(first,'Trans'),'Rw').value=2; break;
      }
      expect(()=>read(encodeTree(tree)),change).toThrow(/Проверка B3D/);
    }
  });
});
