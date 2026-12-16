import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompoundPhotoPlan } from '../src/compound-design.js';
import { compileCompoundAssembly, compoundAssemblySchema } from '../src/compound-geometry.js';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import { DEFAULT_WEB_MODEL, goModelLimits } from '../src/model-catalog.js';
import type { WebTurnInput } from '../src/planner.js';
import { withProviderReceipts, type ProviderCallReceipt } from '../src/provider-receipt.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema } from '../src/spec.js';
import { withTurnCheckpoints } from '../src/validated-step-cache.js';

const callModel = vi.hoisted(() => vi.fn<(input: ModelCall) => Promise<ProviderMessage>>());
vi.mock('../src/go.js', () => ({ callModel }));
import { planSemanticRevision } from '../src/semantic-revision-edit.js';

const revision = () => webSpecSchema.parse({version:1,name:'Набор панелей',panels:[
  {id:'upright',name:'Узкая стойка',role:'side',materialId:'board-oak',plane:'xy',uSize:180,vSize:650,thickness:18},
  {id:'display',name:'Белая вставка',role:'front',materialId:'board-white',plane:'xy',uSize:240,vSize:650,thickness:18,x:220},
  {id:'back',name:'Резервный щит',role:'back',materialId:'board-oak',plane:'xy',uSize:320,vSize:650,thickness:18,x:500},
]});
const input = (text: string): WebTurnInput => ({text,current:revision(),images:[],history:[],revisionId:'saved-fixture'});
const part = (id: string) => ({kind:'part',id:id+'/panel'});
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n5sAAAAASUVORK5CYII=';

function decide(decision: unknown, format:'json'|'tool' = 'json') {
  const json = JSON.stringify({decision});
  callModel.mockResolvedValue(format === 'json' ? {role:'assistant',content:json} :
    {role:'assistant',tool_calls:[{id:'revision',type:'function',function:{name:'furniture_plan_revision',arguments:json}}]});
}

beforeEach(() => { callModel.mockReset(); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('Смысловая транзакция правки сохранённой редакции', () => {
  it.each([
    'Узкая стойка ближе к зрителю ещё на 20 мм, а белая вставка пусть будет графитовой.',
    'Хочу, чтобы вставка стала графитовая. Стойка на двадцать миллиметров слишком утоплена.',
  ])('передаёт смысл фразы и применяет точечную правку за один вызов: %s', async (text) => {
    const request = input(text);
    const before = compileScene(request.current!);
    decide({kind:'patch',objectEdits:{requests:[
      {number:1,targets:[part('upright')],actions:['translate']},
      {number:2,targets:[part('display')],actions:['setAppearance']},
    ],operations:[
      {request:1,action:'translate',target:part('upright'),params:{delta:[0,0,-20]}},
      {request:2,action:'setAppearance',target:part('display'),params:{color:'#323636'}},
    ]}});
    const result = await planSemanticRevision(request);
    if (result.kind !== 'propose') throw Error(result.text);
    const scene = compileScene(result.spec);
    expect(scene.panels[0].min[2]).toBe(-20);
    expect(scene.materials.find(material => material.id === scene.panels[1].materialId)?.color).toBe('#323636');
    expect(scene.panels[2]).toEqual(before.panels[2]);
    expect(request.current?.objectEdits).toBeUndefined();
    expect(result.text.split('\n')).toHaveLength(3);
    expect(result.text).toContain('2. Белая вставка — цвет #323636.');
    expect(callModel).toHaveBeenCalledTimes(1);
    const sent = callModel.mock.calls[0][0];
    expect(sent.forceTool).toBeUndefined();
    expect(sent.tools).toEqual([]);
    expect(sent.jsonObject).toBe(true);
    expect(sent.outputValidator?.operation).toBe('furniture_plan_revision');
    expect(sent.retryConnection).toBe(false);
    expect(JSON.stringify(sent.messages)).toContain(text);
  });

  it('принимает один JSON из потока прямого GLM и сохраняет квитанцию проверенной команды', async () => {
    const real = await vi.importActual<typeof import('../src/go.js')>('../src/go.js');
    callModel.mockImplementation(real.callModel);
    vi.stubEnv('OPENCODE_GO_API_KEY','semantic-revision-test');
    const answer = {decision:{kind:'answer',text:'В сохранённой модели три панели.'}};
    const payloads: unknown[] = [];
    vi.stubGlobal('fetch',vi.fn(async (_url:unknown,init:RequestInit) => {
      payloads.push(JSON.parse(String(init.body)));
      const stream = (delta:object,finish_reason:string|null=null) => 'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason}]})+'\n\n';
      return new Response(stream({role:'assistant',reasoning_content:'Смотрю состав сцены.'})+
        stream({content:'{"decision":'})+stream({content:JSON.stringify(answer.decision)+'}'})+stream({},'stop')+'data: [DONE]\n\n',
      {headers:{'content-type':'text/event-stream'}});
    }));
    const receipts:ProviderCallReceipt[] = [];
    const result = await withProviderReceipts(receipt => { receipts.push(receipt); },() =>
      planSemanticRevision({...input('Сколько здесь панелей?'),modelId:DEFAULT_WEB_MODEL}));
    expect(result).toEqual({kind:'answer',text:answer.decision.text});
    expect(payloads).toEqual([expect.objectContaining({tools:[],tool_choice:'auto',response_format:{type:'json_object'},
      reasoning_effort:'max',max_tokens:goModelLimits().output,stream:true})]);
    expect(receipts.filter(receipt => receipt.status === 'completed')).toEqual([expect.objectContaining({
      validation:'command-validated',operation:'furniture_plan_revision',reasoningEffort:'max',
    })]);
  });

  it('оставляет для другой модели единственный структурированный инструмент', async () => {
    const text = 'Три панели.';
    decide({kind:'answer',text},'tool');
    expect(await planSemanticRevision({...input('Сколько здесь панелей?'),modelId:'opencode/deepseek-v4-flash-free'}))
      .toEqual({kind:'answer',text});
    expect(callModel).toHaveBeenCalledTimes(1);
    const sent = callModel.mock.calls[0][0];
    expect(sent.forceTool).toBe('furniture_plan_revision');
    expect(sent.tools).toHaveLength(1);
    expect(sent.jsonObject).toBeUndefined();
    expect(sent.outputValidator).toBeUndefined();
  });

  it('даёт эталону и текущему скриншоту разные подписи, сохраняя вопрос по конкретной грани', async () => {
    const saved = input('Здесь щит должен подходить вплотную.');
    const before = structuredClone(saved.current);
    const question = 'Узкая стойка должна примыкать к торцу вставки или к её лицевой плоскости?';
    const questions = [{question, options:[
      {label:'К торцу',description:'Детали стыкуются боковыми поверхностями.'},
      {label:'К лицевой плоскости',description:'Стойка частично закрывает вставку.'}]}];
    decide({kind:'clarify',missing:'joint',text:question,questions});
    const result = await planSemanticRevision({...saved,revisionSources:true,
      history:[{role:'assistant',text:'Под щитом обсуждаем узкую стойку.'}],
      images:[{name:'reference.png',mimeType:'image/png',data:image,source:'project'},
        {name:'defect.png',mimeType:'image/png',data:image,source:'current'}],
    });
    expect(result).toEqual({kind:'clarify',text:question,questions});
    expect(saved.current).toEqual(before);
    expect(callModel).toHaveBeenCalledTimes(1);
    const user = callModel.mock.calls[0][0].messages[1] as {content: {text?:string;type:string}[]};
    expect(user.content[1].text).toContain('Под щитом обсуждаем узкую стойку.');
    expect(user.content[2].text).toContain('upright/panel');
    expect(user.content[2].text).toContain('board-oak');
    expect(user.content[2].text).not.toContain('editActions');
    expect(user.content[3].text).toContain('reference.png». Исходное утверждённое изображение');
    expect(user.content[4].type).toBe('image_url');
    expect(user.content[5].text).toContain('defect.png». Вложение к текущему сообщению');
    expect(user.content[5].text).toContain('её дефект');
    expect(user.content[6].type).toBe('image_url');
  });

  it('отклоняет изменение вне выбранной поверхности целиком и возвращает ошибку проверки', async () => {
    const current = webSpecSchema.parse({version:1,name:'Шкаф',modules:[
      {id:'case',name:'Корпус',width:600,height:720,depth:380,doors:1},
    ]});
    const before = compileScene(current);
    const front = before.panels.find(row => row.role === 'front')!;
    const resize = {kind:'module',id:'case'};
    decide({kind:'patch',objectEdits:{requests:[
      {number:1,targets:[{kind:'part',id:front.id}],actions:['setAppearance']},
    ],operations:[{request:1,action:'setAppearance',target:resize,params:{color:'#323636'}}]}});
    await expect(planSemanticRevision({...input('У фасада нужен тёмный оттенок.'),current})).rejects.toMatchObject({
      code:'MODEL_INVALID',cadOperation:'furniture_plan_revision',observationIssue:'revision-scope',
      message:expect.stringContaining('Исходная редакция сохранена.'),
    });
    expect(compileScene(current)).toEqual(before);
    expect(callModel).toHaveBeenCalledTimes(1);
  });

  it('исключает уже назначенный материал из геометрии и отчёта', async () => {
    const saved = input('Эта вставка должна оставаться белой, как и была.');
    decide({kind:'patch',objectEdits:{requests:[{number:1,targets:[part('display')],actions:['setMaterial']}],
      operations:[{request:1,action:'setMaterial',target:part('display'),params:{materialId:'board-white'}}]}});
    expect(await planSemanticRevision(saved)).toEqual({kind:'answer',text:'В модели уже установлены указанные параметры.'});
    expect(saved.current?.objectEdits).toBeUndefined();
  });

  it('сохраняет выбор нового изделия за текущим сообщением', async () => {
    const quote = 'Давайте спроектируем вместо этого отдельный открытый стеллаж';
    decide({kind:'new-product',quote});
    expect(await planSemanticRevision(input(quote+'. Ширина 600 мм.'))).toEqual({kind:'new-product',text:quote+'. Ширина 600 мм.'});
    const saved = {...input('В данном изделии нужен открытый отсек.'),history:[{role:'user' as const,text:quote}]};
    await expect(planSemanticRevision(saved)).rejects.toMatchObject({code:'MODEL_INVALID',observationIssue:'revision-plan'});
    expect(saved.current?.objectEdits).toBeUndefined();
    expect(callModel).toHaveBeenCalledTimes(2);
  });

  it('передаёт весь набор из 20 вложений за одно решение', async () => {
    decide({kind:'answer',text:'Сверил порядок секций на приложенных видах.'});
    const images = Array.from({length:20},(_,index) => ({name:'Вид '+(index+1)+'.png',mimeType:'image/png' as const,data:image}));
    const result = await planSemanticRevision({...input('С какой стороны находятся ящики?'),images});
    expect(result.kind).toBe('answer');
    expect(callModel).toHaveBeenCalledTimes(1);
    const user = callModel.mock.calls[0][0].messages[1] as {content: {text?:string;type:string}[]};
    expect(user.content.filter(item => item.type === 'image_url')).toHaveLength(20);
    expect(user.content.at(-2)?.text).toContain('Изображение №20 «Вид 20.png»');
  });

  it('вычисляет проекции центров фасадов в камере подтверждённого исходника', async () => {
    const plan: CompoundPhotoPlan = {sourceHash:'test-source-sha256',input:compoundAssemblySchema.parse({name:'Тумба',nodes:[
      {kind:'casework',id:'case',name:'Тумба',block:{x:0,width:420,height:600,depth:380,bays:[
        {id:'bay',name:'Отсек',width:420,zones:[{id:'row',name:'Ящики',height:600,front:{kind:'drawers',count:2}}]},
      ]}},
    ]}),evidence:{image:1,imageSize:{width:840,height:840},camera:[[1,0,0,0],[0,1,0,0],[0,0,0,1]],
      anchors:[],regions:[],assumptions:[],anchor:{nodeId:'case',face:'front',edge:0,lengthMm:420,quote:'420 мм',from:[0,0],to:[420,0]}}};
    const {spec,scene} = compileCompoundAssembly(plan.input);
    decide({kind:'answer',text:'На модели видны два ящика.'});
    const reference = {name:'source.png',mimeType:'image/png' as const,data:image,contentHash:plan.sourceHash,source:'project' as const};
    const saved = {...input('Какой порядок ящиков на исходном виде?'),current:spec,previousScene:scene,revisionCompound:plan,
      revisionSources:true,images:[reference]};
    await planSemanticRevision(saved);
    const sentIndex = (call: number) => {
      const {content} = callModel.mock.calls[call][0].messages[1] as {content: {text:string}[]};
      return JSON.parse(content[2].text.split('\n').at(-1)!).compound as {frontProjection?:{image:number;centers:{rows:[string,number,number][]}}};
    };
    const projection = sentIndex(0).frontProjection;
    expect(projection?.image).toBe(1);
    expect(projection?.centers.rows).toEqual(scene.panels.filter(row => row.role === 'drawer-front')
      .map(row => [row.id,Math.round((row.min[0]+row.max[0])/2),Math.round((row.min[1]+row.max[1])/2)]));
    await planSemanticRevision({...saved,images:[{...reference,contentHash:'unbound'}]});
    expect(sentIndex(1).frontProjection).toBeUndefined();
  });

  it('подтверждает совпавшую ориентацию по связанному фото без новой редакции', async () => {
    const plan:CompoundPhotoPlan = {sourceHash:'signed-camera',evidence:{image:1,imageSize:{width:900,height:900},
      camera:[[1,0,0,200],[0,1,0,100],[0,0,.001,1]],anchors:[],assumptions:[],
      regions:[{nodeId:'case',kind:'casework',facadeKinds:['door','drawer'],loops:[[[200,100],[620,100],[620,700],[200,700]]]}],
      anchor:{nodeId:'case',face:'front',edge:0,lengthMm:420,quote:'420 мм',from:[200,100],to:[620,100]}},
      input:compoundAssemblySchema.parse({name:'Тумба',nodes:[{kind:'casework',id:'case',name:'Приставная тумба',
        block:{x:0,width:420,height:600,depth:380,bays:[
          {id:'closed',name:'Отделение со створкой',width:210,zones:[{id:'door',name:'Створка',height:600,front:{kind:'doors'}}]},
          {id:'drawers',name:'Выдвижные ящики',width:210,zones:[{id:'stack',name:'Ящики',height:600,front:{kind:'drawers'}}]},
        ]}}]})};
    const {spec,scene} = compileCompoundAssembly(plan.input);
    const saved:WebTurnInput = {...input('Тумба у тебя развёрнута относительно исходника?'),current:spec,previousScene:scene,
      revisionCompound:plan,revisionSources:true,images:[
        {mimeType:'image/png',data:image,source:'project',contentHash:plan.sourceHash,originalReference:true},
        {mimeType:'image/png',data:image,source:'current'},
      ]};
    const check = {request:1,nodeId:'case',image:1,leftToRightBayIds:['closed','drawers']};
    decide({kind:'patch',orientationChecks:[check]});
    const result = await planSemanticRevision(saved);
    expect(result).toEqual({kind:'answer',text:expect.stringContaining('Отделение со створкой, Выдвижные ящики')});
    expect(callModel).toHaveBeenCalledTimes(1);

    decide({kind:'patch',orientationChecks:[{...check,image:2}]});
    await expect(planSemanticRevision(saved)).rejects.toMatchObject({code:'MODEL_INVALID',observationIssue:'revision-orientation'});

    decide({kind:'patch',orientationChecks:[check],compoundEdits:[{request:2,operation:{action:'rotateCasework',nodeId:'case',angleDegrees:180}}]});
    await expect(planSemanticRevision(saved)).rejects.toMatchObject({code:'MODEL_INVALID',observationIssue:'revision-orientation'});
    expect(callModel).toHaveBeenCalledTimes(3);
    expect(compileScene(spec)).toEqual(scene);
  });

  it('повторно проверяет сохранённый план для того же исходника и не переносит его на другую редакцию', async () => {
    const saved = input('Хочу видеть стойку на 20 мм ближе.');
    decide({kind:'patch',objectEdits:{requests:[{number:1,targets:[part('upright')],actions:['translate']}],
      operations:[{request:1,action:'translate',target:part('upright'),params:{delta:[0,0,-20]}}]}});
    const checkpoints = {values:new Map<string, unknown>(),save:vi.fn(async () => {})};
    const run = (request:WebTurnInput) => withTurnCheckpoints(checkpoints,() => planSemanticRevision(request));
    const first = await run(saved);
    expect(first.kind).toBe('propose');
    expect(checkpoints.save).toHaveBeenCalledTimes(2);
    expect(await run({...saved,resume:true})).toEqual(first);
    expect(callModel).toHaveBeenCalledTimes(1);
    await run({...saved,resume:true,revisionId:'other-revision'});
    expect(callModel).toHaveBeenCalledTimes(2);
  });

  it('хранит только проверенный по схеме план и причину отказа и не оплачивает заново тот же неудачный расчёт', async () => {
    const saved = input('Хочу видеть стойку на 20 мм ближе.');
    const decision = {kind:'patch',objectEdits:{requests:[{number:1,targets:[part('upright')],actions:['translate']}],
      operations:[{request:1,action:'translate',target:part('display'),params:{delta:[0,0,-20]}}]}};
    decide(decision);
    const checkpoints = {values:new Map<string,unknown>(),save:vi.fn(async () => {})};
    const run = (request:WebTurnInput) => withTurnCheckpoints(checkpoints,() => planSemanticRevision(request));
    const failure = {code:'MODEL_INVALID',observationIssue:'revision-scope',message:
      'Не удалось подтвердить, что операции для «Узкая стойка» выполняют запрошенные изменения в нужных деталях. Исходная редакция сохранена.'};
    await expect(run(saved)).rejects.toMatchObject(failure);
    expect([...checkpoints.values.values()]).toEqual([{decision,state:'rejected',generation:0,rejection:{kind:'scope'}}]);
    await expect(run({...saved,resume:true})).rejects.toMatchObject(failure);
    expect(callModel).toHaveBeenCalledTimes(1);

    const replay = {...saved,resume:true,revisionRetryGeneration:1};
    decide({...decision,objectEdits:{...decision.objectEdits,
      operations:[{...decision.objectEdits.operations[0],target:part('upright')}]}});
    const adjusted = await run(replay);
    if (adjusted.kind !== 'propose') throw Error(adjusted.text);
    expect(compileScene(adjusted.spec).panels[0].min[2]).toBe(-20);
    expect(callModel).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(callModel.mock.calls[1][0].messages)).toContain('Повтор того же запроса к той же редакции');
    expect(saved.current?.objectEdits).toBeUndefined();
  });

  it('не сохраняет и не применяет ответ, который не соответствует схеме правки', async () => {
    const saved = input('Хочу видеть стойку на 20 мм ближе.');
    decide({kind:'patch',objectEdits:{requests:[{number:1,targets:[part('upright')],actions:['translate']}],
      operations:[{request:1,action:'translate',target:part('upright'),params:{delta:'на двадцать миллиметров'}}]}});
    const checkpoints = {values:new Map<string,unknown>(),save:vi.fn(async () => {})};
    const result = withTurnCheckpoints(checkpoints,() => planSemanticRevision(saved));
    await expect(result).rejects.toMatchObject({code:'MODEL_INVALID',observationIssue:'revision-plan',
      message:'Модель не вернула проверяемый план правки по текущему сообщению. Исходная редакция сохранена.'});
    expect(checkpoints.save).not.toHaveBeenCalled();
    expect(callModel).toHaveBeenCalledTimes(1);
  });

  it('сообщает об отклонённом стыке по названиям деталей и измеренному расхождению', async () => {
    const panel = (id:string,name:string,plane:'xy'|'xz',y:number,vSize:number) => ({kind:'panel',id,name,
      panel:{plane,y,uSize:100,vSize,thickness:18,materialId:'board-oak'}});
    const plan:CompoundPhotoPlan = {sourceHash:'source-image',input:compoundAssemblySchema.parse({name:'Подстолье',nodes:[
      panel('rib-01','Ребро жёсткости','xy',0,100),panel('support-02','Верхняя декоративная опора','xy',100,50),
      panel('worktop-03','Столешница','xz',150,18),
    ],relations:[{kind:'contact',lowerId:'rib-01',upperId:'support-02'},{kind:'contact',lowerId:'support-02',upperId:'worktop-03'}]}),
      evidence:{image:1,imageSize:{width:200,height:200},camera:[[1,0,0,0],[0,1,0,0],[0,0,0,1]],
        anchors:[],regions:[],assumptions:[],anchor:{nodeId:'worktop-03',face:'top',edge:0,lengthMm:100,quote:'100 мм',from:[0,0],to:[100,0]}}};
    const {spec,scene} = compileCompoundAssembly(plan.input);
    decide({kind:'patch',compoundEdits:[{request:1,operation:{action:'fitMemberToFaces',nodeId:'rib-01',scope:'selectedNode',
      constraints:[{kind:'contact',axis:'y',side:'max',targetId:'worktop-03',targetSide:'min'}]}}]});
    const result = planSemanticRevision({...input('Подними именно эту деталь ребра до столешницы.'),current:spec,previousScene:scene,revisionCompound:plan});
    await expect(result).rejects.toMatchObject({code:'MODEL_INVALID',observationIssue:'revision-contact',message:
      'Предложенная правка не прошла проверку стыка между «Ребро жёсткости» и «Верхняя декоративная опора». ' +
      'Контактные поверхности расходятся по высоте на 50 мм. Этот стык должен сохраниться при подгонке. Исходная редакция сохранена.'});
    expect(compileScene(spec)).toEqual(scene);
    expect(callModel).toHaveBeenCalledTimes(1);
  });
});
