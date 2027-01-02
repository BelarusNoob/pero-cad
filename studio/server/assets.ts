import {readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';

type Asset = {body:Buffer; type:string};

// Сайт и локальная студия обслуживают один снимок сборки. Загружаем
// только шрифты из CSS и значок вкладки из HTML этой сборки.
export async function studioAssets(root:string,html:string){
  const dir=join(root,'assets');
  const files=new Map<string,Asset>();
  const names=(await readdir(dir,{withFileTypes:true})).filter(entry=>entry.isFile()).map(entry=>entry.name);
  const linked=new Map<string,string>();
  for(const [tag] of html.matchAll(/<link\b[^>]*>/gi)){
    if(!/\brel=["']icon["']/i.test(tag))continue;
    const icon=/\bhref=["'](?:\.\/|\/)?assets\/(favicon-[a-zA-Z0-9_-]+\.svg)["']/i.exec(tag);
    if(icon)linked.set(icon[1],'image/svg+xml');
  }
  for(const name of names){
    if(!/^[a-zA-Z0-9._-]+\.(js|css)$/.test(name))continue;
    const body=await readFile(join(dir,name));
    const css=name.endsWith('.css');
    files.set(name,{body,type:css?'text/css':'text/javascript'});
    if(css)for(const match of body.toString().matchAll(/url\(\s*["']?(?:(?:\.\/|\/)?assets\/|\.\/)?([a-zA-Z0-9_-][a-zA-Z0-9._-]*\.woff2)["']?\s*\)/g))
      linked.set(match[1],'font/woff2');
  }
  for(const name of names){
    const type=linked.get(name);
    if(type)files.set(name,{body:await readFile(join(dir,name)),type});
  }
  return files;
}
