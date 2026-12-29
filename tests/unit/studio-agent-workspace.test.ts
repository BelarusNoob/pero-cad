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
