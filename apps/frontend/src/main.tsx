import { createRoot } from 'react-dom/client';
import { App } from './App';
import './style.css';

const root=createRoot(document.getElementById('root')!);
const live=document.querySelector<HTMLMetaElement>('meta[name="pero-live"]');
if(live){
  void import('./live/Studio').then(({Studio})=>root.render(<Studio teamPage={live.content==='team'}/>)).catch(()=>{
    root.render(<p role="alert">Студия не загрузилась. Обновите страницу для повторной попытки.</p>);
  });
}else root.render(<App />);
