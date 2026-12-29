import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import { makeArtifact } from '../../studio/kernel/artifact.js';
import { proveNativeFrame } from '../../studio/kernel/frame-proof.js';
import type { KernelScene } from '../../studio/kernel/runtime/result.js';

const exporter = process.env.BAZIS_B3D_EXPORTER ?? fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export' + (process.platform === 'win32' ? '.exe' : ''),
  import.meta.url,
));

// Отдельно заданные чертежи. Общая ось X = 75 мм, левая группа станет правой.
function sample(native = false): KernelScene {
  const panel = (id: string, x: number, hole: number): KernelScene['panels'][number] => ({
    id, moduleId:'main', groupId:id+'-group', name:id, materialId:'oak', plane:'xy',
    min:[x,0,0], max:[x+90,150,18], edges:[],
    holes:[{name:'Паз', center:[hole,35], diameter:18, depth:10, face:'max'}],
    contours:[[
      {type:'line',start:[0,0],end:[90,0]},
      {type:'line',start:[90,0],end:[90,150]},
      {type:'line',start:[90,150],end:[0,150]},
      {type:'line',start:[0,150],end:[0,0]},
    ]],
  });
  const door=panel('door',native?90:-30,native?60:30);
  const drawer=panel('drawer',native?-30:90,45);
  return {
    units:'mm',name:'Сверка',modules:[{id:'main',name:'Корпус'}],
    materials:[{id:'oak',name:'Дуб',color:'#AB8950'}],
    panels:native?[drawer,door]:[door,drawer], explicitGroupFrames:true, groups:[
      {id:'door-group',name:'Дверца',moduleId:'main',
        rotationMotion:{origin:[native?180:-30,10,0],axis:[0,1,0],angleDegrees:native?-94:94}},
      {id:'drawer-group',name:'Ящик',moduleId:'main',
        linearMotion:{origin:[native?60:90,20,0],delta:[native?-2:2,0,-200]}},
    ],
  };
}

function bend(native:boolean):KernelScene{
  return {
    name:'Проверка двух аппроксимаций',units:'mm',modules:[{id:'m',name:'Узел'}],
    materials:[{id:'oak',name:'Орех',color:'#AB8950'}],
    panels:[{id:'curve',moduleId:'m',name:'Гиб',materialId:'oak',plane:'xy',min:[0,0,0],max:[100,180,100],
      bend:{center:[native?100:0,0],outerRadius:100,thickness:16,startDegrees:native?90:0,arcDegrees:90},
      holes:[{name:'Изнутри',face:'max',diameter:12,depth:8,center:[native?50*Math.PI-40:40,80]}],edges:[]}],
    solids:[{id:'handle',moduleId:'m',name:'Ручка',materialId:'oak',min:[native?60:20,40,35],max:[native?80:40,60,55],
      frame:{origin:[native?70:30,50,35],rotation:[0,0,0,1]},geometry:{kind:'turned',profile:[
      {type:'line',start:[0,0],end:[10,0]},
      {type:'line',start:[10,0],end:[10,20]},
      {type:'line',start:[10,20],end:[0,20]},
      {type:'line',start:[0,20],end:[0,0]},
    ]}}]
  }
}

describe.skipIf(!hasB3dExporter)('Пространственная сверка двух файлов БАЗИСа', () => {
  it('сверяет гиб с выборкой и точёную ручку, в том числе при расхождении шага дискретизации',async()=>{
    const web=await makeArtifact(bend(false),exporter);
    const file=await makeArtifact(bend(true),exporter);
    expect(()=>proveNativeFrame(web,file)).not.toThrow();
    file.scene.materials[0].color='#EDAA22';
    expect(()=>proveNativeFrame(web,file)).toThrow(/отделка/);
  });

  it('учитывает округление толщины YZ при отражении относительно общей середины',async()=>{
    function side(native:boolean){
      const base=sample(native);
      delete base.groups;
      delete base.explicitGroupFrames;
      base.panels=base.panels.map((p,i)=>{
        const x=i===Number(native) ? 11.3:141.3;
        return {...p,id:'part'+i,name:'Стойка',groupId:undefined,plane:'yz',holes:[],
          min:[x,0,0],max:[x+1.3,90,150]};
      });
      return base;
    }
    const web=await makeArtifact(side(false),exporter);
    const file=await makeArtifact(side(true),exporter);
    expect(file.readback.parts[0].thickness).not.toEqual(web.readback.parts[0].thickness);
    expect(()=>proveNativeFrame(web,file)).not.toThrow();
    file.readback.parts[0].thickness=null;
    expect(()=>proveNativeFrame(web,file)).toThrow(/part0/);
  });
  it('проверяет положения и реальные движения при разной нумерации объектов',async()=>{
    const web=await makeArtifact(sample(),exporter);
    const file=await makeArtifact(sample(true),exporter);
    expect(()=>proveNativeFrame(web,file)).not.toThrow();
    expect(()=>proveNativeFrame(web,web)).toThrow();
    file.readback.rotations[0].angleDegrees=94;
    expect(()=>proveNativeFrame(web,file)).toThrow();
    file.readback.rotations[0].angleDegrees=-94;
    file.readback.slides[0].movingIds=['door'];
    expect(()=>proveNativeFrame(web,file)).toThrow();
  });

  it('не пропускает выборку с другой стороны при равных размерах, площадях и объёмах',async()=>{
    const source=sample(true);
    source.panels[1].holes[0].center[0]=30;
    const web=await makeArtifact(sample(),exporter);
    const file=await makeArtifact(source,exporter);
    expect(()=>proveNativeFrame(web,file)).toThrow(/door/);
    const matched=await makeArtifact(sample(true),exporter);
    // Данные обратного чтения остаются номинальными, заменена только сетка.
    matched.glb=file.glb;
    expect(()=>proveNativeFrame(web,matched)).toThrow(/door.*поверхность/);
  });
});
