import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { App } from './App';
import {studioEntry} from './app/data/shares';
import {Guest} from './app/pages/Guest';
import './style.css';

const root=createRoot(document.getElementById('root')!);
const live=document.querySelector<HTMLMetaElement>('meta[name="pero-live"]');
if(live){
  const teamPage=live.content==='team';
  let guest=false;
  function separateGuest(){
    const entry=studioEntry(location.search,location.hash);
    if(entry.kind==='studio')return guest;
    guest=true;
    // Убираем рабочее место вместе с опросом журнала и локальными черновиками.
    // Возврат из гостевого режима возможен только при новой загрузке студии.
    flushSync(()=>root.render(<Guest/>));
    if(entry.kind==='legacy'&&teamPage)location.replace(entry.href);
    else history.replaceState(null,'',location.pathname+'#guest');
    return true;
  }
  window.addEventListener('hashchange',separateGuest);
  window.addEventListener('popstate',separateGuest);
  if(!separateGuest()){
    void import('./live/Studio').then(({Studio})=>{
      if(!separateGuest())root.render(<Studio teamPage={teamPage}/>);
    }).catch(()=>{
      if(!guest)root.render(<p role="alert">Студия не загрузилась. Обновите страницу для повторной попытки.</p>);
    });
  }
}else root.render(<App />);
