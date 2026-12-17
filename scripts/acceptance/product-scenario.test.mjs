import test from 'node:test';
import assert from 'node:assert/strict';
import { productSteps, classifyTrial, verifyRequest } from './product-scenario.mjs';

const file={path:'a.png',type:'image/png',sha256:'2'.repeat(64)};
import * as checks from './product-scenario.mjs';
const fixture={prompt:'По эскизу',files:[file],expected:{answer:'секрет'},replies:[{text:'600 мм'}],
  refinements:[{text:'Уточнение',files:[file],allowed:['side']}],edits:[{text:'Правка',expected:{answer:'секрет'}}]};

test('В чат попадают только реплики и файлы, без разметки эталона и правил изменений',()=>{
  assert.deepEqual(productSteps(fixture),[
    {instruction:'По эскизу',files:[file],answers:['600 мм']},
    {instruction:'Уточнение',files:[file],answers:[]},
    {instruction:'Правка',files:[],answers:[]},
  ]);
  assert.throws(()=>productSteps({...fixture,replies:[{button:'Подтверждаю'}]}));
  assert.throws(()=>productSteps({...fixture,edits:[{text:'  '}]}));
  assert.throws(()=>productSteps({...fixture,files:[{...file,path:'../a.png'}]}));
});

test('Запросы строго привязаны к исходному тексту, профилю и отключённому поиску',()=>{
  const profile={model:'example',effort:'low'};
  const sent={instruction:'По эскизу',useExamples:false,profile};
  const response={inferences:[{modelId:'example'}]};
  const check=(patch={},body=response)=>verifyRequest({...sent,...patch},body,'По эскизу',profile);
  check();
  assert.throws(()=>check({useExamples:true}));
  assert.throws(()=>check({instruction:'Правка'}));
  assert.throws(()=>check({reuse:{id:'a'}}));
  assert.throws(()=>check({},{}));
  assert.throws(()=>check({},{...response,matches:[{}]}));
  assert.throws(()=>check({},{inferences:[{modelId:'other'}]}));
});

test('Структурная сверка не закрывает непроверенную конструкцию, правки и нативный БАЗИС',()=>{
  const rev={structural:true,readback:true,model:{modelStatus:'checked'},visual:{verdict:'match'}};
  const row={errors:[],originalPreserved:true,artifacts:[rev,{...rev,changes:{altered:1}}]};
  assert.equal(classifyTrial(row,2),'structural');
  assert.equal(classifyTrial(row,3),'incomplete');
  assert.equal(classifyTrial({...row,errors:['changed-outside-scope']},2),'differences');
  assert.equal(classifyTrial({...row,originalPreserved:false},2),'differences');
  assert.equal(classifyTrial({...row,artifacts:[rev]},1),'edit-required');
  assert.equal(classifyTrial({...row,artifacts:[rev,rev]},2),'edit-required');
  assert.equal(classifyTrial({...row,artifacts:[{...rev,visual:{verdict:'review'}},row.artifacts[1]]},2),'review');
  assert.equal(classifyTrial({...row,artifacts:[{...rev,model:{modelStatus:'review'}},row.artifacts[1]]},2),'review');
  assert.equal(classifyTrial({...row,artifacts:[{...rev,readback:false},rev]},2),'differences');
  const pending={readback:true,structural:'intermediate',model:{modelStatus:'review'},visual:{verdict:'uncertain'}};
  assert.equal(classifyTrial({...row,artifacts:[pending,row.artifacts[1]]},2,1),'structural');
  assert.equal(classifyTrial({...row,artifacts:[pending,row.artifacts[1]]},2,0),'differences');
  assert.equal(classifyTrial({...row,artifacts:[{...pending,readback:false},row.artifacts[1]]},2,1),'differences');
  assert.equal(classifyTrial({...row,artifacts:[pending,row.artifacts[1]]},2,2),'incomplete');
});

test('Признак с дополнительного фото впервые проверяется после соответствующего уточнения',()=>{
  assert.equal(checks.expectedAt(fixture,0),undefined);
  assert.equal(checks.expectedAt(fixture,1),fixture.expected);
  assert.equal(checks.expectedAt(fixture,2),fixture.edits[0].expected);
  assert.equal(checks.expectedAt({...fixture,refinements:[]},0),fixture.expected);
  const first={rules:['корпус']};
  assert.equal(checks.expectedAt({...fixture,initialExpected:first},0),first);
});

test('Для staging обязательны совпадающие измерения работающего контейнера до и после опыта',()=>{
  const revision='b'.repeat(40);
  const before={revision,digest:'sha256:'+'1'.repeat(64),startedAt:'2026-12-17T01:10:00.000Z',observed:'2026-12-17T01:11:00.000Z'};
  const after={...before,observed:'2026-12-17T01:13:00.000Z'};
  const trial={base:'https://cad-staging.peromebel.by',revision,startedAt:'2026-12-17T01:12:00.000Z',elapsedMs:500,before,after};
  checks.verifyDeployment(trial);
  for(const patch of [{before:undefined},{after:undefined},{revision:'f'.repeat(40)},
    {after:{...after,digest:'sha256:'+'2'.repeat(64)}},{after:{...after,startedAt:before.observed}},{elapsedMs:90000}]){
    assert.throws(()=>checks.verifyDeployment({...trial,...patch}));
  }
});

test('Бюджет повторного прогона не допускает неизвестной квоты и не отменяет резерв подписки',()=>{
  const usage={rolling:{percent:81},weekly:{percent:24},monthly:{percent:31}};
  assert.equal(checks.withinQuota(usage),false);
  assert.equal(checks.withinQuota(usage,90),true);
  assert.equal(checks.withinQuota(usage,100),false);
  assert.equal(checks.withinQuota({...usage,monthly:{percent:90}},90),false);
  assert.equal(checks.withinQuota({rolling:{percent:8}},90),false);
  assert.equal(checks.withinQuota(undefined),false);
});

test('Предложение с нерешённым вопросом проверяется как уточнение без применения',()=>{
  const pendingQuestion={kind:'clarify',message:'Выберите конструкцию.'};
  const body={kind:'proposal',id:'p'};
  assert.equal(checks.proposalDecision({...body,pendingQuestion}),pendingQuestion);
  assert.equal(checks.proposalDecision(body),body);
  assert.throws(()=>checks.proposalDecision({...body,pendingQuestion:body}));
});

test('Для контрольной правки без архивного продолжения цель выбирается только из готовой сцены',()=>{
  const scene={panels:[{id:'piece-a.1/panel',materialId:'oak'},{id:'other',materialId:'oak'}],
    materials:[{id:'oak',color:'#ffffff'}]};
  const probe=checks.finishProbe(scene);
  assert.ok(probe.instruction.includes('piece-a.1/panel'));
  assert.equal(new RegExp(probe.allowed[0].id).test('piece-aX1/panel'),false);
  assert.equal(new RegExp(probe.allowed[0].id).test('piece-a.1/panel'),true);
  assert.deepEqual(probe.allowed[0].fields,['materialId']);
  assert.equal(probe.expected.rules[0].count,1);
  assert.notEqual(probe.expected.rules[0].color,scene.materials[0].color);
  assert.equal(checks.finishProbe({panels:[]}),undefined);
  assert.equal(checks.finishProbe({panels:[{id:'bad\nname'}]}),undefined);
});

test('При уточнениях продолжает только полностью зафиксированный исходный диалог',async()=>{
  const {createHash}=await import('node:crypto');
  const seal=x=>createHash('sha256').update(x).digest('hex');
  const item={prompt:'Шкаф',files:[],edits:[{text:'Добавить полку'}],archivedTurns:[seal('Шкаф'),seal('Добавить полку')]};
  assert.equal(productSteps(item).length,2);
  assert.throws(()=>productSteps({...item,prompt:'Другой шкаф'}));
  assert.throws(()=>productSteps({...item,edits:[]}));
  assert.throws(()=>productSteps({...item,edits:[{text:'Подтверждаю'}]}));
  assert.throws(()=>productSteps({...item,replies:[{text:'Уточнение'}]}));
});

test('Контрольная перекраска не скрывает изменение общего материала за прежним id соседа',()=>{
  const oak={id:'oak',color:'#ffffff',thickness:18};
  const before={panels:[{id:'p',materialId:'oak'},{id:'q',materialId:'oak'}],materials:[oak]};
  const after={panels:[{id:'p',materialId:'new'},{id:'q',materialId:'oak'}],
    materials:[{...oak,id:'new',color:'#536b62'},oak]};
  assert.equal(checks.verifyFinishProbe(before,after).preserved,1);
  for(const patch of [{color:'#222222'},{thickness:22},{texture:{image:'new'}}]){
    const changed={...after,materials:[after.materials[0],{...oak,...patch}]};
    assert.throws(()=>checks.verifyFinishProbe(before,changed));
  }
});
