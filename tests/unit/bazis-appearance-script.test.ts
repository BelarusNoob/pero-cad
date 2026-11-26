import { runInNewContext } from 'node:vm';
import { unzipSync } from 'fflate';
import { expect, it, vi } from 'vitest';
import { buildBazisPackage } from '../../apps/api/src/web/bazis-package.js';
import { renderBazisAppearanceScript } from '../../apps/api/src/web/bazis-appearance-script.js';
import { compileWebModel } from '../../packages/web-model/src/index.js';
import { webSpecSchema } from '../../packages/web-model/src/spec.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';

const plan: Parameters<typeof renderBazisAppearanceScript>[0]={
  revisionId:'case-revision',modelSha256:'b'.repeat(64),skipped:[],
  variants:[{name:'PERO-test-enamel',rgb:[223,213,201],texture:null},
    {name:'PERO-test-texture',rgb:[219,183,145],texture:'textures/'+'d'.repeat(64)+'.jpg'}],
  parts:[
    {id:'front/panel',key:'PERO_PANEL_ID',materialId:'enamel-old',nativeMat:'Эмаль для ящика',
      variant:'PERO-test-enamel',bounds:[[0,0,0],[100,200,18]],points:[[0,0,0],[1,0,0],[0,1,0],[0,0,1]],
      panel:{thick:18,contour:4,cuts:5}},
    {id:'rim/solid',key:'PERO_SOLID_ID',materialId:'brass-old',nativeMat:'Латунь',
      variant:'PERO-test-texture',bounds:[[100,0,0],[120,18,18]],points:[[100,0,0],[101,0,0],[100,1,0],[100,0,1]],panel:null},
  ],
};

function nativeTest() {
  const output=new Map<string,string>();
  const library=new Map<string,{MaterialName:string;DiffuseColor:number;Path:string;ColorUse:boolean}>();
  const material=(name:string)=>{
    let style=library.get(name);
    if(!style){style={MaterialName:name,DiffuseColor:65280,Path:'',ColorUse:false};library.set(name,style);}
    return style;
  };
  const vector=(n:number[])=>({x:n[0],y:n[1],z:n[2]});
  const objects=plan.parts.map(part=>{
    material(part.nativeMat);
    return {UserProperty:{[part.key]:part.id,PERO_MATERIAL_ID:part.materialId},List:false,
      MaterialName:part.nativeMat,get Material(){return material(this.MaterialName);},
      GabMin:vector(part.bounds[0]),GabMax:vector(part.bounds[1]),
      ToGlobal(p:{x:number;y:number;z:number}){const [x,y,z]=part.points[0];return {x:x+p.x,y:y+p.y,z:z+p.z};},
      Thickness:part.panel?.thick,Contour:{Count:part.panel?.contour},Cuts:{Count:part.panel?.cuts}};
  });
  const folder='C:/PERO/edition';
  const manifest={format:'pero-bazis-package',revisionId:plan.revisionId,modelSha256:plan.modelSha256};
  const context={
    Model:Object.assign(objects,{Count:objects.length}),NewVector:(x:number,y:number,z:number)=>({x,y,z}),
    Undo:{Changing:vi.fn()},Action:{Commit:vi.fn(()=>true),Revert:vi.fn()},alert:vi.fn(),
    system:{askFolder:()=>folder,readTextFile:()=>JSON.stringify(manifest),fileExists:vi.fn(()=>true),
      writeTextFile:(name:string,body:string)=>output.set(name,body),log:vi.fn()},
  };
  const apply=()=>{
    runInNewContext(renderBazisAppearanceScript(plan).toString('ascii'),context);
    return JSON.parse(output.get(folder+'/apply-materials-result.json')!);
  };
  return { apply,context,objects,library,folder };
}

it('применяет только имена PERO, точный RGB и вложенную фактуру, включая повторный запуск', ()=>{
  const run=nativeTest();
  expect(run.apply()).toMatchObject({ok:true,parts:2,nativeCuts:5});
  expect(run.library.get('Эмаль для ящика')).toMatchObject({DiffuseColor:65280,ColorUse:false});
  expect(run.library.get('Латунь')).toMatchObject({DiffuseColor:65280,ColorUse:false});
  expect(run.objects.map(o=>o.MaterialName)).toEqual(['PERO-test-enamel','PERO-test-texture']);
  expect(run.objects[0].Material).toMatchObject({DiffuseColor:0xc9d5df,Path:'',ColorUse:true});
  expect(run.objects[1].Material).toMatchObject({DiffuseColor:0x91b7db,Path:run.folder+'/'+plan.variants[1].texture,ColorUse:false});
  expect(run.apply()).toMatchObject({ok:true,parts:2,nativeCuts:5});
});

it('проверяет все места и вложения до первой смены материала', ()=>{
  const moved=nativeTest();
  moved.objects[1].GabMax.x+=4;
  expect(moved.apply()).toMatchObject({ok:false,error:expect.stringContaining('Different geometry')});
  expect(moved.context.Undo.Changing).not.toHaveBeenCalled();
  expect(moved.context.Action.Commit).not.toHaveBeenCalled();
  const missing=nativeTest();
  missing.context.system.fileExists.mockImplementation((path?:string)=>!path?.endsWith('.jpg'));
  expect(missing.apply()).toMatchObject({ok:false,error:expect.stringContaining('Missing bundled texture')});
  expect(missing.context.Undo.Changing).not.toHaveBeenCalled();
});

it.skipIf(!hasB3dExporter)('кладёт проверяемый скрипт рядом с побайтным нативным оригиналом', ()=>{
  const spec=webSpecSchema.parse({version:1,name:'Сборка для архива',panels:[
    {id:'panel',name:'Панель',plane:'xy',uSize:400,vSize:250,thickness:18,materialId:'front-enamel-ivory'},
  ]});
  const {scene,glb}=compileWebModel(spec);
  const b3d=exportB3dBytesForTest(scene);
  const zip=unzipSync(buildBazisPackage({projectName:spec.name,revisionId:plan.revisionId,revision:1,
    createdAt:new Date('2026-11-26T16:00:00Z'),scene,b3d,glb}));
  const manifest=JSON.parse(Buffer.from(zip['manifest.json']).toString('utf8'));
  expect(Buffer.from(zip['model.b3d'])).toEqual(b3d);
  expect(manifest.application).toMatchObject({mode:'native-script',script:'apply-materials.js',
    partVariants:[{partId:'panel/panel',variantMat:expect.stringMatching(/^PERO-[a-f0-9-]+$/u)}]});
  expect(Buffer.from(zip['README-materials.txt']).toString('utf8')).toContain('apply-materials.js');
  const js=Buffer.from(zip['apply-materials.js']);
  expect([...js].every(n=>n<128)).toBe(true);
});
