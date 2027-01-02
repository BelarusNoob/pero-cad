import type {ApprovalProfileConfig} from '../../apps/api/src/web/approval3d-model-profiles.js';
import type {goBackend} from '../provider/go.js';
import {parseProfile} from '../provider/profile.js';
import type {AssignedProvider} from '../provider/types.js';

const astraId='openai:gpt-6.3-astra';
const baseUrl='https://relay.peromebel.by/v1';
const secretRef='studio/astra';
const astra=Object.freeze({id:'astra-high',title:'GPT-6.3 Astra',reasoning:'high'});
const deepseek=Object.freeze({id:'deepseek-high',title:'DeepSeek V4.1 Flash 1214',reasoning:'high'});

function connection(profiles:ApprovalProfileConfig|undefined,owner:string){
  const access=profiles?.connection(owner,astraId);
  // Бюджет прежнего раздела резервирует попытки только для его собственных заданий.
  // До объединения счётчиков не обходим конечный лимит через очередь студии.
  if(access?.profile.id!==astraId||access.dailyLimit!=='unlimited'||access.endpoint?.baseUrl!==baseUrl||
    !access.endpoint.relayKey)throw Error('Проверьте разрешение, подключение и лимит OpenAI для студии.');
  return {apiKey:access.apiKey,relayKey:access.endpoint.relayKey};
}

/** Для браузера возвращаем только описание одного назначенного профиля. */
export function assignment(raw:string|undefined,invites:ReadonlyMap<string,string>,profiles?:ApprovalProfileConfig){
  const owners=new Set<string>();
  if(raw?.trim())for(const handle of raw.split(',')){
    const owner='employee:'+handle.trim();
    if(!invites.has(owner)||owners.has(owner))throw Error('Проверьте PERO_STUDIO_ASTRA_OWNERS.');
    connection(profiles,owner);
    owners.add(owner);
  }
  return (userId:string)=>{
    if(!invites.has(userId))throw Error('Нет действующего приглашения студии.');
    return owners.has(userId)?astra:deepseek;
  };
}

export function siteProvider(workspaceId:string,assigned:ReturnType<typeof assignment>,
  profiles:ApprovalProfileConfig|undefined,go?:Awaited<ReturnType<typeof goBackend>>,request:typeof fetch=fetch){
  return (scope:string,owner:string,id:string):AssignedProvider=>{
    if(scope!==workspaceId||assigned(owner).id!==id)throw Error('Профиль задания не совпадает с назначенным.');
    if(id===deepseek.id){
      if(!go)throw Error('Для назначенного профиля нет подключения Go.');
      return {profile:go.resolveProfile(scope,owner,id),resolver:go.resolver,
        fetchImpl:go.fetchImpl,tariffAtCall:go.tariffAtCall};
    }
    if(id!==astra.id)throw Error('Профиль модели недоступен.');
    const profile=parseProfile({
      provider:'openai',version:astra.id,model:'gpt-6.3-astra',reasoning:astra.reasoning,protocol:'responses',
      baseUrl,secretRef,images:true,maxOutput:128000,contextWindow:1050000,
      tariff:{version:'openai-default-30m-2026-12-29',currency:'USD',
        rates:{input:'8',cached:'0.4',cacheWrite:'10',output:'40'},
        long:{aboveInput:272000,rates:{input:'16',cached:'0.8',cacheWrite:'20',output:'60'}}},
    });
    function credentials(){
      if(assigned(owner).id!==astra.id)throw Error('Изменилось назначение профиля.');
      return connection(profiles,owner);
    }
    return {
      profile,
      resolver:async ref=>{
        if(ref!==secretRef)throw Error('Профиль подключения недоступен.');
        return {provider:profile.provider,baseUrl,apiKey:credentials().apiKey};
      },
      fetchImpl:async(url,init)=>{
        if(String(url)!==baseUrl+'/responses'||init?.method!=='POST'||init.redirect!=='error'||typeof init.body!=='string')
          throw Error('Запрос не соответствует подключению студии.');
        const {apiKey,relayKey}=credentials();
        const auth='Bearer '+apiKey;
        const body=JSON.parse(init.body);
        if(new Headers(init.headers).get('authorization')!==auth||body?.model!==profile.model||
          body.reasoning?.effort!==profile.reasoning||body.stream!==true||body.store!==false||body.service_tier!=='default')
          throw Error('Запрос не соответствует профилю студии.');
        const timeout=AbortSignal.timeout(180000);
        return request(baseUrl+'/responses',{method:'POST',redirect:'error',body:init.body,
          headers:{'content-type':'application/json',accept:'text/event-stream',authorization:auth,'X-Pero-Relay-Key':relayKey},
          signal:init.signal?AbortSignal.any([timeout,init.signal]):timeout});
      },
    };
  };
}
