import {readFileSync} from 'node:fs';
import {expect, it} from 'vitest';

const read=(path:string)=>readFileSync('apps/frontend/src/'+path,'utf8');

it('задаёт отдельные интервалы для сообщений, карточек, списков и телефона',()=>{
  const css=read('app/motion.css');
  for(const [selector,token] of [['.thread-in','enter'],['.selection-card','enter'],['.lc-menu','menu'],['.phone-tabs','view']]){
    const rule=css.slice(css.indexOf(selector),css.indexOf('}',css.indexOf(selector)));
    expect(rule).toContain('var(--motion-'+token+')');
  }
  expect(css).toContain('prefers-reduced-motion: no-preference');
});

it('ограничивает общую шкалу движения рабочей студией',()=>{
  expect(read('live/studio.css')).toContain("@import '../app/motion.css'");
  const css=read('app/motion.css');
  const tokens=css.match(/\.app\.live\s*\{([^}]+)\}/)?.[1];
  expect(tokens).toContain('--motion-ease: cubic-bezier(0.2, 0, 0, 1)');
  for(const [key,duration] of Object.entries({press:90,hover:120,menu:160,enter:180,view:200,theme:220,panel:240})){
    expect(tokens).toContain('--motion-'+key+': '+duration+'ms;');
  }
  expect(css).toContain('background-color var(--motion-theme)');
  expect(css).toContain('translate var(--motion-press)');
  expect(css).not.toMatch(/transition\s*:\s*all\b|(?:^|,)\s*\*\s*\{\s*transition\s*:\s*[^n]/m);
});

it('использует одну шкалу для кнопок, меню, полей и переключателей',()=>{
  for(const name of ['ui/Button','ui/Tabs','ui/Field','ui/List','ui/Menu','ui/Split','ui/Surface','work/Questions']){
    const css=read('app/'+name+'.css');
    expect(css,name).toContain('var(--motion-');
    expect(css,name).not.toMatch(/(?:transition|animation)\s*:[^;\n]*\d+ms/);
  }
  expect(read('app/ui/Menu.css')).toContain('ui-popover-in var(--motion-menu)');
});

it('без декоративного движения не остаётся ни задержек, ни сдвига при нажатии',()=>{
  const css=read('app/motion.css');
  const reduced=css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
  expect(reduced).toContain('.app.live *::before');
  expect(reduced).toContain('transition: none !important;');
  expect(reduced).toContain('animation: none !important;');
  expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\)[^}]+:active\s*\{[^}]+translate:/);
});
