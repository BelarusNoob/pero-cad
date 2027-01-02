// Локальная приёмка готовой студии. Не сохраняем содержимое страницы и идентификаторы.
import {existsSync} from 'node:fs';
import {chromium} from 'playwright';

const port=Number(process.env.PERO_STUDIO_PORT??5192);
if(!Number.isInteger(port)||port<1||port>65535)throw Error('Проверьте номер порта студии.');
const base='http://127.0.0.1:'+port;
const report={screens:[],idleDraws:null,blocked:0,errors:0};
let browser,phase='Список изделий';
try{
  const directory=await fetch(base+'/studio-api/items',{redirect:'error',signal:AbortSignal.timeout(6000)});
  if(!directory.ok)throw Error();
  const {items}=await directory.json();
  const item=items.find(r=>r.revisionId&&r.access==='owner'&&/^[a-f0-9-]{36}$/i.test(r.id));
  if(!item){phase='Нет собственного изделия с сохранённой версией';throw Error();}
  phase='Запуск Chromium';
  const executablePath=process.env.PERO_ACCEPTANCE_CHROME||process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  browser=await chromium.launch({executablePath,args:['--enable-unsafe-swiftshader'],
    channel:!executablePath&&!existsSync(chromium.executablePath())?'chrome':undefined});
  const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1366,height:850}});
  await context.route('**/*',route=>{
    const req=route.request(),url=new URL(req.url());
    if(req.method()==='GET'&&url.origin===base&&!url.pathname.endsWith('/b3d'))return route.continue();
    report.blocked++;
    return route.abort();
  });
  const page=await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror',()=>report.errors++);
  page.on('response',r=>{if(r.status()>=400)report.errors++;});
  await page.addInitScript(()=>{
    window.frames3d={calls:0,last:0};
    for(const key of ['drawElements','drawArrays','drawElementsInstanced','drawArraysInstanced']){
      const original=WebGL2RenderingContext.prototype[key];
      WebGL2RenderingContext.prototype[key]=function(...args){
        const result=original.apply(this,args);
        if(this.canvas.isConnected&&this.canvas.clientWidth>70){
          window.frames3d.calls++;
          window.frames3d.last=performance.now();
        }
        return result;
      };
    }
  });
  phase='Пустой диалог';
  await page.goto(base+'/',{waitUntil:'domcontentloaded'});
  await page.getByRole('heading',{name:'Что спроектируем?'}).waitFor();
  if(await page.locator('canvas[aria-label]').count())throw Error();
  phase='Первая отрисовка';
  await page.goto(base+'/?item='+item.id,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>window.frames3d.calls>0&&performance.now()-window.frames3d.last>500);
  phase='Простой WebGL';
  report.idleDraws=await page.evaluate(async()=>{
    const initial=window.frames3d.calls;
    await new Promise(resolve=>setTimeout(resolve,5000));
    return window.frames3d.calls-initial;
  });
  if(report.idleDraws!==0)throw Error();
  for(const dark of [false,true]){
    if(dark){
      phase='Переключение темы';
      await page.setViewportSize({width:1366,height:850});
      await page.getByRole('button',{name:'Тёмная тема',exact:true}).first().click();
      await page.locator('.app.dark').waitFor();
    }
    for(const [width,height] of [[1366,850],[1920,919],[781,850],[780,850],[390,844]]){
      phase=(dark?'Тёмная тема ':'Светлая тема ')+width;
      await page.setViewportSize({width,height});
      const tabs=page.getByRole('tablist',{name:'Рабочая область'});
      await tabs.waitFor({state:width<=780?'visible':'hidden'});
      if(width<=780)await page.getByRole('tab',{name:'Модель',exact:true}).click();
      await page.waitForFunction(()=>[...document.querySelectorAll('canvas[aria-label]')].some(c=>
        c.width>1&&c.clientWidth>70&&c.clientHeight>70&&getComputedStyle(c).opacity==='1'));
      const ok=await page.evaluate(async dark=>{
        await document.fonts.ready;
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        const bounds=sel=>document.querySelector(sel)?.getBoundingClientRect();
        const canvas=bounds('.live-canvas'),tools=bounds('.work-toolbar');
        const chat=bounds('#work-chat'),area=bounds('.live-work');
        return !!document.querySelector('.app.dark')===dark&&document.documentElement.scrollWidth<=innerWidth+1&&
          document.querySelectorAll('canvas[aria-label]').length===1&&!document.querySelector('.live-work a[download]')&&
          tools&&tools.left>=canvas.left-1&&tools.right<=canvas.right+1&&
          (innerWidth<=780?chat.width===0:chat.width>=352)&&
          (innerWidth<1366||Math.abs(chat.width/area.width-.335)<.01);
      },dark);
      if(!ok)throw Error();
      report.screens.push({width,height,dark});
      if(width<=780)await page.getByRole('tab',{name:'Чат',exact:true}).click();
    }
  }
  if(report.blocked||report.errors){phase='Ошибки или запрещённые запросы';throw Error();}
  report.passed=true;
}catch{
  report.failedAt=phase;
  process.exitCode=1;
}finally{
  await browser?.close();
  console.log(JSON.stringify(report));
}
