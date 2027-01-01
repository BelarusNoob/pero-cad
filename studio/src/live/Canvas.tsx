import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Blend, Box, Check, ChevronDown, ClipboardPenLine, Columns2, Download, Eye, EyeOff, Grid2X2, History, RotateCcw, TriangleAlert,
  Info, Layers, LoaderCircle, MessageSquare, Minus, PanelLeft, PanelLeftClose, Plus, Ruler, Scan, Search, X,
} from 'lucide-react';
import type { Point3 } from '../artifacts';
import type { CameraAction } from '../types';
import { Tool, useDismiss } from '../controls';
import type { CanvasProps, LiveArtifact, Revision } from './types';
import { Changes } from './Changes';
import { Measure } from './Measure';
import { ReviewDetails, reviewNotice } from './GeometryReview';
import { motionLabels, motionSummary } from './MotionChecks';
import { positionLabel } from './assembly-motion';
import { displayText } from './ChatText';
import { PartContacts } from './PartContacts';
import { PanelMaterials } from './PanelMaterials';
import { sceneCapture, transferPartState } from '../scene/screen-capture';
import './canvas.css';

const View = lazy(() => import('../scene/ArtifactView').then(m => ({ default: m.ArtifactView })));
type Menu = 'details' | 'versions' | 'camera' | 'motions' | 'parts' | 'changes';
const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 });
const stages = {
  shape: 'Собрана форма', runners: 'Добавлены направляющие',
  joints: 'Добавлен крепёж', hardware: 'Добавлена фурнитура',
} satisfies Record<NonNullable<CanvasProps['working']>['stage'], string>;

function dimensions({ min, max }: { min: Point3; max: Point3 }) {
  return [0, 2, 1].map(i => format.format(max[i] - min[i])).join(' × ') + ' мм';
}

function SizeCaption({bounds,panelBounds}: Pick<LiveArtifact,'bounds'|'panelBounds'>) {
  const full = dimensions(bounds);
  // Сопоставляем с точностью подписи. Малые погрешности импорта не должны
  // давать две одинаковые строки, а неполный старый ответ не мешает просмотру.
  if (panelBounds && Array.isArray(panelBounds.min) && Array.isArray(panelBounds.max) &&
      panelBounds.min.length === 3 && panelBounds.max.length === 3) {
    const {min,max} = panelBounds;
    const valid = [0,1,2].every(i => Number.isFinite(min[i]) && Number.isFinite(max[i]) &&
      min[i] < max[i] && min[i] >= bounds.min[i] - .001 && max[i] <= bounds.max[i] + .001);
    if (valid) {
      const differences = [0,1,2].filter(i => format.format(max[i]-min[i]) !== format.format(bounds.max[i]-bounds.min[i]));
      if (differences.length) {
        const depthOnly = differences.length === 1 && differences[0] === 2;
        return <span className="lc-sizes" aria-label="Габариты изделия" title={'Ширина × глубина × высота с выступами в закрытом положении — '+full}>
          <span>{dimensions(panelBounds)} по панелям</span>
          <span>{depthOnly ? 'С выступами глубина '+format.format(bounds.max[2]-bounds.min[2])+' мм' : full+' с выступами'}</span>
        </span>;
      }
    }
  }
  return <span aria-label="Габариты изделия" title="Общие габариты, включая выступающие детали">{full}</span>;
}

function Versions({ revisions, revisionId, onRevision, active, toggle, compare }: {
  revisions: Revision[]; revisionId?: string; onRevision: CanvasProps['onRevision'];
  active: boolean; toggle: () => void; compare?: () => void;
}) {
  const numbers = new Map(revisions.map((revision, i) => [revision.id, i + 1]));
  const number = numbers.get(revisionId ?? '');
  return (
    <div className="lc-versions" data-menu="">
      <button className="lc-current" aria-expanded={active} onClick={toggle}
        aria-label={number ? 'Редакция ' + number : 'Редакции'}>
        <History size={16} /><span>{number ? 'Редакция' : 'Редакции'}</span>{number}<ChevronDown size={14} />
      </button>
      {active && <div className="lc-menu lc-editions" role="group" aria-label="История редакций">
        <h2>История редакций</h2>
        {compare && <button className="lc-compare" onClick={compare}><Columns2 size={16}/>Сравнить редакции</button>}
        {revisions.slice().reverse().map(v => {
          const parent = v.parentId && numbers.get(v.parentId);
          return <button key={v.id} aria-pressed={v.id === revisionId} onClick={() => {
            toggle();
            if (v.id !== revisionId) onRevision(v.id);
          }}>
            <span>Редакция {numbers.get(v.id)}
              <small>{parent ? 'На основе редакции ' + parent : 'Исходная модель'}</small>
            </span>
            {v.id === revisionId && <Check size={16} />}
          </button>;
        })}
      </div>}
    </div>
  );
}

type Part = LiveArtifact['parts'][number];
function Details({ artifact, onSelect, onPin, assembly, viewer, stage }: {
  artifact: LiveArtifact; onSelect: (part: Part) => void; onPin?: (part: Part) => void; assembly?: boolean; viewer?: boolean;
  stage?: string;
}) {
  return (
    <div className="lc-menu lc-details" data-menu="">
      <h2>{stage ?? (viewer?'Сведения о файле':'Модель для согласования')}</h2>
      <PanelMaterials value={artifact.panelSheet} viewer={viewer}/>
      {artifact.geometryReview && <ReviewDetails review={artifact.geometryReview} parts={artifact.parts}
        motions={artifact.motions} onSelect={onSelect} onPin={onPin} />}
      <p>{stage?'Это рабочая модель. Её можно повернуть, открыть и обсудить в чате.':
        assembly?'До изготовления проверьте монтаж, присадку и комплектность.':artifact.sourceFormat?'Файл открыт для просмотра. Исходная модель сохранена без изменений.':
        'Показаны габариты с выступающими деталями. Для изготовления ещё нужно проверить конструкцию, фурнитуру и присадку.'}</p>
      <p>Деталей в модели — {artifact.parts.length}. Подвижных групп — {artifact.motions.length}.</p>
      {artifact.issues.length > 0 && <ul>
        {artifact.issues.map((warning, i) => <li key={i}>{warning}</li>)}
      </ul>}
    </div>
  );
}

function PartList({ artifact, selected, pick, hiddenIds, transparentIds }: {
  artifact: LiveArtifact; selected: string | null; pick: (id: string) => void;
  hiddenIds: ReadonlySet<string>; transparentIds: ReadonlySet<string>;
}) {
  const [query, setQuery] = useState('');
  const term = query.trim().toLocaleLowerCase('ru-RU');
  const matches = term ? artifact.parts.filter(p =>
    [p.name, p.material, p.sourceId].some(v => v.toLocaleLowerCase('ru-RU').includes(term))) : artifact.parts;
  return (
    <div className="lc-menu lc-parts" role="group" aria-label="Детали изделия">
      <label><Search size={16} />
        <input aria-label="Поиск по деталям" placeholder="Деталь или материал" type="search"
          value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      {matches.map(p => (
        <button key={p.id} aria-pressed={p.id === selected} onClick={() => pick(p.id)}
          title={hiddenIds.has(p.id) ? 'Показать и выбрать деталь' : undefined}>
          <span>{p.name}<small>{p.material}<br />{dimensions(p)}</small></span>
          {hiddenIds.has(p.id) ? <EyeOff size={16} aria-label="Скрыта" />
            : transparentIds.has(p.id) ? <Blend size={16} aria-label="Прозрачная" />
            : p.id === selected && <Check size={16} />}
        </button>
      ))}
      {!matches.length && <p>Ничего не найдено</p>}
    </div>
  );
}

function References({ urls, active, waitingForReply, chatHidden, onToggleChat }: {
  urls: string[]; active: boolean; waitingForReply?: boolean; chatHidden: boolean; onToggleChat: () => void;
}) {
  const [picked, setPicked] = useState('');
  const [failed, setFailed] = useState('');
  const index = Math.max(0, urls.indexOf(picked));
  const source = urls[index];
  return (
    <figure className={'lc-reference' + (chatHidden ? ' lc-room-for-chat' : '')}>
      <div className="lc-reference-frame">
        {failed === source
          ? <span>Не удалось загрузить изображение</span>
          : <img key={source} className="lc-reference-image" src={source} alt={'Исходное изображение ' + (index + 1)}
              onError={() => setFailed(source)} />}
      </div>
      {urls.length > 1 && <div className="lc-thumbs" role="group" aria-label="Исходные изображения">
        {urls.map((url, i) => <button key={url} aria-label={'Изображение ' + (i + 1)}
          aria-pressed={i === index} onClick={() => { setPicked(url); setFailed(''); }}>
          <img src={url} loading="lazy" alt="" />
        </button>)}
      </div>}
      <figcaption role="status">
        {active ? <><LoaderCircle className="lc-spin" size={16} />Агент работает</>
          : waitingForReply ? <>Ждём вашего ответа
            {chatHidden && <button onClick={onToggleChat}>Ответить</button>}</>
          : 'Исходное изображение'}
      </figcaption>
    </figure>
  );
}

function Waiting({ active, loading, missing, viewer, blocked }: {
  active: boolean; loading: boolean; missing: boolean; viewer?: boolean; blocked?: boolean;
}) {
  const title = blocked ? 'Рабочая модель недоступна' : loading ? 'Открываем модель' : active ? 'Агент работает'
    : missing ? 'Модель недоступна' : 'Здесь появится 3D-модель';
  return (
    <div className="lc-wait" role="status">
      <span className="lc-figure">{active || loading ? <LoaderCircle className="lc-spin" /> : <Box />}</span>
      <strong>{title}</strong>
      {!loading && <span>{blocked ? 'Посмотрите сообщение в чате.'
        : viewer ? 'Откройте файл B3D или SKP либо выберите изделие из списка.'
        : active ? 'Следить за работой и уточнять задание можно в чате.'
        : missing ? 'Выберите другую редакцию или обновите страницу.'
        : 'Опишите изделие в чате или прикрепите изображение.'}</span>}
    </div>
  );
}

function useDisplaySettings() {
  const [grid, setGrid] = useState(false);
  const [xray, setXray] = useState(false);
  const [measure, setMeasure] = useState(false);
  const [pose, setPose] = useState<{revisionId: string; positions: Map<string, boolean>}>();
  return { grid, setGrid, xray, setXray, measure, setMeasure, pose, setPose };
}

function Model({ artifact, itemId, revisions, selected, pick, dark, revisionId, onPin, canPin, viewer, capture, display,
  chatHidden, onToggleChat, requestedView, menu, toggle, dismiss, inspection, onEndInspection }: {
  artifact: LiveArtifact; itemId: string; revisions: Revision[]; selected: string | null; pick: (sourceId: string | null) => void;
  dark: boolean; revisionId: string; onPin: CanvasProps['onPin']; viewer?: boolean; canPin?: CanvasProps['canPin'];
  chatHidden: boolean; onToggleChat: () => void; requestedView?: CanvasProps['requestedView'];
  capture?: CanvasProps['capture'];
  inspection?: CanvasProps['inspection']; onEndInspection?: CanvasProps['onEndInspection'];
  display: ReturnType<typeof useDisplaySettings>;
  menu: Menu | null; toggle: (menu: Menu) => void; dismiss: () => void;
}) {
  // Между рабочим и итоговым кадрами загрузчик может ненадолго снять сцену.
  // Сопоставляем механизмы только в пределах этой геометрической редакции.
  const positions = display.pose?.revisionId === revisionId ? display.pose.positions : undefined;
  const opened = useMemo(() => new Set(artifact.motions.filter(m =>
    inspection ? inspection.positions.get(m.id) === 1 : positions?.get(m.id) ?? m.base === 1)
    .map(m => m.id)), [artifact.motions, positions, inspection]);
  function setOpened(ids: Set<string>) {
    if (inspection) onEndInspection?.();
    display.setPose({revisionId, positions: new Map(artifact.motions.map(m => [m.id, ids.has(m.id)]))});
  }
  const [hiddenIds, setHiddenIds] = useState(() => new Set<string>());
  const [transparentIds, setTransparentIds] = useState(() => new Set<string>());
  const [measuredIds, setMeasuredIds] = useState(() => new Set<string>());
  // При проверке обе детали видны. По выходе возвращаем выбор, скрытые
  // детали, прозрачность и замеры в состояние до проверки.
  function showPair(ids: Set<string>) {
    return inspection && ids.size ? new Set([...ids].filter(id => !inspection.partIds.includes(id))) : ids;
  }
  const hidden = showPair(hiddenIds), transparent = showPair(transparentIds);
  const previous = useRef(artifact);
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = artifact;
    if (before.sha256 !== artifact.sha256) {
      const next = transferPartState(before, artifact, {hiddenIds, transparentIds, measuredIds});
      setHiddenIds(next.hiddenIds);
      setTransparentIds(next.transparentIds);
      setMeasuredIds(next.measuredIds);
      return;
    }
    // Выбор из сведений о модели, дерева или сравнения возвращает скрытую деталь на экран.
    if (!selected || !hiddenIds.has(selected)) return;
    const shown = new Set(hiddenIds);
    shown.delete(selected);
    setHiddenIds(shown);
  }, [artifact, selected, hiddenIds, transparentIds, measuredIds]);
  function select(id: string | null) {
    const next = id ? artifact.parts.find(p => p.id === id) : undefined;
    if (!next) setMeasuredIds(new Set());
    pick(next?.sourceId ?? null);
  }
  const { grid, setGrid, xray, setXray, measure, setMeasure } = display;
  const [camera, setCamera] = useState<{mode: CameraAction; seq: number}>({mode:'home', seq:0});
  const move = useCallback((mode: CameraAction) => {
    dismiss();
    setCamera(c => ({ mode, seq: c.seq + 1 }));
  }, [dismiss]);
  const mode = requestedView?.mode;
  useEffect(() => {
    if (mode) move(mode === 'corner' ? 'home' : mode);
  }, [mode, requestedView?.seq, move]);

  const { motions } = artifact;
  const caption = inspection && positionLabel(inspection.finding, motions.find(m => m.id === inspection.finding.motionId));
  const labels = motionLabels(motions);
  const part = artifact.parts.find(p => p.id === selected);
  const contacts = artifact.geometryReview?.contacts;
  const moving = part && motions.find(m => m.tracks.some(t => t.partIds.includes(part.id)));
  const allOpen = motions.every(m => opened.has(m.id));
  const next = allOpen ? 'Закрыть' : 'Открыть';
  const multi = motions.length > 1;
  function toggleMotion(id: string) {
    const result = new Set(opened);
    if (result.has(id)) result.delete(id);
    else result.add(id);
    setOpened(result);
  }

  return <>
    <div className="lc-viewport">
      <Suspense fallback={<div className="loading">Загружаем модель…</div>}>
        <View artifact={artifact} dark={dark} opened={opened} selected={inspection?.partIds[0] ?? selected}
          inspection={inspection} capture={capture}
          onSelect={select} xray={xray} grid={grid} dimensions={measure} camera={camera}
          hiddenIds={hidden} transparentIds={transparent} measuredIds={measuredIds} viewKey={itemId} />
      </Suspense>
    </div>
    <div className="lc-side">
      <div className="lc-bar lc-stack" data-menu="">
        <Tool icon={Layers} label="Детали" active={menu === 'parts'} onClick={() => toggle('parts')} />
        {menu === 'parts' && <PartList artifact={artifact} selected={selected}
          hiddenIds={hidden} transparentIds={transparent} pick={id => {
            select(id);
            dismiss();
          }} />}
        <Tool icon={Grid2X2} label="Сетка" active={grid} onClick={() => setGrid(!grid)} />
        <Tool icon={Eye} label="Рентген" active={xray} onClick={() => setXray(!xray)} />
        {(hiddenIds.size > 0 || transparentIds.size > 0) && <Tool icon={RotateCcw} label="Показать все детали" onClick={() => {
          setHiddenIds(new Set());
          setTransparentIds(new Set());
          setXray(false);
        }} />}
      </div>
      <div className="lc-bar lc-stack">
        <Tool icon={Plus} label="Приблизить" onClick={() => move('zoom-in')} />
        <Tool icon={Minus} label="Отдалить" onClick={() => move('zoom-out')} />
        <Tool icon={Scan} label="Вписать модель" onClick={() => move('home')} />
        {!viewer && !chatHidden && <Tool icon={PanelLeftClose} label="Развернуть модель" onClick={onToggleChat} />}
      </div>
    </div>
    {menu === 'changes' && <Changes itemId={itemId} revisionId={revisionId} revisions={revisions}
      onSelect={sourceId => select(artifact.parts.find(p => p.sourceId === sourceId)?.id ?? null)} onClose={dismiss} />}
    {part && <div className="lc-part lc-bar" role="group" aria-label="Выбранная деталь" hidden={!!menu || !!inspection}>
      <div className="lc-part-text">
        <strong title={part.name}>{part.name}</strong>
        <div className="lc-material">
          <span className="lc-sample" aria-hidden="true" style={{ backgroundColor: part.color }} />
          <span title={part.material}>{part.material}</span>
        </div>
        {part.appearanceEstimate&&<span className="lc-color-note">Оттенок примерный</span>}
        <span title="Габариты детали по осям изделия в закрытом положении">{dimensions(part)}</span>
      </div>
      <div className="lc-part-actions">
        <Tool icon={EyeOff} label="Скрыть деталь" onClick={() => {
          setHiddenIds(new Set(hiddenIds).add(part.id));
          const transparent = new Set(transparentIds);
          transparent.delete(part.id);
          setTransparentIds(transparent);
          select(null);
        }} />
        <Tool icon={Blend} label={transparentIds.has(part.id) ? 'Вернуть непрозрачность' : 'Сделать прозрачной'}
          active={transparentIds.has(part.id)} onClick={() => {
            const ids = new Set(transparentIds);
            if (ids.has(part.id)) ids.delete(part.id);
            else ids.add(part.id);
            setTransparentIds(ids);
          }} />
        {moving && <button className="lc-action" onClick={() => toggleMotion(moving.id)}>
          {opened.has(moving.id) ? 'Закрыть' : 'Открыть'}
        </button>}
        {!viewer && (!canPin||canPin(part)) && <button className="lc-action lc-pin" title="Добавить пометку" aria-label="Добавить пометку"
          onClick={() => onPin({revisionId, partId: part.sourceId, name: part.name})}>
          <ClipboardPenLine size={17} /><span>Пометка</span>
        </button>}
      </div>
      <Tool icon={X} label="Снять выбор" onClick={() => select(null)} />
      <div className="lc-measurement">
        <Measure key={artifact.sha256} artifact={artifact} selected={selected} onChange={setMeasuredIds} compact={!!contacts} />
        {contacts && <PartContacts key={part.id} part={part} parts={artifact.parts} contacts={contacts} onSelect={select} />}
        <PanelMaterials key={'sheet/'+part.id} value={artifact.panelSheet} viewer={viewer}
          part={part} assembly={artifact.sourceFormat==='b3d'}/>
      </div>
    </div>}
    <div className="lc-bottom">
      {inspection && caption && !menu && <div className="lc-bar lc-hit-banner" role="group" aria-label="Проверяемое положение">
        <div>
          <strong title={caption.full}>
            {caption.name && <span>{caption.name}</span>}{caption.amount}
          </strong>
          <div className="lc-hit-pair">{inspection.partIds.map(id => {
            const name = displayText(artifact.parts.find(p => p.id === id)!.name);
            return <span key={id} title={name}>{name}</span>;
          })}</div>
        </div>
        <Tool icon={X} label="Выйти из проверки открывания" onClick={() => onEndInspection?.()} />
      </div>}
      <div className="lc-bar lc-dock" data-menu="">
        <button className="lc-view" onClick={() => toggle('camera')} aria-label="Ракурс" aria-expanded={menu === 'camera'}>
          <Box size={17} /><span>Ракурс</span><ChevronDown size={14} />
        </button>
        {menu === 'camera' && <div className="lc-menu lc-angles" role="group" aria-label="Ракурсы">
          <button onClick={() => move('home')}>Перспектива</button>
          <button onClick={() => move('front')}>Фасад</button>
          <button onClick={() => move('side')}>Справа</button>
          <button onClick={() => move('top')}>Сверху</button>
        </div>}
        <Tool label="Размеры" text icon={Ruler} active={measure} onClick={() => setMeasure(!measure)} />
        {motions.length > 0 && <button className={'lc-open' + (multi ? ' lc-all' : '')} onClick={() => {
          setOpened(new Set(allOpen ? [] : motions.map(m => m.id)));
          dismiss();
        }}>{next} {multi ? 'все' : motions[0].kind === 'door' ? 'дверь' : 'ящик'}</button>}
        {multi && <button className="lc-open lc-choose" aria-label="Выбрать, что открыть"
          aria-expanded={menu === 'motions'} onClick={() => toggle('motions')}>
          <ChevronDown size={16} />
        </button>}
        {menu === 'motions' && <div className="lc-menu lc-motion" role="group" aria-label="Открывание">
          {motions.map((m,i) => <button key={m.id} aria-label={labels[i]} aria-pressed={opened.has(m.id)}
            onClick={() => toggleMotion(m.id)}>
            <span>{labels[i]}<small>{motionSummary(m)}</small></span>
            <span>{opened.has(m.id) ? 'Закрыть' : 'Открыть'}</span>
          </button>)}
        </div>}
      </div>
      <p>Потяните для вращения. Нажмите на деталь, чтобы выбрать.</p>
    </div>
  </>;
}

export function Canvas(props: CanvasProps) {
  return <ItemCanvas key={props.itemId+(props.viewer?'/view':'')} {...props} />;
}

function ItemCanvas(props: CanvasProps) {
  const { artifact, loading, active, revisions, revisionId, onRevision, chatHidden, onToggleChat, downloadUrl, viewer, assembly, working } = props;
  // Вид принадлежит изделию и переживает смену файлов и догрузку фурнитуры.
  const display = useDisplaySettings();
  const inspection = !viewer && !working && assembly?.showing && !assembly.loading &&
    props.inspection && artifact === props.inspection.artifact && assembly.ref.jobId === props.inspection.artifact.jobId &&
    revisionId === props.inspection.artifact.revisionId ? props.inspection : undefined;
  const stage = working && (working.paused?'Работа приостановлена':stages[working.stage]);
  const saved = !working && revisions.some(v => v.id === revisionId);
  const [menu, setMenu] = useState<Menu | null>(null);
  const dismiss = useCallback(() => setMenu(null), []);
  const toggle = (id: Menu) => setMenu(previous => previous === id ? null : id);
  useDismiss(dismiss);
  useEffect(dismiss, [revisionId, working?.jobId, assembly?.ref.jobId, inspection, dismiss]);

  // Идентификаторы сцены БАЗИСа могут измениться при каждой записи файла.
  const [choice, setChoice] = useState<{sourceId:string;file?:string}>();
  const sourceId = choice?.file && choice.file !== artifact?.sha256 ? undefined : choice?.sourceId;
  function pick(id: string | null) {
    if (inspection) props.onEndInspection?.();
    // У добавленных механизмов бывает только локальный ID. Он может
    // указывать на другую деталь после следующего сохранения B3D.
    setChoice(id ? {sourceId:id, file:artifact?.parts.some(p => p.id===id) ? artifact.sha256 : undefined} : undefined);
  }
  const visible = artifact && revisionId && !loading;
  const screen = useMemo(() => {
    if (!props.capture || viewer || !visible || !artifact || assembly?.loading) return;
    if (artifact.sourceFormat && !(artifact.sourceFormat === 'b3d' && (assembly?.showing || working))) return;
    return sceneCapture(artifact);
  }, [props.capture, viewer, visible, artifact, revisionId, assembly?.loading, assembly?.showing, working?.jobId, working?.checkpointSeq]);
  useLayoutEffect(() => {
    if (!screen || !props.capture) return;
    const release = screen.bind(props.capture);
    const narrow = matchMedia('(max-width:760px)');
    narrow.addEventListener('change', screen.resume);
    return () => {
      narrow.removeEventListener('change', screen.resume);
      release();
    };
  }, [screen, props.capture]);
  useLayoutEffect(() => { if (chatHidden) screen?.resume(); }, [chatHidden, screen]);
  function beforeChat() {
    if (screen && chatHidden && matchMedia('(max-width:760px)').matches) screen.remember();
  }
  const pin: CanvasProps['onPin'] = note => {
    beforeChat();
    props.onPin(note);
  };
  const matches = visible && sourceId ? artifact.parts.filter(p => p.sourceId === sourceId) : [];
  const selected = matches.length === 1 ? matches[0].id : null;
  const notice = reviewNotice(artifact?.geometryReview, artifact?.motions.length);
  function show(part: Part) {
    pick(part.sourceId);
    dismiss();
  }
  useEffect(() => {
    if (visible && !selected && choice) setChoice(undefined);
  }, [visible, selected, choice]);
  return (
    <section className="live-canvas" aria-label="3D-модель">
      {visible ? <Model key={revisionId} {...props} revisionId={revisionId} artifact={artifact} capture={screen} onPin={pin}
        inspection={inspection} display={display} canPin={saved?props.canPin:()=>false}
        selected={selected} pick={pick} menu={menu} toggle={toggle} dismiss={dismiss} />
        : !viewer && !loading && !revisions.length && props.referenceUrls?.length
          ? <References urls={props.referenceUrls} active={active} waitingForReply={props.waitingForReply}
              chatHidden={chatHidden} onToggleChat={onToggleChat} />
          : <Waiting active={active} loading={loading} missing={!!revisions.length} viewer={viewer} blocked={props.recoveryBlocked} />}
      <div className="lc-top">
        {viewer ? <button className="lc-chat" onClick={onToggleChat} aria-label="Изделия" title="Изделия">
          <PanelLeft size={18} />
        </button> : chatHidden && <button className="lc-chat" onClick={() => { beforeChat(); onToggleChat(); }} aria-label="Показать чат" title="Показать чат">
          <MessageSquare size={18} />
        </button>}
        {visible && <div className="lc-name">
          <h1 title={artifact.title}>{artifact.title}</h1>
          <div className="lc-info">
            <SizeCaption bounds={artifact.bounds} panelBounds={artifact.panelBounds} />
            <button data-menu="" className={'lc-status'+(notice?' lc-notice':'')+(stage?' lc-stage':'')} aria-label="Сведения о модели"
              aria-description={notice ?? stage} aria-expanded={menu === 'details'} title={notice??'Сведения о модели'}
              onClick={() => toggle('details')}>
              {notice ? <TriangleAlert size={14} /> : <Info size={14} />}
              <span aria-live={stage?'polite':undefined}>{stage ?? notice ?? (active ? 'Агент работает' :
                viewer && artifact.sourceFormat ? artifact.sourceFormat.toUpperCase() : 'Для согласования')}</span>
            </button>
          </div>
          {menu === 'details' && <Details artifact={artifact} assembly={assembly?.showing} viewer={viewer} stage={stage} onSelect={show}
            onPin={viewer||!saved||assembly?.showing ? undefined : part => {
              show(part);
              pin({revisionId,partId:part.sourceId,name:part.name});
            }} />}
        </div>}
        {props.openFile && <div className="lc-file-choice">
          <button type="button" className="lc-save" onClick={props.openFile} disabled={props.importing}
            aria-label="Открыть файл" title="Открыть файл B3D или SKP">
            <Box size={16}/><span>Открыть файл</span>
          </button>
          {props.closingFile&&<button type="button" className="icon" aria-label="Закрыть файл"
            title="Вернуться к изделию" onClick={props.closingFile}><X size={16}/></button>}
        </div>}
        {revisions.length > 0 && <div className="lc-files">
          <Versions revisions={revisions} revisionId={saved?revisionId:undefined} onRevision={onRevision} active={menu === 'versions'}
            toggle={() => toggle('versions')}
            compare={visible && saved && revisions.length > 1 ? () => toggle('changes') : undefined} />
          {visible && saved && !assembly?.loading && downloadUrl && <a className="lc-save" href={downloadUrl} download
            aria-label="Скачать B3D" title="Скачать B3D выбранной модели">
            <Download size={16} /><span>Скачать B3D</span>
          </a>}
        </div>}
      </div>
    </section>
  );
}
