import {badNative,nativeChild as child,nativeValue as value,nativeProperties,nativeContour,nativeFrame,type NativeNode} from './native-artifact.js';
import {createFastenerCatalog,readFastenerCatalogReference} from './b3d-fastener-catalog.js';

function check(ok:unknown):asserts ok {
  if(!ok)badNative('не подтверждена структура пробной сборки направляющих.');
}
function fields(node:NativeNode|undefined,names:string[]):asserts node is NativeNode{
  check(node && node.value===undefined && node.children.length===names.length &&
    node.children.every((c,i)=>c.name===names[i]));
}
function axis(node:NativeNode|undefined) {
  fields(node,['x','y','z']);
  return node.children.map(c=>{
    check(!c.children.length && typeof c.value==='number' && Number.isFinite(c.value));
    return c.value;
  });
}
function stroke(node:NativeNode){
  const anim=child(node,'Anim');
  fields(anim,['AnimType','AxisStart','AxisEnd']);
  check(value(anim,'AnimType')===2&&!child(anim,'AnimType')!.children.length);
  const a=axis(child(anim,'AxisStart')),b=axis(child(anim,'AxisEnd'));
  check(a[0]===b[0] && a[1]===b[1] && a[2]>b[2]);
  return a[2]-b[2];
}
type Stage='root'|'fixed'|'drawer'|'middle';
const contents={
  root:[],fixed:[3001,3001,3001,3001,8100,8100,8100,8100,...Array(4).fill(10000)],
  drawer:[3001,3001,...Array(12).fill(10000)],middle:[10000,10000],
};

// Дополнение к нумерации экспортёра. Читаем только связанный комплект
// с целыми ветвями, у произвольного B3D не меняем правила вложенных движений.
export class RunnerBranches {
  readonly leaves=new WeakSet<NativeNode>();
  readonly middle=new WeakSet<NativeNode>();
  private ids=new Set<number>();
  private fasteners=new Map<number,{owner:string;stage:Stage;count:number}>();
  private pairs=new Map<string,{article:string;halves:Set<Stage>;module:NativeNode;origin:number[]}>();
  private catalog?:ReturnType<typeof createFastenerCatalog>;
  constructor(private furniture?:NativeNode){}
  private register(n:NativeNode){
    const id=value(n,'ID');
    check(n.name==='Obj'&&typeof id==='number'&&Number.isSafeInteger(id)&&id>255&&!this.ids.has(id)&&
      typeof value(n,'Name')==='string' && !n.children.some(c=>!['Trans','Params','Objs','Anim'].includes(c.name)&&c.children.length));
    this.ids.add(id);
    const t=child(n,'Trans');
    fields(t,['X','Y','Z','Rx','Ry','Rz','Rw']);
    check(t.children.every(c=>!c.children.length&&typeof c.value==='number'&&Math.abs(c.value)<=1e6));
    return nativeFrame(n);
  }

  private leaf(n:NativeNode,parent:number,owner:string,stage:Stage) {
    this.register(n);
    const type=value(n,'Type');
    const base=['Type','Name','ID',...type===10000?[]:['Color'],'Trans','Params'];
    fields(child(n,'Params'),[]);
    if(type===10000){
      fields(n,[...base,'Mat','TriData','Edges']);
      check(typeof value(n,'Mat')==='string'&&Buffer.isBuffer(value(n,'TriData'))&&Buffer.isBuffer(value(n,'Edges')));
    }else if(type===8100){
      // Разметка отверстий профиля, а не команды на сверление плиты.
      fields(n,[...base,'Contour']);
      const circles=nativeContour(n,'Contour',1024);
      check(circles.length&&circles.every(c=>c.type==='circle'&&c.radius>0));
    }else{
      check(type===3001);
      fields(n,[...base,'FastID','SalonType']);
      const fastId=readFastenerCatalogReference(n,parent);
      this.catalog??=createFastenerCatalog(this.furniture);
      const entry=this.catalog(fastId);
      check(!entry.hasMesh&&child(entry.node,'Holes')?.children.length===1);
      const key=this.fasteners.get(fastId)??{owner,stage,count:0};
      check(key.owner===owner&&key.stage===stage);
      key.count++;
      this.fasteners.set(fastId,key);
    }
    this.leaves.add(n);
    return type;
  }

  take(n:NativeNode,parent:NativeNode,module:NativeNode){
    const isModule=parent===module;
    if(value(n,'Type')!==1005)return false;
    const props=nativeProperties(n);
    if(!props.has('PERO_RUNNER_STAGE'))return false;
    const id=props.get('PERO_RUNNER_PARENT'),article=props.get('PERO_RUNNER_ARTICLE');
    check(id&&article);
    const half=isModule?'root':'drawer';
    if(!isModule)check(id===nativeProperties(parent).get('PERO_GROUP_ID'));
    const {origin}=nativeFrame(n);
    const pair=this.pairs.get(id)??{article,halves:new Set<Stage>(),module,origin};
    check(module===pair.module&&origin.every((v,k)=>v===pair.origin[k]));
    check(!pair.halves.has(half)&&article===pair.article);
    pair.halves.add(half);
    this.pairs.set(id,pair);
    const group=(node:NativeNode,stage:Stage)=>{
      const p=nativeProperties(node);
      const type=stage==='fixed'?4001:1005;
      const frame=this.register(node);
      const outer=node===n;
      check(value(node,'Type')===type&&p.get('PERO_RUNNER_PARENT')===id&&p.get('PERO_RUNNER_STAGE')===stage&&
        p.get('PERO_RUNNER_ARTICLE')===article&&p.get('PERO_RUNNER_STATUS')&&p.size===4);
      fields(node,['Type','Name','ID','Trans','Params',...stage==='middle'?['Anim']:[],...type===1005?['JointLength']:[],'Objs']);
      fields(child(node,'Params'),['User']);
      const user=child(child(node,'Params'),'User');
      check(user?.children.length===4&&user.children.every(c=>c.name==='Var'));
      for(const row of user.children){
        fields(row,['Name','Value']);
        check(row.children.every(c=>!c.children.length&&typeof c.value==='string'));
      }
      check(frame.rotation.every((v,k)=>v===Number(k===(outer?1:3)))&&(outer||frame.origin.every(v=>v===0)));
      if(stage==='middle'){
        check(stroke(node)<stroke(parent));
        this.middle.add(node);
      }
      const list=child(node,'Objs')!.children;
      const expected=contents[stage];
      check(list.length===expected.length+Number(outer));
      if(outer)group(list.at(-1)!,stage==='root'?'fixed':'middle');
      const observed=list.slice(0,expected.length).map(c=>this.leaf(c,type,id,stage)).sort((a,b)=>a-b);
      check(expected.every((t,i)=>observed[i]===t));
    };
    group(n,half);
    return true;
  }

  verify(lastOriginal:number){
    if(!this.pairs.size)return 0;
    check([...this.pairs.values()].every(p=>p.halves.size===2) &&
      [...this.ids].every(id=>id>lastOriginal&&!this.fasteners.has(id))&&
      [...this.fasteners].every(([id,f])=>id>lastOriginal&&f.count===(f.stage==='drawer'?1:2))&&
      this.fasteners.size===this.pairs.size*4&&this.furniture?.children.length===this.fasteners.size);
    return this.pairs.size;
  }
}
