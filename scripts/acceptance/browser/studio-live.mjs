// Локальная приёмка готовой студии. Не сохраняем содержимое страницы и идентификаторы.
import {existsSync} from 'node:fs';
import {chromium} from 'playwright';

const port=Number(process.env.PERO_STUDIO_PORT??5192);
if(!Number.isInteger(port)||port<1||port>65535)throw Error('Проверьте номер порта студии.');
const base='http://127.0.0.1:'+port;
const report={screens:[],idleDraws:null,iconDrift:null,centerDrift:null,blocked:0,errors:0};

async function navigation(page){
  return page.locator('.shell-nav').evaluate(async panel=>{
    await document.fonts.ready;
    await Promise.allSettled(panel.getAnimations().map(animation=>animation.finished));
    const icons=panel.querySelectorAll('.shell-icon, .ui-btn__icon');
    return {width:panel.getBoundingClientRect().width,centers:[...icons].map(icon=>{
      const {x,y,width,height}=icon.getBoundingClientRect();
      return [x+width/2,y+height/2];
    })};
  });
}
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
  page.on('response',r=>{
    if(r.status()>=400||r.request().resourceType()==='font'&&
      r.headers()['content-type']?.split(';')[0]!=='font/woff2')report.errors++;
  });
  await page.addInitScript(()=>{
    window.frames3d={calls:0,last:0};
    // Снимаем только границы непрозрачного силуэта до очистки буфера. Ось WebGL Y направлена вверх.
    let sampling=false;
    function measure(gl){
      sampling=false;
      const w=gl.drawingBufferWidth,h=gl.drawingBufferHeight;
      const scene=gl.canvas.closest('.live-canvas').getBoundingClientRect();
      const box=gl.canvas.getBoundingClientRect(),pixels=new Uint8Array(w*h*4);
      gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
      let left=w,right=-1,bottom=h,top=-1;
      for(let i=0;i<w*h;i++){
        if(pixels[i*4+3]<250)continue;
        const x=i%w,y=Math.floor(i/w);
        left=Math.min(left,x);right=Math.max(right,x);bottom=Math.min(bottom,y);top=Math.max(top,y);
      }
      if(left>right||Math.min(left,w-1-right,bottom,h-1-top)<=0)return;
      const dx=box.left+(left+right+1)*box.width/(2*w)-scene.left-scene.width/2;
      const dy=box.bottom-(bottom+top+1)*box.height/(2*h)-scene.top-scene.height/2;
      window.frames3d.center=Math.max(Math.abs(dx),Math.abs(dy));
    }
    for(const key of ['drawElements','drawArrays','drawElementsInstanced','drawArraysInstanced']){
      const original=WebGL2RenderingContext.prototype[key];
      WebGL2RenderingContext.prototype[key]=function(...args){
        const result=original.apply(this,args);
        if(this.canvas.isConnected&&this.canvas.clientWidth>70){
          window.frames3d.calls++;
          window.frames3d.last=performance.now();
          if(innerWidth===390&&!sampling&&this.canvas.clientWidth===390&&this.canvas.matches('[aria-label]')){
            sampling=true;
            queueMicrotask(()=>measure(this));
          }
        }
        return result;
      };
    }
  });
  phase='Пустой диалог';
  await page.goto(base+'/',{waitUntil:'domcontentloaded'});
  await page.getByRole('heading',{name:'Что спроектируем?'}).waitFor();
  if(await page.locator('canvas[aria-label]').count())throw Error();
  phase='Положение значков меню';
  const opened=await navigation(page);
  await page.getByRole('button',{name:'Свернуть меню',exact:true}).click();
  const folded=await navigation(page);
  if(opened.width<224||folded.width!==44||opened.centers.length<7||opened.centers.length!==folded.centers.length)throw Error();
  report.iconDrift=Math.max(...opened.centers.map(([x,y],i)=>
    Math.max(Math.abs(x-22),Math.abs(x-folded.centers[i][0]),Math.abs(y-folded.centers[i][1]))));
  if(report.iconDrift>.5)throw Error();
  phase='Первая отрисовка';
  await page.goto(base+'/?item='+item.id,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>window.frames3d.calls>0&&performance.now()-window.frames3d.last>500);
  phase='Настройка панели и шрифты';
  if((await navigation(page)).width!==44||!await page.evaluate(async()=>{
    for(const [selector,family] of [['.app.live','IBM Plex Sans'],['.scene-summary > span','IBM Plex Mono']]){
      const style=getComputedStyle(document.querySelector(selector));
      if(!style.fontFamily.startsWith('"'+family+'"'))return false;
      const fonts=await document.fonts.load(style.fontWeight+' '+style.fontSize+' "'+family+'"','Размер 123');
      if(fonts.length<2||fonts.some(face=>face.status!=='loaded'))return false;
    }
    return true;
  }))throw Error();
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
      if(width===390)await page.evaluate(()=>{window.frames3d.center=null;});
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
      if(width===390){
        phase+=' центрирование';
        const drift=await page.evaluate(()=>window.frames3d.center);
        if(!Number.isFinite(drift)||drift>2)throw Error();
        report.centerDrift=Math.max(report.centerDrift??0,drift);
      }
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
