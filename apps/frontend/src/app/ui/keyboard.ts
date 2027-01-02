/** Индекс внутри списка доступных команд. Не забираем клавиши другой оси и Tab. */
export function focusIndex(key:string,current:number,count:number,axis:'horizontal'|'vertical'){
  if(!count)return;
  if(key==='Home')return 0;
  if(key==='End')return count-1;
  if(key===(axis==='horizontal'?'ArrowRight':'ArrowDown'))return (current+1)%count;
  if(key===(axis==='horizontal'?'ArrowLeft':'ArrowUp'))return (current+count-1)%count;
}

export function moveInList(key:string,target:EventTarget|null,items:HTMLButtonElement[],roving=false){
  if(!(target instanceof HTMLButtonElement))return false;
  const current=items.indexOf(target);
  if(current<0)return false;
  const next=focusIndex(key,current,items.length,'vertical');
  if(next===undefined)return false;
  if(roving)items.forEach((item,index)=>{item.tabIndex=index===next?0:-1;});
  items[next].focus();
  return true;
}
