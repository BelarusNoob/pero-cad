import { normalizeContext, type AssistantMessageEventStream, type Context, type Model } from '@earendil-works/pi-ai';
import { stream as chatStream } from '@earendil-works/pi-ai/api/openai-completions';
import { stream as responsesStream } from '@earendil-works/pi-ai/api/openai-responses';
import { readUsage } from '../usage/pricing.js';
import { goStream } from './go-stream.js';
import type { Outcome } from '../usage/types.js';
import type { Connection, Profile } from './types.js';
import type {ProviderIssue} from './issue.js';

type TransportModel = Model<'openai-responses'> | Model<'openai-completions'>;

export function piModel(profile: Profile): TransportModel {
  const input: TransportModel['input'] = profile.images ? ['text', 'image'] : ['text'];
  const model = {
    id: profile.model, name: profile.model, provider: profile.provider, baseUrl: profile.baseUrl, input,
    reasoning: profile.reasoning !== undefined, maxTokens: profile.maxOutput, contextWindow: profile.contextWindow,
    // Pi требует числовые ставки. Для отчёта применяется только тариф из журнала PERO.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  // В Responses пропущенное strict превращает необязательные аргументы в обязательные.
  // Pi с этой возможностью отправляет явное strict:false и исходную схему инструмента.
  if (profile.protocol === 'responses') return { ...model, api: 'openai-responses', compat:{supportsStrictMode:true} };
  return {
    ...model, api: 'openai-completions',
    compat: {
      thinkingFormat: profile.thinkingFormat ?? 'openai', supportsReasoningEffort: true,
      ...(profile.provider==='opencode-go'?{supportsStore:false,supportsDeveloperRole:false}:{}),
      supportsUsageInStreaming: true, supportsFinishReason: true,
      maxTokensField: profile.thinkingFormat === 'deepseek' ? 'max_tokens' : 'max_completion_tokens',
    },
  };
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

type Kind=ProviderIssue['kind'];

// Проверяем только значения полей протокола. Сообщение, параметры и заголовки не являются кодами.
function known(code:unknown):Kind|undefined{
  switch(code){
    case 'invalid_api_key':case 'authentication_error':return 'authentication';
    case 'permission_denied':case 'permission_error':return 'access';
    case 'unsupported_country_region_territory':case 'region_restricted':return 'region';
    case 'insufficient_quota':case 'insufficient_balance':case 'billing_hard_limit_reached':return 'quota';
    case 'rate_limit_exceeded':case 'rate_limit_error':return 'rate';
    case 'context_length_exceeded':case 'context_window_exceeded':return 'context';
    case 'max_output_tokens_exceeded':case 'max_output_tokens':return 'output';
    case 'request_timeout':case 'timeout_error':return 'timeout';
    case 'server_error':case 'overloaded_error':case 'service_unavailable':return 'unavailable';
  }
}
function structured(value:unknown){
  const error=object(value);
  return known(error?.code)??known(error?.type);
}
function statusKind(status:number):Kind{
  if(status===401)return 'authentication';
  if(status===403)return 'access';
  if(status===402)return 'quota';
  if(status===429)return 'rate';
  if(status===408||status===504)return 'timeout';
  return status>=500?'unavailable':'request';
}

// У отказа есть статус даже при зависшем или слишком большом теле. Не передаём
// тело дальше в SDK, который иначе прочитал бы его целиком через response.text().
async function httpKind(response:Response,signal?:AbortSignal):Promise<Kind|undefined>{
  const reader=response.body?.getReader();
  if(!reader)return;
  const bytes=new Uint8Array(32*1024);
  let stopped=false;
  const stop=()=>{
    if(stopped)return;
    stopped=true;
    void reader.cancel().catch(()=>{});
  };
  const timer=setTimeout(stop,1500);
  signal?.addEventListener('abort',stop,{once:true});
  try{
    let size=0;
    for(;;){
      if(stopped||signal?.aborted)return;
      const {done,value}=await reader.read();
      if(stopped)return;
      if(done)break;
      if(value.byteLength>bytes.length-size)return;
      bytes.set(value,size);
      size+=value.byteLength;
    }
    const result=object(JSON.parse(new TextDecoder().decode(bytes.subarray(0,size))));
    return structured(result?.error);
  }catch{return;}
  finally{
    clearTimeout(timer);
    signal?.removeEventListener('abort',stop);
    stop();
    reader.releaseLock();
  }
}

// SDK перехватывает event: error и объект с полем error до onProviderStreamEvent.
// Смотрим только одно ограниченное событие SSE, не меняя полученных байтов,
// границ чанков и статуса расхода. Большое событие пропускаем целиком.
function watchErrors(response:Response,record:(kind:Kind)=>void){
  if(!response.body)return response;
  const frame=new Uint8Array(8192),decoder=new TextDecoder();
  let length=0,skip=false,cr=false,lineStart=true;
  function inspect(){
    if(skip||!length)return;
    const dataLines:string[]=[];
    let named=false;
    for(const line of decoder.decode(frame.subarray(0,length)).split('\n')){
      const colon=line.indexOf(':');
      const field=colon===-1?line:line.slice(0,colon);
      if(field!=='event'&&field!=='data')continue;
      const value=colon===-1?'':line.slice(colon+(line[colon+1]===' '?2:1));
      if(field==='event')named=value==='error';
      else dataLines.push(value);
    }
    if(!dataLines.length)return;
    try{
      const data=object(JSON.parse(dataLines.join('\n')));
      if(data&&(named||data.error))record(structured(data.error??data)??'unavailable');
    }catch{ /* Неполные данные не подтверждают отказ. */ }
  }
  const watched=response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
    transform(chunk,controller){
      for(const byte of chunk){
        if(byte===10&&cr){cr=false;continue;}
        cr=byte===13;
        const newline=cr||byte===10;
        if(newline&&lineStart){
          inspect();
          length=0;skip=false;
          continue;
        }
        lineStart=newline;
        if(length<frame.length)frame[length++]=newline?10:byte;
        else skip=true;
      }
      controller.enqueue(chunk);
    },
    // Как и SDK, обрабатываем последнее событие, даже если нет завершающей пустой строки.
    flush:inspect,
  }));
  return new Response(watched,{headers:response.headers,status:response.status});
}

export function startTransport(
  profile: Profile, connection: Connection, context: Context, signal?: AbortSignal, fetchImpl: typeof fetch = fetch,
): { stream: AssistantMessageEventStream; outcome: Promise<Outcome>; readonly issue?:ProviderIssue } {
  const model = piModel(profile);
  const transcript = normalizeContext(context);
  const { protocol } = profile;
  const go=profile.provider==='opencode-go' && protocol==='chat'?goStream(profile,connection):undefined;
  let actualModel: string | null = null;
  let usage: Outcome['usage'] = null;
  let conflictingModel = false;
  let failed = false;
  let incomplete = false;
  let issue:ProviderIssue|undefined;
  let hidden:Kind|undefined;
  let received=false,sse=false,decoded=false,started=false;

  // Pi вычитает кеш из входа и подставляет нули. Берём только исходные поля до преобразования.
  function observe(event: unknown) {
    decoded=true;
    const raw = object(event);
    if (!raw) return;
    if(protocol==='responses'&&typeof raw.type==='string')started=true;
    if (raw.type === 'response.failed' || raw.type === 'error' || raw.error) {
      failed = true;
      issue={kind:structured(object(raw.response)?.error??raw.error??raw)??'unavailable'};
    }
    if (raw.type === 'response.incomplete') {
      incomplete = true;
      issue={kind:object(object(raw.response)?.incomplete_details)?.reason==='max_output_tokens'?'output':'invalid'};
    }
    const data = protocol === 'responses' ? object(raw.response) : raw;
    if (!data) return;
    go?.observe(data);
    const id=go && data.model==='opencode-go/'+model.id ? model.id : data.model;
    if (typeof id === 'string' && id.trim()) {
      if (actualModel !== null && actualModel !== id) conflictingModel = true;
      actualModel = id;
    }
    const choice = protocol === 'chat' && Array.isArray(data.choices) ? object(data.choices[0]) : undefined;
    if(choice||data.usage)started=true;
    const counts = data.usage ?? choice?.usage;
    if (counts != null) usage = readUsage(protocol, counts);
  }

  // SDK может подмешать заголовки из окружения процесса. Отправляем только данные этого подключения.
  const headers = new Headers(connection.headers);
  headers.set('content-type', 'application/json');
  headers.set('accept', 'text/event-stream');
  headers.set('authorization', 'Bearer ' + connection.apiKey);
  const options = {
    apiKey: connection.apiKey, signal, maxRetries: 0, cacheRetention: 'short' as const,
    maxTokens: profile.maxOutput, reasoningEffort: profile.reasoning, onProviderStreamEvent: observe,
    identity: { attribution: null },
    fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
      let response:Response;
      try{
        response=await fetchImpl(url, { ...init, headers, redirect: 'error' });
      }catch(error){
        const code=object(error)?.code??object(object(error)?.cause)?.code;
        const timeout=object(error)?.name==='TimeoutError'||code==='ETIMEDOUT'||code==='UND_ERR_CONNECT_TIMEOUT'||
          code==='UND_ERR_HEADERS_TIMEOUT'||code==='UND_ERR_BODY_TIMEOUT';
        issue={kind:timeout?'timeout':'network'};
        throw error;
      }
      received=true;
      if(!response.ok){
        failed=true;
        const httpStatus=response.status;
        if(httpStatus>=400&&httpStatus<=599){
          const kind=await httpKind(response,signal).catch(()=>undefined);
          issue={kind:kind??statusKind(httpStatus),httpStatus};
        }else issue={kind:'invalid'};
        return new Response(null,{status:httpStatus});
      }
      sse=response.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase()==='text/event-stream';
      return sse?watchErrors(response,kind=>{hidden??=kind;}):response;
    },
  };
  const stream = model.api === 'openai-responses'
    ? responsesStream(model, transcript, { ...options, serviceTier: 'default' })
    : chatStream(model, transcript, options);
  const outcome = stream.result().then<Outcome>(message => {
    const result = { actualModel: conflictingModel ? null : actualModel, usage };
    if (signal?.aborted || message.stopReason === 'aborted') {
      issue=undefined;
      return { ...result, status: 'cancelled' };
    }
    if (failed) return { ...result, status: 'failed' };
    if (message.stopReason === 'error' && !incomplete) {
      const interrupted=started||sse&&!decoded;
      issue??={kind:hidden??(interrupted?'stream':received?'invalid':'configuration')};
      return { ...result, status: 'unknown' };
    }
    const complete = message.stopReason === 'stop' || message.stopReason === 'toolUse';
    const valid = complete && !incomplete && result.actualModel === model.id && (!go || go.valid);
    if(!valid)issue??={kind:message.stopReason==='length'?'output':'invalid'};
    return { ...result, status: valid ? 'answered' : 'invalid' };
  });
  return { stream, outcome, get issue(){return issue;} };
}
