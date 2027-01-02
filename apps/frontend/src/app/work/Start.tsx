import type {ReactNode} from 'react';
import {Folder} from 'lucide-react';
import {Mark} from '../shell/Shell';
import './Start.css';

// Форма остаётся смонтированной при переходе к ленте, включая вложения и фокус ввода.
export function Start({empty,model,children}:{empty:boolean;model?:string;children:ReactNode}){
  return <>
    {empty&&<h1 className="start-title"><Mark size={36}/>Что спроектируем?</h1>}
    {children}
    {empty&&<div className="start-meta">
      <button type="button" disabled title="Проекты пока недоступны" aria-label="Выбрать проект. Проекты пока недоступны">
        <Folder size={15} aria-hidden="true"/>Выбрать проект
      </button>
      <span title={model}>{model}</span>
    </div>}
  </>;
}
