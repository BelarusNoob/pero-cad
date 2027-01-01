import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Box, House, Moon, PenTool, Search, SquarePen, Sun, X } from 'lucide-react';
import { Brief } from './Brief';
import { Desk } from './Desk';
import { openLibrary, sample } from './library';
import type { Artifact } from './artifacts';

const Artifacts = lazy(() => import('./ProofViewer').then((m) => ({ default: m.ProofViewer })));
const bundle: Artifact[] = JSON.parse(document.getElementById('pero-artifacts')?.textContent || '[]');

const tabs = [
  { title: 'Главная', icon: House },
  { title: 'Просмотр', icon: Box },
  { title: 'Создание', icon: PenTool },
] as const;
type Page = (typeof tabs)[number]['title'];

export function Brand() {
  return (
    <svg className="brand-icon" width="27" height="27" viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <path
        d="M3 9 16 2l13 7v14l-13 7L3 23Z"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinejoin="round"
      />
      <path
        d="m3 9 13 7 13-7M16 16v14M9.5 12.5v14M9.5 12.5l13-7"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function App() {
  const [page, setPage] = useState<Page>(bundle.length ? 'Просмотр' : 'Создание');
  const reviewing = page === 'Просмотр' && bundle.length > 0;
  const [visited, setVisited] = useState(!reviewing);
  useEffect(() => {
    if (!reviewing) setVisited(true);
  }, [reviewing]);
  const [dark, setDark] = useState(() => {
    try {
      return localStorage.getItem('pero.studio.theme') === 'dark';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('pero.studio.theme', dark ? 'dark' : 'light');
    } catch {
      /* Сама смена темы работает и без хранилища. */
    }
  }, [dark]);
  const [storage] = useState(openLibrary);
  const [library, setLibrary] = useState(storage.state);
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [warning, setWarning] = useState(storage.warning);
  const dialog = useRef<HTMLDialogElement>(null);
  const item = library.items.find((it) => it.id === library.active)!;
  const filtered = library.items.filter((it) =>
    (it.title + ' ' + it.brief).toLowerCase().includes(query.trim().toLowerCase()),
  );
  useEffect(() => {
    void storage.save(library).then(setWarning);
  }, [storage, library]);
  function start() {
    dialog.current?.close();
    setPage('Создание');
    setCreating(true);
  }
  function navigate(tab: Page) {
    setPage(tab);
  }
  return (
    <div className={'app' + (dark ? ' dark' : '')}>
      <header className="top">
        <div className="logo">
          <Brand />
          PERO <span>CAD</span>
        </div>
        <nav aria-label="Разделы">
          {tabs.map(({ title, icon: Icon }) => (
            <button
              key={title}
              aria-current={page === title ? 'page' : undefined}
              onClick={() => navigate(title)}
            >
              <Icon size={16} />
              {title}
            </button>
          ))}
        </nav>
        <div className="system">
          <span className="prototype">Прототип</span>
          <button
            className="icon"
            aria-label={dark ? 'Светлая тема' : 'Тёмная тема'}
            onClick={() => setDark(!dark)}
          >
            {dark ? <Sun /> : <Moon />}
          </button>
        </div>
      </header>
      {page === 'Главная' ? (
        <main className="home">
          <div className="home-inner">
            <Brand />
            <h1>PERO CAD</h1>
            <p>Рабочее пространство для проектирования мебели</p>
            <div className="home-links">
              {tabs.slice(1).map(({ title, icon: Icon }) => (
                <button key={title} onClick={() => (title === 'Создание' ? start() : navigate(title))}>
                  <Icon />
                  <ArrowUpRight />
                  <strong>{title}</strong>
                  <span>
                    {title === 'Просмотр'
                      ? 'Изучите модель, откройте ящики и проверьте размеры.'
                      : 'Обсудите изделие и попробуйте разные варианты отделки.'}
                  </span>
                </button>
              ))}
            </div>
          </div>
        </main>
      ) : null}
      {creating && (
        <div className="work-pane" hidden={page !== 'Создание'}>
          <Brief
            onCancel={() => setCreating(false)}
            onCreate={(brief, value, notes) => {
              const fresh = sample(
                library.items.length + 1,
                brief.trim() || 'Фото без описания',
                value,
                notes,
              );
              setLibrary({ active: fresh.id, items: [fresh, ...library.items] });
              setCreating(false);
            }}
          />
        </div>
      )}
      {bundle.length > 0 && (
        <div className="work-pane" hidden={!reviewing}>
          <Suspense fallback={<div className="loading">Открываем файл…</div>}>
            <Artifacts items={bundle} dark={dark} />
          </Suspense>
        </div>
      )}
      {visited && (
        <div
          className="work-pane"
          hidden={reviewing || page === 'Главная' || (page === 'Создание' && creating)}
        >
          <Desk
            key={item.id}
            item={item}
            viewer={page === 'Просмотр'}
            dark={dark}
            create={start}
            history={() => {
              setQuery('');
              dialog.current?.showModal();
            }}
            persist={(session) =>
              setLibrary((prev) => ({
                ...prev,
                items: prev.items.map((it) => (it.id === item.id ? { ...it, session } : it)),
              }))
            }
          />
        </div>
      )}
      {warning && (
        <div role="alert" className="storage-warning">
          <span>{warning}</span>
        </div>
      )}
      <dialog
        className="library"
        ref={dialog}
        aria-label="Изделия"
        onClick={(e) => {
          if (e.target === e.currentTarget) dialog.current?.close();
        }}
      >
        <div>
          <div className="library-top">
            <h2>Изделия</h2>
            <button className="icon" aria-label="Закрыть" onClick={() => dialog.current?.close()}>
              <X />
            </button>
          </div>
          <label>
            <Search size={16} />
            <input
              aria-label="Поиск изделий"
              placeholder="Поиск изделий"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <button className="fresh" onClick={start}>
            <SquarePen size={16} />
            Новое изделие
          </button>
          {filtered.map((it) => (
            <button
              className="stored"
              aria-current={it.id === item.id}
              key={it.id}
              onClick={() => {
                setLibrary({ ...library, active: it.id });
                dialog.current?.close();
              }}
            >
              <Box size={17} />
              <span>{it.title}</span>
              <small>Редакция {it.session.current}</small>
            </button>
          ))}
          {!filtered.length && <p className="hint">Совпадений нет.</p>}
        </div>
      </dialog>
    </div>
  );
}
