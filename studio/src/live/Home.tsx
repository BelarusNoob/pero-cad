import {ArrowUpRight} from 'lucide-react';
import {Cabinet,Construction} from './HomeIllustrations';
import './home.css';

export function Home({onView,onCreate}:{onView:()=>void;onCreate:()=>void}){
  return <main className="live-home" aria-label="Главная">
    <div className="live-home-choices">
      <button type="button" className="home-card home-view" onClick={onView}>
        <Cabinet/>
        <span>Просмотр<ArrowUpRight aria-hidden="true"/></span>
      </button>
      <button type="button" className="home-card home-create" onClick={onCreate}>
        <Construction/>
        <span>Создать<ArrowUpRight aria-hidden="true"/></span>
      </button>
    </div>
  </main>;
}
