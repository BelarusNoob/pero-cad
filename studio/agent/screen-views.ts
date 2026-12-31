import type {AgentMessage} from '@earendil-works/pi-agent-core';
import type {UserMessage} from '@earendil-works/pi-ai';
import type {ScreenContext} from './screen-types.js';

// Один экземпляр на ход, включая уточнения. Кадры не становятся
// референсами пользователя, ответами инструментов или частью истории Pi.
export class ScreenViews {
  private frames=new WeakMap<UserMessage,ScreenContext>();
  private last?:ScreenContext;
  attach(msg:UserMessage,screen?:ScreenContext){
    if(screen)this.frames.set(msg,screen);
    this.last=screen;
  }
  get latest(){return this.last;}

  forProvider(messages:AgentMessage[],images:boolean):AgentMessage[]{
    return messages.map(message=>{
      if(message.role!=='user')return message;
      const screen=this.frames.get(message);
      if(!screen)return message;
      const {frame,turnSeq,...identity}=screen;
      const {jpeg,...state}=frame??{};
      const snapshot=images&&jpeg;
      const content=typeof message.content==='string'?[{type:'text' as const,text:message.content}]:message.content;
      const description='Вид изделия у пользователя в момент этого сообщения. '+
        (snapshot?'Следующий кадр показывает окно модели. Он не входит в нумерацию фотографий задания. ':'')+
        (screen.source==='working'?'На экране промежуточный вид текущего задания, работа над ним продолжается. ':'')+
        (screen.source==='sketch'&&screen.targetJobId?'Показан эскиз. Связанная фурнитура сохранена в сборке. ':'')+
        'Положение камеры, подсветка, видимость и раскрытие относятся к осмотру. Учитывай их при разборе замечания. '+
        'Если работа уже продолжилась, сравни с текущим состоянием. Данные вида '+JSON.stringify({...identity,...state});
      return {...message,content:[...content,{type:'text' as const,text:description},
        ...(snapshot?[{type:'image' as const,mimeType:'image/jpeg',data:snapshot}]:[])]};
    });
  }
}
