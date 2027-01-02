import {Unlink} from 'lucide-react';
import './Guest.css';

// Никакие данные рабочего места не принимаются в качестве гостевой модели.
export function Guest(){
  return <main className="app guest-page">
    <section aria-labelledby="guest-title">
      <Unlink size={26} aria-hidden="true"/>
      <h1 id="guest-title">Ссылка недоступна</h1>
      <p>Посмотреть модель и оставить комментарии по этой ссылке нельзя. Обратитесь к автору изделия.</p>
    </section>
  </main>;
}
