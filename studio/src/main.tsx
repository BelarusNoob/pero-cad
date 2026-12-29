import { createRoot } from 'react-dom/client';
import { App } from './App';
import './style.css';

const root=createRoot(document.getElementById('root')!);
if(document.querySelector('meta[name="pero-live"]')){
  void import('./live/Studio').then(({Studio})=>root.render(<Studio/>)).catch(()=>{
    root.render(<p role="alert">Студия не загрузилась. Обновите страницу для повторной попытки.</p>);
  });
}else root.render(<App />);
