import { describe, expect, it, vi } from 'vitest';
import { Workspace } from '../../studio/agent/workspace.js';
import { ImportPartError, type makeArtifact } from '../../studio/kernel/artifact.js';
import type { createKernel } from '../../studio/kernel/runtime/program.js';
import { KernelBuildError, type KernelScene } from '../../studio/kernel/runtime/result.js';

const exporterPath = '/trusted/b3d';
const source = 'def build(**params): ...';
const board = { id:'oak', name:'Дуб', color:'#DFB582' };
const motion = { id:'drawer', origin:[0,0,0], delta:[0,0,-230], movingIds:['face'] };

function setup() {
  const kernel = vi.fn<ReturnType<typeof createKernel>>(async () => {
    const scene: KernelScene = {
      name:'Проверка', units:'mm', modules:[{id:'m',name:'Корпус'}], materials:[board],
      panels:[{
        id:'face', moduleId:'m', groupId:'drawer', materialId:board.id, name:'Фасад', plane:'xy',
        min:[-50,10,-16], max:[250,110,0], edges:[], holes:[],
      }, {
        id:'top', moduleId:'m', materialId:board.id, name:'Крышка', plane:'xz',
        min:[-50,110,0], max:[250,128,400], edges:[], holes:[],
      }],
    };
    return {
      status:'calculated', scene, info:{partCount:2},
      proof:{protocol:1, runtime:'vm', image:'pinned', inputHash:'program', sceneHash:'scene', elapsedMs:20},
    };
  });
  const exporter = vi.fn<typeof makeArtifact>(async scene => ({
    b3d:Buffer.from('BZ85'), glb:Buffer.from('glTF'), issues:['Подтвердите цвет кромки.'],
    hashes:{b3d:'file',glb:'mesh',scene:'import'},
    scene:{
      units:scene.units, name:scene.name, modules:scene.modules,
      panels:scene.panels.map((p,i)=>({...p, edges:[], role:'sample', id:'b3d-'+i, sourcePartId:p.id})),
      materials:[{...board, kind:'board', roughness:0.6, thickness:16, unit:'м²'}],
      bounds:{min:[-50,10,-16],max:[250,128,400]},
    },
    readback:{
      profile:'10.13', verified:true, complete:true, limitations:[],
      rotations:[],
      slides:[{...motion, origin:[0,0,0], delta:[0,0,-230]}],
      parts:scene.panels.map(p=>({
        id:p.id, type:1004, bounds:{min:p.min,max:p.max}, thickness:p.id==='face'?16:18,
        cuts:[], edges:[], segments:[], bend:null, turned:null, development:null, worldMatrixColumnMajor:[1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1],
      })),
    },
  }));
  return { kernel, exporter, workspace:new Workspace(kernel, exporterPath, undefined, exporter) };
}

describe('Рабочее состояние проектировщика',()=>{
  it('передаёт в цикл адреса пересечений и после правки не сохраняет устаревшие дефекты',async()=>{
    const {kernel,exporter}=setup();
    let overlap=true;
    const space=new Workspace(kernel,exporterPath,undefined,async(...args)=>({
      ...await exporter(...args),geometryReview:{coverage:'checked' as const,examined:1,notes:[],findings:overlap?[
        {kind:'overlap' as const,partIds:['face','top'] as [string,string],volumeMm3:320},
      ]:[]},
    }));
    const first=await space.build({source});
    expect(space.inspect()).toMatchObject({geometryReview:{coverage:'checked',total:1,
      findings:[{partIds:['face','top'],volumeMm3:320}]}});
    overlap=false;
    await space.build({params:{width:320}});
    expect(space.inspect()).toMatchObject({geometryReview:{coverage:'checked',total:0,findings:[]}});
    expect(new Workspace(kernel,exporterPath,first).inspect()).toMatchObject({geometryReview:{total:1}});
  });
  it('выдаёт детали отчёта отдельными страницами и не путает идентификатор с именем',async()=>{
    const {workspace,kernel}=setup();
    expect(()=>workspace.review()).toThrow(/постройте/);
    const saved=await workspace.build({source});
    saved.artifact.geometryReview={coverage:'partial',examined:2,notes:['Часть сетки не замкнута.'],
      findings:[{kind:'overlap',partIds:['top','face'],volumeMm3:320},
        {kind:'duplicate',partIds:['face','top'],volumeMm3:450}]};
    const loaded=new Workspace(kernel,exporterPath,saved);
    expect(loaded.review({limit:1})).toMatchObject({
      coverage:'partial',total:2,next:1,findings:[{kind:'overlap',volumeMm3:320}],
      parts:[{id:'face',name:'Фасад'},{id:'top',name:'Крышка'}],
    });
    const tail=loaded.review({offset:1,ids:['face']});
    expect(tail.next).toBeUndefined();
    expect(tail.findings).toHaveLength(1);
    expect(tail.findings[0].kind).toBe('duplicate');
    tail.findings[0].volumeMm3=1;
    expect(loaded.review({offset:1}).findings[0].volumeMm3).toBe(450);
    expect(()=>loaded.review({ids:['Фасад']})).toThrow(/идентификатор/);
    expect(kernel).toHaveBeenCalledOnce();
  });

  it('запрашивает опору определённой детали, не подмешивая весь граф стыков в контекст',async()=>{
    const {workspace,kernel}=setup();
    const saved=await workspace.build({source});
    saved.artifact.geometryReview={coverage:'checked',examined:0,notes:[],findings:[],
      contacts:{coverage:'checked',examined:1,notes:[],unconnected:[],
        pairs:[{partIds:['face','top'],axis:'y',areaMm2:1200,gapMm:0}]}};
    const loaded=new Workspace(kernel,exporterPath,saved);
    expect(loaded.inspect()).toMatchObject({geometryReview:{contacts:{total:1,coverage:'checked'}}});
    expect(JSON.stringify(loaded.inspect())).not.toContain('areaMm2');
    const contacts=loaded.contacts({ids:['top']});
    expect(contacts.pairs).toEqual([{partIds:['face','top'],axis:'y',areaMm2:1200,gapMm:0}]);
    expect(contacts.parts.map(p=>p.name)).toEqual(['Фасад','Крышка']);
    expect(loaded.contacts({axis:'z'}).total).toBe(0);
    expect(()=>loaded.contacts({ids:['missing']})).toThrow(/идентификатор/);
    expect(kernel).toHaveBeenCalledOnce();
  });

  it('разбивает разрозненные детали и группы на страницы вместе с именами, не повторяя их в каждом стыке',async()=>{
    const {workspace,kernel}=setup();
    const saved=await workspace.build({source});
    const report={coverage:'checked' as const,examined:0,notes:[],pairs:[],
      unconnected:['face','top'],islands:[] as string[][]};
    saved.artifact.geometryReview={coverage:'checked',examined:0,notes:[],findings:[],contacts:report};
    const loaded=new Workspace(kernel,exporterPath,saved);
    expect(loaded.contacts({limit:1})).toMatchObject({total:2,next:1,
      detached:[{id:'face'}],parts:[{name:'Фасад'}]});
    expect(loaded.contacts({offset:1,limit:1})).toMatchObject({detached:[{id:'top'}],parts:[{name:'Крышка'}]});
    report.unconnected=[];
    report.islands=[['face','top']];
    const grouped=new Workspace(kernel,exporterPath,saved);
    expect(grouped.contacts({offset:1,limit:1})).toMatchObject({total:2,detached:[{id:'top',group:1}]});
    expect(grouped.contacts({ids:['face']})).toMatchObject({total:1,detached:[{id:'face',group:1}]});
  });

  it('передаёт панели копии в программу, сохраняет источник и отбрасывает неполный перенос',async()=>{
    const {workspace,kernel}=setup();
    const planned={
      request:{ref:'N:s:0',origin:[0,0,0],material:'oak',prefix:'test'},
      targets:[{source:'P:s:1',id:'top',material:'oak',plane:'xz' as const,min:[-50,110,0] as [number,number,number],
        max:[250,128,400] as [number,number,number],thickness:18}],
      parts:[{id:'top',name:'Крышка',material:'oak',origin:[-50,110,0],plane:'xz' as const,width:300,height:400,thickness:18}],
      issues:['Не перенесён крепёж.'],contacts:[],size:[300,18,400] as [number,number,number],
    };
    const first=await workspace.build({source,copies:[planned]});
    expect(kernel.mock.calls[0][0].params.copies).toEqual(planned.parts);
    expect(first.copies?.[0].request.ref).toBe('N:s:0');
    expect(first.artifact.issues).toContain('Не перенесён крепёж.');
    planned.targets[0].max[0]++;
    await expect(workspace.build({copies:[planned]})).rejects.toThrow(/top/);
    expect(workspace.current?.id).toBe(first.id);
    const kept=await workspace.build({params:{w:300}});
    expect(kept.program.params.copies).toEqual(planned.parts);
    const clear=await workspace.build({copies:[]});
    expect(clear.program.params).not.toHaveProperty('copies');
  });

  it('передаёт в экспорт именно рассчитанную сцену, меняет только заданные части программы',async()=>{
    const {kernel,exporter,workspace}=setup();
    expect(workspace.inspect()).toMatchObject({id:null,partCount:0,partIds:[]});
    expect(()=>workspace.measure()).toThrow();
    await expect(workspace.build({params:{width:300}})).rejects.toMatchObject({code:'missing'});
    expect(kernel).not.toHaveBeenCalled();
    const params={width:300,finish:{color:'natural'}};
    const signal=new AbortController().signal;
    const pending=workspace.build({source,params},signal);
    params.finish.color='changed';
    const first=await pending;
    expect(first.program.params).toEqual({width:300,finish:{color:'natural'}});
    expect(kernel).toHaveBeenCalledWith(first.program,signal);
    expect(exporter).toHaveBeenCalledWith(first.result.scene,exporterPath,signal);
    const second=await workspace.build({base:first.id,params:{width:320}});
    expect(second.id).not.toEqual(first.id);
    expect(second.parentId).toBe(first.id);
    expect(second.program).toEqual({source,params:{width:320}});
    const replacement=source+' # новая программа';
    const third=await workspace.build({source:replacement});
    expect(third.program).toEqual({source:replacement,params:{width:320}});
    expect(third.parentId).toBe(second.id);
    expect(first.program.params.width).toBe(300);
  });

  it('не заменяет проверенную редакцию при сбое расчёта или экспорта и указывает строку программы',async()=>{
    const {kernel,exporter,workspace}=setup();
    const first=await workspace.build({source});
    kernel.mockRejectedValueOnce(new KernelBuildError({ok:false,code:'syntax',error:'private code',line:9}));
    await expect(workspace.build({source:'x'})).rejects.toMatchObject({
      message:expect.stringMatching(/Строка 9.*синтаксиса/), code:'syntax', line:9,
    });
    expect(exporter).toHaveBeenCalledTimes(1);
    exporter.mockRejectedValueOnce(new Error('private host path'));
    await expect(workspace.build({source:'y'})).rejects.toMatchObject({
      code:'export',message:expect.not.stringContaining('private'),
    });
    expect(workspace.current).toEqual(first);
  });

  it.each([
    ['identity','Не подтверждён идентификатор детали «face» после импорта.'],
    ['name','Изменилось название детали «face» после импорта.'],
    ['bounds','Изменились тип или габариты детали «face» после импорта.'],
    ['group','Изменилась привязка детали «face» к модулю или группе.'],
    ['material','Изменилась привязка материала детали «face».'],
  ] as const)('сообщает подтверждённую причину %s и ID детали без служебного текста',async(reason,text)=>{
    const {exporter,workspace}=setup();
    const previous=await workspace.build({source});
    const error=new ImportPartError('face',reason);
    expect(error.message).toBe('Проверка B3D — '+text);
    error.message+=' private host path';
    exporter.mockRejectedValueOnce(error);
    await expect(workspace.build({source})).rejects.toMatchObject({
      code:'export',message:'Проверка B3D — '+text,
    });
    expect(workspace.current).toEqual(previous);
  });

  it('не доверяет подложному тексту экспорта, неизвестным ID и ошибкам вне сверки',async()=>{
    const {exporter,workspace}=setup();
    const fake=Object.assign(new Error('Проверка B3D — private host path'),{partId:'face',reason:'name'});
    for(const error of [fake,new ImportPartError('private host path','bounds'),
        new KernelBuildError({ok:false,code:'syntax',error:'private',line:12})]) {
      exporter.mockRejectedValueOnce(error);
      await expect(workspace.build({source})).rejects.toMatchObject({
        code:'export',message:'Не удалось записать и проверить B3D по заданной геометрии.',
      });
    }
  });

  it('останавливает устаревшие правки, отмену до запуска и до записи полученного файла',async()=>{
    const {workspace,kernel,exporter}=setup();
    const first=await workspace.build({source});
    await expect(workspace.build({source,base:'another'})).rejects.toMatchObject({code:'conflict'});
    await expect(workspace.build({source},AbortSignal.abort('stop'))).rejects.toBe('stop');
    expect(kernel).toHaveBeenCalledTimes(1);
    const stop=new AbortController();
    const artifact=first.artifact;
    exporter.mockImplementationOnce(async()=>{stop.abort('cancelled');return artifact;});
    const pending=workspace.build({params:{width:420}},stop.signal);
    await expect(workspace.build({params:{width:740}})).rejects.toMatchObject({code:'conflict'});
    await expect(pending).rejects.toBe('cancelled');
    expect(workspace.current).toEqual(first);
  });

  it('оставляет независимые копии программы, сцены и файлов при восстановлении',async()=>{
    const {workspace,kernel,exporter}=setup();
    const first=await workspace.build({source,params:{width:300}});
    const restored=new Workspace(kernel,exporterPath,first,exporter);
    first.program.params.width=700;
    first.artifact.b3d.fill(0);
    first.result.scene.panels.length=0;
    for(const instance of [restored,workspace]){
      const copy=instance.current!;
      expect(copy.program.params.width).toBe(300);
      expect(copy.artifact.b3d.toString()).toBe('BZ85');
      expect(copy.result.scene.panels).toHaveLength(2);
      copy.artifact.glb.fill(0);
      expect(instance.current!.artifact.glb.toString()).toBe('glTF');
    }
    const next=await restored.build({params:{width:350}});
    expect(next.parentId).toBe(first.id);
    expect(workspace.current!.id).toBe(first.id);
  });

  it('измеряет по прочитанным из B3D границам с отрицательным началом и связывает движение с постоянными id',async()=>{
    const {workspace}=setup();
    const first=await workspace.build({source});
    const summary={
      id:first.id, partCount:2, partIds:['face','top'],
      dimensionsMm:{width:300,height:118,depth:416},bounds:{min:[-50,10,-16],max:[250,128,400]},
      issues:first.artifact.issues,slides:[motion],
    };
    expect(workspace.inspect()).toMatchObject(summary);
    expect(workspace.measure()).toMatchObject({...summary,parts:[
      {id:'face',name:'Фасад',materialId:'oak',thickness:16,dimensionsMm:{width:300,height:100,depth:16}},
      {id:'top',name:'Крышка',materialId:'oak',thickness:18,dimensionsMm:{width:300,height:18,depth:400}},
    ],materials:[board]});
    expect(workspace.measure(['top'])).toMatchObject({parts:[{id:'top'}]});
    expect(()=>workspace.measure(['top','unknown'])).toThrow();
    expect(()=>workspace.measure(['b3d-1'])).toThrow();
    const measured=workspace.measure(['face']);
    measured.parts[0].bounds.min[0]=32;
    measured.slides[0].movingIds.push('top');
    expect(workspace.inspect()).toMatchObject(summary);
    expect(JSON.stringify(measured)).not.toContain('b3d-0');
  });
});
