/** Корневой адрес изделий студии относительно страницы. */
export const itemsEndpoint='studio-api/items';

/** Обмен с сервером студии: единые заголовки, понятные тексты отказов и код состояния в ошибке. */
export class RequestError extends Error{
  constructor(readonly status:number,message:string){super(message);}
}

export function errorText(e:unknown):string{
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
