import type { UserMessage } from '@earendil-works/pi-ai';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { arr, compile, int, lit, obj, oneOf, opt, str, type Static } from '@earendil-works/pi-schema';

const nonblank=str({pattern:'\\S'});
const inputSchema=obj({
  text:opt(str()),
  images:opt(arr(obj({type:lit('image'), mimeType:str({pattern:'^image/[a-zA-Z0-9.+-]+$'}),
    data:str({pattern:'^[a-zA-Z0-9+/]+={0,2}$'})}))),
  notes:opt(arr(obj({revisionId:nonblank,partId:nonblank,text:nonblank}))),
  answers:opt(arr(obj({question:nonblank,answer:nonblank}))),
});
export type Input=Static<typeof inputSchema>;
const validInput=compile(inputSchema);

export function userMessage(input:Input, timestamp:number):UserMessage {
  if(!validInput.check(input)) throw new Error('Проверьте вложения, пометки и ответы.');
  const {text,images=[],notes=[],answers=[]}=input;
  if(!images.length && !notes.length && !answers.length) {
    if(!text?.trim()) throw new Error('Сообщение пустое.');
    return {role:'user',content:text,timestamp};
  }

  const block=(text:string)=>({type:'text' as const,text});
  return {role:'user',timestamp,content:[
    ...(text ? [block(text)] : []),
    ...structuredClone(images),
    ...notes.map(n=>block('Пометка к детали '+JSON.stringify(n.partId)+' в редакции '+JSON.stringify(n.revisionId)+'\n'+n.text)),
    ...answers.map(a=>block('Вопрос\n'+a.question+'\nОтвет\n'+a.answer)),
  ]};
}

const parameters=obj({
  questions:arr(obj({
    question:nonblank,
    options:opt(arr(nonblank)),
    imageIndex:opt(int({minimum:0,maximum:Number.MAX_SAFE_INTEGER,
      description:'Индекс изображения из последнего сообщения с фото. Начинай с нуля.'})),
    view:opt(oneOf(['front','top','corner','side'],{description:'Вид существующей модели для иллюстрации.'})),
  }),{minItems:1}),
});
export type Questions=Static<typeof parameters>['questions'];
const validQuestions=compile(parameters);

export function askTool(
  onQuestions:(questions:Questions)=>Promise<void>,
  references?:()=>{imageCount:number;hasModel:boolean},
):AgentTool<typeof parameters> {
  return {
    name:'ask_user',label:'Уточнение задания',parameters,replay:'never',
    description:'Отдельным шагом задай все нужные вопросы простыми словами. При необходимости предложи варианты. Дождись ответа.',
    async execute(_id,args,signal) {
      signal?.throwIfAborted();
      if(!validQuestions.check(args)) throw new Error('Проверьте формулировки и вложения вопросов.');
      const available=references?.();
      if(available && args.questions.some(q=>
        (q.imageIndex!==undefined && q.imageIndex>=available.imageCount) || (q.view && !available.hasModel)))
        throw new Error('Выберите существующее изображение или ракурс модели.');
      await onQuestions(structuredClone(args.questions));
      return {content:[{type:'text',text:'Вопросы переданы. Дождись ответа пользователя.'}],details:undefined,terminate:true};
    },
  };
}
