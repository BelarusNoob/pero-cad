import {expect,it} from 'vitest';
import {BoxGeometry,Group,LineSegments,Mesh,MeshStandardMaterial,Texture} from 'three';
import type {LiveArtifact} from '../../apps/frontend/src/live/types.js';
import {openingAt} from '../../apps/frontend/src/scene/ArtifactView.js';
import {viewDetails} from '../../apps/frontend/src/scene/screen-capture.js';
import {prepareArtifact} from '../../apps/frontend/src/scene/artifact-model.js';
import {paintModel} from '../../apps/frontend/src/scene/artifact-light.js';

function sample():LiveArtifact{
  return {title:'Проверка',issues:[],glb:'',b3d:'',sourceFormat:'b3d',sha256:'c'.repeat(64),
    bounds:{min:[0,0,0],max:[900,600,520]},
    parts:['door','pull','wall','guide'].map(id=>({id,sourceId:id,name:'Деталь',color:'#987654',
      min:[0,0,0],max:[50,50,50],material:'Металл'})),
    motions:['turn','prior','other'].map((id,i)=>({id,label:id,kind:'drawer',base:0,
      tracks:[{type:'slide',partIds:[['pull','door','guide'][i]],offset:[0,0,-200]}]}))};
}
const inspection={partIds:['pull','wall'] as const,positions:new Map([['turn',.374625],['prior',1],['other',0]])};
const normal={selected:null,dark:false,xray:false,grid:true,dimensions:false};

it('передаёт в геометрию и кадр сообщения точную долю положения вместо округления к концу хода',()=>{
  const artifact=sample(),opened=new Set(['other']);
  const actual=new Map(artifact.motions.map(({id})=>[id,openingAt({opened,inspection},id)]));
  const frame=viewDetails(artifact,normal,actual);
  expect(frame.motions).toEqual([{id:'turn',open:.374625},{id:'prior',open:1},{id:'other',open:0}]);
  expect(openingAt({opened},'turn')).toBe(0);
  expect(openingAt({opened},'other')).toBe(1);
});

it.each([false,true])('выделяет обе детали по ID и возвращает прежнюю отделку при выходе, тёмная тема %s',dark=>{
  const artifact=sample(),root=new Group(),texture=new Texture();
  const material=new MeshStandardMaterial({color:'#3A6374',map:texture});
  const all=artifact.parts.map(({id},index)=>{
    const mesh=new Mesh(new BoxGeometry(.05,.05,.05),material);
    mesh.userData={partId:id,role:['front','component','loose','fastener'][index]};
    root.add(mesh);return mesh;
  });
  // У гладкой ручки может не быть собственных линий контура в GLB.
  const scene=prepareArtifact(root,artifact),paint=paintModel(scene,new Map([[all[1],null]]));
  const preset={...normal,dark,inspection};
  try{
    paint.update({...normal,dark});
    const colors=all.map(m=>m.material.color.getHex());
    for(const xray of [true,false]){
      paint.update({...preset,xray});
      expect(all[1].material.emissive.getHex()).not.toBe(0);
      expect(all[2].material.emissive.getHex()).not.toBe(0);
      expect(all[1].material.emissive.getHex()).not.toBe(all[2].material.emissive.getHex());
      expect(all[1].material.opacity).toBe(1);
      expect(all[2].material.opacity).toBe(xray ? .22 : 1);
      expect(all[2].material.transparent).toBe(xray);
      expect(all[2].material.depthWrite).toBe(!xray);
      expect(all[1].material.depthWrite).toBe(true);
      const outline=all[2].children.find(line=>line.visible);
      expect(outline).toBeInstanceOf(LineSegments);
      expect((outline as LineSegments).material).toMatchObject({opacity:1});
      expect(all[1].children.some(line=>line.visible)).toBe(true);
      expect(all[2].children.some(line=>line.visible)).toBe(true);
      expect(all[0].material.emissive.getHex()).toBe(0);
      expect(all[0].material.opacity).toBe(xray ? .22 : 1);
    }
    // Меняем порядок пары. Идентичные названия деталей не влияют на роли.
    paint.update({...preset,xray:true,inspection:{...inspection,partIds:['door','pull']}});
    expect(all[0].material).toMatchObject({transparent:true,opacity:.22,depthWrite:false});
    expect(all[0].material.emissive.getHex()).not.toBe(0);
    expect(all[1].material).toMatchObject({transparent:false,opacity:1,depthWrite:true});
    paint.update({...preset,xray:true,inspection:{...inspection,partIds:['guide','pull']}});
    for(const i of [1,3]){
      expect(all[i].material).toMatchObject({transparent:false,opacity:1,depthWrite:true});
      expect(all[i].material.emissive.getHex()).not.toBe(0);
    }
    paint.update({...normal,dark,xray:true,selected:'door'});
    expect(all[0].material).toMatchObject({transparent:false,opacity:1,depthWrite:true});
    expect(all[1].material.opacity).toBe(.22);
    expect(all[1].children.some(line=>line.visible)).toBe(false);
    paint.update({...normal,dark});
    expect(all.map(m=>m.material.color.getHex())).toEqual(colors);
    expect(all.every(m=>m.material.map===texture&&m.material.emissive.getHex()===0&&m.material.opacity===1)).toBe(true);
  }finally{paint.dispose();for(const mesh of all){mesh.geometry.dispose();mesh.material.dispose();}material.dispose();}
});
