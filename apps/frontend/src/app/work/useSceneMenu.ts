import {useCallback,useLayoutEffect,useRef,useState} from 'react';
import {moveInList} from '../ui/keyboard';
import type {SceneMenu} from './SceneFrame';

export type Menu=SceneMenu|'camera'|'motions'|'parts';
const panels:Record<Menu,string>={
  versions:'.lc-editions',changes:'.cad-diff',details:'.item-info',parts:'.item-info',
  camera:'.work-views',motions:'.work-opening',share:'.scene-explanation',production:'.scene-explanation',
};

export function useSceneMenu(){
  const root=useRef<HTMLElement>(null);
  const opener=useRef<HTMLElement|null>(null);
  const [menu,setMenu]=useState<Menu|null>(null);
  const dismiss=useCallback(()=>setMenu(null),[]);
  function toggle(id:Menu){
    const focus=document.activeElement;
    // При переходе из истории к сравнению или из открывания к составу
    // фокус возвращается к исходной кнопке, которая осталась на экране.
    if(focus instanceof HTMLElement&&(!menu||!focus.closest(panels[menu])))opener.current=focus;
    setMenu(menu===id?null:id);
  }
  useLayoutEffect(()=>{
    if(!menu){
      const target=opener.current;
      opener.current=null;
      if(target?.isConnected&&target.getClientRects().length)target.focus({preventScroll:true});
      return;
    }
    const panel=root.current?.querySelector<HTMLElement>(panels[menu]);
    const preferred=menu==='versions'?'button[aria-pressed=true]':
      menu==='motions'||menu==='parts'?'input[type=search]':'button:enabled';
    (panel?.querySelector<HTMLElement>(preferred)??panel?.querySelector<HTMLElement>('button:enabled'))?.focus({preventScroll:true});
    function keyboard(event:KeyboardEvent){
      if(event.defaultPrevented||event.isComposing||document.querySelector('dialog[open],.ui-popover'))return;
      if(event.key==='Escape'){
        event.preventDefault();
        dismiss();
      }else if(!event.altKey&&!event.ctrlKey&&!event.metaKey&&panel){
        const rows=Array.from(panel.querySelectorAll<HTMLButtonElement>(
          '.lc-editions > button:enabled,.work-views > button:enabled,.item-choice:enabled,.work-opening-list button:enabled'));
        if(moveInList(event.key,event.target,rows))event.preventDefault();
      }
    }
    function outside(event:PointerEvent){
      if(event.target instanceof Element&&!event.target.closest('[data-menu]')){
        // При явном переходе на другой элемент не возвращаем фокус назад.
        opener.current=null;
        dismiss();
      }
    }
    document.addEventListener('keydown',keyboard);
    document.addEventListener('pointerdown',outside);
    return ()=>{
      document.removeEventListener('keydown',keyboard);
      document.removeEventListener('pointerdown',outside);
    };
  },[menu,dismiss]);
  return {root,menu,toggle,dismiss};
}
