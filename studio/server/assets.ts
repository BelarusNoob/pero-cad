import {readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';

type Asset = {body:Buffer; type:string};

// Сайт и локальная студия обслуживают один снимок сборки. Из шрифтов
// доступны только локальные WOFF2, на которые указывают её таблицы стилей.
export async function studioAssets(root:string){
  const dir=join(root,'assets');
  const files=new Map<string,Asset>();
  const names=(await readdir(dir,{withFileTypes:true})).filter(entry=>entry.isFile()).map(entry=>entry.name);
  const fonts=new Set<string>();
  for(const name of names){
    if(!/^[a-zA-Z0-9._-]+\.(js|css)$/.test(name))continue;
    const body=await readFile(join(dir,name));
    const css=name.endsWith('.css');
    files.set(name,{body,type:css?'text/css':'text/javascript'});
    if(css)for(const match of body.toString().matchAll(/url\(\s*["']?(?:(?:\.\/|\/)?assets\/|\.\/)?([a-zA-Z0-9_-][a-zA-Z0-9._-]*\.woff2)["']?\s*\)/g))
      fonts.add(match[1]);
  }
  for(const name of names){
    if(fonts.has(name))files.set(name,{body:await readFile(join(dir,name)),type:'font/woff2'});
  }
  return files;
}
