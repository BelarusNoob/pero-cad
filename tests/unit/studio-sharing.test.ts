import {afterEach,expect,it,vi} from 'vitest';
import {directory, updateAccess, visibleMembers} from '../../apps/frontend/src/live/SharingData.js';

const members=[
  {userId:'employee:anya',name:'Анна',role:null},
  {userId:'employee:ivan',name:'Иван Сёмин',role:'editor' as const},
  {userId:'employee:anna',name:'Анна',role:'viewer' as const},
];

afterEach(()=>vi.unstubAllGlobals());

it('показывает вначале коллег с доступом и различает тёзок по идентификатору',()=>{
  expect(visibleMembers(members,'').map(m=>m.role)).toEqual(['editor','viewer',null]);
  expect(visibleMembers(members,' СЕМИН ')).toEqual([members[1]]);
  expect(visibleMembers(members,'анна').map(m=>m.userId)).toEqual(['employee:anna','employee:anya']);
  expect(visibleMembers(members,'anya')).toEqual([members[0]]);
  expect(members[0].role).toBeNull();
});

it('не принимает неизвестные роли и неоднозначные идентификаторы',()=>{
  expect(directory({members:[]})).toEqual([]);
  expect(directory({members})).toEqual(members);
  expect(()=>directory({members:[{...members[0],role:'admin'}]})).toThrow();
  expect(()=>directory({members:[members[0],members[0]]})).toThrow();
  expect(()=>directory({members:[{...members[1],userId:''}]})).toThrow();
});

it.each([[0,'viewer'],[2,'editor'],[1,null]] as const)('сохраняет на сервере права из списка с идентификатором пользователя %i',async(i,role)=>{
  const updated=members.map((m,k)=>i===k?{...m,role}:m);
  const api=vi.fn<typeof fetch>(async()=>Response.json({members:updated}));
  vi.stubGlobal('fetch',api);
  const signal=new AbortController().signal;
  expect(await updateAccess('item',members,members[i].userId,role,signal)).toEqual(updated);
  expect(api).toHaveBeenCalledOnce();
  const [url,opts]=api.mock.calls[0];
  expect(url).toBe('studio-api/items/item/access');
  expect(opts).toMatchObject({method:'POST',signal});
  expect(new Headers(opts?.headers).get('X-Pero-Request')).toBe('1');
  expect(new Headers(opts?.headers).get('content-type')).toBe('application/json');
  expect(JSON.parse(String(opts?.body))).toEqual({userId:members[i].userId,role});
});

it('не отправляет команды для постороннего сотрудника или без изменений',async()=>{
  const api=vi.fn<typeof fetch>();
  vi.stubGlobal('fetch',api);
  await expect(updateAccess('item',members,'other','editor')).rejects.toThrow();
  await expect(updateAccess('item',members,members[0].userId,null)).rejects.toThrow();
  expect(api).not.toHaveBeenCalled();
});

it('не подтверждает изменение, если запись не удалась или вернулась прежняя роль',async()=>{
  const api=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({error:'private'},{status:403}))
    .mockResolvedValueOnce(Response.json({members}));
  vi.stubGlobal('fetch',api);
  await expect(updateAccess('item',members,members[0].userId,'viewer')).rejects.not.toThrow(/private/);
  await expect(updateAccess('item',members,members[0].userId,'viewer')).rejects.toThrow();
});
