import { lazy, Suspense, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, X } from 'lucide-react';
import { Mark } from '../app/ui';
import type { CameraAction } from '../types';
import { Tool } from '../controls';
import type { CanvasProps, LiveArtifact, Revision } from './types';
import { Changes } from './Changes';
import { Measure } from './Measure';
import { partLookup, reviewNotice } from './GeometryReview';
import { ItemInfo, dimensions } from '../app/work/ItemInfo';
import { visibleFocus } from '../app/work/Findings';
import { ViewerStart } from '../app/work/Viewer';
import { useMentions } from '../app/work/Mention';
import { workStages } from '../app/work/WorkState';
import { openingGroups, Opening } from '../app/work/Opening';
import { Toolbar } from '../app/work/Toolbar';
import { SceneFrame } from '../app/work/SceneFrame';
import { useSceneMenu,type Menu } from '../app/work/useSceneMenu';
import { SelectionCard } from '../app/work/SelectionCard';
import { positionLabel } from './assembly-motion';
import { displayText } from './ChatText';
import { PartContacts } from './PartContacts';
import { PanelMaterials } from './PanelMaterials';
import { sceneCapture, transferPartState } from '../scene/screen-capture';
import './canvas.css';

const View = lazy(() => import('../scene/ArtifactView').then(m => ({ default: m.ArtifactView })));
const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 });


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
        {active ? <><Mark mode="analyze" size={18}/>Агент работает</>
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
    <div className="lc-wait" role="status" aria-busy={loading}>
      <span className="lc-figure">{!blocked&&(active||loading) ? <Mark mode="analyze" size={34}/> : <Box />}</span>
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

function Model({ artifact, itemId, revisions, selected, pick, dark, revisionId, onPin, canPin, viewer, capture, display, stage, allowReviewPin, suspended,
  requestedView, menu, toggle, dismiss, inspection, onEndInspection, finding, onFocus }: {
  artifact: LiveArtifact; itemId: string; revisions: Revision[]; selected: string | null; pick: (sourceId: string | null) => void;
  dark: boolean; revisionId: string; onPin: CanvasProps['onPin']; viewer?: boolean; canPin?: CanvasProps['canPin'];
  chatHidden: boolean; onToggleChat: () => void; requestedView?: CanvasProps['requestedView'];
  capture?: CanvasProps['capture'];
  stage?:string; allowReviewPin:boolean;
  suspended:boolean;
  finding?:CanvasProps['finding'];onFocus?:CanvasProps['onFocus'];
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
  const highlight=inspection?undefined:visibleFocus(artifact,finding);
  const mentions=useMentions();
  const preview=!inspection&&mentions?.revisionId===revisionId?mentions.preview:undefined;
  const focusIds=inspection?.partIds??(preview?[preview]:highlight);
  const marked=useMemo(()=>highlight?new Set(highlight.slice(1)):measuredIds,[highlight,measuredIds]);
  const focused=highlight?.[0]??selected;
  // При проверке обе детали видны. По выходе возвращаем выбор, скрытые
  // детали, прозрачность и замеры в состояние до проверки.
  function showPair(ids: Set<string>) {
    return focusIds && ids.size ? new Set([...ids].filter(id => !focusIds.includes(id))) : ids;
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
    if(highlight)onFocus?.();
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
  const groups = useMemo(() => openingGroups(artifact), [artifact]);
  const part = artifact.parts.find(p => p.id === focused);
  const label = useMemo(()=>part&&partLookup(artifact.parts)(part.sourceId)?.label,[part,artifact.parts]);
  const contacts = artifact.geometryReview?.contacts;
  const moving = part && groups.find(g => g.partIds.has(part.id));
  function toggleMotion(id: string) {
    if (!groups.some(g => g.id === id && !g.reason)) return;
    const result = new Set(opened);
    if (result.has(id)) result.delete(id);
    else result.add(id);
    setOpened(result);
  }
  function toggleAll(open: boolean) {
    const next = new Set(opened);
    for(const g of groups) if(!g.reason) {
      if(open) next.add(g.id);
      else next.delete(g.id);
    }
    setOpened(next);
  }
  return <>
    <div className="lc-viewport" hidden={suspended}>
      <Suspense fallback={<div className="loading scene-loading">Загружаем модель…</div>}>
        <View artifact={artifact} dark={dark} opened={opened} selected={preview??inspection?.partIds[0]??focused}
          inspection={inspection} capture={capture}
          onSelect={select} xray={xray||!!highlight} grid={grid} dimensions={measure} camera={camera}
          hiddenIds={hidden} transparentIds={transparent} measuredIds={marked} viewKey={itemId} />
      </Suspense>
    </div>
    {!suspended&&<>
    {(menu==='parts'||menu==='details')&&<ItemInfo artifact={artifact} viewer={viewer} selected={focused}
      stage={stage} overview={menu==='details'} hiddenIds={hidden} transparentIds={transparent} onClose={dismiss}
      onInspect={onFocus?focus=>{onFocus(focus);dismiss();}:undefined}
      onSelect={p=>{select(p.id);dismiss();}}
      onRestore={()=>{setHiddenIds(new Set());setTransparentIds(new Set());setXray(false);}}
      onPin={!allowReviewPin?undefined:p=>{
        if(mentions&&mentions.index.get(p.sourceId)?.part.id!==p.id)return;
        select(p.id);dismiss();onPin({revisionId,partId:p.sourceId,name:partLookup(artifact.parts)(p.sourceId)?.label??p.name});
      }}/>}
    {menu === 'motions' && <Opening groups={groups} opened={opened} onMotion={toggleMotion} onAll={toggleAll}
      onParts={()=>toggle('parts')} onClose={dismiss}/>}
    {menu === 'changes' && <Changes itemId={itemId} revisionId={revisionId} revisions={revisions}
      onSelect={sourceId => select(artifact.parts.find(p => p.sourceId === sourceId)?.id ?? null)} onClose={dismiss} />}
    {part && <SelectionCard name={label??part.name} hidden={!!menu||!!inspection} onClear={()=>highlight?onFocus?.():select(null)}
      onHide={()=>{
        setHiddenIds(new Set(hiddenIds).add(part.id));
        const transparent=new Set(transparentIds);
        transparent.delete(part.id);
        setTransparentIds(transparent);
        select(null);
      }}
      transparent={transparentIds.has(part.id)} onTransparent={()=>{
        const ids=new Set(transparentIds);
        if(ids.has(part.id))ids.delete(part.id);
        else ids.add(part.id);
        setTransparentIds(ids);
      }}
      motion={moving&&{open:opened.has(moving.id),reason:moving.reason,
        onClick:()=>moving.reason?toggle('motions'):toggleMotion(moving.id)}}
      onPin={!viewer&&(!canPin||canPin(part))&&(!mentions||mentions.index.get(part.sourceId)?.part.id===part.id)
        ?()=>onPin({revisionId,partId:part.sourceId,name:label??part.name}):undefined}>
      <div className="lc-part-text">
        <div className="lc-material">
          <span className="lc-sample" aria-hidden="true" style={{ backgroundColor: part.color }} />
          <span title={part.material}>{part.material}</span>
        </div>
        {part.appearanceEstimate&&<span className="lc-color-note">Оттенок примерный</span>}
        <span className="lc-dimension" title="Габариты детали по осям изделия в закрытом положении">{dimensions(part)}</span>
      </div>
      <div className="lc-measurement">
        <Measure key={artifact.sha256} artifact={artifact} selected={focused} onChange={setMeasuredIds} compact={!!contacts} />
        {contacts && <PartContacts key={part.id} part={part} parts={artifact.parts} contacts={contacts} onSelect={select} />}
        <PanelMaterials key={'sheet/'+part.id} value={artifact.panelSheet} viewer={viewer}
          part={part} assembly={artifact.sourceFormat==='b3d'}/>
      </div>
    </SelectionCard>}
    <div className="lc-bottom">
      {highlight&&!menu&&<div className="finding-banner" role="status">
        <span>Осмотр узла. Подсвечено деталей — {highlight.length}.</span>
        <Tool icon={X} label="Выйти из осмотра узла" onClick={()=>onFocus?.()}/>
      </div>}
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
      <Toolbar groups={groups} opened={opened} grid={grid} xray={xray||!!highlight} measure={measure} menu={menu}
        move={move} toggle={toggle} onMotion={toggleMotion} onGrid={()=>setGrid(!grid)}
        onXray={()=>{if(highlight)onFocus?.();setXray(!highlight&&!xray);}} onMeasure={()=>setMeasure(!measure)}/>
    </div>
    </>}
  </>;
}

export function Canvas(props: CanvasProps) {
  return <ItemCanvas key={props.itemId+(props.viewer?'/view':'')} {...props} />;
}

function ItemCanvas(props: CanvasProps) {
  const { artifact, loading, active, revisions, revisionId, onRevision, chatHidden, onToggleChat, viewer, assembly, working } = props;
  // Вид принадлежит изделию и переживает смену файлов и догрузку фурнитуры.
  const display = useDisplaySettings();
  const inspection = !viewer && !working && assembly?.showing && !assembly.loading &&
    props.inspection && artifact === props.inspection.artifact && assembly.ref.jobId === props.inspection.artifact.jobId &&
    revisionId === props.inspection.artifact.revisionId ? props.inspection : undefined;
  const stage = working && (working.paused?'Работа приостановлена':workStages[working.stage]);
  const saved = !working && revisions.some(v => v.id === revisionId);
  const {root,menu,toggle,dismiss}=useSceneMenu();
  useEffect(dismiss, [revisionId, working?.jobId, assembly?.ref.jobId, inspection, dismiss]);

  // Идентификаторы сцены БАЗИСа могут измениться при каждой записи файла.
  const mentions=useMentions();
  const linked=!viewer&&!working&&revisionId&&mentions?.revisionId===revisionId?mentions:undefined;
  const [choice, setChoice] = useState<{sourceId:string;file?:string}>();
  const sourceId = choice?.file && choice.file !== artifact?.sha256 ? undefined : choice?.sourceId;
  function pick(id: string | null) {
    if (inspection) props.onEndInspection?.();
    if(linked){linked.pick(id);return;}
    // У добавленных механизмов бывает только локальный ID. Он может
    // указывать на другую деталь после следующего сохранения B3D.
    setChoice(id ? {sourceId:id, file:artifact?.parts.some(p => p.id===id) ? artifact.sha256 : undefined} : undefined);
  }
  const visible = artifact && revisionId && !loading;
  // Пока читается другая версия того же изделия, оставляем единственный холст
  // смонтированным, но скрытым, без управления, подписей и захвата экрана.
  const [last,setLast]=useState<{artifact:LiveArtifact;revisionId:string}>();
  const waiting=loading&&!viewer&&!props.recoveryBlocked;
  useLayoutEffect(()=>{
    if(visible)setLast({artifact,revisionId});
    else if(!waiting)setLast(undefined);
  },[visible,artifact,revisionId,waiting]);
  const model=visible?{artifact,revisionId}:waiting?last:undefined;
  const screen = useMemo(() => {
    if (!props.capture || viewer || !visible || !artifact || assembly?.loading) return;
    if (artifact.sourceFormat && !(artifact.sourceFormat === 'b3d' && (assembly?.showing || working))) return;
    return sceneCapture(artifact);
  }, [props.capture, viewer, visible, artifact, revisionId, assembly?.loading, assembly?.showing, working?.jobId, working?.checkpointSeq]);
  useLayoutEffect(() => {
    if (!screen || !props.capture) return;
    const release = screen.bind(props.capture);
    const narrow = matchMedia('(max-width:780px)');
    narrow.addEventListener('change', screen.resume);
    return () => {
      narrow.removeEventListener('change', screen.resume);
      release();
    };
  }, [screen, props.capture]);
  useLayoutEffect(() => { if (chatHidden) screen?.resume(); }, [chatHidden, screen]);
  function beforeChat() {
    if (screen && chatHidden && matchMedia('(max-width:780px)').matches) screen.remember();
  }
  useImperativeHandle(props.beforeChat,()=>beforeChat,[screen,chatHidden]);
  const pin: CanvasProps['onPin'] = note => {
    beforeChat();
    props.onPin(note);
  };
  const matches = visible && sourceId ? artifact.parts.filter(p => p.sourceId === sourceId) : [];
  const selected = linked?linked.selected??null:matches.length===1?matches[0].id:null;
  const notice = viewer&&artifact?.issues.length?'Ограничения импорта ('+artifact.issues.length+')':
    reviewNotice(artifact?.geometryReview, artifact?.motions.length);
  useEffect(() => {
    if (visible && !selected && choice) setChoice(undefined);
  }, [visible, selected, choice]);
  return (
    <section ref={root} className="live-canvas" aria-label="3D-модель">
      {model&&<Model {...props} {...model} suspended={!visible} capture={screen} onPin={pin}
        stage={stage} allowReviewPin={!viewer&&saved&&!assembly?.showing}
        inspection={inspection} display={display} canPin={saved?props.canPin:()=>false}
        selected={selected} pick={pick} menu={menu} toggle={toggle} dismiss={dismiss} />}
      {!visible&&(viewer&&!loading&&!revisions.length&&!props.recoveryBlocked
          ? <ViewerStart choose={props.openFile} browse={onToggleChat}/>
        : !viewer && !loading && !revisions.length && props.referenceUrls?.length
          ? <References urls={props.referenceUrls} active={active} waitingForReply={props.waitingForReply}
              chatHidden={chatHidden} onToggleChat={onToggleChat} />
          : <Waiting active={active} loading={loading} missing={!!revisions.length} viewer={viewer} blocked={props.recoveryBlocked} />)}
      <SceneFrame menu={menu} toggle={toggle} title={visible?artifact.title:undefined}
        stage={stage} notice={notice} format={artifact?.sourceFormat} viewer={viewer}
        chatHidden={chatHidden} onToggleChat={()=>{beforeChat();onToggleChat();}}
        active={active} openFile={props.openFile} createItem={props.createItem} closingFile={props.closingFile} importing={props.importing}
        events={props.events} revisions={revisions} revisionId={saved?revisionId:undefined} onRevision={onRevision}
        dimensions={visible&&<SizeCaption bounds={artifact.bounds} panelBounds={artifact.panelBounds}/>}/>
    </section>
  );
}
