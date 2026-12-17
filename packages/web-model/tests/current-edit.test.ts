import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileWebModel, designWebFurniture, webSpecSchema, type WebSpec, type WebTurnResult } from '../src/index.js';
import { compileScene } from '../src/scene.js';
import { applyCurrentEdit } from '../src/current-edit.js';
import type { Scene } from '../src/spec.js';

function cabinet() {
  return webSpecSchema.parse({ version: 1, name: 'Подвесная консоль',
    modules: [{
      id:'console', name:'Тумба', width:1100, height:240, depth:350, y:800, back:true,
      drawers:2, drawerLayout:'side-by-side', partitions:1, topStyle:'cover-fronts', hanging:{family:'camar'},
      drawerBox:{materialId:'board-plain-white-15',bottomMaterialId:'board-plain-white-15',
        runner:{family:'blum-movento',nominalLength:300,article:'760H3000S'}},
      frontHandle:{length:188,centers:160,projection:24,barDiameter:10,postDiameter:8,section:'rectangular',materialId:'metal-brass'},
      frontMilling:{count:3,inset:27,spacing:26,cornerRadius:0,face:'min',profile:[[-4,0],[0,3],[4,0]]},
      boardMaterial:'board-enamel-ivory',frontMaterial:'front-enamel-ivory',backMaterial:'back-white',
    }],
    panels:[{id:'independent',name:'Отдельная полка',plane:'xz',x:1350,y:700,z:20,uSize:300,vSize:240,
      thickness:16,materialId:'board-oak',role:'loose'}],
  });
}

const snapshot=(spec:WebSpec) => JSON.parse(JSON.stringify(compileScene(spec))) as Scene;
const built=(result:WebTurnResult) => {
  if(result.kind!=='propose')throw Error(result.text);
  return result.spec;
};
const send=(spec:WebSpec,previousScene:Scene,text:string,pendingEdit?:import('../src/current-edit.js').PendingEdit) =>
  designWebFurniture({current:spec,previousScene,pendingEdit,text,history:[],images:[]});
const faces=(scene:Scene)=>scene.panels.filter(panel=>panel.role==='drawer-front');
const grips=(scene:Scene)=>scene.solids!.filter(part=>part.role==='handle');
const physicalDepth=(scene:Scene)=>Math.max(...scene.panels.filter(panel=>panel.moduleId==='console'&&panel.role==='back').map(panel=>panel.max[2]))-
  Math.min(...faces(scene).map(panel=>panel.min[2]));

afterEach(()=>vi.unstubAllGlobals());
function blockModel() {
  const fetch=vi.fn(async()=>{throw Error('Локальная правка не должна вызывать модель.');});
  vi.stubGlobal('fetch',fetch);return fetch;
}

describe('точечная правка сохранённой мебели',()=>{
  it('обрабатывает «измени только цвет всех фасадов ящиков» локально и сохраняет прочие детали',async()=>{
    const fetch=blockModel(), current=cabinet(), before=snapshot(current);
    const result=await send(current,before,'Измени только цвет всех фасадов ящиков на #e5d8c6.');
    const after=snapshot(built(result)), ids=new Set(faces(before).map(part=>part.id));
    expect(result).toMatchObject({execution:'local-parameters',preservedEnvelope:true});
    expect(fetch).not.toHaveBeenCalled();
    expect(after.panels.filter(part=>!ids.has(part.id))).toEqual(before.panels.filter(part=>!ids.has(part.id)));
    expect(after.solids).toEqual(before.solids);
    expect(faces(after).every(part=>after.materials.find(stock=>stock.id===part.materialId)?.color==='#e5d8c6')).toBe(true);
  });
  it('собирает глубину с фасадом, затем меняет только цвет ручек, сохраняя присадку, высоту и архив',async()=>{
    const fetch=blockModel(), first=cabinet(), initial=snapshot(first), immutable=structuredClone(initial);
    const deep=await send(first,initial,'Сделай тумбу глубиной 400 мм');
    const second=built(deep), archive=snapshot(second);
    expect(physicalDepth(initial)).toBe(350);
    expect(physicalDepth(archive)).toBe(400);
    expect(faces(archive)).toEqual(faces(initial));
    expect(grips(archive)).toEqual(grips(initial));
    expect(archive.panels.find(panel=>panel.id==='independent/panel')).toEqual(initial.panels.find(panel=>panel.id==='independent/panel'));
    expect(archive.motions).toEqual(initial.motions);
    expect(second.modules[0]).toMatchObject({depth:400,width:1100,height:240,y:800});
    expect(deep).toMatchObject({execution:'local-parameters',text:'Выполнено 1 изменение.\n1. Глубина корпуса с фасадом — 400 мм.'});

    const recolored=await send(second,archive,'Поменяй цвет ручек на чёрный');
    const changed=built(recolored), result=snapshot(changed);
    expect(recolored).toMatchObject({execution:'local-parameters',text:'Выполнено 1 изменение.\n1. Цвет ручек — чёрный.'});
    expect(result.panels).toEqual(archive.panels);
    expect(result.motions).toEqual(archive.motions);
    expect(grips(result).map(part=>({...part,materialId:'metal-brass'}))).toEqual(grips(archive));
    expect(grips(result).every(part=>result.materials.some(item=>item.id===part.materialId&&item.color==='#000000'&&item.baseMaterialId==='metal-brass'))).toBe(true);
    expect(compileWebModel(changed).estimate).toEqual(compileWebModel(second).estimate);
    expect(initial).toEqual(immutable);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('меняет сечение и длину ручек с сохранением двух фасадов и межосевой присадки',async()=>{
    const fetch=blockModel(), first=cabinet(), initial=snapshot(first);
    const result=await send(first,initial,'Замени ручки на круглые длиной 220 мм');
    const after=snapshot(built(result));
    const bars=grips(after).filter(part=>part.id.endsWith('/bar'));
    expect(bars).toHaveLength(2);
    expect(bars.every(({geometry:g})=>g.kind==='extrusion'&&g.height===220&&
      g.contours[0].filter(s=>s.type==='arc'&&s.center[0]===0&&s.center[1]===0).length===4&&
      g.contours[0].filter(s=>s.type==='line').length===1)).toBe(true);
    expect(after.panels).toEqual(initial.panels);
    expect(after.motions).toEqual(initial.motions);
    expect(result.text).toContain('Длина ручек — 220 мм.');
    expect(fetch).not.toHaveBeenCalled();
    expect(await send(first,initial,'Замени ручки на круглые длиной 120 мм')).toMatchObject({kind:'clarify',
      text:expect.stringMatching(/межосевое расстояние 160 мм/u)});
  });

  it('сохраняет незавершённые пункты, принимает короткий свободный ответ и затем публикует обе правки',async()=>{
    const fetch=blockModel(), first=cabinet(), initial=snapshot(first);
    const request='1. Сделай тумбу глубже.\n2. Сделай ручки длиннее.';
    const prompt=await send(first,initial,request);
    expect(prompt).toMatchObject({kind:'clarify',dimensionPrompt:{missing:['depth','handleLength'],canEstimate:false}});
    if(prompt.kind!=='clarify')throw Error(prompt.text);
    const ambiguous=await send(first,initial,'400 мм',prompt.pendingEdit);
    expect(ambiguous).toEqual(prompt);
    const next=await send(first,initial,'Глубина 400 мм',prompt.pendingEdit);
    expect(next).toMatchObject({kind:'clarify',dimensionPrompt:{missing:['handleLength']}});
    if(next.kind!=='clarify')throw Error(next.text);
    const result=await send(first,initial,'220 мм',next.pendingEdit);
    expect(result.text).toMatch(/Выполнено 2 изменения\.\n1\. Глубина корпуса с фасадом — 400 мм\.\n2\. Длина ручек — 220 мм\./u);
    expect(physicalDepth(snapshot(built(result)))).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('удерживает остальные пункты при несовместимом размере и принимает только исправленный размер',async()=>{
    const fetch=blockModel(), first=cabinet(), initial=snapshot(first);
    const prompt=await send(first,initial,'1. Сделай тумбу глубиной 400 мм.\n2. Замени ручки на круглые длиной 120 мм.');
    expect(prompt).toMatchObject({kind:'clarify',dimensionPrompt:{missing:['handleLength']}});
    if(prompt.kind!=='clarify')throw Error(prompt.text);
    const result=await send(first,initial,'220 мм',prompt.pendingEdit);
    const model=built(result), after=snapshot(model);
    expect(physicalDepth(after)).toBe(400);
    expect(model.modules[0].frontHandle).toMatchObject({length:220,section:'round'});
    expect(result.text.split('\n')).toHaveLength(3);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('сверяет соседние детали именно с опубликованной сценой и останавливает правку при расхождении',async()=>{
    const fetch=blockModel(), first=cabinet(), initial=snapshot(first);
    initial.panels.find(panel=>panel.id==='independent/panel')!.name='Ранее сохранённая полка';
    const result=await send(first,initial,'Поменяй цвет ручек на чёрный');
    expect(result).toMatchObject({kind:'clarify',text:expect.stringMatching(/Ранее сохранённая полка/u)});
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['closed','open'] as const)('центрирует связанную ручку библиотечной тумбы Ø430 в позе %s',async configuration=>{
    const fetch=blockModel(), first=webSpecSchema.parse({version:1,name:'Круглая тумба',
      assemblies:[{id:'round',name:'Круглая тумба',template:'round-drawer-430',configuration}]});
    const old=snapshot(first);
    const result=await send(first,old,'Поставь ручку по центру на оси ящика.');
    const changed=built(result), after=snapshot(changed);
    expect(changed.assemblies?.[0]).toMatchObject({configuration,handlePlacement:'centered'});
    expect(after.motions).toEqual(old.motions);
    const original=new Map(old.panels.map(panel=>[panel.id,panel]));
    expect(after.panels.filter(panel=>!panel.id.endsWith('~fascia')&&!panel.id.endsWith('~handle.foot'))
      .every(panel=>JSON.stringify(panel)===JSON.stringify(original.get(panel.id)))).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('открывает исходный круглый ящик 80 мм и закрывает его без перестроения корпуса или обращения к модели',async()=>{
    const fetch=blockModel();
    const original=webSpecSchema.parse({version:1,name:'Круглая тумба',
      assemblies:[{id:'round',name:'Круглая тумба PERO',template:'round-drawer-430',handlePlacement:'centered'}]});
    const closed=snapshot(original), archived=structuredClone(closed);
    const result=await send(original,closed,
      'Выдвинь ящик этой же круглой тумбы на демонстрационные 80 мм, положение open. Сохрани корпус и материалы.');
    expect(result).toMatchObject({execution:'local-parameters',text:expect.stringContaining('Ящик открыт на 80 мм.')});
    const opened=built(result), next=snapshot(opened);
    expect(opened.assemblies?.[0]).toMatchObject({configuration:'open',handlePlacement:'centered'});
    const expected=new Map(closed.motions![0].tracks.flatMap(track=>track.type==='slide'?
      track.partIds.map(part=>[part,track.offset] as const):[]));
    const former=new Map([...closed.panels,...closed.solids!].map(part=>[part.id,part]));
    for(const part of [...next.panels,...next.solids!]){
      const old=former.get(part.id)!;
      const movement=expected.get(part.id);
      if(movement)expect(part.min.map((value,axis)=>Math.round((value-old.min[axis])*1000)/1000||0)).toEqual(movement);
      else expect(part).toEqual(old);
    }
    expect(next.materials).toEqual(closed.materials);
    const back=built(await send(opened,next,'Задвинь ящик на 8 см, положение closed.'));
    expect(snapshot(back)).toEqual(archived);
    expect(closed).toEqual(archived);
    expect(await send(opened,next,'Открой ящик.')).toMatchObject({kind:'answer',execution:'local-parameters'});
    expect(await send(original,closed,'Закрой ящик.')).toMatchObject({kind:'answer',execution:'local-parameters'});
    expect(fetch).not.toHaveBeenCalled();
  });

  it('оставляет смешанную команду целиком и уточняет несовместимый ход и адрес ящика',async()=>{
    const fetch=blockModel();
    const original=webSpecSchema.parse({version:1,name:'Две тумбы',assemblies:[
      {id:'a',name:'Тумба у стены',template:'round-drawer-430'},
      {id:'b',name:'Тумба у окна',template:'round-drawer-430',x:600},
    ]});
    const before=snapshot(original);
    const mixed='Открой ящик «Тумба у окна» и измени цвет ручки.';
    const hidden='Открой ящик «Тумба у окна». Сохрани корпус и покрась ручку.';
    for(const text of [mixed,hidden])
      expect(applyCurrentEdit({current:original,previousScene:before,text,history:[],images:[]})).toBeUndefined();
    expect(await send(original,before,'Открой ящик.')).toMatchObject({kind:'clarify',text:expect.stringContaining('Уточните название корпуса')});
    expect(await send(original,before,'Выдвинь ящик «Тумба у окна» до 79,9 мм.')).toMatchObject({
      kind:'clarify',text:expect.stringContaining('80 мм'),
    });
    const opened=built(await send(original,before,'Открой ящик «Тумба у окна».'));
    expect(opened.assemblies?.map(assembly=>assembly.configuration)).toEqual(['closed','open']);
    expect(await send(opened,snapshot(opened),'Выдвинь ящик «Тумба у окна» ещё на 80 мм.')).toMatchObject({
      kind:'clarify',text:expect.stringContaining('крайнем положении'),
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('передаёт позу обычного ящика прежнему маршруту при наличии или отсутствии библиотечной тумбы',()=>{
    const ordinary=webSpecSchema.parse({version:1,name:'Обычная тумба',
      modules:[{id:'cabinet',name:'Шкаф для прихожей',width:620,height:580,depth:430,drawers:1}]});
    const both=webSpecSchema.parse({...ordinary,
      assemblies:[{id:'round',name:'Круглая тумба',template:'round-drawer-430',x:800}]});
    for(const [current,text] of [[ordinary,'Открой ящик.'],[ordinary,'Закрой ящик.'],
      [both,'Открой ящик «Шкаф для прихожей».'],[both,'Закрой ящик «Шкаф для прихожей».']] as const){
      const previousScene=snapshot(current);
      expect(previousScene.motions?.some(motion=>motion.kind==='drawer')).toBe(true);
      expect(applyCurrentEdit({current,previousScene,text,history:[],images:[]})).toBeUndefined();
    }
  });
});
