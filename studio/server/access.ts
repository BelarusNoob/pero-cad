import type { Pool } from 'pg';
import type { SessionKey } from '../agent/journal.js';

export type TeamRoster={
  invites:ReadonlyMap<string,string>;
  systemAdministratorOwners?:ReadonlySet<string>;
};
type CheckJob=(scope:SessionKey,userId:string)=>Promise<boolean>;

// Приглашение и права могут измениться между отправкой сообщения и его очередью на выполнение.
export function teamMayRun(pool:Pool,workspaceId:string,team:TeamRoster,extra?:CheckJob):CheckJob{
  const security=new StudioAccess(pool);
  return async(scope,userId)=>{
    if(scope.workspaceId!==workspaceId || !team.invites.has(userId))return false;
    const admin=team.systemAdministratorOwners?.has(userId)===true;
    const role=await security.permission({workspaceId,userId,admin},scope.itemId);
    if(role!=='owner'&&role!=='admin')return false;
    return extra?extra(scope,userId):true;
  };
}

export type Actor={workspaceId:string;userId:string;admin:boolean};
export type Access='owner'|'admin';

function check(actor:Actor,...ids:string[]){
  if(typeof actor.admin!=='boolean' || [actor.workspaceId,actor.userId,...ids].some(
    id=>typeof id!=='string' || !id.trim() || id.length>255 || /[\p{C}\p{Zl}\p{Zp}]/u.test(id)
  ))throw new Error('Проверьте реквизиты доступа к изделию.');
}

function denied():never {
  throw new Error('Управление доступом к изделию недоступно.');
}

const visible=`
  SELECT i.item_id, CASE WHEN i.owner_id=$2 THEN 'owner' ELSE 'admin' END AS access
  FROM studio_items i
  WHERE i.workspace_id=$1 AND (i.owner_id=$2 OR $3::boolean)`;

const managed=`
  SELECT workspace_id, item_id, owner_id FROM studio_items
  WHERE workspace_id=$1 AND item_id=$2 AND (owner_id=$3 OR $4::boolean)`;

// Пользователь, рабочая область и признак администратора приходят из проверенной сессии сервера.
// Прежние разрешения коллег сохраняются в БД для истории и не дают прав на изделие.
export class StudioAccess {
  constructor(private readonly pool:Pick<Pool,'query'>){}

  async permission(actor:Actor,itemId:string):Promise<Access|null>{
    check(actor,itemId);
    const {rows}=await this.pool.query<{access:Access}>(visible+' AND i.item_id=$4',
      [actor.workspaceId,actor.userId,actor.admin,itemId]);
    return rows[0]?.access??null;
  }

  async list(actor:Actor):Promise<Map<string,Access>>{
    check(actor);
    const {rows}=await this.pool.query<{item_id:string;access:Access}>(visible,
      [actor.workspaceId,actor.userId,actor.admin]);
    return new Map(rows.map(row=>[row.item_id,row.access]));
  }

  // Вызывать для валидного первого сообщения, а не при открытии пустого окна.
  async claim(actor:Actor,itemId:string):Promise<boolean>{
    check(actor,itemId);
    const identity={...actor};
    const created=await this.pool.query(`
      INSERT INTO studio_items (workspace_id,item_id,owner_id)
      SELECT $1,$2,$3 WHERE NOT EXISTS (
        SELECT 1 FROM studio_session_events WHERE workspace_id=$1 AND item_id=$2
      ) ON CONFLICT DO NOTHING`,[identity.workspaceId,itemId,identity.userId]);
    if(created.rowCount)return true;
    // При одновременной вставке отдельный запрос увидит владельца после фиксации другой транзакции.
    const role=await this.permission(identity,itemId);
    return role==='owner' || role==='admin';
  }

  async owner(actor:Actor,itemId:string):Promise<string|null>{
    check(actor,itemId);
    const {rows}=await this.pool.query<{owner_id:string|null}>(managed,
      [actor.workspaceId,itemId,actor.userId,actor.admin]);
    if(!rows.length)denied();
    return rows[0].owner_id;
  }

}
