import {afterEach, describe, expect, it, vi} from 'vitest';
import {enterStudio, leaveStudio} from '../../apps/frontend/src/live/invitation.js';

describe('Вход по приглашению в студию',()=>{
  afterEach(()=>{vi.unstubAllGlobals();});
  const successful=()=>Response.json({authenticated:true,demoSession:false});

  it('передаёт только код в теле запроса штатному серверу и использует cookie текущего сайта',async()=>{
    const api=vi.fn<typeof fetch>(async()=>successful());
    vi.stubGlobal('fetch',api);
    await enterStudio('   test-invite  ');
    expect(api).toHaveBeenCalledTimes(1);
    expect(api).toHaveBeenCalledWith('/api/web/session',expect.objectContaining({
      method:'POST',credentials:'same-origin',redirect:'error',cache:'no-store',
      headers:expect.objectContaining({'Content-Type':'application/json','X-Pero-Request':'1'}),
      body:JSON.stringify({token:'test-invite'}),
    }));
  });

  it('не отправляет пустую форму',async()=>{
    const api=vi.fn();
    vi.stubGlobal('fetch',api);
    await expect(enterStudio(' ')).rejects.toThrow('Введите код');
    expect(api).not.toHaveBeenCalled();
  });

  it.each([401,403,429,502])('при отказе %i сообщает о проблеме и не повторяет текст ответа',async status=>{
    const api=vi.fn(async()=>Response.json({error:'test-invite'},{status}));
    vi.stubGlobal('fetch',api);
    await expect(enterStudio('test-invite')).rejects.toThrow(/^(?!.*test-invite).+/u);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it('не принимает демонстрационный доступ или неподтверждённое состояние за приглашение',async()=>{
    const api=vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({authenticated:true,demoSession:true}))
      .mockResolvedValueOnce(Response.json({authenticated:false}))
      .mockResolvedValueOnce(new Response('<html/>'));
    vi.stubGlobal('fetch',api);
    for(let i=0;i<3;i++)await expect(enterStudio('test-invite')).rejects.toThrow();
  });

  it('при выходе удаляет общую сессию штатным запросом без кода и проверяет результат',async()=>{
    const api=vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({authenticated:false}))
      .mockResolvedValueOnce(successful())
      .mockRejectedValueOnce(new Error('offline'));
    vi.stubGlobal('fetch',api);
    await leaveStudio();
    expect(api).toHaveBeenCalledWith('/api/web/session',expect.objectContaining({
      method:'DELETE',credentials:'same-origin',headers:{'X-Pero-Request':'1'},
    }));
    expect(api.mock.calls[0][1]?.body).toBeUndefined();
    await expect(leaveStudio()).rejects.toThrow();
    await expect(leaveStudio()).rejects.toThrow();
  });
});
