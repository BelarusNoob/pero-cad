import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { migrate } from '@bazis/storage';
import { buildApp } from '../../apps/api/src/app.js';
import { webConfig } from '../../apps/api/src/web/config.js';
import { exportB3dBytesForTest, hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';

const db=process.env.BAZIS_WEB_TEST_DATABASE_URL;
const base='/api/web/studio/';
const api=base+'studio-api/';
const staging='https://cad-staging.peromebel.by';
const production='https://cad.peromebel.by';
const headers={origin:staging,'x-pero-request':'1'};
const migrations=fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));

describe.skipIf(!db)('Студия по приглашениям сайта',()=>{
  const schema='studio_site_'+randomUUID().replaceAll('-','');
  let root:string;
  let directory:string;
  let app:FastifyInstance;
  let admin:pg.Pool;
  let pool:pg.Pool;
  let created=false;

  async function create(origin=staging,enabled='1',overrides:Record<string,string>={}){
    const site=webConfig({
      BAZIS_WEB_INVITES:'alice:fixture-alice,bob:fixture-bob,eve:fixture-eve',BAZIS_WEB_SYSADMIN_HANDLES:'alice',
      BAZIS_CAD_OBJECT_ROOT:directory,PERO_STUDIO_ENABLED:enabled,WEB_DEMO_ENABLED:'1',
      BAZIS_B3D_EXPORTER:process.env.BAZIS_B3D_EXPORTER??'pero-b3d-export',
      ...overrides,
    },root,origin);
    return buildApp({
      cfg:{postgres:{host:'',port:0,database:'',user:'',password:''},apiHost:'127.0.0.1',
        apiPort:0,masterKey:'fixture',opencodeUrl:'',publicApiUrl:origin},
      pool,web:{...site,demoRecipeVersion:1,runtime:{
        demo:demoWebSpec,compile:spec=>compileWebModel(spec),materials:materialOptions,changeMaterial:changeWebMaterial,
        listModels:async()=>({defaultId:'',models:[]}),
        applyPartDecor:()=>{throw Error('Не используется');},
        plan:async()=>{throw Error('Отдельное выполнение');},
        exportB3d:async()=>{throw Error('Нет встроенного экспорта');},
      }},
    });
  }
  async function invite(name:string,site=app,origin=staging){
    const res=await site.inject({method:'POST',url:'/api/web/session',headers:{...headers,origin},payload:{token:'fixture-'+name}});
    expect(res.statusCode).toBe(200);
    expect(res.headers['set-cookie']).toContain('Path=/api/web');
    return 'pero_web_session='+res.cookies[0].value;
  }
  beforeAll(async()=>{
    admin=new pg.Pool({connectionString:db});
    await admin.query('CREATE SCHEMA "'+schema+'"');
    created=true;
    pool=new pg.Pool({connectionString:db,options:'-c search_path='+schema+',pg_catalog'});
    await migrate(pool,migrations);
    const scratch=resolve('.tmp');
    await mkdir(scratch,{recursive:true});
    root=await mkdtemp(join(scratch,'studio-site-'));
    directory=join(root,'objects');
    const page=join(root,'apps','frontend','dist');
    await mkdir(join(page,'assets'),{recursive:true});
    await mkdir(join(root,'apps','web','dist'),{recursive:true});
    await writeFile(join(root,'apps','web','dist','index.html'),'Действующий сайт');
    await writeFile(join(page,'index.html'),'<html><head><link rel="icon" href="./assets/favicon-test.svg"></head><body><script src="./assets/test.js"></script></body></html>');
    await writeFile(join(page,'assets','favicon-test.svg'),'<svg/>');
    await writeFile(join(page,'assets','other.svg'),'private');
    await writeFile(join(page,'assets','test.js'),'window.loaded=true');
    await writeFile(join(page,'assets','test.css'),'@font-face{src:url("font.woff2")}body{margin:0}');
    await writeFile(join(page,'assets','font.woff2'),'test-font');
    await writeFile(join(page,'assets','extra.woff2'),'unrelated');
    await writeFile(join(page,'assets','test.js.map'),'Недоступная карта');
    app=await create();
    await app.ready();
  });
  afterAll(async()=>{
    await app?.close();
    await pool?.end();
    if(created)await admin.query('DROP SCHEMA "'+schema+'" CASCADE');
    await admin?.end();
    if(root)await rm(root,{recursive:true,force:true});
  });

  it.each([staging,production])('открывает Студию с главной и сохраняет старые клиентские ссылки на %s',async origin=>{
    const site=await create(origin);
    try{
      const item=randomUUID(),revision=randomUUID(),assembly=randomUUID();
      const search='?item='+item+'&revision='+revision+'&assembly='+assembly;
      for(const path of ['/','/api/web/furniture',base.slice(0,-1)]){
        const res=await site.inject({url:path+search+'&token=fixture-secret&returnUrl=https://example.org'});
        expect(res.statusCode).toBe(path===base.slice(0,-1)?308:302);
        expect(res.headers.location).toBe(base+search);
        expect(res.body).not.toContain('fixture-secret');
      }
      const page=await site.inject({url:base});
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain('<meta name="pero-live" content="team">');
      expect(page.body).toMatch(/<script src="\/assets\/pero-client-entry\.js"><\/script>.*<script src="\.\/assets\/test\.js">/s);
      expect((await site.inject({url:'/assets/pero-client-entry.js'})).statusCode).toBe(200);
      const embed=await site.inject({url:'/api/web/embed'});
      expect(embed.body).toBe('Действующий сайт');
      expect(embed.headers['content-security-policy']).toContain("frame-ancestors 'self' https:");
      const client=await site.inject({url:'/api/web/client'});
      expect(client.body).toContain('Действующий сайт');
      expect(client.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect((await site.inject({url:api+'items'})).statusCode).toBe(401);
      expect((await site.inject({url:'/api/session',method:'POST'})).statusCode).toBe(401);
    }finally{await site.close();}
  });

  it('оставляет отдельные статические файлы Студии и не показывает закрытые файлы',async()=>{
    const redirect=await app.inject({url:base.slice(0,-1)});
    expect(redirect.statusCode).toBe(308);
    expect(redirect.headers.location).toBe(base);
    const page=await app.inject({url:base});
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('<meta name="pero-live" content="team">');
    expect(page.body).toContain('./assets/test.js');
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect((await app.inject({url:base+'assets/test.js'})).body).toBe('window.loaded=true');
    expect((await app.inject({url:base+'assets/test.css'})).headers['content-type']).toContain('text/css');
    const font=await app.inject({url:base+'assets/font.woff2'});
    expect(font.headers['content-type']).toBe('font/woff2');
    expect(font.body).toBe('test-font');
    const icon=await app.inject({url:base+'assets/favicon-test.svg'});
    expect(icon.headers['content-type']).toContain('image/svg+xml');
    expect(icon.body).toBe('<svg/>');
    for(const file of ['test.js.map','..%2Findex.html','..%5Cindex.html','something.session','missing.js','extra.woff2','other.svg']){
      expect((await app.inject({url:base+'assets/'+file})).statusCode).toBe(404);
    }
    for(const [origin,flag] of [[staging,''],[production,''],[staging+'.example.org','1'],[production+'.example.org','1']]){
      const other=await create(origin,flag);
      try{
        expect((await other.inject({url:base})).statusCode).not.toBe(200);
        expect((await other.inject({url:'/'})).body).toBe('Действующий сайт');
        expect((await other.inject({url:'/api/web/furniture'})).body).toBe('Действующий сайт');
        expect((await other.inject({url:'/api/web/client'})).statusCode).not.toBe(200);
      }finally{await other.close();}
    }
  });

  it('использует действующее приглашение, разделяет сотрудников, не пускает демо и завершает сеанс',async()=>{
    const items=api+'items';
    for(const cookie of ['','pero_web_demo=1']){
      expect((await app.inject({url:items,headers:{cookie}})).statusCode).toBe(401);
      expect((await app.inject({url:api+'view/skp',method:'POST',headers:{...headers,cookie}})).statusCode).toBe(401);
    }
    const cookie=await invite('alice');
    const other=await invite('bob');
    const directory=await app.inject({url:items,headers:{cookie}});
    expect(directory.json()).toMatchObject({team:true,admin:true,principal:{userId:'employee:alice'},profiles:[
      {id:'deepseek-high',reasoning:'high'},
    ]});
    expect(directory.body).not.toContain('fixture-');
    expect((await app.inject({url:api+'expenses',headers:{cookie:other}})).statusCode).toBe(403);
    expect((await app.inject({url:api+'expenses',headers:{cookie}})).statusCode).toBe(200);
    await app.inject({url:'/api/web/session',method:'DELETE',headers:{...headers,cookie}});
    expect((await app.inject({url:items,headers:{cookie}})).statusCode).toBe(401);
  });

  it('показывает только назначенный профиль и отклоняет подмену до постановки в очередь',async()=>{
    const site=await create(staging,'1',{PERO_STUDIO_ASTRA_OWNERS:'bob',PERO_APPROVAL3D_PROFILE_OWNERS:'bob,alice',
      PERO_APPROVAL3D_PROFILES:'openai:gpt-6.3-astra',PERO_APPROVAL3D_OPENAI_BASE_URL:'https://relay.peromebel.by/v1',
      PERO_APPROVAL3D_OPENAI_RELAY_KEY:'fixture-relay',PERO_APPROVAL3D_OPENAI_API_KEY:'fixture-secret',
      PERO_APPROVAL3D_OPENAI_MAX_CALLS:'unlimited'});
    try{
      for(const [name,allowed,wrong] of [['bob','astra-high','deepseek-high'],['alice','deepseek-high','astra-high'],
        ['eve','deepseek-high','deepseek-max']]){
        const cookie=await invite(name,site);
        const list=await site.inject({url:api+'items',headers:{cookie}});
        expect(list.json().profiles.map((p:{id:string})=>p.id)).toEqual([allowed]);
        expect(list.body).not.toContain('fixture-');
        const id=randomUUID();
        const denied=await site.inject({method:'POST',url:api+'items/'+id+'/messages',headers:{...headers,cookie},
          payload:{id:randomUUID(),input:{text:'Полка'},mode:'now',profile:wrong}});
        expect(denied.statusCode).toBe(400);
        expect((await pool.query('SELECT 1 FROM studio_dispatch WHERE item_id=$1',[id])).rowCount).toBe(0);
      }
    }finally{await site.close();}
  });

  it.each([[staging,'pero-staging'],[production,'pero-production']])(
    'изолирует список, историю, вложения и команды разных владельцев на %s',async(origin,workspace)=>{
      const site=await create(origin);
      try{
        const owner=await invite('bob',site,origin),other=await invite('eve',site,origin),chief=await invite('alice',site,origin);
        const items=api+'items',id=randomUUID(),path=items+'/'+id,photo=randomUUID();
        const post=(cookie:string,url:string,payload:object)=>site.inject({method:'POST',url,headers:{...headers,origin,cookie},payload});
        const get=(cookie:string,url:string)=>site.inject({url,headers:{cookie}});
        const bytes=await sharp({create:{width:2,height:2,channels:3,background:'#abcdab'}}).png().toBuffer();
        const title='Проверка '+id;
        const message={id:photo,input:{text:title,images:[{type:'image',mimeType:'image/png',data:bytes.toString('base64')}]},
          profile:'deepseek-high',mode:'now'};
        expect((await post(owner,path+'/messages',message)).statusCode).toBe(202);
        await pool.query('INSERT INTO studio_item_grants (workspace_id,item_id,user_id,role) VALUES ($1,$2,$3,$4)',
          [workspace,id,'employee:eve','editor']);
        const image=path+'/images/'+photo+'/0';
        for(const who of [owner,chief]){
          expect((await get(who,items)).body).toContain(title);
          expect((await get(who,image)).rawPayload).toEqual(bytes);
          for(const suffix of ['/revisions/'+randomUUID()+'/b3d','/jobs/'+randomUUID()+'/runners/b3d']){
            for(const method of ['GET','HEAD'] as const){
              const blocked=await site.inject({method,url:path+suffix,headers:{cookie:who}});
              expect(blocked.statusCode).toBe(403);
              expect(blocked.headers['content-disposition']).toBeUndefined();
              if(method==='HEAD')expect(blocked.rawPayload).toHaveLength(0);
            }
          }
          expect((await get(who,path+'/access')).statusCode).toBe(404);
          expect((await post(who,path+'/access',{userId:'employee:eve',role:'viewer'})).statusCode).toBe(404);
        }
        expect((await get(other,items)).body).not.toContain(id);
        for(const url of [path,image,path+'/access',path+'/revisions/'+randomUUID()+'/thumbnail']){
          expect((await get(other,url)).statusCode).toBe(404);
        }
        expect((await post(other,path+'/messages',{...message,id:randomUUID()})).statusCode).toBe(404);
        expect((await get(owner,path)).json().events).toHaveLength(1);
      }finally{await site.close();}
    });

  it('требует заголовки студии для записи, принимает большой JSON и ставит задание внешнему исполнителю',async()=>{
    const cookie=await invite('alice');
    const guest=await invite('bob');
    const item=randomUUID(), path=api+'items/'+item;
    const message={id:randomUUID(),input:{text:'Сделай стол'},profile:'deepseek-high',mode:'now'};
    const url=path+'/messages';
    for(const invalid of [{cookie,origin:staging},{cookie,'x-pero-request':'1'},
      {cookie,...headers,origin:'https://cad.peromebel.by'},{cookie,...headers,'sec-fetch-site':'cross-site'}]){
      expect((await app.inject({method:'POST',url,headers:invalid,payload:message})).statusCode).toBe(403);
    }
    const answer=await app.inject({method:'POST',url,headers:{cookie,...headers,'content-type':'application/json'},
      payload:' '.repeat(16*1024*1024)+JSON.stringify(message)});
    expect(answer.statusCode).toBe(202);
    const records=await pool.query('SELECT event FROM studio_session_events WHERE workspace_id=$1 AND item_id=$2',
      ['pero-staging',item]);
    expect(records.rows).toHaveLength(1);
    expect(records.rows[0].event).toMatchObject({kind:'input',userId:'employee:alice'});
    expect((await readdir(join(directory,'studio-private'))).some(file=>file.endsWith('.session'))).toBe(true);
    for(const suffix of ['','/access','/images/a/1','/revisions/'+randomUUID()+'/b3d']){
      expect((await app.inject({url:path+suffix,headers:{cookie:guest}})).statusCode).toBe(404);
    }
    expect((await app.inject({url:path+'/stop',method:'POST',headers:{cookie,...headers}})).statusCode).toBe(200);
  });

  it.each([[staging,'pero-staging'],[production,'pero-production']])(
    'при обновлении откладывает новую команду до открытия шлюза и не создаёт лишнее изделие на %s',async(origin,workspace)=>{
    const site=await create(origin);
    try{
      const cookie=await invite('alice',site,origin);
      const item=randomUUID(),url=api+'items/'+item+'/messages';
      const payload={id:randomUUID(),input:{text:'Сделай полку'},profile:'deepseek-high',mode:'now'};
      const submit=()=>site.inject({method:'POST',url,headers:{cookie,...headers,origin},payload});
      const client=await pool.connect();
      try{
        await client.query('BEGIN');
        await client.query('SELECT singleton FROM web_release_gate WHERE singleton FOR UPDATE');
        const pending=await submit();
        expect(pending.statusCode).toBe(503);
        expect(pending.json().error).toContain('обновляется');
        await client.query('UPDATE web_release_gate SET paused=true WHERE singleton');
        await client.query('COMMIT');
        expect((await submit()).statusCode).toBe(503);
        for(const table of ['studio_items','studio_session_events','studio_dispatch']){
          const rows=await pool.query('SELECT 1 FROM '+table+' WHERE item_id=$1',[item]);
          expect(rows.rowCount).toBe(0);
        }
      }finally{
        await client.query('ROLLBACK');
        await client.query('UPDATE web_release_gate SET paused=false WHERE singleton');
        client.release();
      }
      expect((await submit()).statusCode).toBe(202);
      expect((await submit()).statusCode).toBe(202);
      const jobs=await pool.query('SELECT workspace_id,wakeup_seq FROM studio_dispatch WHERE item_id=$1',[item]);
      expect(jobs.rows).toEqual([{workspace_id:workspace,wakeup_seq:'1'}]);
    }finally{await site.close();}
  });

  it.skipIf(!hasB3dExporter)('открывает B3D в просмотре только по приглашению',async()=>{
    const cookie=await invite('bob');
    const fixture=new URL('../../crates/b3d-export/fixtures/cabinet.json',import.meta.url);
    const payload=exportB3dBytesForTest(JSON.parse(await readFile(fixture,'utf8')));
    const response=await app.inject({url:api+'view/b3d',method:'POST',payload,
      headers:{...headers,cookie,'content-type':'application/octet-stream'}});
    expect(response.statusCode).toBe(200);
    expect(response.json().parts.length).toBeGreaterThan(0);
  });
});
