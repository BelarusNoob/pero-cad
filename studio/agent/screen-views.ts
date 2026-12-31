import type {AgentMessage} from '@earendil-works/pi-agent-core';
import type {UserMessage} from '@earendil-works/pi-ai';
import type {ScreenContext} from './screen-types.js';

// Один экземпляр на ход, включая уточнения. Кадры не становятся
// референсами пользователя, ответами инструментов или частью истории Pi.
export class ScreenViews {
  private frames=new WeakMap<UserMessage,ScreenContext>();
  private readings=new WeakMap<UserMessage,string>();
  private last?:ScreenContext;
  attach(msg:UserMessage,screen?:ScreenContext){
    this.readings.delete(msg);
    if(screen)this.frames.set(msg,screen);
    else this.frames.delete(msg);
    this.last=screen;
  }
  get latest(){return this.last;}

  forProvider(messages:AgentMessage[],images:boolean,measure?:(screen:ScreenContext)=>string|undefined):AgentMessage[]{
    return messages.map(message=>{
      if(message.role!=='user')return message;
      const screen=this.frames.get(message);
      if(!screen)return message;
      const {frame,turnSeq,...identity}=screen;
      const {jpeg,...state}=frame??{};
      const snapshot=images&&jpeg;
      // Относится к файлу в момент вопроса. Изменения в дальнейших шагах
      // не должны менять пояснение к прежнему кадру или сохраняться как текст пользователя.
      if(!this.readings.has(message)&&measure)this.readings.set(message,measure(screen)??'');
      const reading=this.readings.get(message);
      const content=typeof message.content==='string'?[{type:'text' as const,text:message.content}]:message.content;
      const description='Вид изделия у пользователя в момент этого сообщения. '+
        (snapshot?'Следующий кадр показывает окно модели. Он не входит в нумерацию фотографий задания. ':'')+
        (screen.source==='working'?'На экране промежуточный вид текущего задания, работа над ним продолжается. ':'')+
        (screen.source==='sketch'&&screen.targetJobId?'Показан эскиз. Связанная фурнитура сохранена в сборке. ':'')+
        (frame?.inspectionPair?'На экране выделены обе детали inspectionPair. Используй их ID и долю открывания для сверки с review_motion этого файла. ':'')+
        'Положение камеры, подсветка, видимость и раскрытие относятся к осмотру. Учитывай их при разборе замечания. '+
        (reading?'Измерено в показанном B3D. '+reading+' ':'')+
        'Если работа уже продолжилась, сравни с текущим состоянием. Данные вида '+JSON.stringify({...identity,...state});
      return {...message,content:[...content,{type:'text' as const,text:description},
        ...(snapshot?[{type:'image' as const,mimeType:'image/jpeg',data:snapshot}]:[])]};
    });
  }
}
