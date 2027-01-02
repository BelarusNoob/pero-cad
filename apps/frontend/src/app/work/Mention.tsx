import {createContext,useCallback,useContext,useLayoutEffect,useMemo,useState,type ReactNode} from 'react';
import {partLookup} from '../../live/GeometryReview';
import {displayText} from '../../live/ChatText';
import type {LiveArtifact,Pin} from '../../live/types';
import './Mention.css';

type Target=Pick<Pin,'revisionId'|'partId'>;
type Selection=Target&{file?:string};
type Entry={part:LiveArtifact['parts'][number];label:string};

// В сборке дополнительно проверяем, что пометка относится к тому же объекту
// исходной версии. Повтор названия допустим, повтор идентификатора — нет.
export function mentionIndex(artifact?:LiveArtifact|null,source?:LiveArtifact|null){
  const index=new Map<string,Entry>();
  if(!artifact||source===null)return index;
  const lookup=partLookup(artifact.parts);
  const original=source&&partLookup(source.parts);
  for(const part of artifact.parts){
    const row=lookup(part.sourceId);
    if(row&&(!original||original(part.sourceId)?.part.id===part.id))index.set(part.sourceId,row);
  }
  return index;
}
export function resolveMention(index:ReadonlyMap<string,Entry>,revisionId?:string,target?:Target){
  if(target&&target.revisionId===revisionId)return index.get(target.partId);
}

type Controls={
  revisionId?:string;index:Map<string,Entry>;
  preview?:string;selected?:string;
  show:(target:Target)=>void;
  clear:(target:Target)=>void;
  activate:(target:Target)=>void;
  pick:(id:string|null)=>void;
};
const Context=createContext<Controls|undefined>(undefined);
export const useMentions=()=>useContext(Context);

export function MentionScope({artifact,revisionId,source,onOpen,children}:{
  artifact?:LiveArtifact|null;revisionId?:string;source?:LiveArtifact|null;
  onOpen:(id:string)=>void;children:ReactNode;
}){
  const [picked,setPicked]=useState<Selection>();
  const [over,setOver]=useState<Target>();
  const index=useMemo(()=>mentionIndex(artifact,source),[artifact,source]);
  const all=useMemo(()=>source===undefined?index:mentionIndex(artifact),[artifact,index,source]);
  const preview=resolveMention(index,revisionId,over)?.part.id;
  const selected=picked?.file&&picked.file!==artifact?.sha256?undefined:resolveMention(all,revisionId,picked)?.part.id;
  const clear=useCallback((target:Target)=>{
    setOver(prev=>prev?.revisionId===target.revisionId&&prev.partId===target.partId?undefined:prev);
  },[]);
  useLayoutEffect(()=>setOver(undefined),[artifact,revisionId]);
  useLayoutEffect(()=>{
    if(picked&&(picked.revisionId!==revisionId||artifact&&!selected))setPicked(undefined);
  },[picked,revisionId,artifact,selected]);
  function pick(id:string|null){
    setOver(undefined);
    const part=id?all.get(id)?.part:undefined;
    setPicked(part&&revisionId?{revisionId,partId:part.sourceId,file:part.id===part.sourceId?artifact?.sha256:undefined}:undefined);
  }
  return <Context.Provider value={{revisionId,index,selected,preview,pick,show:setOver,clear,
    activate:target=>{
      if(target.revisionId===revisionId)pick(target.partId);
      else{setOver(undefined);setPicked(target);}
      onOpen(target.revisionId);
    }}}>
    {children}
  </Context.Provider>;
}

export function Mention({target,label,version,disabled=false,onRevision}:{
  target:Target;label:string;version?:number;disabled?:boolean;onRevision?:(id:string)=>void;
}){
  const context=useMentions();
  const match=context&&resolveMention(context.index,context.revisionId,target);
  const clear=context?.clear;
  const {revisionId,partId}=target;
  useLayoutEffect(()=>()=>clear?.({revisionId,partId}),[clear,revisionId,partId]);
  const prior=context?.revisionId!==target.revisionId;
  const text=displayText(match?.label??label);
  if(!match&&(!prior||!onRevision||!version))
    return <span className="mention-missing">{text}. Выберите деталь заново.</span>;
  const active=!!match&&context?.selected===match.part.id;
  return <button type="button" className="part-mention" disabled={disabled}
    aria-pressed={active} data-preview={!!match&&context?.preview===match.part.id}
    onPointerEnter={()=>{if(match)context?.show(target)}} onPointerLeave={()=>context?.clear(target)}
    onFocus={()=>{if(match)context?.show(target)}} onBlur={()=>context?.clear(target)}
    onClick={()=>context?context.activate(target):onRevision?.(target.revisionId)}>
    {text}{version&&<small>Версия {version}</small>}
  </button>;
}
