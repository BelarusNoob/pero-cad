import { expect, it, vi } from 'vitest';
import { AssistantMessageEventStream, type AssistantMessage, type Context, type Model, type Api } from '@earendil-works/pi-ai';
import { createDesigner, type Progress } from '../../studio/agent/loop.js';
import {inheritJointLayout,updateJointLayout} from '../../studio/agent/joint-tools.js';
import type { Workspace } from '../../studio/agent/workspace.js';
import type {Library} from '../../studio/library/tools.js';

const model:Model<Api> = {id:'test',provider:'private',api:'openai-responses',baseUrl:'https://example.test',
  name:'Test',reasoning:true,contextWindow:10000,maxTokens:4000,input:['text','image'],
  cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};

type Call = [string, Record<string,unknown>];
function fixture(sequence:(Call|string)[],library?:Library,onTrial?:()=>void) {
  const contexts:Context[]=[];
  const streamFn=(_model:Model<Api>,context:Context)=>{
    const stream=new AssistantMessageEventStream();
    contexts.push(structuredClone(context));
    const action=sequence.shift() ?? 'Конец';
    const reason=typeof action==='string'?'stop':'toolUse';
    const msg:AssistantMessage={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:1,
      stopReason:reason,usage:{cacheRead:0,cacheWrite:0,input:0,output:0,totalTokens:0,cost:model.cost as AssistantMessage['usage']['cost']},
      content:typeof action==='string'?[{type:'text',text:action}]:[
        {type:'thinking',thinking:'внутренняя запись'},
        {type:'toolCall',id:'call_'+contexts.length,name:action[0],arguments:action[1] as never},
      ]};
    stream.push({type:'start',partial:msg});
    stream.push({type:'done',reason,message:msg});
    stream.end();
    return stream;
  };
  let width=0;
  const build=vi.fn(async ({params}:{params:{w:number}})=>{
    width=params.w;
    return {id:'rev'+width,program:{source:'private-code',params},artifact:{glb:Buffer.from('glb')}};
  });
  const workspace={
    build,inspect:()=>({id:'rev'+width}),measure:(ids:string[])=>({ids,width}),
    review:({offset}:{offset:number})=>({coverage:'partial',offset,total:12,findings:[{partIds:['rib','wall'],volumeMm3:142}]}),
    contacts:({axis,ids}:{axis:string;ids:string[]})=>({coverage:'checked',pairs:[{axis,partIds:ids,areaMm2:1280}]}),
    motion:({ids}:{ids:string[]})=>({coverage:'partial',findings:[{partIds:ids,fraction:.421,volumeMm3:340}]}),
    drawer:(selection:Record<string,string>)=>({selection,opening:{leftGapMm:11.5,rightGapMm:12.5}}),
    get current(){return width?{id:'rev'+width,program:{source:'private-code'},artifact:{glb:Buffer.from('glb'),hashes:{b3d:'a'.repeat(64)},scene:{panels:[],materials:[]}}}:undefined;},
  } as unknown as Workspace;
  const updates:Progress[]=[];
  const render=vi.fn(async()=>Buffer.from('png'));
  const api=createDesigner({provider:{model,streamFn},workspace,library,render,onTrial,onProgress:event=>{updates.push(event);}});
  return {api,build,render,updates,contexts};
}

it('передаёт фото без подписи в Pi, результат измерения и вид возвращаются в цикл, правка не требует повторения программы',async()=>{
  const {api,build,contexts,updates,render}=fixture([
    ['build_model',{source:'private-code',params:{w:520}}],
    ['measure',{ids:['lid']}],['build_model',{params:{w:555},base:'rev520'}],
    ['render_view',{view:'top'}],'Проверил новую ширину.',
  ]);
  const image={type:'image',mimeType:'image/png',data:'AAEC'} as const;
  await api.prompt({role:'user',timestamp:1,content:[image]});
  expect(contexts).toHaveLength(5);
  expect(contexts[0].messages.at(-1)?.content).toEqual([image]);
  expect(build).toHaveBeenCalledTimes(2);
  expect(build.mock.calls[1][0]).toEqual({params:{w:555},base:'rev520'});
  expect(JSON.stringify(contexts[2].messages.at(-1))).toContain('520');
  expect(render).toHaveBeenCalledOnce();
  expect(contexts[4].messages.at(-1)?.content).toEqual(expect.arrayContaining([
    {type:'image',mimeType:'image/png',data:Buffer.from('png').toString('base64')},
  ]));
  expect(JSON.stringify(updates)).not.toMatch(/внутренняя запись|private-code|AAEC/);
  expect(updates.filter(e=>e.type==='tool_start')).toHaveLength(4);
  expect(api.state.messages.at(-1)?.content).toEqual([{type:'text',text:'Проверил новую ширину.'}]);
});

it('агент запрашивает следующие пары и пересобирает после замечаний без нового сообщения человека',async()=>{
  const {api,contexts,build,updates}=fixture([
    ['build_model',{source:'private-code',params:{w:520}}],
    ['review_geometry',{offset:6,ids:['wall']}],
    ['build_model',{params:{w:500},base:'rev520'}],'Скорректировал стык.',
  ]);
  await api.prompt('Проверь, как встаёт полка');
  expect(JSON.stringify(contexts[2].messages.at(-1))).toContain('142');
  expect(build).toHaveBeenCalledTimes(2);
  expect(updates).toContainEqual(expect.objectContaining({type:'tool_end',tool:'review_geometry',ok:true}));
});

it('сверяет реальные опорные площади выбранной панели по отдельному запросу модели',async()=>{
  const {api,contexts,updates}=fixture([['measure_contacts',{ids:['lid'],axis:'y'}],'Проверил.']);
  await api.prompt('Проверь, как опирается верх');
  expect(JSON.stringify(contexts[1].messages.at(-1))).toContain('1280');
  expect(updates).toContainEqual(expect.objectContaining({type:'tool_end',tool:'measure_contacts',ok:true}));
});

it('агент запрашивает промежуточную позу и находит место столкновения',async()=>{
  const {api,contexts,updates}=fixture([['review_motion',{ids:['lid','face']}],'Проверил.']);
  await api.prompt('Дверца мешает ящику?');
  expect(JSON.stringify(contexts[1].messages.at(-1))).toContain('0.421');
  expect(updates).toContainEqual(expect.objectContaining({type:'tool_end',tool:'review_motion',ok:true}));
});

it('передаёт в проверку ящика выбранные агентом роли без разбора слов сотрудника',async()=>{
  const {api,contexts,updates}=fixture([['inspect_drawer',{leftSide:'a',rightSide:'b',rear:'k',leftSupport:'p'}],'Измерил.']);
  await api.prompt('Тут поместится механизм?');
  const result=JSON.stringify(contexts[1].messages.at(-1));
  expect(result).toContain('11.5');
  expect(result).toContain('leftSupport');
  expect(updates).toContainEqual(expect.objectContaining({type:'tool_end',tool:'inspect_drawer',ok:true}));
});

it('спрашивает о доступных парах без изменения модели и не получает закрытые файлы',async()=>{
  const privateData='PRIVATE_CATALOG_PATH';
  const recheck=vi.fn(async()=>{});
  const lib={snapshot:{data:{}},runners:{templates:[{
    maker:'Производитель',article:'RX-2',nominalMm:470,box:{depthMm:457},privateData,
  }],recheck}} as unknown as Library;
  const {api,contexts,build}=fixture([['runner_catalog',{}],'Сравню подходящие длины.'],lib);
  await api.prompt('Какие есть направляющие?');
  const reply=JSON.stringify(contexts[1].messages.at(-1));
  expect(reply).toContain('RX-2');
  expect(reply).toContain('457');
  expect(reply).not.toContain(privateData);
  expect(build).not.toHaveBeenCalled();
  expect(recheck).toHaveBeenCalledOnce();
  expect(api.state.tools?.some(t=>t.name==='assess_runner')).toBe(true);
  expect(api.state.tools?.find(t=>t.name==='assess_runner')?.parameters.properties).toHaveProperty('action');
  expect(api.state.systemPrompt).toContain('assemble');
});

it('сохраняет порядок отступов только у прежних пар и позволяет явно заменить его',()=>{
  const old={face:'a',edge:'b',scheme:'S4',cup:'y+' as const};
  const turn={...old,cup:'y-' as const};
  const [same,other]=inheritJointLayout([turn,{...turn,edge:'c'}],[old]);
  expect(same.anchorCup).toBe('y+');
  expect(other.anchorCup).toBe('y-');
  expect(inheritJointLayout([turn],[same])[0].anchorCup).toBe('y+');
  expect(inheritJointLayout([{...turn,layout:'reset'}],[same])[0].anchorCup).toBe('y-');
  expect(inheritJointLayout([{...turn,scheme:'S5'}],[same])[0].anchorCup).toBe('y-');
});

it('сохраняет остальные стыки, последовательность и прежние привязки при точечной правке',()=>{
  const a={face:'a',edge:'b',scheme:'S1',cup:'y+' as const,anchorCup:'y-' as const};
  const b={face:'c',edge:'d',scheme:'S2',cup:'x+' as const};
  const change={...b,cup:'x-' as const};
  expect(updateJointLayout([change],[a,b])).toEqual([a,{...change,anchorCup:'x+'}]);
  expect(updateJointLayout([],[a,b])).toEqual([a,b]);
  expect(()=>updateJointLayout([change],[])).toThrow(/раскладк/);
  expect(()=>updateJointLayout([{...change,edge:'чужая'}],[a,b])).toThrow(/стык/);
  expect(()=>updateJointLayout([b,change],[a,b])).toThrow();
  expect(()=>updateJointLayout([b],[b,b])).toThrow();
});

it('открывает библиотеку разных видов, не раскрывает файлы и разрешает точную идентификацию по производителю',async()=>{
  const recheck=vi.fn(async()=>{});
  const profile={maker:'Фабрика',hardwareId:'demo-1',article:'S/400',notes:['Специальное основание'],box:{depthMm:389}};
  const lib={snapshot:{data:{}},runners:{templates:[profile,{...profile,maker:'Вторая',hardwareId:'demo-2'}],recheck},
    hardware:{templates:[{id:'other',title:'Другая деталь',fit:{thicknessMm:17},article:'55',maker:'А',notes:[]}],recheck,private:'SECRET_FILE'}} as unknown as Library;
  const {api,contexts}=fixture([['hardware_catalog',{}],['runner_catalog',{}],
    ['assess_runner',{article:'S/400',maker:'Вторая',drawers:[]}],'Проверю образец.'],lib);
  await api.prompt('Какой есть вариант?');
  expect(api.state.tools?.some(t=>t.name==='mount_hardware')).toBe(true);
  expect(JSON.stringify(contexts[1].messages.at(-1))).toContain('Другая деталь');
  expect(JSON.stringify(contexts[1])).not.toContain('SECRET_FILE');
  expect(JSON.stringify(contexts[2].messages.at(-1))).toContain('Специальное основание');
  expect(JSON.stringify(contexts[3].messages.at(-1))).toContain('хотя бы одного короба');
  expect(JSON.stringify(contexts[2].messages.at(-1))).not.toContain('Смещение клипс');
});

it('даёт агенту подобрать соединитель по карточкам, оставляет комплект и исходные артикулы в разных полях',async()=>{
  const recheck=vi.fn(async()=>{});
  const lib={snapshot:{data:{}},joints:{templates:[{
    id:'S1',faceMm:16,edgeMm:18,owners:2,axes:4,cupOnPositiveY:false,
    hardware:[{name:'Шкант',article:'0201',bores:[],placements:[{anchor:'start',offsetMm:35}]}],
  }],recheck}} as unknown as Library;
  const {api,contexts}=fixture([['joint_catalog',{}],'Проверю образец.'],lib);
  await api.prompt('Закрепи полку, чтобы снаружи ничего не было видно');
  expect(api.state.tools?.some(t=>t.name==='join_panels')).toBe(true);
  expect(JSON.stringify(contexts[1].messages.at(-1))).toContain('Шкант');
  expect(recheck).toHaveBeenCalledOnce();
  expect(api.state.systemPrompt).toContain('join_panels');
});

it('убирает прежний файл даже при ошибке артикула следующей установки, при сравнении оставляет его на месте',async()=>{
  const onTrial=vi.fn();
  const runners={templates:[],recheck:async()=>{}};
  const library={snapshot:{data:{}},runners} as unknown as Library;
  const {api}=fixture([['assess_runner',{article:'oops',drawers:[],action:'compare'}],
    ['assess_runner',{article:'oops',drawers:[],action:'assemble'}],'Перепроверю.'],library,onTrial);
  await api.prompt('Поменяй направляющие');
  expect(onTrial).toHaveBeenCalledTimes(1);
  expect(onTrial).toHaveBeenCalledWith(undefined);
});

it('при повреждении комплекта агент получает понятную ошибку без имени файла',async()=>{
  const library={snapshot:{data:{}},runners:{templates:[],recheck:async()=>{throw Error('PRIVATE_CATALOG_PATH');}}} as unknown as Library;
  const {api,contexts}=fixture([['runner_catalog',{}],'Нет подтверждения.'],library);
  await api.prompt('Как собрать ящик?');
  const reply=JSON.stringify(contexts[1].messages.at(-1));
  expect(reply).toMatch(/подтвердить комплект/);
  expect(reply).not.toContain('PRIVATE_CATALOG_PATH');
});

it('обычное сообщение без команд остаётся целым, уточнение не запускает сборку',async()=>{
  const {api,build,contexts}=fixture(['Какая нужна высота?','Принял.']);
  const input='Мне сюда что-нибудь из светлого дерева. Над краем есть скос, ручек не хочу.';
  await api.prompt(input);
  await api.prompt('Высота 765 мм. И пусть верх будет синим.');
  expect(JSON.stringify(contexts[1].messages)).toContain(input);
  expect(JSON.stringify(contexts[1].messages)).toContain('Какая нужна высота?');
  expect(JSON.stringify(contexts[1].messages)).toContain('И пусть верх будет синим.');
  expect(build).not.toHaveBeenCalled();
});
