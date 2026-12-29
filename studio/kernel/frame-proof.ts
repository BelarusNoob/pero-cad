import { Box3, Matrix4, Triangle, Vector3 } from 'three';
import { glbParts, glbTriangles, readGlbArtifact, type GlbPart } from '../../packages/web-model/src/glb-artifact.js';
import type { makeArtifact } from './artifact.js';

type Artifact = Awaited<ReturnType<typeof makeArtifact>>;
type Part = Artifact['readback']['parts'][number];
type Vector = readonly number[];
const mm = .002;

function check(valid: unknown, id: string, field: string): asserts valid {
  if (!valid) throw new Error('Проверка ориентации «'+id+'». Не совпадает '+field+'.');
}

const near = (a: Vector,b: Vector,tolerance = mm) =>
  a.length===b.length && a.every((v,i)=>Math.abs(v-b[i])<=tolerance);
const reflected = ([x,y,z]:Vector, sumX=0) => [sumX-x,y,z];

function movements(web: Artifact,file: Artifact,sumX: number) {
  const groups = ({readback}:Artifact) => [...readback.slides,...(readback.rotations??[])];
  const expected=groups(web), actual=groups(file);
  const remaining=new Map(actual.map(m=>[m.id,m]));
  check(remaining.size===actual.length,'модель','число групп');
  for(const a of expected){
    const b=remaining.get(a.id);
    check(b && remaining.delete(a.id) && a.movingIds.length===b.movingIds.length &&
      near(reflected(a.origin,sumX),b.origin),'группа '+a.id,'начало движения или состав');
    const ids=new Set(b.movingIds);
    check(a.movingIds.every(id=>ids.delete(id)),a.id,'состав группы');
    if('delta' in a) {
      check('delta' in b && near(reflected(a.delta),b.delta,1e-6),a.id,'ход');
    } else {
      // При отражении пространства и оси направление положительного вращения меняется.
      check('axis' in b && near(reflected(a.axis),b.axis,1e-6) &&
        Math.abs(a.angleDegrees+b.angleDegrees)<1e-7,a.id,'ось или угол открывания');
    }
  }
  check(!remaining.size,'модель','число движений');
}

// Разбиваем сетку по центрам треугольников, но проверяем расстояния до их
// поверхности. Другая диагональ плоской грани не считается изменением детали.
type Region = {box:Box3} & ({faces:Triangle[]} | {left:Region;right:Region});
function region(tris:Triangle[]):Region {
  const box=new Box3();
  for(const {a,b,c} of tris)box.expandByPoint(a).expandByPoint(b).expandByPoint(c);
  if(tris.length<=12)return {box,faces:tris};
  const span=box.getSize(new Vector3());
  const axis=span.x>=span.y && span.x>=span.z?'x':span.y>=span.z?'y':'z';
  const position=(t:Triangle)=>t.a[axis]+t.b[axis]+t.c[axis];
  tris.sort((a,b)=>position(a)-position(b));
  const mid=tris.length>>1;
  return {box,left:region(tris.slice(0,mid)),right:region(tris.slice(mid))};
}

function covers(tris:Triangle[],other:Triangle[],tol:number) {
  const root=region(tris), tmp=new Vector3(), mid=new Vector3();
  function touches(cell:Region,p:Vector3):boolean {
    if(cell.box.distanceToPoint(p)>tol)return false;
    if('faces' in cell) {
      for(const triangle of cell.faces)
        if(triangle.closestPointToPoint(p,tmp).distanceToSquared(p)<=tol*tol)return true;
      return false;
    }
    return touches(cell.left,p)||touches(cell.right,p);
  }
  for(const t of other){
    const {a,b,c}=t;
    if(!touches(root,a)||!touches(root,b)||!touches(root,c)||
       !touches(root,t.getMidpoint(mid))||!touches(root,mid.lerpVectors(a,b,.5))||
       !touches(root,mid.lerpVectors(a,c,.5))||!touches(root,mid.lerpVectors(b,c,.5)))return false;
  }
  return true;
}

function indexed(artifact:Artifact) {
  const {scene,readback}=artifact;
  const asset=readGlbArtifact(artifact.glb);
  const meshes=new Map<string,GlbPart>();
  for(const part of glbParts(asset)){
    check(part.id && !meshes.has(part.id),'GLB','список деталей');
    meshes.set(part.id,part);
  }
  const groups=new Map(scene.groups?.map(g=>[g.id,g]));
  const materials=new Map(scene.materials.map(m=>[m.id,m]));
  const parts=[...scene.panels,...scene.solids??[]];
  const bySource=new Map(parts.map(p=>[p.sourcePartId,p]));
  const native=new Map(readback.parts.map(p=>[p.id,p]));
  check(parts.length && bySource.size===parts.length && parts.length===meshes.size &&
    native.size===parts.length && native.size===readback.parts.length,'модель','число деталей');
  return {
    native,
    surface(id:string,center:Vector3,mirror?:Matrix4) {
      const part=bySource.get(id), mesh=part && meshes.get(part.id);
      check(part && mesh && mesh.materialId===part.materialId,id,'связь GLB с деталью');
      const group=part.groupId?groups.get(part.groupId):undefined;
      const module=group?.parentId ? groups.get(group.parentId):group;
      const label=JSON.stringify([part.name,module?.properties?.PERO_MODULE_ID,module?.name,
        group?.properties?.PERO_ORIGIN_GROUP_ID,group?.name]);
      const surfaces=new Map<string,{faces:Triangle[];area:number}>();
      const x=new Vector3(), y=new Vector3(), z=new Vector3();
      let volume=0;
      for(const primitive of mesh.primitives){
        const encoded=asset.doc.materials[primitive.material];
        const material=materials.get(encoded?.extras?.materialId??'');
        check(material,id,'материал GLB');
        const pbr=encoded.pbrMetallicRoughness;
        const key=JSON.stringify([material.sourceMaterialId, material.name,material.kind,material.color,
          material.texture,pbr?.baseColorFactor,pbr?.roughnessFactor,material.id===part.materialId]);
        const surface=surfaces.get(key)??{faces:[],area:0};
        for(const [a,b,c] of glbTriangles(asset,{...mesh,primitives:[primitive]},mirror)){
          const t=new Triangle(new Vector3(...a),new Vector3(...b),new Vector3(...c));
          const area=t.getArea();
          check(Number.isFinite(area),id,'конечность координат');
          if(area===0)continue;
          surface.faces.push(t);
          surface.area+=area;
          // Центр рядом с самой деталью уменьшает потерю точности для малых объёмов.
          volume+=x.subVectors(t.a,center).dot(y.subVectors(t.b,center).cross(z.subVectors(t.c,center)))/6;
        }
        check(surface.area>0,id,'площадь сетки');
        surfaces.set(key,surface);
      }
      return {label,surfaces,volume:mirror?-volume:volume};
    },
  };
}

// Для осевых плит толщину заново вычисляют вычитанием мировых координат.
// Этот допуск покрывает округление double даже у предела координат в 1 000 000 мм.
const sameSize=(a:number|null,b:number|null) =>
  a===null || b===null ? a===b : Math.abs(a-b)<=1e-8;

function checkBounds(a:Part,b:Part,sumX:number) {
  const {min,max}=a.bounds;
  check(a.type===b.type && sameSize(a.thickness,b.thickness) &&
    near([sumX-max[0],min[1],min[2]],b.bounds.min) && near([sumX-min[0],max[1],max[2]],b.bounds.max),
    a.id,'тип, толщина или положение');
  check(a.edges.length===b.edges.length && a.edges.every((edge,i)=>{
    const target=b.edges[i];
    return edge.material===target.material && sameSize(edge.thickness,target.thickness) && sameSize(edge.width,target.width);
  }),a.id,'кромка');
  check(a.cuts.length===b.cuts.length && a.cuts.every((cut,i)=>{
    const target=b.cuts[i], entry=cut.entry??cut.calculated?.entry, other=target.entry??target.calculated?.entry;
    return near([cut.diameter,cut.depth],[target.diameter,target.depth]) &&
      (entry?other && near(reflected(entry,sumX),other):!other);
  }),a.id,'фрезеровка');
}

/** Сверка применяется к двум независимо прочитанным результатам makeArtifact. */
export function proveNativeFrame(web:Artifact,file:Artifact):void {
  const a=indexed(web), b=indexed(file);
  const sumX=web.scene.bounds.min[0]+web.scene.bounds.max[0];
  const mirror=new Matrix4().makeScale(-1,1,1).setPosition(sumX,0,0);
  check(a.native.size===b.native.size && web.scene.name===file.scene.name,'модель','имя или состав');
  movements(web,file,sumX);
  for(const [id,part] of a.native){
    const twin=b.native.get(id);
    check(twin,id,'связь с файлом');
    checkBounds(part,twin,sumX);
    const center=new Vector3(...part.bounds.min).add(new Vector3(...part.bounds.max)).multiplyScalar(.5);
    const left=a.surface(id,center), right=b.surface(id,center,mirror);
    check(left.label===right.label && left.surfaces.size===right.surfaces.size,id,'имя, группа или материал');
    // Две аппроксимации кривой с максимальной стрелой 0,1 мм, плюс запись float32.
    // На прямой плите без вырезов допуск дискретизации не требуется.
    const curved=part.bend || part.turned || part.cuts.length || part.segments.some(s=>s.type!=='line');
    const coordinate=Math.max(...part.bounds.min.map(Math.abs), ...part.bounds.max.map(Math.abs));
    const tol=(curved ? .2 : 0)+mm+coordinate*2e-7;
    const relative=curved ? .002 : .0002;
    check(Math.abs(left.volume-right.volume)<=.01+Math.abs(left.volume)*relative,id,'объём GLB');
    for(const [key,webSurface] of left.surfaces){
      const fileSurface=right.surfaces.get(key);
      check(fileSurface,id,'отделка детали');
      check(Math.abs(webSurface.area-fileSurface.area)<=.01+webSurface.area*relative,id,'площадь GLB');
      check(covers(fileSurface.faces,webSurface.faces,tol)&&covers(webSurface.faces,fileSurface.faces,tol),
        id,'поверхность GLB');
    }
  }
}
