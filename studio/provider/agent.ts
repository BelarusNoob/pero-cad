import { randomUUID } from 'node:crypto';
import type { Api, AssistantMessage, AssistantMessageEvent, Context, Model } from '@earendil-works/pi-ai';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { measuredCall, type UsageLedger } from '../usage/ledger.js';
import type { Attempt } from '../usage/types.js';
import { parseProfile, resolveConnection } from './profile.js';
import { piModel, startTransport } from './transport.js';
import type { Profile, SecretResolver } from './types.js';
import type {ProviderIssue} from './issue.js';

type Settings = {
  profile: Profile;
  tariffAtCall?: (now:Date)=>NonNullable<Profile['tariff']>;
  resolver: SecretResolver;
  ledger: UsageLedger;
  task: Omit<Attempt,'id'|'provider'|'profileVersion'|'tariff'|'model'>;
  fetchImpl?: typeof fetch;
};

function failure(model: Model<Api>, message: string, cancelled: boolean): AssistantMessageEvent {
  const reason = cancelled ? 'aborted' : 'error';
  // Обязательные поля Pi. Для расчёта денег используется только журнал фактических счётчиков.
  return {type:'error',reason,error:{
    role:'assistant',content:[],provider:model.provider,model:model.id,api:model.api,
    timestamp:Date.now(),stopReason:reason,errorMessage:cancelled ? 'Работа остановлена.' : message,
    usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
  }};
}

function hasImage(context: Context) {
  return context.messages.some(m => (m.role==='user' || m.role==='toolResult') &&
    Array.isArray(m.content) && m.content.some(block=>block.type==='image'));
}

const messages = {
  invalid: 'Не удалось подтвердить модель или полноту ответа. Изменения не применены.',
  failed: 'Поставщик отклонил запрос. Проверьте подключение и настройки модели.',
  unknown: 'Поставщик не подтвердил результат. Запрос автоматически не повторялся.',
  cancelled: 'Работа остановлена.',
  started: 'Ответ ещё не подтверждён.',
};

/** Экземпляр на один профиль и задание. Каждая итерация Pi получает собственную попытку. */
export function createProvider({profile: input, task: source, ledger, resolver, fetchImpl, tariffAtCall}: Settings) {
  const profile = parseProfile(input);
  const model: Model<Api> = piModel(profile);
  const task = structuredClone(source);
  // Пока после отправки нет записи об исходе, повтор этого хода может обойтись
  // пользователю во второй платный запрос. Новый ход получит свой экземпляр.
  let unconfirmed=false;
  let issue:ProviderIssue|undefined;

  function streamFn(target:Model<Api>, context:Context, options?:{signal?:AbortSignal}) {
    const signal=options?.signal;
    const output=new AssistantMessageEventStream();
    let stage:ProviderIssue['kind']='configuration';
    const fail=(message:string,cause?:ProviderIssue)=>{
      issue=signal?.aborted?undefined:cause;
      output.push(failure(model,message,!!signal?.aborted));
    };
    async function run() {
      signal?.throwIfAborted();
      if(unconfirmed)return fail(messages.unknown,issue);
      issue=undefined;
      if(target.api!==model.api || target.provider!==model.provider ||
          target.id!==model.id || target.baseUrl!==model.baseUrl) {
        return fail('Выбранная модель не совпадает с подключением.',{kind:'configuration'});
      }
      if(!profile.images && hasImage(context)) return fail('Для этого задания выберите модель с поддержкой изображений.',{kind:'configuration'});
      const connection = await resolveConnection(profile,resolver);
      if(profile.provider==='opencode-go'){
        connection.headers={...connection.headers,'x-opencode-session':task.jobId,'user-agent':'pero-cad-studio/1'};
      }
      const attempt:Attempt = {...task,id:randomUUID(),provider:profile.provider,
        profileVersion:profile.version,tariff:tariffAtCall?.(new Date())??profile.tariff,model:profile.model};

      // Pi может начать выполнять инструмент сразу после done. Сначала фиксируем исход в PostgreSQL.
      stage='ledger';
      let diagnosis:ProviderIssue|undefined;
      const {value,expense}=await measuredCall(ledger,attempt,async()=>{
        unconfirmed=true;
        stage='invalid';
        const transport=startTransport(profile,connection,context,signal,fetchImpl);
        const {stream}=transport;
        for await(const event of stream) {
          if(event.type==='done' || event.type==='error') break;
          if(signal?.aborted) continue;
          // При обрыве потока SDK дописывает ошибку в уже отправленные partial.
          // Сохраняем поля сообщения на момент события без служебной диагностики.
          const {errorMessage,diagnostics,...partial}=event.partial;
          output.push({...event,partial:{...partial,content:partial.content.map(block=>({...block}))}});
        }
        const value:AssistantMessage=await stream.result();
        const outcome=await transport.outcome;
        diagnosis=transport.issue;
        stage='ledger';
        return {value,outcome};
      },signal);
      unconfirmed=expense.status==='unknown' || expense.status==='started';
      if(expense.status!=='answered')return fail(messages[expense.status],diagnosis);
      signal?.throwIfAborted();
      const reason=value.stopReason;
      if(reason!=='stop' && reason!=='toolUse') return fail(messages.invalid,{kind:'invalid'});
      issue=undefined;
      output.push({type:'done',reason,message:value});
    }
    void run().catch(()=>fail('Не удалось завершить запрос и подтвердить расход. Проверьте журнал попыток.',{kind:stage}))
      .finally(()=>output.end());
    return output;
  }
  const provider:{model:Model<Api>;streamFn:typeof streamFn;readonly unconfirmed?:boolean;readonly issue?:ProviderIssue}={
    model:structuredClone(model),streamFn,get unconfirmed(){return unconfirmed;},
    get issue(){return issue&&{...issue};},
  };
  return provider;
}
