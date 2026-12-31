import {describe,expect,it} from 'vitest';
import {encodeTree} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {field} from '../../packages/web-model/src/approval-b3d-assembly-layout.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {nativeValue,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import {makeGlb} from '../../packages/web-model/src/glb.js';
import {readGlbArtifact} from '../../packages/web-model/src/glb-artifact.js';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {mountBase,mountFixture} from './studio-mount-import-fixture.js';

type Fixture=ReturnType<typeof mountFixture>;
const read=(f:Fixture)=>importB3dWithNativeMeshes(encodeTree(f.tree),'Проверка');
const user=(n:NativeNode)=>field(field(n,'Params'),'User').children;
const doorGroup=(f:Fixture)=>f.objects(f.door).find(n=>nativeValue(n,'ID')===540)!;
const exact=(uid:number)=>[uid,'Эмаль красная','#FF0000','specified'];
const estimate=(uid:number)=>[uid,'Зелёный образец','#00FF00','estimated'];
function color(f:Fixture,group:NativeNode,items:unknown[]){
  const node=(name:string,children:NativeNode[]=[],value?:string)=>{
    const n:NativeNode={name,children,value};
    f.tree.tags.set(n,value===undefined?0:6);
    return n;
  };
  const entry=node('Var',[node('Name',[],'PERO_MOUNT_APPEARANCE'),node('Value',[],JSON.stringify({v:1,items}))]);
  user(group).push(entry);
  return entry;
}
function appearance(model:ReturnType<typeof read>,uid:number){
  const mesh=model.nativeMeshes.find(p=>p.id==='b3d-'+uid)!;
  const item=model.scene.previewParts!.find(p=>p.id===mesh.id)!;
  const material=model.scene.materials.find(m=>m.id===item.materialId)!;
  expect(mesh.primitives.every(p=>p.materialId===material.id)).toBe(true);
  return {mesh,item,material};
}

describe.skipIf(!hasB3dExporter)('Отделка установленных экземпляров в B3D',()=>{
  it('передаёт в GLB два цвета одного FastID и цвет сетки 10000, не меняет панели, привязки и движение',()=>{
    const f=mountFixture(mountBase());
    const before=read(f);
    color(f,f.fixed,[exact(501),estimate(503)]);
    color(f,doorGroup(f),[exact(541)]);
    const model=read(f);
    const first=appearance(model,503),second=appearance(model,541),profile=appearance(model,501);
    expect(first.material).toMatchObject({name:'Зелёный образец',color:'#00FF00',appearanceEstimate:true});
    expect(second.material).toMatchObject({name:'Эмаль красная',color:'#FF0000',appearanceEstimate:false});
    expect(profile.material).toEqual(second.material);
    expect(first.mesh.primitives).not.toBe(second.mesh.primitives);
    expect(first.mesh.edges).toBe(second.mesh.edges);
    for(const [i,p] of first.mesh.primitives.entries()){
      const other=second.mesh.primitives[i];
      expect(p.positions).toBe(other.positions);
      expect(p.normals).toBe(other.normals);
      expect(p.uv).toBe(other.uv);
    }
    expect(model.scene.bounds).toEqual(before.scene.bounds);
    expect(model.scene.motions).toEqual(before.scene.motions);
    expect(model.nativeMeshes.map(m=>m.frame)).toEqual(before.nativeMeshes.map(m=>m.frame));
    for(const panel of model.scene.panels){
      const old=before.scene.panels.find(p=>p.id===panel.id)!;
      expect({...panel,materialId:old.materialId}).toEqual(old);
      const finish=model.scene.materials.find(m=>m.id===panel.materialId);
      expect(finish).toMatchObject({color:'#ab8060',appearanceEstimate:false});
    }
    const {doc}=readGlbArtifact(makeGlb(model.scene,undefined,model.nativeMeshes));
    for(const [item,rgb,estimated] of [[first.item,[0,1,0,1],true],[second.item,[1,0,0,1],false],
      [profile.item,[1,0,0,1],false]] as const){
      const node=doc.nodes.find(n=>n.extras?.partId===item.id)!;
      for(const prim of doc.meshes[node.mesh!].primitives){
        const material=doc.materials[prim.material];
        expect(material.extras?.materialId).toBe(item.materialId);
        expect(material.pbrMetallicRoughness?.baseColorFactor).toEqual(rgb);
        expect(!!(material.extras&&Reflect.get(material.extras,'appearanceEstimate'))).toBe(estimated);
      }
    }
  });

  it('сохраняет старые сетки без окраски и общий набор примитивов только для одинаковой отделки',()=>{
    const f=mountFixture(mountBase());
    const before=read(f);
    const old=appearance(before,503);
    expect(old.mesh.primitives).toBe(appearance(before,541).mesh.primitives);
    color(f,doorGroup(f),[exact(541)]);
    const one=read(f);
    const untouched=appearance(one,503).material;
    expect(untouched).toMatchObject({name:old.material.name,color:old.material.color,appearanceEstimate:old.material.appearanceEstimate});
    expect(untouched.id).not.toBe(appearance(one,541).material.id);
    color(f,f.fixed,[exact(503)]);
    const same=read(f);
    expect(appearance(same,503).mesh.primitives).toBe(appearance(same,541).mesh.primitives);
    field(user(f.fixed)[4],'Value').value=JSON.stringify({v:1,items:[[503,'Эмаль красная','#FF0000','estimated']]});
    const different=read(f);
    expect(appearance(different,503).material.id).not.toBe(appearance(different,541).material.id);
  });

  it('читает цвет единственного выбранного тела статического узла без догадок по названию',()=>{
    const f=mountFixture(mountBase(false),true);
    color(f,f.fixed,[[503,'BAZIS_AUTO_DRAWER_STEEL','#B35010','specified']]);
    const model=read(f);
    expect(appearance(model,503).material).toMatchObject({kind:'component',color:'#B35010',appearanceEstimate:false});
    expect(appearance(model,501).material.name).not.toBe('BAZIS_AUTO_DRAWER_STEEL');
  });

  it('отвергает ссылку на чужой UID, ось без тела, FastID, разметку и неканонические поля',()=>{
    const base=mountBase();
    const bad:unknown[][]=[[],[exact(502)],[exact(504)],[exact(541)],[exact(801)],[exact(500)],
      [exact(503),exact(501)],[exact(501),exact(501)],[['501',...exact(501).slice(1)]],
      [exact(501).slice(0,3)],[[...exact(501),'лишнее']],[null],
      ...['',' Плита','Плита ','а\nб','а\u200bб','а\u2028б','\uD800','я'.repeat(101)]
        .map(name=>[[501,name,'#ACDE60','specified']]),
      ...['#acde60','000000','#0123','#FFF000\n'].map(hex=>[[501,'Декор',hex,'estimated']]),
      [[501,'Декор','#AABBCC','unknown']]];
    for(const items of bad){
      const f=mountFixture(base);
      color(f,f.fixed,items);
      expect(()=>read(f),JSON.stringify(items)).toThrow(/Проверка B3D/);
    }
  });

  it('не доверяет повреждённой или переставленной строке и требует настоящую TriData',()=>{
    const base=mountBase();
    for(const mode of ['version','extra','json','space','order','duplicate','typo','custom','lost-10000','lost-3001']){
      const f=mountFixture(base);
      const items=[exact(501),exact(503)],row=color(f,f.fixed,items);
      const marker=field(row,'Value');
      switch(mode){
        case 'version':marker.value=JSON.stringify({v:2,items});break;
        case 'extra':marker.value=JSON.stringify({v:1,items,other:1});break;
        case 'json':marker.value='{';break;
        case 'space':marker.value=String(marker.value)+' ';break;
        case 'order':user(f.fixed).reverse();break;
        case 'duplicate':user(f.fixed).push(row);break;
        case 'typo':field(row,'Name').value='PERO_MOUNT_COLOR';break;
        case 'custom':field(row,'Name').value='PERO_MATERIAL_COLOR';break;
        case 'lost-10000':field(f.objects(f.fixed)[0],'TriData').value=Buffer.alloc(0);break;
        case 'lost-3001':field(f.handle,'TriData').value=Buffer.alloc(0);break;
      }
      expect(()=>read(f),mode).toThrow(/Проверка B3D/);
    }
  });
});
