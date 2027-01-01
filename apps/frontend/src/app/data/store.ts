import {useRef,useSyncExternalStore} from 'react';

/** Состояние вне React: журнал, опрос и выбранная версия изделия живут здесь, а не в компонентах. */
export type Store<T>={
  get():T;
  /** Заменяет состояние; подписчики уведомляются, только когда оно изменилось. */
  set(next:T|((previous:T)=>T)):void;
  subscribe(listener:()=>void):()=>void;
};

export function createStore<T>(initial:T,equal:(a:T,b:T)=>boolean=Object.is):Store<T>{
  let state=initial;
  const listeners=new Set<()=>void>();
  return{
    get:()=>state,
    set(next){
      const value=typeof next==='function'?(next as (previous:T)=>T)(state):next;
      if(equal(value,state))return;
      state=value;
      // Копия: подписчик может отписаться или подписаться прямо внутри уведомления.
      for(const listener of [...listeners])if(listeners.has(listener))listener();
    },
    subscribe(listener){
      listeners.add(listener);
      return()=>{listeners.delete(listener);};
    },
  };
}

/** Селектор читает срез состояния; должен быть стабильным между отрисовками (константа модуля). */
export function useStore<T,S>(store:Store<T>,selector:(state:T)=>S):S{
  const latest=useRef(selector);
  latest.current=selector;
  const cache=useRef<{state:T;value:S}|undefined>(undefined);
  // Снимок пересчитывается только при смене состояния: иначе useSyncExternalStore увидит новое значение и зациклится.
  const getSnapshot=()=>{
    const state=store.get();
    if(!cache.current||cache.current.state!==state)cache.current={state,value:latest.current(state)};
    return cache.current.value;
  };
  return useSyncExternalStore(store.subscribe,getSnapshot,getSnapshot);
}
