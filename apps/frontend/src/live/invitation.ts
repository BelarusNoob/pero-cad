const session='/api/web/session';
const headers={'X-Pero-Request':'1'};

async function update(token?:string) {
  const login=token!==undefined;
  const failure=login?'Не удалось войти. Повторите попытку.':'Выход не подтверждён. Повторите попытку.';
  let response:Response;
  try {
    response=await fetch(session,{
      credentials:'same-origin',cache:'no-store',redirect:'error',
      ...(login?{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({token})}
        :{method:'DELETE',headers}),
    });
  }catch{throw new Error(failure);}
  if(login&&response.status===401)throw new Error('Код не подошёл. Проверьте приглашение и попробуйте ещё раз.');
  if(response.status===403)throw new Error('Откройте студию на сайте PERO CAD и повторите попытку.');
  if(response.status===429)throw new Error('Слишком много попыток. Попробуйте чуть позже.');
  const result=await response.json().catch(()=>null);
  if(!response.ok||result?.authenticated!==login||result?.demoSession)throw new Error(failure);
}

export async function enterStudio(value:string){
  const token=value.trim();
  if(!token)throw new Error('Введите код приглашения.');
  await update(token);
}

export function leaveStudio(){return update();}
