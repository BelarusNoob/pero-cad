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
    if(!role || role==='viewer')return false;
    return extra?extra(scope,userId):true;
  };
}

export type Actor={workspaceId:string;userId:string;admin:boolean};
export type Access='owner'|'editor'|'viewer'|'admin';
type Role='viewer'|'editor';
type Grant={userId:string;role:Role};

function check(actor:Actor,...ids:string[]){
  if(typeof actor.admin!=='boolean' || [actor.workspaceId,actor.userId,...ids].some(
    id=>typeof id!=='string' || !id.trim() || id.length>255 || /[\p{C}\p{Zl}\p{Zp}]/u.test(id)
  ))throw new Error('Проверьте реквизиты доступа к изделию.');
}

function denied():never {
  throw new Error('Управление доступом к изделию недоступно.');
}

const visible=`
  SELECT i.item_id, CASE
      WHEN i.owner_id=$2 THEN 'owner'
      WHEN $3::boolean THEN 'admin'
      ELSE g.role END AS access
  FROM studio_items i
  LEFT JOIN studio_item_grants g ON g.workspace_id=i.workspace_id AND g.item_id=i.item_id AND g.user_id=$2
  WHERE i.workspace_id=$1 AND (i.owner_id=$2 OR $3::boolean OR g.user_id IS NOT NULL)`;

const managed=`
  SELECT workspace_id, item_id, owner_id FROM studio_items
  WHERE workspace_id=$1 AND item_id=$2 AND (owner_id=$3 OR $4::boolean)`;

// Пользователь, рабочая область и признак администратора приходят из проверенной сессии сервера.
// Таблица прав хранит только исключения для коллег. Права владельца и администратора не делегируются.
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
    return role==='owner' || role==='admin' || role==='editor';
  }

  async owner(actor:Actor,itemId:string):Promise<string|null>{
    check(actor,itemId);
    const {rows}=await this.pool.query<{owner_id:string|null}>(managed,
      [actor.workspaceId,itemId,actor.userId,actor.admin]);
    if(!rows.length)denied();
    return rows[0].owner_id;
  }

  async grants(actor:Actor,itemId:string):Promise<Grant[]>{
    check(actor,itemId);
    const {rows}=await this.pool.query<{user_id:string|null;role:Role|null}>(`
      SELECT g.user_id,g.role FROM (${managed}) i
      LEFT JOIN studio_item_grants g USING (workspace_id,item_id) ORDER BY g.user_id`,
      [actor.workspaceId,itemId,actor.userId,actor.admin]);
    if(!rows.length)denied();
    return rows.flatMap(r=>r.user_id && r.role?[{userId:r.user_id,role:r.role}]:[]);
  }

  async grant(actor:Actor,itemId:string,userId:string,role:Role|null):Promise<void>{
    check(actor,itemId,userId);
    if(role!==null && role!=='editor' && role!=='viewer')denied();
    const params=[actor.workspaceId,itemId,actor.userId,actor.admin,userId];
    // Проверка управляющего и изменение выполняются одним запросом, включая повторный отзыв.
    const mutation=role===null?`
      DELETE FROM studio_item_grants g USING target t
      WHERE g.workspace_id=t.workspace_id AND g.item_id=t.item_id AND g.user_id=$5`:`
      INSERT INTO studio_item_grants (workspace_id,item_id,user_id,role)
      SELECT workspace_id,item_id,$5,$6 FROM target
      ON CONFLICT (workspace_id,item_id,user_id) DO UPDATE SET role=EXCLUDED.role`;
    const result=await this.pool.query(`
      WITH target AS (${managed} AND owner_id IS DISTINCT FROM $5),
           changed AS (${mutation})
      SELECT 1 FROM target`,role===null?params:[...params,role]);
    if(!result.rowCount)denied();
  }
}
