import { describe, expect, it } from 'vitest';
import { Group, Mesh, PointLight, Quaternion, Raycaster, Scene, SpotLight, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { cabinetLighting } from '../../../apps/web/src/studio-renderer.js';
import { locateRoundFixture } from '../src/fast-appearance-topology.js';
import { mountRoundNicheLight } from '../src/fast-casework-niche-light.js';
import { rectangle } from '../src/contours.js';
import { makeGlb } from '../src/glb.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema } from '../src/spec.js';

const bounds={left:0,right:450,bottom:0,top:750};
const first={left:145,right:185,bottom:185,top:225};
const second={left:145,right:185,bottom:292,top:332};
function mount(yaw:0|90|180|270, both=true, ring=true) {
  const frame={x:80,y:45,z:720,yaw};
  return [first,...(both?[second]:[])].flatMap((observed,index)=>mountRoundNicheLight({
    id:'light-'+index,groupId:'niche',frame,cover:bounds,observed,face:320,stock:18,
    kelvin:3000,pattern:ring?'ring':undefined,existing:[],
  }).solids);
}
function scene(solids: ReturnType<typeof mount>, withStrip=false) {
  return compileScene(webSpecSchema.parse({version:1,name:'Ниша',groups:[{id:'niche',name:'Ниша'}],solids:[
    ...solids,
    ...(withStrip?[{id:'strip',name:'Встроенный LED 3000 К',role:'lighting',materialId:'component-light-diffuser',
      groupId:'niche',x:50,y:740,z:220,geometry:{kind:'extrusion',height:8,contours:[rectangle(520,8)]}}]:[]),
  ]}));
}
function readGlb(data:Buffer) {
  return JSON.parse(data.toString('utf8',20,20+data.readUInt32LE(12)));
}
async function load(data:Buffer) {
  return (await new GLTFLoader().parseAsync(new Uint8Array(data).buffer,'')).scene;
}
function lights(world:Group|Scene) {
  const result: (PointLight | SpotLight)[]=[];
  world.traverse(object=>{if(object instanceof PointLight||object instanceof SpotLight)result.push(object);});
  return result;
}

describe('Круглые врезные светильники с прозрачными накладками',()=>{
  it('распознаёт тёмный центр и яркий ободок по фото, отличает сплошной яркий диск',()=>{
    const raster=(filled:boolean)=>{
      const width=320,height=360,data=Buffer.alloc(width*height*3,112);
      for(let y=0;y<height;y++)for(let x=0;x<width;x++){
        const r=Math.hypot(x-75,y-80);
        if(r<=16&&(filled||r>=13)) data.fill(245,(y*width+x)*3,(y*width+x)*3+3);
      }
      return {data,width,height};
    };
    const box:[number,number,number,number]=[184,178,287,270];
    expect(locateRoundFixture(box,raster(false),'ring')).toBeDefined();
    expect(locateRoundFixture(box,raster(true),'ring')).toBeUndefined();
  });

  it.each([0,90,180,270] as const)('светит из плоскости накладки в нишу при повороте %s°, без второго света в студии',async yaw=>{
    const cad=scene(mount(yaw));
    const data=makeGlb(cad), document=readGlb(data);
    const definitions=document.extensions.KHR_lights_punctual.lights;
    expect(definitions).toHaveLength(2);
    expect(definitions.every((light:{type:string})=>light.type==='spot')).toBe(true);
    expect(document.extensionsUsed).toContain('KHR_materials_emissive_strength');
    const object=await load(data),world=new Scene(),frame=new Group();
    frame.scale.z=-1;
    frame.add(object);world.add(frame);
    cabinetLighting(world,frame,cad);
    world.updateMatrixWorld(true);
    const actual=lights(world);
    expect(actual).toHaveLength(2);
    for(const light of actual){
      expect(light instanceof SpotLight).toBe(true);
      const spot=light as SpotLight, parent=spot.parent!;
      const id=parent.userData.partId.replace('-ring/solid','-cover/solid');
      const lens=cad.solids!.find(p=>p.id===id)!;
      const normal=new Vector3(0,0,-1).applyQuaternion(new Quaternion(...lens.frame.rotation));
      normal.z*=-1;
      const [x,y,z]=lens.frame.origin;
      const start=spot.getWorldPosition(new Vector3());
      expect(start.distanceTo(new Vector3(x/1000,y/1000,-z/1000).addScaledVector(normal,.003))).toBeLessThan(.000002);
      const axis=spot.target.getWorldPosition(new Vector3()).sub(start).normalize();
      expect(axis.dot(normal)).toBeGreaterThan(.99999);
      expect(spot.angle).toBeCloseTo(1.02);
    }
  });

  it('в GLB центр кольцевого эмиттера открыт до корпуса, а луч кромки попадает в эмиттер',async()=>{
    const cad=scene(mount(90,false)), asset=await load(makeGlb(cad));
    asset.updateMatrixWorld(true);
    const lens=cad.solids!.find(part=>part.role==='light-cover')!, ring=cad.solids!.find(part=>part.role==='lighting')!;
    const back=new Vector3(0,0,1).applyQuaternion(new Quaternion(...lens.frame.rotation));
    const across=new Vector3(1,0,0).applyQuaternion(new Quaternion(...lens.frame.rotation));
    const front=new Vector3(...lens.frame.origin).multiplyScalar(.001).addScaledVector(back,-.04);
    const raycaster=new Raycaster(front,back);
    const parts=new Map<string,Mesh>();
    asset.traverse(object=>{if(object instanceof Mesh&&object.userData.partId)parts.set(object.userData.partId,object);});
    expect(raycaster.intersectObject(parts.get(ring.id)!,false)).toHaveLength(0);
    expect(raycaster.intersectObject(parts.get('light-0/solid')!,false)).not.toHaveLength(0);
    raycaster.set(front.clone().addScaledVector(across,.015),back);
    expect(raycaster.intersectObject(parts.get(ring.id)!,false)).not.toHaveLength(0);
    expect(raycaster.intersectObject(parts.get(lens.id)!,false)[0].distance).toBeCloseTo(.04,5);
  });

  it('старый сплошной круг остаётся сплошным, а лента сохраняет прежние два GLB источника',async()=>{
    const cad=scene(mount(0,false,false),true);
    const data=makeGlb(cad), document=readGlb(data);
    expect(document.extensions.KHR_lights_punctual.lights.map((light:{type:string})=>light.type)).toEqual(['spot','point','point']);
    expect(document.extensionsUsed).not.toContain('KHR_materials_emissive_strength');
    const asset=await load(data),world=new Scene(),frame=new Group();
    frame.scale.z=-1; frame.add(asset); world.add(frame);
    const previous=lights(asset).find(light=>light instanceof SpotLight)!;
    const holder=previous.parent!;
    previous.removeFromParent();
    const spotFromOldGlb=new PointLight();
    holder.add(spotFromOldGlb);
    cabinetLighting(world,frame,cad);
    world.updateMatrixWorld(true);
    expect(spotFromOldGlb.visible).toBe(false);
    const next=lights(world).filter(light=>light instanceof SpotLight);
    expect(next).toHaveLength(4);
    const physical=next.find(light=>light.angle===1.02)!;
    const motion=physical.target.getWorldPosition(new Vector3()).sub(physical.getWorldPosition(new Vector3())).normalize();
    expect(motion.toArray()).toEqual([0,0,1]);
  });
});
