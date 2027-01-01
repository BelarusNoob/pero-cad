export type Role = 'viewer'|'editor'|null;
export type Member = {userId:string; name:string; role:Role};

function isLevel(role:unknown):role is Role {
  return role===null || role==='viewer' || role==='editor';
}

export function directory(data:unknown):Member[] {
  const members:Member[]=[];
  const ids=new Set<string>();
  if(!data || typeof data!=='object' || !('members' in data) || !Array.isArray(data.members))
    throw new Error('Список коллег недоступен.');
  for(const person of data.members){
    if(!person || typeof person.userId!=='string' || !person.userId.trim() || ids.has(person.userId) ||
      typeof person.name!=='string' || !person.name.trim() || !isLevel(person.role))
      throw new Error('Проверьте список коллег.');
    const {userId,name,role}=person;
    ids.add(userId);
    members.push({userId,name,role});
  }
  return members;
}

const normalize=(value:string)=>value.trim().toLocaleLowerCase('ru-RU').replaceAll('ё','е');
export function visibleMembers(members:Member[],query:string) {
  const term=normalize(query);
  return members.filter(m=>normalize(m.name).includes(term)||normalize(m.userId).includes(term))
    .sort((a,b)=>Number(a.role===null)-Number(b.role===null));
}

async function request(itemId:string,signal:AbortSignal|undefined,change?:Pick<Member,'userId'|'role'>) {
  const headers=new Headers({'X-Pero-Request':'1'});
  if(change)headers.set('Content-Type','application/json');
  const response=await fetch('studio-api/items/'+encodeURIComponent(itemId)+'/access',{
    method:change?'POST':'GET',signal,headers,cache:'no-store',body:change?JSON.stringify(change):undefined,
  });
  if(!response.ok)throw new Error('Не удалось получить права доступа.');
  return directory(await response.json());
}

export async function listAccess(itemId:string,signal:AbortSignal) {
  return request(itemId,signal);
}

export async function updateAccess(itemId:string,members:Member[],userId:string,role:Role,signal?:AbortSignal) {
  const person=members.find(m=>m.userId===userId);
  if(!person || !isLevel(role) || role===person.role)throw new Error('Выберите сотрудника и уровень доступа.');
  const result=await request(itemId,signal,{userId,role});
  if(result.find(m=>m.userId===userId)?.role!==role)throw new Error('Не удалось подтвердить изменение доступа.');
  return result;
}
