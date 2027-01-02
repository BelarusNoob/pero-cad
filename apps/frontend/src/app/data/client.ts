/** Корневой адрес изделий студии относительно страницы. */
export const itemsEndpoint='studio-api/items';

/** Обмен с сервером студии: единые заголовки, понятные тексты отказов и код состояния в ошибке. */
export class RequestError extends Error{
  constructor(readonly status:number,message:string){super(message);}
}

export function errorText(e:unknown,operation?:'send'|'stop'):string{
  if(e instanceof RequestError)switch(e.status){
    case 400:return 'Проверьте введённые данные и формат вложений.';
    case 401:return 'Сеанс завершён. Войдите заново.';
    case 403:case 404:return 'Изделие или действие недоступно. Обновите список изделий.';
    case 409:return operation==='stop'?'Состояние задания изменилось. Проверьте ход работы перед остановкой.':
      operation==='send'?'Состояние изделия изменилось. Сверьте историю и выбранную версию перед отправкой.':
      'Состояние сборки изменилось. Обновите изделие.';
    case 413:return 'Превышен допустимый размер. Уменьшите изображения или разделите их на несколько сообщений.';
    case 422:return 'Не удалось прочитать модель. Повторите загрузку или выберите другой файл.';
    case 503:return 'Студия временно недоступна. Сверьте историю и повторите попытку позже.';
  }
  return e instanceof Error?e.message:'Не удалось получить ответ от студии.';
}

export async function request<T>(url:string,options:RequestInit={}):Promise<T>{
  let result:Response;
  try{result=await fetch(url,{...options,headers:{'X-Pero-Request':'1',...(options.body?{'content-type':'application/json'}:{})}});}
  catch{throw new Error('Нет связи со студией. Проверьте подключение.');}
  const parsed=await result.json().catch(()=>null);
  if(!result.ok||!parsed)throw new RequestError(result.status,parsed?.error||'Студия не ответила. Попробуйте ещё раз.');
  return parsed as T;
}
