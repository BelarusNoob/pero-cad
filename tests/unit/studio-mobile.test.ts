import {createElement as h} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {it,expect} from 'vitest';
import {ChatPane,phonePane} from '../../apps/frontend/src/app/work/ChatPane.js';

it('показывает переключатель только при наличии сцены на телефоне, не перекрывает просмотр файла',()=>{
  expect(phonePane(780,true,false)).toBe(true);
  expect(phonePane(781,true,false)).toBe(false);
  expect(phonePane(390,false,false)).toBe(false);
  expect(phonePane(390,true,true)).toBe(false);
});
it.each([false,true])('связывает вкладки с сохранёнными областями чата и модели при выбранной модели %s',model=>{
  const html=renderToStaticMarkup(h(ChatPane,{model,onChat:()=>{},onModel:()=>{}}));
  expect(html).toContain('aria-controls="work-chat"');
  expect(html).toContain('aria-controls="work-model"');
  expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
  expect(html).toContain('id="work-'+(model?'model':'chat')+'-tab" aria-selected="true"');
  expect(html).toContain('>Чат</button>');
  expect(html).toContain('>Модель</button>');
});
