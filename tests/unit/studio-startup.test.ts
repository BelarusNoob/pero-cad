import {join,resolve} from 'node:path';
import {beforeEach,expect,it,vi} from 'vitest';
import {webConfig} from '../../apps/api/src/web/config.js';
import {startStaging} from '../../studio/server/startup.js';
import {runStudioWorker} from '../../studio/server/worker.js';

const call=vi.hoisted(()=>({
  read:vi.fn(),access:vi.fn(),stat:vi.fn(),loaded:vi.fn(),connect:vi.fn(),
  runners:vi.fn(),joints:vi.fn(),
  query:vi.fn(),close:vi.fn(),run:vi.fn(),ready:vi.fn(),
}));
vi.mock('node:fs/promises',async importOriginal=>({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  readFile:call.read,access:call.access,lstat:call.stat,
}));
vi.mock('pg',()=>({default:{Pool:class{query=call.query;end=call.close;on=vi.fn();}}}));
vi.mock('../../studio/library/files.js',()=>({loadSnapshot:call.loaded}));
vi.mock('../../studio/library/hardware-catalog.js',()=>({loadHardwareCatalog:call.runners}));
vi.mock('../../studio/library/joint-catalog.js',()=>({loadJointCatalog:call.joints}));
vi.mock('../../studio/library/compact.js',()=>({compactLibrary:(snapshot:unknown)=>({snapshot,visual:true})}));
vi.mock('../../studio/provider/go.js',()=>({goBackend:call.connect}));
vi.mock('../../studio/server/worker.js',()=>({runStudioWorker:call.run}));

const env={
  PUBLIC_API_URL:'https://cad-staging.peromebel.by',PERO_STUDIO_ENABLED:'1',
  BAZIS_WEB_INVITES:'alice:fixture,bob:fixture-2', BAZIS_WEB_SYSADMIN_HANDLES:'alice',
  PERO_STUDIO_KERNEL_ID:'sha256:'+'1'.repeat(64),BAZIS_CAD_OBJECT_ROOT:resolve('.tmp/objects'),
  BAZIS_B3D_EXPORTER:resolve('.tmp/exporter'), OPENCODE_GO_API_KEY:'fixture-go',
};
const postgres={host:'postgres',port:5432,database:'cad',user:'fixture',password:'test'};
const reference={manufacturer:'Фабрика',title:'Петля',url:'https://example.test/hinge',summary:'Петля',parameters:{}};
const snapshotId='2'.repeat(64);
const production='https://cad.peromebel.by';
const start=(edits:Partial<typeof env>={},signal=new AbortController().signal)=>
  startStaging({...env,...edits},postgres,signal,call.ready);

beforeEach(()=>{
  vi.resetAllMocks();
  call.query.mockResolvedValue({rowCount:1});
  call.read.mockImplementation(async(path:string)=>{
    if(path.endsWith('-sha256'))throw Object.assign(Error(),{code:'ENOENT'});
    return path.endsWith('snapshot-id')?snapshotId+'\n':JSON.stringify([reference]);
  });
  call.stat.mockResolvedValue({isSocket:()=>true,isDirectory:()=>true,mode:0o700});
  call.loaded.mockResolvedValue({data:{id:snapshotId}});
  call.connect.mockResolvedValue({resolveProfile:vi.fn(),resolver:vi.fn(),tariffAtCall:vi.fn()});
});

it.each([
  [production,'pero-production'],[production+'/','pero-production'],
  [env.PUBLIC_API_URL,'pero-staging'],[env.PUBLIC_API_URL+'/','pero-staging'],
  ['http://127.0.0.1:8787','pero-staging'],['https://localhost:8787','pero-staging'],
])('включает сайт %s со своей очередью только по флагу и с отдельным хранилищем', (url,workspaceId)=>{
  const root=resolve('.tmp/app');
  expect(webConfig(env,root,url).studio).toMatchObject({workspaceId,staticRoot:join(root,'apps/frontend/dist')});
  expect(webConfig({...env,PERO_STUDIO_ENABLED:'0'},root,url).studio).toBeUndefined();
  expect(webConfig({PERO_STUDIO_ENABLED:'1'},root,url).studio).toBeUndefined();
});

it.each([production+'.example.org','http://cad.peromebel.by',production+':8787',
  'https://cad.peromebel.by@other.test',production+'/studio'])('не включает рабочий сайт для %s',url=>{
  expect(webConfig(env,resolve('.tmp/app'),url).studio).toBeUndefined();
});

it('исполнитель рабочего сайта берёт только его очередь, приглашения и подмонтированные каталоги',async()=>{
  const hardware={templates:[]},joints={schemes:[]};
  const hardwareSha='8'.repeat(64),jointSha='7'.repeat(64);
  const folder=resolve('.tmp/production');
  call.read.mockImplementation(async(path:string)=>{
    if(path.endsWith('hardware-sha256'))return hardwareSha+'\n';
    if(path.endsWith('joint-sha256'))return jointSha+'\n';
    if(path.endsWith('snapshot-id'))return snapshotId;
    return JSON.stringify([reference]);
  });
  call.runners.mockResolvedValue(hardware);
  call.joints.mockResolvedValue(joints);
  await start({PUBLIC_API_URL:production+'/',BAZIS_CAD_OBJECT_ROOT:folder,
    BAZIS_WEB_INVITES:'operator:fixture-owner',BAZIS_WEB_SYSADMIN_HANDLES:'operator'});
  expect(call.connect).toHaveBeenCalledExactlyOnceWith('fixture-go');
  expect(call.runners).toHaveBeenCalledWith('/run/pero-designs/hardware-kit',hardwareSha);
  expect(call.joints).toHaveBeenCalledWith('/run/pero-designs/joint-kit',jointSha);
  expect(call.run).toHaveBeenCalledOnce();
  const config=vi.mocked(runStudioWorker).mock.calls[0][0];
  expect(config.workspaceId).toBe('pero-production');
  expect(Array.from(config.team!.invites.keys())).toEqual(['employee:operator']);
  expect(config.team!.systemAdministratorOwners?.has('employee:operator')).toBe(true);
  expect(config.backend).toMatchObject({
    privateArchive:join(folder,'studio-private'),library:{hardware,joints,runners:{hardware}},
    kernel:{runtime:'vm',image:env.PERO_STUDIO_KERNEL_ID,vmSocket:'/run/pero/kernel.sock'},
  });
  expect(call.ready).toHaveBeenCalledOnce();
  expect(call.close).toHaveBeenCalledOnce();
});

it.each([{PERO_STUDIO_ENABLED:'0'},{PUBLIC_API_URL:production,PERO_STUDIO_ENABLED:'0'},
  {PUBLIC_API_URL:production+'.other.test'},{PUBLIC_API_URL:production+'/studio'},
  {PUBLIC_API_URL:'http://cad.peromebel.by'},{PUBLIC_API_URL:production,BAZIS_WEB_INVITES:'',BAZIS_WEB_SYSADMIN_HANDLES:''},
  {PUBLIC_API_URL:'https://cad-staging.peromebel.by.other.test'},{PUBLIC_API_URL:'http://127.0.0.1'},
  {PERO_STUDIO_KERNEL_ID:'latest'},{OPENCODE_GO_API_KEY:''},{BAZIS_WEB_INVITES:''}])(
  'не подключает оплаченную модель без явных настроек сайта %#',async edits=>{
    await expect(start(edits)).rejects.toThrow();
    expect(call.query).not.toHaveBeenCalled();
    expect(call.connect).not.toHaveBeenCalled();
    expect(call.run).not.toHaveBeenCalled();
    expect(call.ready).not.toHaveBeenCalled();
  });

it('не создаёт таблицы и не начинает исполнение без миграции очереди',async()=>{
  call.query.mockResolvedValueOnce({rowCount:0});
  await expect(start()).rejects.toThrow();
  expect(call.query).toHaveBeenCalledTimes(1);
  expect(call.query.mock.calls[0][0]).toMatch(/^SELECT.*studio_dispatch/is);
  expect(call.run).not.toHaveBeenCalled();
  expect(call.ready).not.toHaveBeenCalled();
  expect(call.close).toHaveBeenCalledOnce();
});

it('не сообщает о готовности при недоступном сокете, неправильном справочнике или снимке',async()=>{
  call.stat.mockResolvedValueOnce({isSocket:()=>false});
  await expect(start()).rejects.toThrow();
  call.read.mockResolvedValueOnce(snapshotId).mockResolvedValueOnce('[{}]');
  await expect(start()).rejects.toThrow();
  call.loaded.mockRejectedValueOnce(Error('Снимок не найден'));
  await expect(start()).rejects.toThrow();
  expect(call.connect).not.toHaveBeenCalled();
  expect(call.ready).not.toHaveBeenCalled();
  expect(call.close).toHaveBeenCalledTimes(3);
});

it('запускает только командную очередь со снимком PERO и завершает пул по сигналу',async()=>{
  const stop=new AbortController();
  call.run.mockImplementation(async()=>new Promise<void>(resolve=>{
    stop.signal.addEventListener('abort',()=>resolve(),{once:true});
  }));
  const ready=new Promise<void>(resolve=>call.ready.mockImplementation(()=>resolve()));
  const worker=start({},stop.signal);
  await Promise.race([ready,worker]);
  expect(call.ready).toHaveBeenCalledOnce();
  expect(call.run.mock.invocationCallOrder[0]).toBeLessThan(call.ready.mock.invocationCallOrder[0]);
  expect(call.close).not.toHaveBeenCalled();
  expect(call.loaded).toHaveBeenCalledWith('/run/pero-designs/evaluation',snapshotId);
  expect(call.connect).toHaveBeenCalledWith('fixture-go');
  const config=vi.mocked(runStudioWorker).mock.calls[0][0];
  expect(config.workspaceId).toBe('pero-staging');
  expect(config.team?.systemAdministratorOwners?.has('employee:alice')).toBe(true);
  expect(config.team?.invites.get('employee:alice')).not.toBe('fixture');
  expect(config.team?.invites.size).toBe(2);
  expect(config.backend).toMatchObject({
    privateArchive:join(env.BAZIS_CAD_OBJECT_ROOT,'studio-private'),exporter:env.BAZIS_B3D_EXPORTER,
    library:{snapshot:{data:{id:snapshotId}},visual:true},references:[reference],
    kernel:{runtime:'vm',image:env.PERO_STUDIO_KERNEL_ID,vmSocket:'/run/pero/kernel.sock',timeoutMs:480000},
    providerFor:expect.any(Function),
  });
  if(!('providerFor' in config.backend))throw Error('Нет назначения поставщика.');
  const {providerFor}=config.backend;
  expect(providerFor(config.workspaceId,'employee:alice','deepseek-high').tariffAtCall)
    .toEqual(expect.any(Function));
  expect(()=>providerFor(config.workspaceId,'employee:alice','astra-high')).toThrow();
  expect(config.signal).toBe(stop.signal);
  stop.abort();
  await worker;
  expect(call.close).toHaveBeenCalledOnce();
});

it('включает Astra только для отдельно назначенного пользователя и не переносит тариф Go',async()=>{
  await startStaging({...env,PERO_STUDIO_ASTRA_OWNERS:'alice',PERO_APPROVAL3D_PROFILE_OWNERS:'alice,bob',
    PERO_APPROVAL3D_PROFILES:'openai:gpt-6.3-astra',PERO_APPROVAL3D_OPENAI_BASE_URL:'https://relay.peromebel.by/v1',
    PERO_APPROVAL3D_OPENAI_RELAY_KEY:'fixture-relay',PERO_APPROVAL3D_OPENAI_API_KEY:'fixture-api',
    PERO_APPROVAL3D_OPENAI_MAX_CALLS:'unlimited'},postgres,new AbortController().signal,call.ready);
  const {backend,workspaceId}=vi.mocked(runStudioWorker).mock.calls[0][0];
  if(!('providerFor' in backend))throw Error('Нет назначения поставщика.');
  const provider=backend.providerFor(workspaceId,'employee:alice','astra-high');
  expect(provider.profile.provider).toBe('openai');
  expect(provider.tariffAtCall).toBeUndefined();
  expect(()=>backend.providerFor(workspaceId,'employee:bob','astra-high')).toThrow();
  expect(JSON.stringify(backend)).not.toMatch(/fixture-api|fixture-relay/);
});

it('открывает рабочему процессу только подтверждённую библиотеку фурнитуры',async()=>{
  const digest='9'.repeat(64),runners={templates:[],recheck:vi.fn()};
  call.read.mockImplementation(async(path:string)=>path.endsWith('hardware-sha256')?digest+'\n':
    path.endsWith('snapshot-id')?snapshotId:JSON.stringify([reference]));
  call.runners.mockResolvedValue(runners);
  await start();
  expect(call.runners).toHaveBeenCalledWith('/run/pero-designs/hardware-kit',digest);
  const library=vi.mocked(runStudioWorker).mock.calls[0][0].backend.library;
  expect(library?.hardware).toBe(runners);
  expect(library?.runners?.hardware).toBe(runners);
});

it('недоступная примерка не останавливает создание эскизов и не раскрывает причины доступа',async()=>{
  const message=vi.spyOn(console,'error').mockImplementation(()=>{});
  try{
    call.read.mockImplementation(async(path:string)=>path.endsWith('hardware-sha256')?'1'.repeat(64):
      path.endsWith('snapshot-id')?snapshotId:JSON.stringify([reference]));
    call.runners.mockRejectedValue(Error('private file location'));
    await start();
    expect(call.runners).toHaveBeenCalledOnce();
    expect(vi.mocked(runStudioWorker).mock.calls[0][0].backend.library?.runners).toBeUndefined();
    expect(message).toHaveBeenCalled();
    expect(JSON.stringify(message.mock.calls)).not.toContain('private file location');
  }finally{message.mockRestore();}
});

it('до старта не обращается к провайдеру при завершении процесса',async()=>{
  await expect(start({},AbortSignal.abort())).rejects.toThrow();
  expect(call.connect).not.toHaveBeenCalled();
  expect(call.ready).not.toHaveBeenCalled();
});
