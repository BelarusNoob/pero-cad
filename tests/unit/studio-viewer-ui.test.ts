import {createElement as h} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {afterEach,expect,it,vi} from 'vitest';
import {createWork} from '../../apps/frontend/src/app/data/work.js';
import {ViewerStart,ViewerMessage,RenderFailure} from '../../apps/frontend/src/app/work/Viewer.js';

const noop=()=>{};
const setup=()=>createWork({id:'local',fresh:true,narrow:()=>false,viewer:()=>true,capture:()=>undefined,
  profile:()=>'',historyState:()=>null,onReadOnly:noop,onSessionLost:noop,onAccessLost:noop});
afterEach(()=>vi.unstubAllGlobals());

it('показывает лимит, объясняет статичный просмотр и даёт отменить, выбрать другой файл или повторить',()=>{
  const start=renderToStaticMarkup(h(ViewerStart,{choose:noop,browse:noop}));
  for(const s of ['250 МиБ','Перетащите','B3D','SKP','статич'])expect(start).toContain(s);
  const reading=renderToStaticMarkup(h(ViewerMessage,{reading:true,error:'',cancel:noop,choose:noop,close:noop}));
  expect(reading).toContain('Отменить');
  expect(reading).not.toContain('Повторить');
  const error=renderToStaticMarkup(h(ViewerMessage,{reading:false,error:'Ошибка',retry:noop,cancel:noop,choose:noop,close:noop}));
  for(const s of ['Ошибка','Другой файл','Повторить'])expect(error).toContain(s);
  const failed=renderToStaticMarkup(h(RenderFailure,{webgl:true,retry:noop}));
  expect(failed).toContain('WebGL 2');
  expect(failed).toContain('Повторить');
});

it('не отправляет неподдерживаемые, пустые и слишком большие файлы, не приписывает движения SKP',async()=>{
  const work=setup();
  const request=vi.fn(async()=>new Response(JSON.stringify({sourceFormat:'skp',motions:[{id:'door'}],glb:'AA==',
    parts:[{id:'p',sourceId:'p'}],bounds:{min:[0,0,0],max:[1,1,1]},issues:['Замечание'],sha256:'f'.repeat(64),title:'Стол'})));
  vi.stubGlobal('fetch',request);
  for(const file of [new File(['test'],'model.png'),new File([],'empty.skp'),{name:'large.b3d',size:250*1024*1024+1} as File]){
    await work.upload(file);
    expect(work.state.get().importError).toBeTruthy();
  }
  expect(request).not.toHaveBeenCalled();
  await work.upload(new File(['test'],'Образец.SKP'));
  expect(request).toHaveBeenCalledTimes(1);
  expect(work.state.get().imported).toMatchObject({title:'Образец',motions:[],issues:['Замечание']});
});
it('после отмены поздняя модель не подменяет результат следующего открытия',async()=>{
  const work=setup();
  let resolve!:(result:Response)=>void;
  vi.stubGlobal('fetch',vi.fn().mockImplementationOnce(()=>new Promise<Response>(r=>{resolve=r}))
    .mockResolvedValueOnce(new Response('{}',{status:422})));
  const late=work.upload(new File(['test'],'old.b3d'));
  work.cancelUpload();
  await work.upload(new File(['test'],'broken.b3d'));
  resolve(new Response(JSON.stringify({sourceFormat:'b3d',title:'Прежняя версия'})));
  await late;
  expect(work.state.get().importing).toBe(false);
  expect(work.state.get().imported).toBeUndefined();
  expect(work.state.get().importError).toContain('B3D');
});
