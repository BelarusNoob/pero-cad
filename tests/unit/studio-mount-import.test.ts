import {describe,expect,it} from 'vitest';
import {encodeTree} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {field} from '../../packages/web-model/src/approval-b3d-assembly-layout.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {nativeValue, type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {mountBase,mountFixture} from './studio-mount-import-fixture.js';

const read=(bytes:Buffer)=>importB3dWithNativeMeshes(bytes,'Сборка');
const prop=(n:NativeNode,i:number)=>field(field(field(n,'Params'),'User').children[i],'Value');

describe.skipIf(!hasB3dExporter)('Независимые узлы в B3D студии',()=>{
  it('читает две промежуточные ступени, жёсткое крепление на двери и один каталог на несколько экземпляров',()=>{
    const source=mountBase();
    const {tree}=mountFixture(source);
    const {scene,nativeMeshes}=read(encodeTree(tree));
    expect(scene.panels.map(p=>p.id)).toEqual(read(source).scene.panels.map(p=>p.id));
    expect(nativeMeshes).toHaveLength(7);
    expect(scene.unresolvedB3dFasteners).toBeUndefined();
    expect(scene.estimatedMotionIds).toBeUndefined();
    const handles=[503,541].map(id=>nativeMeshes.find(m=>m.id==='b3d-'+id)!);
    expect(handles[0].primitives).toBe(handles[1].primitives);
    expect(handles.map(m=>m.frame.origin)).toEqual([[15,0,0],[70,0,0]]);
    expect(scene.motions).toMatchObject([
      {kind:'door',tracks:[{type:'hinge',partIds:['b3d-101','b3d-541'],angleDegrees:-95}]},
      {kind:'drawer',tracks:[
        {type:'slide',partIds:['b3d-102','b3d-511'],offset:[0,0,-300]},
        {type:'slide',partIds:['b3d-521'],offset:[0,0,-185]},
        {type:'slide',partIds:['b3d-531','b3d-532'],offset:[0,0,-70]},
      ]},
    ]);
  });

  it('открывает статический 4001 с профилем, каталожным телом, осями и смешанной разметкой',()=>{
    const {tree}=mountFixture(mountBase(false),true);
    const {scene,nativeMeshes}=read(encodeTree(tree));
    expect(scene.panels).toHaveLength(3);
    expect(nativeMeshes.map(m=>m.id)).toEqual(['b3d-501','b3d-503']);
    expect(scene.motions).toBeUndefined();
  });

  it('сверяет количество путей каталога 3001 до передачи декодеру отрезков',()=>{
    const {tree,handle}=mountFixture(mountBase(false),true);
    const edges=field(handle,'Edges').value as Buffer;
    expect(edges.readUInt32LE(0)).toBe(1);
    const declared=read(encodeTree(tree)).nativeMeshes.find(m=>m.id==='b3d-503')!;
    expect(declared.edges).toHaveLength(12);
    edges.writeUInt32LE(2);
    expect(()=>read(encodeTree(tree))).toThrow(/Edges/);
  });

  it('принимает только согласованную запись БАЗИСа с теми же рёбрами после повторного сохранения',()=>{
    const {tree,handle,fixed}=mountFixture(mountBase(false),true);
    field(handle,'Holes').children.length=1;
    const spec=prop(fixed,3);
    const data=JSON.parse(String(spec.value)) as {parts:number[][]};
    data.parts.find(p=>p[0]===503)![3]=1;
    spec.value=JSON.stringify(data);
    const index={name:'RotTriIndex',value:1,children:[]};
    tree.tags.set(index,3);
    handle.children.splice(-2,0,index);
    handle.children=handle.children.filter(c=>c.name!=='Color');
    for(const k of ['RotEdgeIndex','RotHoleIndex']){
      const f=field(handle,k);
      f.value=1;
      tree.tags.set(f,3);
    }
    const edge=field(handle,'Edges');
    const original=edge.value as Buffer;
    const source=read(encodeTree(tree));
    const point=Buffer.alloc(32);
    point.writeUInt32LE(1,4);
    original.copy(point,8,original.length-24);
    const saved=(points:number,count:number)=>{
      const copy=Buffer.concat([original,...Array<Buffer>(points).fill(point)]);
      copy.writeUInt32LE(count);
      edge.value=copy;
      return copy;
    };
    for(const [points,count] of [[0,6],[20,26]]){
      saved(points,count);
      expect(read(encodeTree(tree))).toEqual(source);
    }
    for(const [points,count] of [[0,7],[19,25],[20,25]]){
      saved(points,count);
      expect(()=>read(encodeTree(tree))).toThrow(/Edges/);
    }
    const changed=saved(20,26);
    changed.writeDoubleLE(5,changed.length-8);
    expect(()=>read(encodeTree(tree))).toThrow(/Edges/);
    saved(20,26);
    field(handle,'RotHoleIndex').value=0;
    expect(()=>read(encodeTree(tree))).toThrow(/Edges/);
  });

  it('отклоняет чужую привязку, пропавшие группы или детали, подмену осей или сетки',()=>{
    const source=mountBase();
    for(const change of ['host','group','member','id','shared','frame','name','holes','mesh','entry','circle',
      'arc','movement','sideways','reverse','full','zero','props','unknown','duplicate','kind','tag']){
      const {tree,drawer,door,handle,mark,fixed,objects}=mountFixture(source);
      const group=objects(drawer).find(n=>nativeValue(n,'ID')===520)!;
      const anim=field(group,'Anim');
      const end=field(anim,'AxisEnd');
      const part=objects(fixed)[1];
      switch(change){
        case 'host': objects(door).push(objects(drawer).pop()!); break;
        case 'group': objects(drawer).pop(); break;
        case 'member': objects(fixed).shift(); break;
        case 'id': field(group,'ID').value=540; break;
        case 'shared': field(part,'FastID').value=801; break;
        case 'frame': field(field(group,'Trans'),'X').value=.01; break;
        case 'name': field(handle,'Name').value='Не тот артикул'; break;
        case 'holes': field(handle,'Holes').children.pop(); break;
        case 'mesh': handle.children=handle.children.filter(c=>c.name!=='Edges'&&c.name!=='TriData'); break;
        case 'entry': field(tree.document,'FurnList').children.pop(); break;
        case 'circle': (field(mark,'Contour').value as Buffer).writeDoubleLE(-1,104); break;
        case 'arc': (field(mark,'Contour').value as Buffer).writeDoubleLE(1,54); break;
        case 'movement': field(end,'z').value=114; break;
        case 'sideways': case 'reverse': case 'full': case 'zero': {
          const delta=change==='sideways'?[0,5,120]:[0,0,change==='reverse'?-150:change==='full'?300:0];
          const raw=prop(group,3);
          raw.value=JSON.stringify({...JSON.parse(String(raw.value)),delta});
          end.children.forEach((v,i)=>{v.value=delta[i];});
          break;
        }
        case 'props': prop(group,1).value='Чужой комплект'; break;
        case 'unknown': prop(group,3).value=String(prop(group,3).value)+' '; break;
        case 'duplicate': field(group,'Params').children.push(field(group,'Params').children[0]); break;
        case 'kind': field(fixed,'Type').value=4001; break;
        case 'tag': tree.tags.set(field(end,'z'),4); break;
      }
      expect(()=>read(encodeTree(tree)),change).toThrow(/Проверка B3D/);
    }
  });
});
