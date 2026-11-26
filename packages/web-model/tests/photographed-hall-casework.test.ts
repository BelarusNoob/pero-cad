import { rotateY, yawMatrix } from '@bazis/geometry';
import { Matrix4, Quaternion, Ray, Triangle, Vector3 } from 'three';
import { expect, it } from 'vitest';
import type { z } from 'zod';
import { compileFastCasework } from '../src/fast-casework.js';
import { readFastPerception, type FastPerception } from '../src/fast-perception.js';
import { makeGlb } from '../src/glb.js';
import { compileScene } from '../src/scene.js';
import { buildStorageComposition, storageCompositionSchema } from '../src/storage-composition.js';
import type { Vec3 } from '../src/spec.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

const brief='Три ящика на прежнем эскизе — это глухие панели. Сверху отделение с дверцей. Между нижними проёмами — полка для обуви.';

function hall(yaw:0|90):FastPerception {
  const parentId='hall', finish='front-enamel-ivory';
  return {
    visualImage:1,confirmedCounts:{drawers:0,hooks:0,doors:5},sources:[{image:1,role:'appearance'}],
    accessories:[
      {id:'top-line',parentId,kind:'shelf',projection:'flush',bbox:[620,649,948,653]},
      {id:'shoe-mark',parentId,kind:'shelf',use:'shoe',projection:'flush',bbox:[622,853,948,859]},
      {id:'light-a',parentId,kind:'light',fixture:'round-flush',projection:'flush',bbox:[850,420,888,461]},
      {id:'light-b',parentId,kind:'light',fixture:'round-flush',projection:'flush',bbox:[850,491,888,532]},
    ],blocks:[{id:parentId,kind:'cabinet',bbox:[50,50,950,950],dimensions:{widthMm:1700,heightMm:2400,depthMm:510,yaw},faces:[
      {kind:'door',count:2,repeat:'x',bbox:[50,50,610,268],finish},
      {kind:'door',count:2,repeat:'x',bbox:[50,270,610,950],finish,pull:{kind:'bar',form:'projecting',sameFinish:true,bbox:[322,699,329,926]}},
      {kind:'door',bbox:[620,50,950,268],finish},
      {kind:'open',bbox:[620,271,950,650]},
      {kind:'fixed',bbox:[620,650,950,693],finish:'board-oak'},
      {kind:'fixed',bbox:[620,693,950,733],finish:'board-oak'},
      {kind:'fixed',bbox:[620,733,950,775],finish:'board-oak'},
      {kind:'open',bbox:[620,775,950,856]},
      {kind:'open',bbox:[620,856,950,950]},
    ]}],
  };
}

function glbTriangles(bytes:Buffer,id:string) {
  const end=20+bytes.readUInt32LE(12), doc=JSON.parse(bytes.toString('utf8',20,end));
  const triangles:Triangle[]=[];
  const access=(i:number)=>{
    const a=doc.accessors[i],v=doc.bufferViews[a.bufferView];
    return {a,at:end+8+(v.byteOffset??0)+(a.byteOffset??0),stride:v.byteStride};
  };
  function visit(i:number,parent:Matrix4) {
    const node=doc.nodes[i], frame=new Matrix4().compose(new Vector3(...node.translation??[0,0,0]),
      new Quaternion(...node.rotation??[0,0,0,1]),new Vector3(...node.scale??[1,1,1])).premultiply(parent);
    if(node.extras?.partId===id&&node.mesh!==undefined){
      for(const triangleList of doc.meshes[node.mesh].primitives){
        const {a,at,stride=12}=access(triangleList.attributes.POSITION);
        const packed=triangleList.indices===undefined?undefined:access(triangleList.indices);
        const word=packed&&({5121:1,5123:2,5125:4} as Record<number,number>)[packed.a.componentType];
        const get=(n:number)=>{
          const index=packed&&word?bytes.readUIntLE(packed.at+n*word,word):n;
          const offset=at+stride*index;
          return new Vector3(bytes.readFloatLE(offset),bytes.readFloatLE(offset+4),bytes.readFloatLE(offset+8)).applyMatrix4(frame).multiplyScalar(1000);
        };
        for(let j=0;j<(packed?.a.count??a.count);j+=3)triangles.push(new Triangle(get(j),get(j+1),get(j+2)));
      }
    }
    for(const c of node.children??[])visit(c,frame);
  }
  for(const root of doc.scenes[doc.scene??0].nodes)visit(root,new Matrix4());
  expect(triangles.length).toBeGreaterThan(0);
  return triangles;
}

function glbSurfaceDistance(bytes:Buffer,id:string,from:Vec3,direction:Vec3) {
  const ray=new Ray(new Vector3(...from),new Vector3(...direction)), point=new Vector3();
  let nearest=Infinity;
  for(const {a,b,c} of glbTriangles(bytes,id))
    if(ray.intersectTriangle(a,b,c,false,point))nearest=Math.min(nearest,point.distanceTo(ray.origin));
  return nearest;
}

it.each([0,90] as const)('строит панели, обувную полку, закрытый короб и два круглых светильника при повороте %s°',yaw=>{
  const {spec}=compileFastCasework({layout:hall(yaw),brief});
  const scene=compileScene(spec),glb=makeGlb(scene);
  const local=(box:{min:Vec3;max:Vec3})=>{
    const inv=yawMatrix((360-yaw)%360 as 0|270);
    const [a,b]=[box.min,box.max].map(p=>rotateY(p,inv));
    return {min:a.map((n,i)=>Math.min(n,b[i])),max:a.map((n,i)=>Math.max(n,b[i]))};
  };
  const world=(p:Vec3)=>rotateY(p,yawMatrix(yaw));
  const frontBands=scene.panels.filter(p=>p.id.includes('-fixed-band-'));
  const tracked=new Set(scene.motions?.flatMap(m=>m.tracks.flatMap(track=>track.partIds)));
  expect(frontBands).toHaveLength(3);
  expect(frontBands.every(p=>p.role==='fixed-fascia'&&p.materialId==='board-oak'&&!tracked.has(p.id))).toBe(true);
  expect(scene.panels.some(p=>p.role==='drawer-front')).toBe(false);
  expect((scene.motions??[]).map(m=>m.kind)).toEqual(Array(5).fill('door'));
  expect(scene.motionWarnings??[]).toEqual([]);
  const upperRight=scene.panels.find(p=>p.role==='front'&&local(p).min[0]>1000)!;
  const door=local(upperRight);
  expect(door.min[1]).toBeGreaterThan(1800);
  const roof=scene.panels.find(p=>p.role==='top'&&local(p).max[0]>(door.min[0]+door.max[0])/2)!;
  expect(local(roof).max[1]).toBe(2400);
  const rightSide=scene.panels.find(p=>p.role==='side-r')!;
  expect(local(rightSide).max[0]).toBeGreaterThan(door.max[0]);
  expect(local(rightSide).max[1]).toBe(2400);
  const supporting=scene.panels.filter(p=>p.role==='partition').map(local);
  expect(supporting.some(p=>Math.abs((p.min[1]+p.max[1])/2-door.min[1])<18&&p.max[2]-p.min[2]>400)).toBe(true);
  const shelves=scene.panels.filter(p=>p.role==='shelf');
  expect(shelves.map(p=>p.name)).toEqual(['Обувная полка']);
  const shelf=local(shelves[0]),bottom=scene.panels.find(p=>p.role==='bottom')!;
  expect(shelf.min[1]).toBeGreaterThan(local(bottom).max[1]+120);
  expect(shelf.max[1]).toBeLessThan(Math.min(...frontBands.map(p=>p.min[1]))-120);
  expect(shelf.max[2]-shelf.min[2]).toBeGreaterThan(450);

  const lights=(scene.solids??[]).filter(p=>p.role==='lighting');
  const covers=(scene.solids??[]).filter(p=>p.role==='light-cover');
  expect(lights).toHaveLength(2);
  expect(covers).toHaveLength(2);
  expect((scene.solids??[]).some(p=>p.name.startsWith('Крючок'))).toBe(false);
  expect(scene.panels.some(p=>p.name.includes('стенка кармана'))).toBe(false);
  const lining=scene.panels.find(p=>p.contours?.filter(loop=>loop[0].type==='circle').length===2)!;
  const backFace=local(lining);
  for(const cover of covers){
    const lens=local(cover), [x,y]=[0,1].map(i=>(lens.min[i]+lens.max[i])/2);
    const from=world([x,y,backFace.min[2]-40]);
    expect(cover.materialId).toBe('front-glass-clear-6');
    expect(lens.min[2]).toBeCloseTo(backFace.min[2],3);
    expect(glbSurfaceDistance(glb,lining.id,from,world([0,0,1]))).toBe(Infinity);
    expect(glbSurfaceDistance(glb,cover.id,from,world([0,0,1]))).toBeCloseTo(40,3);
    const light=lights.find(p=>Math.abs((local(p).min[1]+local(p).max[1])/2-y)<.01)!;
    expect(glbSurfaceDistance(glb,light.id,from,world([0,0,1]))).toBeCloseTo(46,3);
  }
  const handles=(scene.solids??[]).filter(p=>p.role==='handle');
  expect(handles).toHaveLength(2);
  for(const handle of handles){
    const motion=scene.motions!.find(m=>m.tracks.some(t=>t.partIds.includes(handle.id)))!;
    const hinge=motion.tracks[0];
    if(hinge.type!=='hinge')throw Error('Expected hinge for the paired profile');
    const leaf=scene.panels.find(p=>p.role==='front'&&hinge.partIds.includes(p.id))!;
    const gap=local(handle), panel=local(leaf);
    const handleStock=scene.materials.find(m=>m.id===handle.materialId)!;
    const doorStock=scene.materials.find(m=>m.id===leaf.materialId)!;
    expect(handleStock.baseMaterialId).toBe('component-tonal-pull');
    expect(handleStock.color).toBe(doorStock.color);
    expect(gap.max[1]-gap.min[1]).toBeGreaterThan(450);
    expect(gap.max[1]).toBeLessThan(780);
    const atLeft=gap.min[0]-panel.min[0]<20;
    const [pivot]=rotateY(hinge.pivot,yawMatrix((360-yaw)%360 as 0|270));
    expect(pivot).toBeCloseTo(atLeft?panel.max[0]:panel.min[0],3);
    const approachSide=atLeft?gap.max[0]:gap.min[0],into=atLeft?-1:1,y=(gap.min[1]+gap.max[1])/2;
    const glass=glbTriangles(glb,handle.id), obstructions=[...glass,...glbTriangles(glb,leaf.id)];
    const inner=approachSide+into*.5, z=panel.min[2], nearest=new Vector3();
    for(let x=-18;x<=.5;x+=.25){
      const center=new Vector3(...world([approachSide+into*x,y,z-9.5]));
      expect(Math.min(...obstructions.map(t=>t.closestPointToPoint(center,nearest).distanceTo(center)))).toBeGreaterThan(9.45);
    }
    const from=world([inner,y,z-10]),pull=world([0,0,-1]),ray=new Ray(new Vector3(...from),new Vector3(...pull));
    let catchFace:Triangle|undefined,distance=Infinity;
    for(const t of glass){
      const hit=ray.intersectTriangle(t.a,t.b,t.c,false,new Vector3());
      if(hit&&hit.distanceTo(ray.origin)<distance){catchFace=t;distance=hit.distanceTo(ray.origin);}
    }
    expect(catchFace).toBeDefined();
    expect(catchFace!.getNormal(new Vector3()).dot(new Vector3(...world([0,0,1])))).toBeGreaterThan(.999);
    expect(glbSurfaceDistance(glb,handle.id,from,pull)).toBeCloseTo(9,3);
  }
  if(hasB3dExporter){
    const native=exportB3dForTest(scene);
    const persisted=native.find(part=>child(part,'Name')?.value===lining.name&&
      Buffer.isBuffer(child(part,'Contour')?.value)&&(child(part,'Contour').value as Buffer).readUInt32LE(0)===6)!;
    const contour=child(persisted,'Contour').value as Buffer;
    expect(contour[4+33*4]).toBe(0x11);
    expect(contour[4+33*4+25]).toBe(0x11);
    expect(contour.readDoubleLE(4+33*4+17)).toBeGreaterThan(15);
    expect(native.filter(p=>child(p,'Name')?.value==='Прозрачная накладка светильника')).toHaveLength(2);
    const profiles=native.filter(p=>child(p,'Name')?.value==='Профильная ручка в тон фасада');
    expect(profiles).toHaveLength(2);
    for(const profile of profiles)expect((child(profile,'Contour').value as Buffer).readUInt32LE(0)).toBe(6);
  }
});

it('сохраняет точные противоречащие размеры ручки для уточнения и проверяет прежний узкий проход',()=>{
  const recipe:z.input<typeof storageCompositionSchema>={name:'Пара дверей',blocks:[{id:'unit',name:'Корпус',width:800,height:1300,depth:460,bays:[
    {id:'bay',name:'Отсек',width:800,zones:[{id:'zone',name:'Двери',height:1300,front:{kind:'doors',count:2,
      pull:{kind:'bar',profile:'tonal-profile',orientation:'vertical',side:'free',width:10.8,projection:12,length:540}}}]},
  ]}]};
  const pull=recipe.blocks[0].bays[0].zones[0].front!.pull!;
  expect(()=>buildStorageComposition(recipe)).toThrow(/уточните ширину или вылет/iu);
  delete pull.profile;
  const before=compileScene(buildStorageComposition(recipe).spec), glb=makeGlb(before);
  const handle=before.solids!.find(p=>p.role==='handle')!, closest=new Vector3();
  const oldCenter=new Vector3((handle.min[0]+handle.max[0])/2,(handle.min[1]+handle.max[1])/2,-9.5);
  const impact=Math.min(...glbTriangles(glb,handle.id).map(t=>t.closestPointToPoint(oldCenter,closest).distanceTo(oldCenter)));
  expect(impact).toBeLessThan(8.9);
});

it('одна рукоятка в ответе фоторазметки не становится инженерной парой из сохранённого шаблона',()=>{
  const raw=hall(0);
  delete raw.confirmedCounts;
  const layout=readFastPerception({images:[{mimeType:'image/png',data:''}]},
    {role:'assistant',content:JSON.stringify(raw)},'json');
  expect(layout.blocks[0].faces[1].pull?.evidence).toBe('visual');
  const scene=compileScene(compileFastCasework({layout,brief:'Шкаф с нишей, глухими панелями и обувной полкой.'}).spec);
  expect(scene.panels.filter(part=>part.role==='front')).toHaveLength(5);
  expect(scene.solids?.filter(part=>part.role==='handle')).toHaveLength(1);
});

it('не заменяет отдельные врезные светильники одной планкой при пересечении разметки',()=>{
  const layout=hall(0);
  layout.accessories[3].bbox=[...layout.accessories[2].bbox];
  expect(()=>compileFastCasework({layout,brief})).toThrow(/пересекает соседний вырез/u);
});

it('сохраняет общий высотный размер парных профилей на отдельных дверях с разным исходным охватом',()=>{
  const layout=hall(0),block=layout.blocks[0], finish='front-enamel-ivory';
  layout.confirmedCounts!.doors=3;
  block.faces.splice(0,2,
    {kind:'door',bbox:[50,50,328,950],finish,pull:{kind:'bar',form:'projecting',sameFinish:true,bbox:[319,699,327,926]}},
    {kind:'door',bbox:[332,270,610,950],finish,pull:{kind:'bar',form:'projecting',sameFinish:true,bbox:[333,699,341,926]}},
  );
  const {spec}=compileFastCasework({layout,brief});
  const scene=compileScene(spec);
  const profiles=scene.solids!.filter(p=>p.role==='handle');
  expect(profiles).toHaveLength(2);
  expect(profiles[0].max[1]-profiles[0].min[1]).toBeCloseTo(227*2400/900,2);
  expect(profiles[0].min[1]).toBeCloseTo((950-926)*2400/900,3);
  expect(profiles[1].min[1]).toBeCloseTo(profiles[0].min[1],3);
  expect(profiles[1].max[1]).toBeCloseTo(profiles[0].max[1],3);
});

it('сохраняет неподвижную облицовку на простом корпусе без других признаков',()=>{
  const layout=hall(0),block=layout.blocks[0];
  layout.confirmedCounts={doors:0,drawers:0};
  layout.accessories=[];
  block.faces=[{kind:'fixed',count:3,repeat:'y',bbox:block.bbox,finish:'board-oak'}];
  const {spec}=compileFastCasework({layout,brief:'Глухая облицовка небольшого отсека.'});
  const scene=compileScene(spec);
  expect(scene.panels.filter(p=>p.id.includes('-fixed-band-'))).toHaveLength(3);
  expect(scene.motions??[]).toEqual([]);
  expect(scene.panels.filter(p=>p.role==='partition'||p.role==='shelf')).toEqual([]);
});
