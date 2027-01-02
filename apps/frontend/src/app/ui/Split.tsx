import {useLayoutEffect,useRef,useState,type RefObject} from 'react';
import './Split.css';

const initial=.335;
export function splitSize(available:number,share=initial){
  const max=Math.min(950,available*.54);
  const min=Math.min(max,Math.max(353,available*.27));
  return {min,max,width:Math.max(min,Math.min(max,available*share))};
}

export function splitAt(area:Pick<DOMRect,'left'|'width'>,clientX:number){
  if(!area.width)return initial;
  return splitSize(area.width,(clientX-area.left)/area.width).width/area.width;
}

export function splitKey(available:number,share:number,key:string){
  if(!available)return;
  const {min,max,width}=splitSize(available,share);
  if(key==='Home')return min/available;
  if(key==='End')return max/available;
  if(key!=='ArrowLeft'&&key!=='ArrowRight')return;
  return splitSize(available,width/available+(key==='ArrowLeft'?-.02:.02)).width/available;
}

/** Меняет только ширину панели, не обновляя всё рабочее место при каждом движении. */
export function Split({area,controls}:{area:RefObject<HTMLElement|null>;controls:string}){
  const [available,setAvailable]=useState(0);
  const [share,setShare]=useState(initial);
  const offset=useRef(0);
  const {min,max,width}=splitSize(available,share);
  useLayoutEffect(()=>{
    const node=area.current;
    if(!node)return;
    const measure=()=>setAvailable(node.getBoundingClientRect().width);
    measure();
    const observer=new ResizeObserver(measure);
    observer.observe(node);
    return ()=>{observer.disconnect();node.style.removeProperty('--chat-width');};
  },[area]);
  useLayoutEffect(()=>{
    if(width)area.current?.style.setProperty('--chat-width',width+'px');
  },[area,width]);
  return <div className="ui-split" role="separator" aria-label="Ширина чата" aria-orientation="vertical"
    aria-controls={controls} tabIndex={0} aria-valuenow={Math.round(width)} aria-valuemin={Math.round(min)}
    aria-valuemax={Math.round(max)} aria-valuetext={Math.round(width)+' пикс.'}
    onPointerDown={e=>{
      if(!e.isPrimary||e.button!==0)return;
      e.preventDefault();
      const rect=e.currentTarget.getBoundingClientRect();
      offset.current=e.clientX-rect.left-rect.width/2;
      e.currentTarget.setPointerCapture(e.pointerId);
    }}
    onPointerMove={e=>{
      if(e.isPrimary&&e.currentTarget.hasPointerCapture(e.pointerId)&&area.current)
        setShare(splitAt(area.current.getBoundingClientRect(),e.clientX-offset.current));
    }}
    onKeyDown={e=>{
      const next=splitKey(available,share,e.key);
      if(next===undefined)return;
      e.preventDefault();setShare(next);
    }}/>;
}
