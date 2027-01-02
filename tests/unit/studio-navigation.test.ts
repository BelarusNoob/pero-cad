import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {afterEach,expect,it,vi} from 'vitest';
import {Shell} from '../../apps/frontend/src/app/shell/Shell.js';

const noop=()=>{};
function render({admin=true,fresh=false}={}){
  return renderToStaticMarkup(createElement(Shell,{
    items:[{id:'one',title:'Тумба',access:'owner',updatedAt:''}],fresh,viewer:false,dark:false,
    onCreate:noop,onView:noop,onItems:noop,onChoose:noop,onTheme:noop,onRefresh:noop,
    onExpenses:admin?noop:undefined,children:'Диалог',
  }));
}
const buttons=(html:string)=>[...html.matchAll(/<aside\b[\s\S]*?<\/aside>/g)].flatMap(([aside])=>
  [...aside.matchAll(/<button[^>]+aria-label="([^"]+)"/g)].map(([,label])=>label));
afterEach(()=>vi.unstubAllGlobals());

it('порядок и пиктограммы одни для свёрнутого и раскрытого меню',()=>{
  const actions=['Поиск','Новое изделие','Просмотр','Мои изделия','Расходы на ИИ','Тёмная тема','Профиль'];
  for(const expanded of [true,false]){
    vi.stubGlobal('localStorage',{getItem:()=>expanded?'1':'0'});
    const html=render({fresh:!expanded});
    expect(buttons(html)).toEqual([expanded?'Свернуть меню':'Открыть меню',...actions]);
    expect(html.match(/<aside\b/g)).toHaveLength(1);
    expect(html.match(/type="search"/g)).toHaveLength(1);
    expect(html).toContain('lucide-square-pen');
    expect(html).toContain('Тумба');
    expect(html.includes('class="shell-history shell-copy" inert=""')).toBe(!expanded);
  }
});

it('сотрудник сохраняет нижнюю группу действий без командных расходов при недоступном хранилище',()=>{
  vi.stubGlobal('localStorage',{getItem:()=>{throw Error('Storage disabled')}});
  const html=render({admin:false});
  expect(buttons(html).slice(-2)).toEqual(['Тёмная тема','Профиль']);
  expect(html).not.toContain('Расходы на ИИ');
  expect(html).toContain('Диалог');
});

it('сохранённая ширина ПК не раскрывает шторку планшета при загрузке',()=>{
  vi.stubGlobal('localStorage',{getItem:()=>'1'});
  vi.stubGlobal('matchMedia',(query:string)=>({matches:query.includes('1110')}));
  expect(buttons(render({fresh:true}))[0]).toBe('Открыть меню');
});
