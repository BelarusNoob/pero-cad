import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoxGeometry, Group, Mesh, Vector3 } from 'three';
import { test } from 'vitest';
import { prepareArtifact } from '../../apps/frontend/src/scene/artifact-model.js';
import type { Artifact, Point3 } from '../../apps/frontend/src/artifacts.js';

function example() {
  const root = new Group();
  const holder = new Group();
  holder.position.set(0.2, 0.3, 0.33);
  holder.rotation.y = Math.PI / 2;
  root.add(holder);
  function part(id: string, parent: Group, ...position: Point3) {
    const mesh = new Mesh(new BoxGeometry(.1, .1, .02));
    mesh.userData.partId = id;
    mesh.position.set(...position);
    parent.add(mesh);
    return mesh;
  }
  const face = part('face', holder, 0, .1, .1);
  const handle = part('handle', root, .4, .42, .31);
  const drawer = part('drawer', root, .3, .25, .35);
  const fixed = part('fixed', root, .9, .8, .4);
  const hinge = {type:'hinge' as const, partIds:['face','handle'], axis:[0,80,0] as Point3,
    pivot:[200,300,330] as Point3, angleDegrees:90};
  const data: Pick<Artifact, 'bounds'|'parts'|'motions'> = {
    bounds: {min:[100,200,300],max:[1100,800,700]},
    parts: ['face','handle','drawer','fixed'].map(id=>({
      id, name:id, material:'Дуб', color:'#af7948', min:[0,0,0], max:[1,1,1],
    })),
    motions:[
      {id:'wing',label:'Левая дверь',kind:'door',base:0,tracks:[hinge]},
      {id:'tray',label:'Верхний ящик',kind:'drawer',base:0,
        tracks:[{type:'slide',partIds:['drawer'],offset:[0,0,-320]}]},
    ],
  };
  return {root,face,handle,drawer,fixed,data,hinge};
}

function near(mesh: Mesh, expected: Point3) {
  const p = mesh.getWorldPosition(new Vector3());
  assert.ok(p.distanceTo(new Vector3(...expected))<1e-6,`получено [${p.toArray()}], ожидалось [${expected}]`);
}

test('Вращение по оси БАЗИСа сохраняет жёсткую связь дверцы и ручки с разными родителями GLB',()=>{
  const {root,face,handle,drawer,fixed,data}=example();
  const model=prepareArtifact(root,data);
  near(face,[-300,200,170]);
  model.pose(new Map([['wing',1]]));
  near(face,[-400,200,270]);
  near(handle,[-420,220,370]);
  near(drawer,[-300,50,150]);
  near(fixed,[300,600,100]);
  model.pose(new Map([['wing',.5],['tray',.75]]));
  near(face,[-400+Math.SQRT1_2*100,200,170+Math.SQRT1_2*100]);
  near(drawer,[-300,50,390]);
  model.pose(1);
  model.pose(1);
  near(handle,[-420,220,370]);
  near(drawer,[-300,50,470]);
  model.pose(0);
  near(face,[-300,200,170]);
  near(handle,[-200,220,190]);
});

test('Отрицательный угол и исходное открытое положение учитываются на горизонтальной оси',()=>{
  const {root,face,data,hinge}=example();
  hinge.axis=[1,0,0];
  hinge.angleDegrees=-90;
  data.motions[0].base=1;
  const model=prepareArtifact(root,data);
  model.pose(0);
  near(face,[-300,100,70]);
  model.pose(1);
  near(face,[-300,200,170]);
});

test('Одна доля открытия управляет всеми дорожками группы',()=>{
  const {root,face,handle,data,hinge}=example();
  hinge.partIds=['face'];
  data.motions[0].tracks.push({...hinge,partIds:['handle']});
  prepareArtifact(root,data).pose(new Map([['wing',1]]));
  near(face,[-400,200,270]);
  near(handle,[-420,220,370]);
});

test('Нулевая ось и повторное движение детали отклоняются до анимации',()=>{
  const first=example();
  first.hinge.axis=[0,0,0];
  assert.throws(()=>prepareArtifact(first.root,first.data),/ос[ьи]/i);
  const second=example();
  second.data.motions[1].tracks[0].partIds.push('face');
  assert.throws(()=>prepareArtifact(second.root,second.data),/движени/);
});

test('Пакет просмотра сохраняет разделение и метки групп после чтения B3D',async()=>{
  const {packArtifact}=await import(new URL('../../apps/frontend/view-pack.mjs',import.meta.url).href);
  const {data}=example();
  const directory=await mkdtemp(join(tmpdir(),'studio-motion-'));
  const scene=JSON.stringify({...data,name:'Образец',panels:data.parts.map(p=>({...p,materialId:'oak'})),
    materials:[{id:'oak',name:'Дуб',color:'#af7948'}]});
  const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
  try {
    await Promise.all([['scene.json',scene],['model.glb','glTF'],['model.b3d','BZ85'],['report.json',JSON.stringify({
      hashes:{scene:digest(scene),glb:digest('glTF'),b3d:digest('BZ85')},issues:[],
    })]].map(([path,value])=>writeFile(join(directory,path),value)));
    const packed=await packArtifact(directory);
    assert.deepEqual(packed.motions,data.motions);
  } finally {await rm(directory,{force:true,recursive:true});}
});
