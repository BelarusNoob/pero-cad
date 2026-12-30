import {readTree} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {field} from '../../packages/web-model/src/approval-b3d-assembly-layout.js';
import {readRunnerSample} from '../../packages/web-model/src/approval-b3d-runner-sample.js';
import {nativeValue, type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import type {Scene, ScenePanel, Vec3} from '../../packages/web-model/src/spec.js';
import {sampleFixture} from '../../packages/web-model/tests/studio-runner-native-fixture.js';
import {exportB3dBytesForTest} from '../../packages/web-model/tests/b3d-test-helper.js';

export function mountBase(moving=true) {
  const panel=(id:string,x:number,groupId?:string):ScenePanel=>({
    id,name:id,moduleId:'m',materialId:'oak',role:'loose',plane:'xy',groupId:moving?groupId:undefined,
    min:[x,0,0],max:[x+100,100,18],edges:[],holes:[],
  });
  const scene:Scene={
    name:'Проверка',units:'mm',bounds:{min:[0,0,0],max:[360,100,18]},
    modules:[{id:'m',name:'Секция'}],
    materials:[{id:'oak',name:'Дуб',color:'#AB8060',kind:'board',unit:'м²',thickness:18}],
    panels:[panel('door',0,'turn'),panel('face',130,'slide'),panel('body',260)],
  };
  if(moving) {
    const groups=[
      {id:'turn',name:'Дверца',moduleId:'m',rotationMotion:{origin:[100,50,0],axis:[0,1,0],angleDegrees:-95}},
      {id:'slide',name:'Ящик',moduleId:'m',linearMotion:{origin:[50,0,31],delta:[0,0,-300]}},
    ];
    scene.groups=groups;
  }
  return exportB3dBytesForTest(scene);
}

// В образце одна поверхность с одним треугольником, реальных артикулов и образцов здесь нет.
export function mountFixture(base:Buffer, stationary=false) {
  const tree=readTree(base);
  const node=(name:string,children:NativeNode[]=[],tag=0,value?:NativeNode['value']):NativeNode=>{
    const n={name,value,children};
    tree.tags.set(n,tag);
    return n;
  };
  const atom=(name:string,value:NativeNode['value'],tag=5)=>node(name,[],tag,value);
  const text=(name:string,s:string)=>atom(name,s,6);
  const trans=(x=0)=>node('Trans',[atom('X',x),atom('Y',0),atom('Z',0),atom('Rx',0),atom('Ry',0),atom('Rz',0),atom('Rw',1)]);
  const sample=readRunnerSample(sampleFixture());
  const clone=(n:NativeNode):NativeNode=>node(n.name,n.children.map(clone),sample.tags.get(n),n.value);
  const objects=(n:NativeNode)=>field(n,'Objs').children;
  const root=field(tree.document,'Model').children[0];
  const [door,drawer]=objects(root).filter(n=>nativeValue(n,'Type')===1005);
  const source=objects(objects(sample.root)[0]).find(n=>nativeValue(n,'Type')===10000)!;
  const mesh=(id:number)=>{
    const part=clone(source);
    field(part,'ID').value=id;
    return part;
  };
  const catalog=field(tree.document,'FurnList').children;
  const fittingName='Пример ручки\rТест';
  const axis=clone([...sample.entries.values()][0]);
  const handle=clone([...sample.entries.values()][1]);
  field(handle,'Name').value=fittingName;
  handle.children=handle.children.filter(c=>c.name!=='ParamType');
  const edges=Buffer.from(nativeValue(source,'Edges') as Buffer);
  edges.writeUInt32LE(1);
  handle.children.splice(-2,0,clone(field(source,'TriData')),atom('Edges',edges,7));
  const holes=field(handle,'Holes').children;
  holes.push(holes[0],holes[0],holes[0]);
  catalog.push(axis,handle);
  const baseFields=(type:number,id:number,label:string)=>[atom('Type',type,4),text('Name',label),atom('ID',id,4)];
  const fitting=(id:number,item:NativeNode,x:number)=>node('Obj',[
    ...baseFields(3001,id,String(nativeValue(item,'Name'))),trans(x),node('Params'),
    atom('FastID',nativeValue(item,'FastID'),4),atom('SalonType',0,3),
  ]);
  const outline=Buffer.alloc(4+33+50+25);
  outline.writeUInt32LE(3);
  outline[4]=0x10;
  outline.writeDoubleLE(5,21);
  outline[37]=0x12;
  outline.writeDoubleLE(5,54);
  outline.writeDoubleLE(5,78);
  outline[87]=0x11;
  outline.writeDoubleLE(2,104);
  const mark=node('Obj',[...baseFields(8100,504,'Разметка'),atom('Color',0,3),
    trans(),node('Params'),atom('Contour',outline,7)]);
  function branch(host:NativeNode,id:number,groups:number[],parts:NativeNode[],delta:Vec3|null=null){
    const type=Number(nativeValue(host,'Type'));
    const spec={v:1,groups,host:nativeValue(host,'ID'),parts:parts.map(p=>{
      const t=nativeValue(p,'Type'),f=nativeValue(p,'FastID')??0;
      return [nativeValue(p,'ID'),t,f,f===800?1:f===801?4:0,Number(t===10000||f===801)];
    }),delta};
    const props={PERO_MOUNT_ID:String(groups[0]),PERO_MOUNT_MAKER:'Пример',PERO_MOUNT_ARTICLE:'A/'+groups[0],
      PERO_MOUNT_SPEC:JSON.stringify(spec)};
    const row=(name:string,value:string)=>node('Var',[text('Name',name),text('Value',value)]);
    const point=(k:string,v:Vec3)=>node(k,v.map((n,i)=>atom('xyz'[i],n)));
    const group=node('Obj',[...baseFields(type,id,'Пробная сборка'),trans(),
      node('Params',[node('User',Object.entries(props).map(([k,v])=>row(k,v)))]),
      ...(delta?[node('Anim',[atom('AnimType',2,3),point('AxisStart',[0,0,0]),point('AxisEnd',delta)])]:[]),
      ...(type===1005?[atom('JointLength',0)]:[]),node('Objs',parts)]);
    objects(host).push(group);
    return group;
  }
  const groups=stationary?[500]:[500,510,520,530];
  const fixed=branch(root,500,groups,[mesh(501),fitting(502,axis,10),fitting(503,handle,15),mark]);
  if(!stationary){
    branch(drawer,510,groups,[mesh(511)]);
    branch(drawer,520,groups,[mesh(521)],[0,0,115]);
    branch(drawer,530,groups,[mesh(531),mesh(532)],[0,0,230]);
    branch(door,540,[540],[fitting(541,handle,70)]);
  }
  return {tree,root,door,drawer,handle,mark,fixed,branch,mesh,objects};
}
