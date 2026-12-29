import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  ArrowUpRight,
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardPenLine,
  Columns2,
  Eye,
  Grid2X2,
  History,
  Layers,
  Maximize,
  MessageSquare,
  Minus,
  PanelLeft,
  Plus,
  Ruler,
  Scan,
  SquarePen,
  X,
} from 'lucide-react';
import { addEntry, changeFinish, switchVersion, type Session } from './session';
import { partNames, type CameraAction, type Finish } from './types';
import { Finishes, Parts, Tool, drawers, finishNames, useDismiss } from './controls';
import { type Item } from './library';
import './desk.css';

const Scene = lazy(() => import('./scene/FurnitureView').then((mod) => ({ default: mod.FurnitureView })));

type DeskProps = {
  item: Item;
  dark: boolean;
  viewer: boolean;
  persist: (session: Session) => void;
  history: () => void;
  create: () => void;
};

function Badge() {
  return (
    <svg viewBox="0 0 32 32" width={26} height={26} aria-hidden="true" className="badge">
      {Array.from({ length: 8 }, (_, i) => (
        <path d="M16 16 Q10 11 16 2 Q22 11 16 16" transform={'rotate(' + i * 45 + ' 16 16)'} key={i} />
      ))}
    </svg>
  );
}
const dimensions = '1 400 × 450 × 800 мм';

export function Desk({ item, dark, viewer, persist, history, create }: DeskProps) {
  const { session } = item;
  const [selected, setSelected] = useState<string[]>([]);
  const [opened, setOpened] = useState<string[]>([]);
  const [panelHidden, setPanelHidden] = useState(false);
  const [compare, setCompare] = useState(false);
  const [menu, setMenu] = useState<'parts' | 'versions' | 'camera' | null>(null);
  const [grid, setGrid] = useState(false);
  const [xray, setXray] = useState(false);
  const [measure, setMeasure] = useState(false);
  const [camera, setCamera] = useState<{ mode: CameraAction; seq: number }>({ mode: 'home', seq: 0 });
  const [note, setNote] = useState('');
  const [split, setSplit] = useState<number>();
  const [mobileChat, setMobileChat] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const revision = session.versions[session.current - 1];
  const visible = compare && revision.parent ? session.versions[revision.parent - 1] : revision;
  const toggleMenu = (id: typeof menu) => setMenu((prev) => (prev === id ? null : id));
  useDismiss(useCallback(() => setMenu(null), []));
  const move = (mode: CameraAction) => {
    setCamera((prev) => ({ mode, seq: prev.seq + 1 }));
    setMenu(null);
  };
  const go = (id: number) => {
    persist(switchVersion(session, id));
    setCompare(false);
    setMenu(null);
  };
  const pick = (finish: Finish) => {
    const target =
      selected.length === 0 ? 'Комод' : selected.length === 1 ? partNames[selected[0]] : 'Выбранные детали';
    persist(changeFinish(session, selected, finish, target + ' — ' + finishNames[finish].toLowerCase()));
    setCompare(false);
  };
  const select = useCallback((key: string | null, additive: boolean) => {
    setSelected((prev) =>
      !key
        ? []
        : additive
          ? prev.includes(key)
            ? prev.filter((k) => k !== key)
            : [...prev, key]
          : prev.length === 1 && prev[0] === key
            ? []
            : [key],
    );
  }, []);
  const addressed = selected.filter((id) => drawers.includes(id));
  const openTargets = addressed.length ? addressed : drawers;
  const allOpen = openTargets.every((id) => opened.includes(id));
  const toggleDrawers = () =>
    setOpened(
      allOpen ? opened.filter((id) => !openTargets.includes(id)) : [...new Set([...opened, ...openTargets])],
    );
  const openLabel =
    (allOpen ? 'Закрыть ' : 'Открыть ') +
    (addressed.length === 1 ? 'ящик' : addressed.length ? 'выбранные' : 'все');

  const hidden = viewer || panelHidden;
  const send = () => {
    if (!note.trim()) return;
    persist(addEntry(session, note, selected));
    setNote('');
  };
  useEffect(() => {
    if (session.entries.length && content.current) content.current.scrollTop = content.current.scrollHeight;
  }, [session.entries.length, mobileChat, hidden]);
  function resize(w: number) {
    setSplit(Math.max(320, Math.min(w, window.innerWidth * 0.54)));
  }
  const last = session.versions.length;
  return (
    <main className={'desk' + (hidden ? ' no-chat' : '') + (mobileChat ? ' show-mobile' : '')}>
      {!hidden && (
        <section className="discussion" aria-label="Обсуждение" style={{ width: split }}>
          <div className="desk-title">
            <Tool label="Изделия" icon={PanelLeft} onClick={history} />
            <strong>{item.title}</strong>
            <Tool label="Новое изделие" icon={SquarePen} onClick={create} />
            <Tool
              label="Скрыть чат"
              icon={X}
              onClick={() => {
                setPanelHidden(true);
                setMobileChat(false);
              }}
            />
          </div>
          <div ref={content} className="thread">
            <div className="question">{item.brief}</div>
            <div className="response">
              <Badge />
              <p>
                Ящики расположены в три ряда по два. На фасадах вертикальная фрезеровка, ручки и опоры из
                чёрного металла.
              </p>
              <details>
                <summary>
                  <ChevronRight size={15} />
                  Конструкция и размеры
                </summary>
                <dl>
                  <dt>Ширина</dt>
                  <dd>1 400 мм</dd>
                  <dt>Глубина с ручками</dt>
                  <dd>450 мм</dd>
                  <dt>Высота</dt>
                  <dd>800 мм</dd>
                  <dt>Глубина крышки</dt>
                  <dd>426 мм</dd>
                  <dt>Выдвижение</dt>
                  <dd>305 мм</dd>
                </dl>
              </details>
            </div>
            {compare ? (
              <button className="tool-text" onClick={() => setCompare(false)}>
                Закончить сравнение и вернуться к правкам
              </button>
            ) : (
              <Finishes
                revision={revision}
                selected={selected}
                onPick={pick}
                onClear={() => select(null, false)}
              />
            )}
            <p className="hint">
              {selected.length
                ? 'Отделка изменится только у выбранных деталей.'
                : 'Выберите фасад на модели, чтобы изменить только его отделку.'}
            </p>
            {last > 1 && (
              <div className="status-note">
                <Check size={15} />
                Редакция {session.current}. {revision.note}
              </div>
            )}
            {session.entries.map((entry) => (
              <div className="entry" key={entry.id}>
                <div className="question">
                  <button
                    aria-label={'Открыть пометку из редакции ' + entry.revision}
                    onClick={() => {
                      go(entry.revision);
                      setSelected(entry.targets);
                    }}
                  >
                    <ClipboardPenLine size={14} />
                    Редакция {entry.revision}
                    <ArrowUpRight size={14} />
                  </button>
                  {entry.targets.length > 0 && (
                    <small>{entry.targets.map((id) => partNames[id]).join(', ')}</small>
                  )}
                  <span>{entry.text}</span>
                </div>
              </div>
            ))}
          </div>
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            {selected.length > 0 && (
              <div className="targets">
                {selected.map((id) => (
                  <button type="button" key={id} onClick={() => select(id, true)}>
                    {partNames[id]}
                    <X size={12} />
                  </button>
                ))}
              </div>
            )}
            <textarea
              value={note}
              aria-label="Пометка к изделию"
              ref={input}
              disabled={compare}
              placeholder={selected.length ? 'Пометка к выбранным деталям…' : 'Оставить пометку к изделию…'}
              onChange={(e) => setNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send();
                }
              }}
            />
            <div className="composer-foot">
              <small>Локальный пример без ИИ</small>
              <button
                className="send"
                disabled={compare || !note.trim()}
                aria-label="Добавить пометку"
                title="Добавить пометку"
              >
                <ArrowUp size={19} />
              </button>
            </div>
          </form>
        </section>
      )}
      {!hidden && (
        <div
          className="separator"
          role="separator"
          tabIndex={0}
          aria-label="Ширина чата"
          aria-orientation="vertical"
          onDoubleClick={() => setSplit(undefined)}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(e.clientX);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft')
              resize((split ?? 410) + (e.key === 'ArrowRight' ? 20 : -20));
          }}
        />
      )}
      <section className="canvas" aria-label="3D-модель">
        <Suspense fallback={<div className="loading">Загружаем модель…</div>}>
          <Scene
            finish={visible.finish}
            accents={visible.accents}
            selected={selected}
            onSelect={select}
            opened={opened}
            grid={grid}
            dark={dark}
            xray={xray && !compare}
            dimensions={measure}
            camera={camera}
          />
        </Suspense>
        <div className="scene-title">
          {hidden && !viewer && (
            <Tool label="Показать чат" onClick={() => setPanelHidden(false)} icon={MessageSquare} />
          )}
          <div className="model-name">
            <h1>
              <span className="full-title">{item.title}</span>
              <span className="short-title">{item.id === '1' ? item.title : 'Вариант ' + item.id}</span>
            </h1>
            <p>{dimensions}</p>
          </div>
        </div>
        <div className="version" data-menu="">
          {revision.parent && (
            <Tool
              label={compare ? 'К изменениям' : 'Сравнить'}
              text
              icon={Columns2}
              active={compare}
              onClick={() => setCompare(!compare)}
            />
          )}
          <button
            className="version-label"
            onClick={() => toggleMenu('versions')}
            aria-expanded={menu === 'versions'}
          >
            <History size={16} />
            Редакция {session.current}
            <ChevronDown size={14} />
          </button>
          {menu === 'versions' && (
            <div className="popover list version-list">
              <div className="pop-title">История редакций</div>
              {session.versions
                .slice()
                .reverse()
                .map((v) => (
                  <button
                    key={v.id}
                    aria-label={'Перейти к редакции ' + v.id}
                    onClick={() => go(v.id)}
                    aria-pressed={session.current === v.id}
                  >
                    <span>
                      Редакция {v.id}
                      <small>
                        {v.note}
                        {v.parent ? ', из версии ' + v.parent : ''}
                      </small>
                    </span>
                    {session.current === v.id && <Check size={15} />}
                  </button>
                ))}
            </div>
          )}
        </div>
        {compare && revision.parent && (
          <button className="comparing" onClick={() => setCompare(false)}>
            На экране редакция {revision.parent}. Вернуться к {revision.id}
            <X size={14} />
          </button>
        )}
        <div className="scene-tools">
          <div className="controls stack" data-menu="">
            <Tool
              icon={Layers}
              label="Выбрать детали"
              onClick={() => toggleMenu('parts')}
              active={menu === 'parts'}
            />
            {menu === 'parts' && <Parts selected={selected} onSelect={select} />}
            <Tool icon={Grid2X2} label="Сетка" active={grid} onClick={() => setGrid(!grid)} />
            <Tool
              icon={Eye}
              label="Рентген"
              active={xray && !compare}
              disabled={compare}
              onClick={() => setXray(!xray)}
            />
          </div>
          <div className="controls stack">
            <Tool icon={Plus} label="Приблизить" onClick={() => move('zoom-in')} />
            <Tool icon={Minus} label="Отдалить" onClick={() => move('zoom-out')} />
            <Tool icon={Scan} label="Вписать модель" onClick={() => move('home')} />
            {!viewer && (
              <Tool
                icon={Maximize}
                label="Развернуть модель"
                active={panelHidden}
                onClick={() => setPanelHidden(!panelHidden)}
              />
            )}
          </div>
        </div>
        {selected.length > 0 && (
          <div className="selection">
            <span>
              {selected.length === 1 ? partNames[selected[0]] : 'Выбрано деталей: ' + selected.length}
            </span>
            {!viewer && !compare && (
              <button
                onClick={() => {
                  setPanelHidden(false);
                  setMobileChat(true);
                  requestAnimationFrame(() => input.current?.focus());
                }}
              >
                Пометка
              </button>
            )}
            <Tool icon={X} label="Снять выбор деталей" onClick={() => select(null, false)} />
          </div>
        )}
        <div className="lower">
          <div className="controls dock" data-menu="">
            <button
              className="tool-text"
              aria-expanded={menu === 'camera'}
              onClick={() => toggleMenu('camera')}
            >
              <Box size={17} />
              Ракурс
              <ChevronDown size={14} />
            </button>
            {menu === 'camera' && (
              <div className="popover list views">
                <button onClick={() => move('home')}>Перспектива</button>
                <button onClick={() => move('front')}>Фасад</button>
                <button onClick={() => move('top')}>Сверху</button>
              </div>
            )}
            <Tool label="Размеры" text icon={Ruler} active={measure} onClick={() => setMeasure(!measure)} />
            <button className="open" onClick={toggleDrawers}>
              {openLabel}
            </button>
          </div>
          <p>Потяните, чтобы повернуть. Нажмите на деталь, чтобы выбрать.</p>
        </div>
        {!viewer && (
          <button
            className="mobile-toggle"
            onClick={() => {
              setPanelHidden(false);
              setMobileChat(!mobileChat);
            }}
          >
            <MessageSquare size={16} />
            Чат
          </button>
        )}
      </section>
    </main>
  );
}
