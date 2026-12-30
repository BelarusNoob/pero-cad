import {describe,expect,it} from 'vitest';
import {encodeTree,readTree,type AssemblyTree} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {field} from '../../packages/web-model/src/approval-b3d-assembly-layout.js';
import {nativeChild,nativeProperties,nativeValue,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {verifyFinishChange} from '../../studio/kernel/finish-proof.js';
import {setNativeGrain} from '../../studio/kernel/native-grain.js';
import {mountBase,mountFixture} from './studio-mount-import-fixture.js';

const surface={panel:'face',surface:true,grain:false,edge:false};
const grain={...surface,surface:false,grain:true};
const edge={...surface,surface:false,edge:true};
const all={...surface,grain:true,edge:true};
const legacy={panel:'body',surface:false,grain:false,edge:false,legacyColors:[{name:'Дуб',color:'#AB8060'}]};

function objects(node:NativeNode):NativeNode[]{
  return [node,...(nativeChild(node,'Objs')?.children??[]).flatMap(objects)];
}
function fixture(tree:AssemblyTree) {
  const rows=field(tree.document,'Model').children.flatMap(objects);
  const panel=(id:string)=>rows.find(p=>nativeProperties(p).get('PERO_PANEL_ID')===id)!;
  const face=panel('face'),body=panel('body');
  const user=(n:NativeNode)=>field(field(n,'Params'),'User').children;
  const property=(n:NativeNode,key:string)=>field(user(n).find(r=>nativeValue(r,'Name')===key)!,'Value');
  const node=(name:string,tag:number,value?:NativeNode['value'],children:NativeNode[]=[]):NativeNode=>{
    const n={name,value,children};
    tree.tags.set(n,tag);
    return n;
  };
  const group=(name:string,...children:NativeNode[])=>node(name,0,undefined,children);
  const text=(key:string,value:string)=>node(key,6,value);
  const variable=(key:string,value:string)=>group('Var',text('Name',key),text('Value',value));
  function band(n:NativeNode){
    const tape=(index:number)=>group('Butt',text('Mat','Дуб'),node('Thick',5,1),node('Width',5,22),
      node('Elem',3,index),text('Sign','Дуб'),node('Overhung',5,0),node('Allowance',5,.3),node('Clip',2,false));
    n.children.push(group('Butts',tape(2),tape(0)));
  }
  function colors(n:NativeNode,value='[[2,"Дуб","#AB8060"],[0,"Дуб","#AB8060"]]'){
    user(n).push(variable('PERO_EDGE_COLORS',value));
  }
  function changeSurface(){
    field(face,'Mat').value='Марка Т01 Орех';
    property(face,'PERO_MATERIAL_ID').value='walnut';
    property(face,'PERO_MATERIAL_COLOR').value='#6E3312';
    user(face).splice(3,0,variable('PERO_MATERIAL_MANUFACTURER','Марка'),variable('PERO_MATERIAL_ARTICLE','Т01'),
      variable('PERO_MATERIAL_DECOR','Орех'),variable('PERO_TEXTURE_IMAGE','oak-veneer'),
      variable('PERO_TEXTURE_ROTATION_DEG','90'),variable('PERO_TEXTURE_SCALE_MM','550'),
      variable('PERO_TEXTURE_SCALE_MM_Y','330.2'));
  }
  function changeEdge(){
    const first=field(face,'Butts').children[0];
    field(first,'Mat').value=field(first,'Sign').value='Орех';
    property(face,'PERO_EDGE_COLORS').value='[[2,"Орех","#6E3312"],[0,"Дуб","#AB8060"]]';
  }
  return {tree,rows,face,body,band,colors,changeSurface,changeEdge,user,property,variable};
}

function source(mounted=true){
  const base=mountBase();
  const s=fixture(mounted?mountFixture(base).tree:readTree(base));
  s.band(s.body);
  s.band(s.face);
  s.colors(s.face);
  return encodeTree(s.tree);
}
function change(bytes:Buffer,edit:(parts:ReturnType<typeof fixture>)=>void){
  const parts=fixture(readTree(bytes));
  edit(parts);
  return encodeTree(parts.tree);
}

describe.skipIf(!hasB3dExporter)('Сохранность конструкции при адресной смене отделки',()=>{
  it.each([false,true])('сравнивает все области и разрешает изменения только выбранной панели, монтаж %s',mounted=>{
    const before=source(mounted),unchanged=Buffer.from(before);
    const decorated=change(before,p=>p.changeSurface());
    const edged=change(before,p=>p.changeEdge());
    const oriented=setNativeGrain(before,new Map([['face','u']]));
    const combined=change(oriented,p=>{p.changeEdge();p.changeSurface();});
    for (const [result,permission] of [[decorated,surface],[edged,edge],[oriented,grain]] as const) {
      expect(()=>verifyFinishChange(before,result,[permission])).not.toThrow();
      for (const wrong of [surface,edge,grain]) if(wrong!==permission)
        expect(()=>verifyFinishChange(before,result,[wrong])).toThrow();
    }
    for(let i=0;i<2;i++){
      verifyFinishChange(before,before,[]);
      verifyFinishChange(before,combined,[all]);
      verifyFinishChange(combined,before,[all]);
    }
    expect(()=>verifyFinishChange(before,combined,[{...all,panel:'body'}])).toThrow();
    expect(before.equals(unchanged)).toBe(true);
  });

  it('обнаруживает даже одиночную постороннюю правку в файле с монтажом',()=>{
    const before=source();
    const changed=change(before,p=>p.changeSurface());
    const edits:Array<(p:ReturnType<typeof fixture>)=>void>=[
      p=>{field(field(p.tree.header,'Article'),'Name').value='Другая модель';},
      p=>{field(p.body,'Mat').value='Белый';},
      p=>{field(p.face,'Thick').value=22;},
      p=>{field(p.face,'ID').value=222;},
      p=>{p.tree.tags.set(field(p.face,'ID'),4);},
      p=>{(field(p.face,'Contour').value as Buffer)[6]^=1;},
      p=>{field(field(p.face,'Butts').children[0],'Allowance').value=.4;},
      p=>{field(p.face,'Butts').children.pop();},
      p=>{p.user(p.face).push(p.variable('PERO_MATERIAL_OTHER','неизвестно'));},
      p=>{p.property(p.face,'PERO_MATERIAL_ARTICLE').children.push(p.variable('DATA','скрыто'));},
      p=>{p.property(p.face,'PERO_PANEL_ID').value='body';},
      p=>{field(field(p.rows.find(r=>nativeChild(nativeChild(r,'Anim'),'Limit'))!,'Anim'),'Limit').value=72;},
      p=>{field(p.rows.find(r=>nativeValue(r,'Type')===3001)!,'FastID').value=999;},
      p=>{field(field(field(p.tree.document,'FurnList').children[0],'Holes').children[0],'Depth').value=50;},
      p=>{(field(p.rows.find(r=>nativeValue(r,'Type')===10000)!,'TriData').value as Buffer)[7]^=1;},
    ];
    for(const edit of edits){
      const bad=change(changed,edit);
      expect(()=>verifyFinishChange(before,bad,[all]),edit.toString()).toThrow(/отделк|конструкц|изменени/iu);
    }
  });

  it('требует корректных назначений и подтверждённого направления',()=>{
    const before=source(false);
    for(const allowed of [[surface,surface],[{...surface,panel:'missing'}],[{...surface,panel:'slide'}]])
      expect(()=>verifyFinishChange(before,before,allowed)).toThrow();
    const bytes=setNativeGrain(before,new Map([['face','u']]));
    const bad=change(bytes,p=>{field(p.face,'TexAngle').value=0;});
    expect(()=>verifyFinishChange(before,bad,[all])).toThrow();
  });

  it('даёт перенести цвет старой ленты только при однозначном совпадении имён, торцов и исходных цветов',()=>{
    const old=source();
    const migrated=change(old,p=>p.colors(p.body));
    verifyFinishChange(old,migrated,[legacy]);
    verifyFinishChange(migrated,migrated,[legacy]);
    expect(()=>verifyFinishChange(old,migrated,[all])).toThrow();
    expect(()=>verifyFinishChange(migrated,old,[legacy])).toThrow();
    for(const legacyColors of [[],[{name:'Дуб',color:'#FFFFFF'}],[...legacy.legacyColors,{name:'Дуб',color:'#000000'}]])
      expect(()=>verifyFinishChange(old,migrated,[{...legacy,legacyColors}])).toThrow();
    for(const value of ['[[0,"Дуб","#AB8060"],[2,"Дуб","#AB8060"]]',
      '[[2,"Дуб","#AB8060"],[0,"Дуб","#FF0000"]]','[[2,"Дуб","#AB8060"],[0,"Орех","#AB8060"]]']){
      const other=change(old,p=>p.colors(p.body,value));
      expect(()=>verifyFinishChange(old,other,[legacy])).toThrow();
    }
    const resized=change(migrated,p=>{field(field(p.body,'Butts').children[0],'Thick').value=2;});
    expect(()=>verifyFinishChange(old,resized,[legacy])).toThrow();
  });
});
