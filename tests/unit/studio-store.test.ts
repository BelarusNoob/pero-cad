import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {createStore,useStore,type Store} from '../../apps/frontend/src/app/data/store.js';

it('хранилище уведомляет подписчиков один раз на изменение и молчит при том же состоянии',()=>{
  const store=createStore({count:0,name:'a'});
  const seen:unknown[]=[];
  const stop=store.subscribe(()=>seen.push(store.get()));
  store.set(store.get());
  expect(seen).toHaveLength(0);
  store.set({count:1,name:'a'});
  store.set(previous=>({count:previous.count+1,name:previous.name}));
  expect(seen.map(s=>(s as {count:number}).count)).toEqual([1,2]);
  stop();
  store.set({count:3,name:'b'});
  expect(seen).toHaveLength(2);
  expect(store.get()).toEqual({count:3,name:'b'});
});

it('сравнение можно задать: равное по содержанию состояние не перерисовывает подписчиков',()=>{
  const same=(a:number[],b:number[])=>a.length===b.length&&a.every((v,i)=>v===b[i]);
  const store=createStore<number[]>([1],same);
  const seen:number[]=[];
  store.subscribe(()=>seen.push(store.get().length));
  store.set([1]);
  expect(seen).toHaveLength(0);
  store.set([1,2]);
  expect(seen).toEqual([2]);
});

it('отписка внутри уведомления действует сразу, подписка внутри уведомления — со следующего изменения',()=>{
  const store=createStore({n:0});
  const calls:string[]=[];
  const stopA=store.subscribe(()=>calls.push('a'));
  store.subscribe(()=>{
    calls.push('b');
    stopA();
    store.subscribe(()=>calls.push('поздний'));
  });
  store.set({n:1});
  expect(calls).toEqual(['a','b']);
  store.set({n:2});
  expect(calls).toEqual(['a','b','b','поздний']);
  store.set({n:3});
  expect(calls).toEqual(['a','b','b','поздний','b','поздний','поздний']);
});

it('компонент читает из хранилища срез состояния через селектор',()=>{
  const store:Store<{title:string;items:string[]}> = createStore({title:'Тумба',items:['a','b']});
  const title=(s:{title:string;items:string[]})=>s.title;
  const count=(s:{title:string;items:string[]})=>s.items.length;
  function View(){
    return createElement('p',null,useStore(store,title),' ',useStore(store,count));
  }
  expect(renderToStaticMarkup(createElement(View))).toBe('<p>Тумба 2</p>');
  store.set({title:'Полка',items:[]});
  expect(renderToStaticMarkup(createElement(View))).toBe('<p>Полка 0</p>');
});
