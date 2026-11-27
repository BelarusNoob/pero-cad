import sharp from 'sharp';
import { expect, it } from 'vitest';
import { readCaseworkTopologyFeedback } from '../src/casework-feedback.js';
import { editCaseworkConstruction } from '../src/casework-construction-edit.js';
import { mergeCaseworkEdit, summarizeCaseworkEdit } from '../src/casework-edit-scope.js';
import { webSpecSchema } from '../src/spec.js';
import { applyScopedCaseworkTopology } from '../src/casework-topology-edit.js';
import { reconcilePhotoCaseworkLayout } from '../src/fast-casework-observation.js';
import { asCaseworkPhotoObservation, readPhotoDimensions } from '../src/photo-dimension-perception.js';
import { completePhotographicCasework, type TopologyRaster } from '../src/fast-appearance-topology.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { compileScene } from '../src/scene.js';
import type { FastPerception } from '../src/fast-perception.js';

const feedback = 'Планки-ручки и обувную полку исправь по фото. Два выдвижных ящика, которые ты сделал — это неподвижные панели. ' +
  'Сверзу справа нависает планка, хотя там отдельное отделение с дверцей. Два крючка на самом деле встроенные светильники под стеклом.';
function source():FastPerception {
  return { visualImage:1,sources:[{image:1,role:'appearance'}],blocks:[{id:'body',kind:'cabinet',bbox:[70,35,930,970],
    dimensions:{widthMm:1000,heightMm:2100,depthMm:490}, mounting:{support:'plinth',evidence:'brief'},faces:[
      {kind:'door',bbox:[70,35,310,970],finish:'front-enamel-ivory'},
      {kind:'door',bbox:[310,35,570,970],finish:'front-enamel-ivory'},
      {kind:'open',bbox:[570,35,930,230]},
      {kind:'open',bbox:[570,230,930,620]},
      {kind:'drawer',bbox:[570,620,930,710]},
      {kind:'drawer',bbox:[570,710,930,805]},
      {kind:'open',bbox:[570,805,930,870]},
      {kind:'open',bbox:[570,870,930,970]},
    ]}],accessories:[
      {id:'old-hook-up',parentId:'body',kind:'hooks',bbox:[800,347,831,370]},
      {id:'old-hook-low',parentId:'body',kind:'hooks',bbox:[800,392,831,413]},
      {id:'old-wide-light',parentId:'body',kind:'light',bbox:[790,342,825,410],count:2},
      {id:'shoe-old',parentId:'body',kind:'shelf',bbox:[570,869,930,872]},
      {id:'niche-floor',parentId:'body',kind:'shelf',bbox:[570,618,930,622]},
    ]};
}

it('разбирает независимые уточнения ролей вместе с количеством и неоднозначным словом о верхе',()=>{
  expect(readCaseworkTopologyFeedback(feedback)).toEqual({
    fronts:[{from:'drawer',to:'fixed',count:2,position:{}},{from:'open',to:'door',count:undefined,position:{x:'right',y:'top'},replaceOverhang:true}],
    fixtures:[{from:'hooks',to:'light',count:2,position:{}}],shoe:true,
  });
  expect(readCaseworkTopologyFeedback('Не заменяй два ящика на глухие панели. Дверцы и крючки оставь.')).toEqual({fronts:[],fixtures:[],shoe:false});
  expect(readCaseworkTopologyFeedback('Сверху справа должно быть закрытое отделение с дверцей.').fronts[0]).not.toHaveProperty('replaceOverhang');
});

it('переносит только заявленные роли, ручки и полку, сохраняя размеры и положение старых дверей',()=>{
  const old=source(), evidence=source(), first=evidence.blocks[0].faces[0], second=evidence.blocks[0].faces[1];
  first.pull={kind:'bar',form:'projecting',sameFinish:true,bbox:[298,636,310,966]};
  second.pull={kind:'bar',form:'projecting',sameFinish:true,bbox:[310,636,322,966]};
  evidence.blocks[0].faces.push({kind:'door',bbox:[70,35,310,233],finish:'front-graphite'});
  evidence.blocks[0].dimensions={widthMm:920,heightMm:1850,depthMm:400};
  evidence.accessories.push({id:'suggestion',parentId:'body',kind:'shelf',bbox:[570,881,930,884],use:'shoe'});
  const result=applyScopedCaseworkTopology(old,readCaseworkTopologyFeedback(feedback),true,feedback,undefined,evidence);
  if(!('layout' in result))throw Error(result.unresolved);
  const [closed]=result.layout.blocks;
  expect(closed.dimensions).toEqual(old.blocks[0].dimensions);
  expect(closed.mounting).toEqual(old.blocks[0].mounting);
  expect(closed.faces.filter(f=>f.kind==='door')).toHaveLength(3);
  expect(closed.faces.filter(f=>f.kind==='drawer')).toHaveLength(0);
  expect(closed.faces.filter(f=>f.kind==='fixed')).toHaveLength(2);
  expect(closed.faces.slice(0,2).map(f=>[f.bbox,f.finish])).toEqual(old.blocks[0].faces.slice(0,2).map(f=>[f.bbox,f.finish]));
  expect(result.targets.pulls).toEqual(old.blocks[0].faces.slice(0,2).map(f=>f.bbox));
  expect(result.targets.fixtures[0].oldIds).toEqual(['old-hook-up','old-hook-low','old-wide-light']);
  expect(result.layout.accessories.filter(a=>a.kind==='light').map(a=>[a.fixture,a.projection])).toEqual([['round-flush','flush'],['round-flush','flush']]);
  expect(result.layout.accessories.filter(a=>a.use==='shoe')).toHaveLength(1);
  expect(result.layout.accessories.find(a=>a.id==='niche-floor')).toEqual(old.accessories.at(-1));
  expect(result.layout.confirmedCounts).toEqual({drawers:0,doors:3,hooks:0});
  expect(()=>reconcilePhotoCaseworkLayout(result.layout,feedback)).not.toThrow();
  expect(old.blocks[0].faces.filter(f=>f.kind==='drawer')).toHaveLength(2);
  const repeat=applyScopedCaseworkTopology(result.layout,readCaseworkTopologyFeedback(feedback),true,feedback,undefined,evidence);
  expect('targets' in repeat&&Object.values(repeat.targets).every(items=>items.length===0)).toBe(true);
});

it('правит сохранённые проёмы по исходному растру и использует отдельную проверку при создании',()=>{
  const old=source(), [block]=old.blocks;
  block.faces[6].bbox=[570,854,930,902];block.faces[7].bbox=[570,902,930,970];
  const raster:TopologyRaster={width:1000,height:1000,data:Buffer.alloc(3_000_000,171)};
  const paint=(left:number,top:number,right:number,bottom:number,color:number)=>{
    for(let y=top;y<bottom;y++)raster.data.fill(color,(y*raster.width+left)*3,(y*raster.width+right)*3);
  };
  paint(570,805,930,970,94);
  paint(570,879,930,886,217);
  paint(309,35,312,970,73);
  paint(301,645,306,968,212);paint(306,645,309,968,92);
  paint(312,645,317,968,212);paint(317,645,321,968,92);
  const original=structuredClone(old);
  const edited=applyScopedCaseworkTopology(old,readCaseworkTopologyFeedback(feedback),true,feedback,raster);
  if(!('layout' in edited))throw Error(edited.unresolved);
  expect(edited.targets.pulls).toHaveLength(2);
  expect(edited.targets.fronts.map(front=>[front.to,front.count])).toEqual([['fixed',2],['door',1]]);
  expect(edited.targets.fixtures[0].count).toBe(2);
  expect(edited.targets.shoe).toEqual([{id:'shoe-old',bbox:[570,805,930,970]}]);
  expect(edited.layout.blocks[0].dimensions).toEqual(block.dimensions);
  expect(edited.layout.blocks[0].faces.slice(0,2).map(face=>face.bbox)).toEqual(block.faces.slice(0,2).map(face=>face.bbox));
  expect(edited.layout.accessories.find(part=>part.id==='niche-floor')).toEqual(old.accessories.at(-1));
  expect(old).toEqual(original);

  const initial=structuredClone(old), [observed]=initial.blocks;
  for(const face of observed.faces)if(face.kind==='drawer')face.kind='fixed';
  observed.faces[6].bbox=[570,805,930,902];
  completePhotographicCasework(initial,raster,'Сделай шкаф с открытой нишей и обувной полкой по фото.',[]);
  const newDeck=initial.accessories.filter(part=>part.use==='shoe');
  expect(newDeck).toHaveLength(1);
  expect(Math.abs((newDeck[0].bbox[1]+newDeck[0].bbox[3])/2-882)).toBeLessThan(6);
});

it('заменяет пять сохранённых полос тремя измеренными в том же отсеке и проверяет оба числа по деталям',()=>{
  const old=source(),[body]=old.blocks;
  for(const part of old.accessories)if(part.kind==='hooks')part.count=1;
  const approx=[620,651,673,716,757,805];
  body.faces.splice(4,2,...approx.slice(0,-1).map((top,i)=>({kind:'fixed' as const,finish:'board-wood-light-preview-16',
    bbox:[570,top,930,approx[i+1]] as typeof body.bbox})));
  const request='Три ящика, которые ты сделал, не соответствуют референсу — это глухие панели.';
  const demand=readCaseworkTopologyFeedback(request), data=Buffer.alloc(3_000_000,171);
  const raster:TopologyRaster={width:1000,height:1000,data};
  const unmeasured=applyScopedCaseworkTopology(old,demand,false,request,raster);
  expect(unmeasured).toHaveProperty('unresolved');
  for(let y=620;y<805;y++)data.fill(130,(y*1000+571)*3,(y*1000+929)*3);
  for(const y of [620,680,743,805])data.fill(43,(y*1000+571)*3,(y*1000+929)*3);
  const planned=applyScopedCaseworkTopology(old,demand,false,request,raster);
  if(!('layout' in planned))throw Error(planned.unresolved);
  expect(planned.targets.fronts).toEqual([expect.objectContaining({from:'fixed',to:'fixed',beforeCount:5,afterCount:3})]);
  expect(planned.layout.blocks[0].faces.filter(part=>part.kind==='fixed')).toHaveLength(3);
  expect(old.blocks[0].faces.filter(part=>part.kind==='fixed')).toHaveLength(5);
  const brief='Шкаф 1000 × 2100 × 490 мм.';
  const beforeSpec=compileFastCasework({layout:old,brief}).spec;
  const candidateSpec=compileFastCasework({layout:planned.layout,brief}).spec;
  const args={beforeSpec,candidateSpec,beforeLayout:old,afterLayout:planned.layout,targets:planned.targets};
  const before=compileScene(beforeSpec),merged=mergeCaseworkEdit(args),after=compileScene(merged);
  expect(after.panels.filter(part=>part.role==='fixed-fascia'&&part.min[2]===0)).toHaveLength(3);
  expect(after.panels.filter(part=>part.role==='front')).toEqual(before.panels.filter(part=>part.role==='front'));
  expect(after.motions).toEqual(before.motions);
  expect(after.bounds).toEqual(before.bounds);
  expect(summarizeCaseworkEdit(before,after,planned.targets,request)).toContain('В выбранном отсеке теперь 3 глухие панели.');
  for(const phase of ['beforeCount','afterCount'] as const){
    const invalid=structuredClone(planned.targets);invalid.fronts[0][phase]=1;
    expect(()=>mergeCaseworkEdit({...args,targets:invalid})).toThrow(/все глухие панели/u);
  }
  const again=applyScopedCaseworkTopology(planned.layout,demand,false,request,raster);
  expect('targets' in again&&again.targets.fronts).toEqual([]);
});

it('сохраняет отделку собственного ряда, когда добавленная полоса не перекрывает прежние панели по высоте',()=>{
  const old=source(), [body]=old.blocks;
  for(const part of old.accessories)if(part.kind==='hooks')part.count=1;
  const wood='board-wood-light-preview-16';
  body.faces.splice(4,2,{kind:'fixed',bbox:[570,620,930,682],finish:wood},
    {kind:'fixed',bbox:[570,682,930,744],finish:wood});
  body.faces[6].bbox[1]=744;
  body.faces[6].bbox[3]=880;
  body.faces[7].bbox[1]=880;
  old.accessories.find(part=>part.id==='shoe-old')!.bbox=[570,877,930,883];
  const request='Три ящика, которые ты сделал — это глухие панели.';
  const data=Buffer.alloc(3_000_000,171), raster={width:1000,height:1000,data};
  for(let y=620;y<806;y++)data.fill(193,(y*1000+570)*3,(y*1000+930)*3);
  for(const mark of [620,682,744])for(let y=mark-1;y<=mark+1;y++)data.fill(43,(y*1000+570)*3,(y*1000+930)*3);
  for(let y=806;y<970;y++)data.fill(Math.abs(y-880)<3?224:105,(y*1000+570)*3,(y*1000+930)*3);
  const plan=applyScopedCaseworkTopology(old,readCaseworkTopologyFeedback(request),false,request,raster);
  if(!('layout' in plan))throw Error(plan.unresolved);
  expect(plan.targets.fronts).toEqual([expect.objectContaining({beforeCount:2,afterCount:3})]);
  const brief='Шкаф 1000 × 2100 × 490 мм.';
  const beforeSpec=compileFastCasework({layout:old,brief}).spec, candidateSpec=compileFastCasework({layout:plan.layout,brief}).spec;
  const before=compileScene(beforeSpec), after=compileScene(mergeCaseworkEdit({beforeSpec,candidateSpec,beforeScene:before,
    beforeLayout:old,afterLayout:plan.layout,targets:plan.targets}));
  const panels=after.panels.filter(part=>part.role==='fixed-fascia'&&part.min[2]===0);
  expect(panels).toHaveLength(3);
  expect(panels.map(part=>after.materials.find(stock=>stock.id===part.materialId)?.baseMaterialId??part.materialId)).toEqual([wood,wood,wood]);
  expect(after.panels.filter(part=>part.role==='front'||part.role==='shelf')).toEqual(before.panels.filter(part=>part.role==='front'||part.role==='shelf'));
  expect(after.motions).toEqual(before.motions);
  expect(after.bounds).toEqual(before.bounds);
});

it('заменяет три действующих ящика по швам во всём отсеке, когда старая рамка отмечала только одну полосу',()=>{
  const built=source(),brief='Шкаф 1000 × 2100 × 490 мм.';
  for(const part of built.accessories)if(part.kind==='hooks')part.count=1;
  const faces=built.blocks[0].faces;
  faces.splice(4,2,{kind:'drawer',count:3,repeat:'y',bbox:[570,675,930,821]});
  faces[3].bbox[3]=675;faces[5].bbox[1]=821;faces[5].bbox[3]=880;faces[6].bbox[1]=880;
  built.accessories.find(p=>p.id==='niche-floor')!.bbox=[570,673,930,677];
  built.accessories.find(p=>p.id==='shoe-old')!.bbox=[570,879,930,881];
  const beforeSpec=compileFastCasework({layout:built,brief}).spec,before=compileScene(beforeSpec);
  const saved=structuredClone(built),group=saved.blocks[0].faces[4];
  group.bbox=[570,676,930,723];delete group.repeat;
  const snapshot=structuredClone(saved);
  const request='Три ящика, которые ты сделал, не соответствуют референсу — это глухие панели.';
  const demand=readCaseworkTopologyFeedback(request),width=440,height=800,data=Buffer.alloc(width*height*3,214);
  const raster:TopologyRaster={width,height,data};
  expect(applyScopedCaseworkTopology(built,demand,false,request)).toHaveProperty('layout');
  const plan=()=>applyScopedCaseworkTopology(saved,demand,false,request,raster,undefined,undefined,{brief,notes:[]});
  expect(plan()).toMatchObject({addressed:true,unresolved:expect.stringContaining('одна над другой или рядом')});
  for(let y=185;y<776;y++){
    const joint=[540,579,618].some(mark=>Math.abs(y-mark)<=1);
    const color=y<540?113:y<657?joint?45:193:Math.abs(y-704)<3?214:y<704?102:91;
    data.fill(color,(y*width+251)*3,(y*width+409)*3);
  }
  expect(applyScopedCaseworkTopology(saved,demand,false,request)).toHaveProperty('unresolved');
  const implicit=readCaseworkTopologyFeedback('Ящики, которые ты сделал, не соответствуют референсу — это глухие панели.');
  expect(applyScopedCaseworkTopology(saved,implicit,false,request,raster,undefined,undefined,{brief,notes:[]})).toHaveProperty('unresolved');
  const planned=plan();
  if(!('layout' in planned))throw Error(planned.unresolved);
  expect(saved).toEqual(snapshot);
  expect(planned.targets.fronts).toEqual([expect.objectContaining({from:'drawer',to:'fixed',beforeCount:3,afterCount:3,boxes:[[570,675,930,821]]})]);
  expect(planned.layout.blocks[0].faces.filter(f=>f.kind==='fixed').map(f=>f.bbox[1])).toEqual([675,724,773]);
  const candidateSpec=compileFastCasework({layout:planned.layout,brief}).spec;
  const args={beforeSpec,candidateSpec,beforeScene:before,beforeLayout:saved,afterLayout:planned.layout,targets:planned.targets};
  const after=compileScene(mergeCaseworkEdit(args)),oldDrawers=before.motions!.filter(m=>m.kind==='drawer');
  expect(oldDrawers).toHaveLength(3);
  const boxParts=new Set(oldDrawers.flatMap(m=>m.tracks.flatMap(t=>t.partIds)));
  expect(boxParts.size).toBe(18);
  expect(after.panels.some(p=>boxParts.has(p.id))).toBe(false);
  expect(after.panels.filter(p=>p.role==='fixed-fascia'&&p.min[2]===0)).toHaveLength(3);
  expect(after.motions).toEqual(before.motions!.filter(m=>m.kind!=='drawer'));
  expect(after.bounds).toEqual(before.bounds);
  expect(summarizeCaseworkEdit(before,after,planned.targets,request)).toContain('Вместо выдвижных ящиков — 3 глухие панели.');
  const wrongCount=structuredClone(planned.targets);wrongCount.fronts[0].beforeCount=2;
  expect(()=>mergeCaseworkEdit({...args,targets:wrongCount})).toThrow(/все настоящие выдвижные ящики/u);
  const repeat=applyScopedCaseworkTopology(planned.layout,demand,false,request,raster,undefined,undefined,{brief,notes:[]});
  expect('targets' in repeat&&repeat.targets.fronts).toEqual([]);
});

it('просит уточнить раздельные поля для глухих панелей, стоящих рядом в одном отсеке',()=>{
  const layout=source(),brief='Шкаф 1000 × 2100 × 490 мм.';
  layout.blocks[0].faces.splice(4,2,{kind:'fixed',count:3,repeat:'x',bbox:[570,620,930,805]});
  expect(()=>compileFastCasework({layout,brief})).toThrow(expect.objectContaining({code:'MODEL_INVALID',
    facadeRowQuestion:expect.stringContaining('в отдельных полях')}));
});

it('просит разрешение только на найденную пару и продолжает составную правку по обычному «Да»', async()=>{
  const layout=source(),[block]=layout.blocks;
  for(const face of block.faces)if(face.kind==='door'||face.kind==='drawer')face.kind='fixed';
  block.faces[2].kind='fixed';
  const modelText='Шкаф 1000 × 2100 × 490 мм.';
  for(const item of layout.accessories.filter(a=>a.kind==='hooks')){item.kind='light';item.fixture='round-flush';item.projection='flush';}
  layout.accessories=layout.accessories.filter(item=>item.id!=='old-wide-light');
  layout.accessories.find(item=>item.id==='shoe-old')!.use='shoe';
  const raster:TopologyRaster={width:1000,height:1000,data:Buffer.alloc(3_000_000,171)};
  const paint=(left:number,top:number,right:number,bottom:number,color:number)=>{
    for(let y=top;y<bottom;y++)raster.data.fill(color,(y*raster.width+left)*3,(y*raster.width+right)*3);
  };
  paint(309,35,312,970,73);
  paint(301,645,306,968,212);paint(306,645,309,968,92);
  paint(312,645,317,968,212);paint(317,645,321,968,92);
  const view=(await sharp(raster.data,{raw:{width:1000,height:1000,channels:3}}).png().toBuffer()).toString('base64');
  const caseworkSource={layout,brief:modelText,requestText:modelText};
  const current=compileFastCasework(caseworkSource).spec, previousScene=compileScene(current);
  const input={current,previousScene,caseworkSource,images:[{mimeType:'image/png' as const,name:'вид.png',data:view,source:'project' as const}],history:[]};
  const privateRead=async()=>{throw Error('Согласованию закрытий не нужен запрос к модели.');};
  const proposed=await editCaseworkConstruction({...input,text:feedback},privateRead);
  expect(proposed).toMatchObject({kind:'clarify',text:expect.stringContaining('две распашные дверцы'),pendingEdit:{request:feedback}});
  if(proposed?.kind!=='clarify'||!proposed.pendingEdit)throw Error('Ожидалось адресное согласование.');
  expect(block.faces.every(face=>face.kind==='fixed'||face.kind==='open')).toBe(true);
  expect(previousScene.motions??[]).toHaveLength(0);
  const revised=await editCaseworkConstruction({...input,text:'Да.',pendingEdit:proposed.pendingEdit},privateRead);
  if(revised?.kind!=='propose')throw Error(revised?.text??'Потеряно продолжение.');
  const result=compileScene(revised.spec);
  expect(result.motions?.filter(m=>m.kind==='door')).toHaveLength(3);
  expect(result.solids?.filter(p=>p.role==='handle')).toHaveLength(2);
  const low=previousScene.panels.filter(p=>p.role==='fixed-fascia'&&p.id.includes('fixed-band')&&p.max[1]<950);
  expect(low).toHaveLength(2);
  expect(low.map(p=>result.panels.find(q=>q.id===p.id))).toEqual(low);
  const cancelled=await editCaseworkConstruction({...input,text:'Нет.',pendingEdit:proposed.pendingEdit},privateRead);
  expect(cancelled).toMatchObject({kind:'answer',text:'Текущая редакция сохранена.'});
  const protectedLayout=structuredClone(layout);protectedLayout.blocks[0].faces[0].basis='Явно неподвижная панель.';
  const avoid=applyScopedCaseworkTopology(protectedLayout,readCaseworkTopologyFeedback(feedback),true,feedback,raster);
  expect('confirmDoorPair' in avoid).toBe(false);
});

it('выделяет самостоятельную операцию, которую нельзя пропустить в составной поправке',()=>{
  const extra=readCaseworkTopologyFeedback(feedback+' А ещё замени материал обувной полки и просверли отверстие справа.');
  expect(extra.fronts).toHaveLength(2);
  expect(extra.fixtures).toHaveLength(1);
  expect(extra.unhandled).toEqual(['а еще замени материал обувной полки','просверли отверстие справа']);
  const cut=readCaseworkTopologyFeedback('Укороти обувную полку в правой секции. Два крючка на самом деле светильники.');
  expect(cut.shoeAddress?.position.x).toBe('right');
  expect(cut.unhandled).toEqual(['укороти обувную полку в правой секции']);
});

it('передаёт полную смешанную правку общему редактору до изменения хотя бы одной детали',async()=>{
  const current=webSpecSchema.parse({version:1,name:'Шкаф',modules:[{id:'body',name:'Шкаф',width:1000,height:2100,depth:490}],panels:[]});
  const before=structuredClone(current);
  const pass=await editCaseworkConstruction({text:feedback+' Просверли отверстие диаметром 6 мм по центру полки.',
    current,caseworkSource:{layout:source(),brief:'Шкаф'},images:[],history:[]},async()=>{throw Error('Лишний запрос к модели');});
  expect(pass).toBeUndefined();
  expect(current).toEqual(before);
});

it('сообщает фактическое исполнение из сохранённой модели и один раз сверяет прямо оспоренный результат',async()=>{
  const layout=source();
  layout.accessories=layout.accessories.filter(a=>a.id!=='old-wide-light');
  for(const part of layout.accessories.filter(a=>a.kind==='hooks')){
    part.kind='light';part.fixture='round-flush';part.projection='flush';
  }
  const text='Два крючка на самом деле встроенные светильники.';
  const caseworkSource={layout,brief:'Шкаф с нишей и двумя светильниками.'};
  const current=compileFastCasework(caseworkSource).spec,previousScene=compileScene(current);
  const base={text,caseworkSource,current,previousScene,history:[],images:[]};
  let reads=0;
  const read=async()=>{reads++;return layout;};
  const existing=await editCaseworkConstruction(base,read);
  expect(existing).toMatchObject({kind:'answer',text:expect.stringContaining('Светильники с накладкой — 2.')});
  expect(reads).toBe(0);
  const data=(await sharp({create:{width:90,height:130,channels:3,background:'#bbbbbb'}}).png().toBuffer()).toString('base64');
  const dispute=await editCaseworkConstruction({...base,text:text+' Светильники не соответствуют референсу.',
    images:[{mimeType:'image/png',source:'project',name:'ниша.png',data}]},read);
  expect(reads).toBe(1);
  expect(dispute).toMatchObject({kind:'clarify',text:expect.stringContaining('Светильники с накладкой — 2.')});
  const removed=structuredClone(previousScene), cover=removed.solids?.find(part=>part.role==='light-cover');
  expect(cover).toBeDefined();
  removed.solids=removed.solids?.filter(part=>part.id!==cover?.id);
  expect(await editCaseworkConstruction({...base,previousScene:removed},read)).toBeUndefined();
});

it('уточняет адрес неполной команды, не превращая всю нишу в дверное отделение',()=>{
  const old=source();
  const vague=readCaseworkTopologyFeedback('Справа должно быть закрытое отделение с дверцей.');
  expect(applyScopedCaseworkTopology(old,vague,false,'')).toHaveProperty('unresolved');
  expect(old.blocks[0].faces.filter(part=>part.kind==='open')).toHaveLength(4);
});

it('удаляет ложное крепление с верхней дверцы, когда остальные пункты уже отражены на исходном виде',()=>{
  const stored=source(),[block]=stored.blocks;
  const first=block.faces[0],second=block.faces[1],upper=block.faces[2];
  const pair=(bbox:[number,number,number,number])=>({kind:'bar' as const,form:'projecting' as const,sameFinish:true,evidence:'visual' as const,bbox});
  first.pull=pair([302,649,310,968]);second.pull=pair([310,649,318,968]);
  upper.kind='door';upper.finish='front-graphite';upper.pull={kind:'bar',form:'projecting',evidence:'visual',bbox:[298,650,320,970]};
  for(const face of block.faces.filter(f=>f.kind==='drawer')){face.kind='fixed';face.finish='board-oak';}
  for(const hook of stored.accessories.filter(a=>a.kind==='hooks')){hook.kind='light';hook.fixture='round-flush';}
  stored.accessories=stored.accessories.filter(item=>item.id!=='old-wide-light');
  stored.accessories.find(a=>a.id==='shoe-old')!.use='shoe';
  const raster:TopologyRaster={width:960,height:960,data:Buffer.alloc(960*960*3,171)};
  const demand=readCaseworkTopologyFeedback(feedback);
  const result=applyScopedCaseworkTopology(stored,demand,true,feedback,raster);
  if(!('layout' in result))throw Error(result.unresolved);
  expect(result.targets).toEqual({fronts:[],fixtures:[],pulls:[upper.bbox],shoe:[]});
  const after=result.layout.blocks[0].faces;
  expect(after[2]).toEqual({kind:'door',bbox:upper.bbox,finish:'front-graphite'});
  expect(after.slice(0,2)).toEqual([first,second]);
  expect(result.layout.accessories).toEqual(stored.accessories);
  expect(upper.pull).toBeDefined();
});

it('привязывает новую ручку только к указанной верхней левой створке в составной правке',()=>{
  const old=source(), [block]=old.blocks;
  const left={...block.faces[0],bbox:[70,35,310,230] as typeof block.bbox};
  block.faces[0].bbox=[70,230,310,970];block.faces.push(left);
  const read=structuredClone(old);
  for(const face of read.blocks[0].faces.filter(f=>f.kind==='door')){
    face.pull={kind:'bar',form:'projecting',sameFinish:true,bbox:[face.bbox[2]-13,face.bbox[1]+40,face.bbox[2]-3,face.bbox[1]+90]};
  }
  const text='Исправь ручку по фото только у верхней левой дверцы. Два крючка на самом деле встроенные светильники.';
  const demand=readCaseworkTopologyFeedback(text);
  expect(demand.pullAddress).toMatchObject({position:{x:'left',y:'top'},face:'door',single:true});
  const result=applyScopedCaseworkTopology(old,demand,true,text,undefined,read);
  if(!('layout' in result))throw Error(result.unresolved);
  expect(result.targets.pulls).toEqual([left.bbox]);
  expect(result.layout.blocks[0].faces.filter(face=>face.pull).map(face=>face.bbox)).toEqual([left.bbox]);
  expect(result.targets.fixtures[0].count).toBe(2);
});

it('не меняет общий профиль пары и не выбирает неизвестный ящик наугад',()=>{
  const old=source(), [block]=old.blocks;
  block.faces.splice(0,2,{kind:'door',count:2,repeat:'x',bbox:[70,35,570,960]});
  for(const text of ['Поправь ручку только у правой створки по фото. Два крючка на самом деле светильники.',
    'Поправь ручку только у одного ящика. Два крючка на самом деле светильники.']){
    const demand=readCaseworkTopologyFeedback(text);
    expect(demand.pullAddress).toBeDefined();
    expect(applyScopedCaseworkTopology(old,demand,true,text)).toMatchObject({addressed:true});
  }
  expect(old.accessories.filter(a=>a.kind==='hooks')).toHaveLength(2);
});

it('сверяет обувную полку в своей секции, оставляя вторую секцию с её открытыми ячейками',()=>{
  const old=source(),[block]=old.blocks;
  block.faces[0].bbox=[70,35,310,650];
  const opposite=block.faces.push({kind:'fixed',bbox:[70,650,310,805]},
    {kind:'open',bbox:[70,805,310,875]},{kind:'open',bbox:[70,875,310,970]})-3;
  old.accessories.push({id:'left-shoe',parentId:'body',kind:'shelf',use:'shoe',bbox:[70,874,310,877]});
  const read=structuredClone(old);
  read.accessories.push({id:'right-shoe',parentId:'body',kind:'shelf',use:'shoe',bbox:[570,884,930,888]});
  const text='Исправь обувную полку по фото только в правой секции. Два ящика на самом деле неподвижные панели.';
  const demand=readCaseworkTopologyFeedback(text);
  const result=applyScopedCaseworkTopology(old,demand,false,text,undefined,read);
  if(!('layout' in result))throw Error(result.unresolved);
  expect(result.targets.shoe.map(item=>item.id)).toEqual(['shoe-old']);
  expect(result.layout.blocks[0].faces.slice(opposite,opposite+3)).toEqual(block.faces.slice(opposite,opposite+3));
  expect(result.layout.accessories.find(item=>item.id==='left-shoe')).toEqual(old.accessories.find(item=>item.id==='left-shoe'));
});

it('принимает физические масштабы исходника, неподвижную панель и отдельную круглую линзу с одного кадра',()=>{
  const sizes=[{width:1200,height:1600}];
  const read=readPhotoDimensions({role:'assistant',content:JSON.stringify({kind:'cabinet',subject:'Шкаф',sources:[{image:1,role:'appearance'}],
    overview:{image:1,quad:[[100,80],[1020,80],[1020,1480],[100,1480]],framing:'full',pose:'front'},
    cabinet:{faces:[{kind:'door',bbox:[100,80,530,1480],pull:{kind:'bar',form:'projecting',sameFinish:true,bbox:[509,971,524,1470]}},
      {kind:'fixed',bbox:[530,880,1020,1040],basis:'Неподвижная полоса под нишей.'},{kind:'open',bbox:[530,1040,1020,1480]}],
      accessories:[{id:'round',kind:'light',fixture:'round-flush',bbox:[790,395,830,435],projection:'flush'},
        {id:'deck',kind:'shelf',use:'shoe',bbox:[530,1260,1020,1272]}]}})},sizes,'json');
  const observed=asCaseworkPhotoObservation(read,sizes)!;
  expect(observed.blocks[0].faces[0].pull?.sameFinish).toBe(true);
  expect(observed.blocks[0].faces[1]).toMatchObject({kind:'fixed',bbox:[441,550,850,650]});
  expect(observed.accessories.find(item=>item.id==='round')).toMatchObject({fixture:'round-flush',bbox:[658,246,692,272]});
  expect(observed.accessories.find(item=>item.id==='deck')?.use).toBe('shoe');
});
