import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import './Page.css';

export type PageProps = {
  title: ReactNode;
  /** Возврат к рабочему месту: «← К диалогу». */
  back?: { href: string; label: string };
  /** Справа от заголовка: пометка, счётчик, действие. */
  meta?: ReactNode;
  children: ReactNode;
  className?: string;
};

/** Страница «Кабинета»: до 875 px, отступы сверху 26 и по бокам 46 на широком экране. */
export function Page({ title, back, meta, children, className }: PageProps) {
  return (
    <main className={'ui-page' + (className ? ' ' + className : '')}>
      {back && <a className="ui-page__back" href={back.href}><ArrowLeft size={16} aria-hidden="true" />{back.label}</a>}
      <header className="ui-page__header">
        <h1 className="ui-page__title">{title}</h1>
        {meta && <div className="ui-page__meta">{meta}</div>}
      </header>
      {children}
    </main>
  );
}

export function SectionTitle({ children, id }: { children: ReactNode; id?: string }) {
  return <h2 id={id} className="ui-section-title">{children}</h2>;
}
