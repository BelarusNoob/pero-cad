import { Matrix4, Quaternion, Ray, Triangle, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { edgeFingerPull, topFingerGrip, topFingerGripDefaults } from '../src/edge-recess.js';
import { compileWebModel } from '../src/index.js';
import { webSpecSchema, type Milling, type Vec3 } from '../src/spec.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

const panelWidth=220, panelHeight=120, stock=19, gripLength=160, start=30;
const { drop, lip, fingerDiameter, minimumGap }=topFingerGripDefaults;
const radius=fingerDiameter/2;
const reversed=topFingerGrip([panelWidth,panelHeight],stock,gripLength,start,'max');
const bevel=edgeFingerPull('top',[panelWidth,panelHeight],gripLength,22,8,start,'min');

function closedDrawer(cut: Milling, gap: number = minimumGap, boxTop = panelHeight - drop - 1) {
  return compileWebModel(webSpecSchema.parse({ version:1,name:'Сечение ящика',panels:[
    {id:'front',name:'Фасад ящика',role:'drawer-front',materialId:'front-oak-veneer-19',
      plane:'xy',uSize:panelWidth,vSize:panelHeight,thickness:stock,milling:[cut]},
    {id:'above',name:'Соседний фасад',role:'drawer-front',materialId:'front-oak-veneer-19',
      plane:'xy',y:panelHeight+gap,uSize:panelWidth,vSize:panelHeight,thickness:stock},
    {id:'box-front',name:'Передняя стенка короба',role:'loose',materialId:'board-egger-u702-st9-16',
      plane:'xy',z:stock,uSize:panelWidth,vSize:boxTop,thickness:16},
  ] }));
}

function meshTriangles(bytes: Buffer, requested: ReadonlySet<string>) {
  const jsonEnd=20+bytes.readUInt32LE(12), gltf=JSON.parse(bytes.toString('utf8',20,jsonEnd));
  const result:Triangle[]=[];
  const visit=(index:number,parent:Matrix4)=>{
    const node=gltf.nodes[index];
    const world=new Matrix4().compose(new Vector3(...node.translation??[0,0,0]),
      new Quaternion(...node.rotation??[0,0,0,1]),new Vector3(...node.scale??[1,1,1])).premultiply(parent);
    if(requested.has(node.extras?.partId))for(const primitive of gltf.meshes[node.mesh].primitives){
      const positions=gltf.accessors[primitive.attributes.POSITION], view=gltf.bufferViews[positions.bufferView];
      const start=jsonEnd+8+(view.byteOffset??0)+(positions.byteOffset??0);
      for(let i=0;i<positions.count;i+=3){
        const verts=[i,i+1,i+2].map(j=>{
          const at=start+j*(view.byteStride??12);
          return new Vector3(bytes.readFloatLE(at),bytes.readFloatLE(at+4),bytes.readFloatLE(at+8)).applyMatrix4(world).multiplyScalar(1000);
        });
        result.push(new Triangle(verts[0],verts[1],verts[2]));
      }
    }
    for(const child of node.children??[])visit(child,world);
  };
  for(const root of gltf.scenes[gltf.scene].nodes)visit(root,new Matrix4());
  return result;
}

function fingerClearance(triangles: Triangle[], x: number, gap: number) {
  const position = (y:number,z:number)=>new Vector3(x,y,z);
  const raised = panelHeight + gap/2, engaged = panelHeight - 9, behind = lip + radius + .75;
  const turn=Array.from({length:9},(_,i)=>{
    const angle=i*Math.PI/16;
    return position(raised-radius*(1-Math.cos(angle)),behind-radius*(1-Math.sin(angle)));
  });
  const route=[position(raised,-20),...turn,position(engaged,behind),position(engaged,lip+radius)];
  const point=new Vector3(), nearest=new Vector3();
  let minimum=Infinity;
  for(let i=1;i<route.length;i++){
    const a=route[i-1],b=route[i],count=Math.ceil(a.distanceTo(b)*4);
    for(let step=0;step<=count;step++){
      point.lerpVectors(a,b,step/count);
      for(const triangle of triangles) minimum=Math.min(minimum,triangle.closestPointToPoint(point,nearest).distanceTo(point)-radius);
    }
  }
  return minimum;
}

function firstSurface(triangles: Triangle[], from: Vec3, direction: Vec3) {
  const ray=new Ray(new Vector3(...from),new Vector3(...direction)), point=new Vector3();
  let hit: { point:Vector3; distance:number; normal:Vector3 }|undefined;
  for(const t of triangles){
    if(!ray.intersectTriangle(t.a,t.b,t.c,false,point))continue;
    const distance=point.distanceTo(ray.origin);
    if(!hit||hit.distance>distance)hit={point:point.clone(),distance,normal:t.getNormal(new Vector3())};
  }
  return hit;
}

it('пропускает два щупа диаметром 18 мм из фасадного зазора и упирает их в обратную сторону губы', ()=>{
  const { scene,glb }=closedDrawer(reversed);
  const obstruction=meshTriangles(glb,new Set(['front/panel','above/panel','box-front/panel']));
  const front=meshTriangles(glb,new Set(['front/panel']));
  expect(front.length).toBeGreaterThan(12);
  for(const x of [panelWidth/2-13,panelWidth/2+13]){
    expect(fingerClearance(obstruction,x,minimumGap)).toBeCloseTo(0,3);
    const contact=firstSurface(front,[x,panelHeight-9,lip+radius],[0,0,-1])!;
    expect(contact.point.z).toBeCloseTo(lip,3);
    expect(contact.normal.z).toBeGreaterThan(.999);
    expect(firstSurface(front,[x,panelHeight-9,-10],[0,0,1])!.point.z).toBeCloseTo(0,3);
    expect(firstSurface(front,[x,panelHeight-drop-2,stock+5],[0,0,-1])!.point.z).toBeCloseTo(stock,3);
  }
  const outsideGrip=firstSurface(front,[start-4,panelHeight-8,stock+5],[0,0,-1]);
  expect(outsideGrip!.point.z).toBeCloseTo(stock,3);
  const operation=scene.panels.find(part=>part.id==='front/panel')!.milling![0];
  expect(operation).toMatchObject({face:'max',boundary:'edge-open'});
  expect(Math.max(...operation.profile.map(([,depth])=>depth))).toBe(stock-lip);
});

it('выявляет незацепляемый старый скос, узкий вход и высокую стенку короба за новым захватом', ()=>{
  const ids=new Set(['front/panel','above/panel','box-front/panel']);
  for(const [cut,gap,boxTop] of [[bevel,minimumGap,panelHeight-drop-1],[reversed,4,panelHeight-drop-1],
    [reversed,minimumGap,panelHeight]] as const){
    const {glb}=closedDrawer(cut,gap,boxTop);
    expect(fingerClearance(meshTriangles(glb,ids),panelWidth/2,gap)).toBeLessThan(-1);
  }
});

it('отклоняет тонкий фасад и ослабленные концы, сохраняя прежний конструктор скоса', ()=>{
  expect(()=>topFingerGrip([panelWidth,panelHeight],12,gripLength,start,'max')).toThrow(/толщину фасада/u);
  expect(()=>topFingerGrip([panelWidth,panelHeight],stock,gripLength,4,'max')).toThrow(/отступы от концов/u);
  expect(()=>topFingerGrip([panelWidth,panelHeight],stock,gripLength,start,'max',{lip:4})).toThrow(/толщину фасада/u);
  expect(bevel.face).toBe('min');
  expect(bevel.profile).toHaveLength(4);
});

it.runIf(hasB3dExporter)('записывает заднюю J-выборку с губой и скруглённым корнем в нативных Contour и Trajectory', ()=>{
  const {scene}=closedDrawer(reversed);
  const native=exportB3dForTest(scene).find(part=>child(part,'Type')?.value===4002&&child(part,'Name')?.value==='Фасад ящика')!;
  const cuts=child(native,'Cuts').children;
  expect(cuts).toHaveLength(1);
  expect(child(cuts[0],'Sign').value).toBe('PERO_MILLING_V1:finger-pull');
  const contour=child(cuts[0],'Contour').value as Buffer;
  const section=Array.from({length:contour.readUInt32LE(0)},(_,i)=>{
    const at=4+33*i;
    expect(contour[at]).toBe(0x10);
    return [contour.readDoubleLE(at+1),contour.readDoubleLE(at+9)];
  });
  expect(Math.min(...section.map(([,z])=>z))).toBeCloseTo(lip,6);
  expect(Math.max(...section.map(([,z])=>z))).toBeCloseTo(stock+.1,6);
  const root=section.filter(([offset,z])=>offset>drop/2-topFingerGripDefaults.rootRadius&&z>lip&&z<lip+topFingerGripDefaults.rootRadius);
  expect(root).toHaveLength(5);
  for(const [offset,z] of root)expect(Math.hypot(offset-drop/2+3,z-lip-3)).toBeCloseTo(3,6);
  const route=child(cuts[0],'Trajectory').value as Buffer;
  expect(route.readUInt32LE(0)).toBe(1);
  expect(route[4]).toBe(0x10);
  expect(Math.abs(route.readDoubleLE(5)-route.readDoubleLE(21))).toBeCloseTo(gripLength,6);
  expect(route.readDoubleLE(13)).toBeCloseTo(panelHeight/2-drop/2,6);
});
