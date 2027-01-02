import {constants} from 'node:fs';
import {access,lstat,readFile} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import pg from 'pg';
import {ROOT_DIR,type AppConfig} from '../../apps/api/src/config.js';
import {webConfig} from '../../apps/api/src/web/config.js';
import {compactLibrary} from '../library/compact.js';
import {loadHardwareCatalog} from '../library/hardware-catalog.js';
import {hardwareRunners} from '../library/hardware-runners.js';
import {loadJointCatalog} from '../library/joint-catalog.js';
import {loadSnapshot} from '../library/files.js';
import {manualTool,type Reference} from '../library/references.js';
import {goBackend} from '../provider/go.js';
import {siteProvider} from './providers.js';
import {runStudioWorker} from './worker.js';
import {studioSite} from './site.js';

const vmSocket='/run/pero/kernel.sock';

// Сверяем подключение до первого задания. Миграции и подготовка общего тома остаются за веб-процессом.
export async function startStaging(env:Record<string,string>,postgres:AppConfig['postgres'],signal:AbortSignal,
  ready:()=>void):Promise<void>{
  signal.throwIfAborted();
  const image=env.PERO_STUDIO_KERNEL_ID;
  const site=studioSite(env.PUBLIC_API_URL);
  if(env.PERO_STUDIO_ENABLED!=='1' || !site ||
    !/^sha256:[0-9a-f]{64}$/.test(image) || !env.OPENCODE_GO_API_KEY?.trim() ||
    !env.BAZIS_B3D_EXPORTER || !isAbsolute(env.BAZIS_B3D_EXPORTER))
    throw Error('Проверьте параметры исполнителя студии.');

  // Приглашения и администраторы проверяются по тем же правилам, что при входе на сайт.
  const {invites,systemAdministratorOwners,cadObjectRoot,studio,approvalProfiles}=webConfig({
    PERO_STUDIO_ENABLED:env.PERO_STUDIO_ENABLED,BAZIS_CAD_OBJECT_ROOT:env.BAZIS_CAD_OBJECT_ROOT,
    BAZIS_B3D_EXPORTER:env.BAZIS_B3D_EXPORTER,BAZIS_WEB_INVITES:env.BAZIS_WEB_INVITES,
    BAZIS_WEB_SYSADMIN_HANDLES:env.BAZIS_WEB_SYSADMIN_HANDLES,
    ...(env.PERO_STUDIO_ASTRA_OWNERS?.trim()&&{
      PERO_STUDIO_ASTRA_OWNERS:env.PERO_STUDIO_ASTRA_OWNERS,
      PERO_APPROVAL3D_PROFILE_OWNERS:env.PERO_APPROVAL3D_PROFILE_OWNERS,
      PERO_APPROVAL3D_PROFILES:env.PERO_APPROVAL3D_PROFILES,
      PERO_APPROVAL3D_OPENAI_BASE_URL:env.PERO_APPROVAL3D_OPENAI_BASE_URL,
      PERO_APPROVAL3D_OPENAI_API_KEY:env.PERO_APPROVAL3D_OPENAI_API_KEY,
      PERO_APPROVAL3D_OPENAI_RELAY_KEY:env.PERO_APPROVAL3D_OPENAI_RELAY_KEY,
      PERO_APPROVAL3D_OPENAI_MAX_CALLS:env.PERO_APPROVAL3D_OPENAI_MAX_CALLS,
      PERO_APPROVAL3D_GO_SUBSCRIPTION_ONLY:env.PERO_APPROVAL3D_GO_SUBSCRIPTION_ONLY,
      OPENCODE_GO_API_KEY:env.OPENCODE_GO_API_KEY,
    }),
  },ROOT_DIR,site.origin);
  if(!studio || !cadObjectRoot || !invites.size)throw Error('Для студии нужны приглашения и каталог изделий.');

  const pool=new pg.Pool({...postgres,max:4,connectionTimeoutMillis:10000});
  pool.on('error',()=>console.error('Прервано подключение к хранилищу студии.'));
  try{
    const check=await pool.query(`SELECT 1 FROM schema_migrations
      WHERE name='045_studio_dispatch.sql' AND to_regclass('studio_dispatch') IS NOT NULL`);
    if(!check.rowCount)throw Error('Миграция очереди студии не установлена.');
    const privateArchive=join(cadObjectRoot,'studio-private');
    if(!(await lstat(vmSocket)).isSocket())throw Error('Недоступен сокет вычислителя.');
    const folder=await lstat(privateArchive);
    if(!folder.isDirectory() || (folder.mode&0o077)!==0)throw Error('Архив не закрыт от других пользователей.');
    await access(privateArchive,constants.R_OK|constants.W_OK|constants.X_OK);
    await access(studio.exporter,constants.X_OK);
    await access(vmSocket,constants.W_OK);
    const id=(await readFile('/run/pero-designs/snapshot-id','utf8')).trim();
    const snapshot=await loadSnapshot('/run/pero-designs/evaluation',id);
    const references=JSON.parse(await readFile('/run/pero-designs/references.json','utf8')) as Reference[];
    manualTool(references);
    const library=compactLibrary(snapshot);
    // Актуальный каталог включает разные узлы. Старые выдачи в архиве
    // открываются и без доступа к исходным образцам.
    try{
      const digest=(await readFile('/run/pero-designs/hardware-sha256','utf8')).trim();
      library.hardware=await loadHardwareCatalog('/run/pero-designs/hardware-kit',digest);
      library.runners=hardwareRunners(library.hardware);
    }catch(error){
      if((error as NodeJS.ErrnoException)?.code!=='ENOENT')
        console.error('Недоступен каталог фурнитуры. Проверьте комплект на стенде.');
    }
    signal.throwIfAborted();
    try{
      const digest=(await readFile('/run/pero-designs/joint-sha256','utf8')).trim();
      library.joints=await loadJointCatalog('/run/pero-designs/joint-kit',digest);
    }catch(error){
      if((error as NodeJS.ErrnoException)?.code!=='ENOENT')
        console.error('Установка стяжек недоступна. Проверьте комплект на стенде.');
    }
    signal.throwIfAborted();
    const provider=await goBackend(env.OPENCODE_GO_API_KEY);
    signal.throwIfAborted();
    const running=runStudioWorker({
      workspaceId:studio.workspaceId,team:{invites,systemAdministratorOwners},signal,
      backend:{
        providerFor:siteProvider(studio.workspaceId,studio.profileFor,approvalProfiles,provider),
        pool,privateArchive,exporter:studio.exporter,library,references,
        kernel:{runtime:'vm',image,vmSocket,timeoutMs:480000},
      },
      onError:()=>console.error('Не удалось обработать очередь студии.'),
    });
    ready();
    await running;
  }finally{await pool.end();}
}
