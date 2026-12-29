import type { KnowledgeBrief, KnowledgeExample, Mechanism } from '../../../scripts/approval3d/knowledge-brief.js';
import type { Sources } from '../../../scripts/approval3d/geometry.mjs';
import type { PhotoModel } from './approval3d-api';
import { Approval3dMaker } from './Approval3dMaker';

const mechanisms: Record<Mechanism, string> = {
  runner: 'Направляющие', concealed: 'Скрытые направляющие', hinge: 'Петли', lift: 'Подъёмный механизм',
  drop: 'Откидной механизм', slide: 'Раздвижной механизм', fold: 'Складной механизм',
  push: 'Открывание нажатием', handle: 'Ручки', gas: 'Газлифт', support: 'Опора', lock: 'Замок', hanger: 'Навес',
};
const evidence = {
  motionFitHint: 'В подвижной группе есть фурнитура с похожим названием.',
  motion: 'Тип фурнитуры неизвестен.',
  fitHint: 'Только по названию фурнитуры.',
  rootHint: 'Только по названию узла.',
  subgroupHint: 'Только по названию вложенной группы.',
};
const movement = {
  side: 'Поворот вокруг боковой оси', upper: 'Поворот вокруг верхней оси', lower: 'Поворот вокруг нижней оси',
  sliding: 'Сдвиг фасада', extension: 'Выдвижение короба', complex: 'Сложное движение',
};
const roles: Record<string, string> = {
  back: 'Задняя стенка', bottom: 'Дно', front: 'Фасад', partition: 'Перегородка', plinth: 'Цоколь',
  rail: 'Планка', shelf: 'Полка', side: 'Боковина', top: 'Крышка', worktop: 'Столешница',
};
const format = new Intl.NumberFormat('ru-RU', { maximumSignificantDigits: 15, useGrouping: false });
const mm = (value: number | null) => value === null ? 'неизвестно' : format.format(value) + ' мм';

function Drawer({ box }: { box: NonNullable<KnowledgeExample['drawer']> }) {
  const scheme = [
    'Положение дна требует проверки.', 'Дно полностью перекрывает стенки снизу.', 'Дно под стенками.',
    'Дно заходит в боковины. Паз не подтверждён.', 'Дно между боковинами без захода.',
  ];
  return <>
    <p>Боковина {mm(box.wall)}, дно {mm(box.bottom)}. {scheme[box.scheme]}</p>
    <p>Дно {box.rise === 0 ? 'вровень с низом стенок' :
      (box.rise < 0 ? 'ниже' : 'выше') + ' низа стенок на ' + mm(Math.abs(box.rise))}.
      Перекрытие по сторонам {box.overlap.map(mm).join(' и ')}.</p>
    <p>До соседних плоскостей {box.gaps ? box.gaps.map(mm).join(' и ') : 'неизвестно'}. Зазоры до стоек нужно проверить.</p>
  </>;
}

function Parts({ item }: { item: KnowledgeExample }) {
  const { panels, placements, axisDefinitions } = item;
  if (!panels && !placements && !axisDefinitions) return null;
  const mixed = panels && new Set(panels.groups.map(group => group.thickness).filter(Boolean)).size > 1;
  return <details className="photo-knowledge-parts">
    <summary>{panels ? 'Панели (' + panels.read + ')' : 'Сведения об обработке'}
      {panels?.truncated && ', часть групп'}{mixed && ', разная толщина'}</summary>
    {panels && <>
      <p>Назначение и материал указаны предположительно.</p>
      {panels.groups.map((group, i) => <p key={i}>
        {group.roleHint ? roles[group.roleHint] : 'Панель'} {group.stockHint}{' '}
        {group.thickness ? mm(group.thickness) : 'без данных о толщине'}, {group.count} шт.
        {group.machined ? ' Есть запись об обработке.' : ' Нет отметки об обработке.'}
      </p>)}
    </>}
    {placements !== undefined && <p>Записей о размещении фурнитуры и сеток {placements}.</p>}
    {axisDefinitions !== undefined && <p>Записей об осях сверления {axisDefinitions}. Число отверстий не проверено.</p>}
  </details>;
}

const scopes = { model: 'Модель', assembly: 'Узел', component: 'Компонент', mechanism: 'Механизм', fragment: 'Фрагмент' };
const basis = {
  dimensions: 'по размерам', family: 'по типу изделия', motion: 'по движению',
  label: 'по названию', construction: 'по конструкции', overview: 'для сравнения',
};
const measured = {
  panels: 'По панелям без фурнитуры.', partial: 'По части панелей.',
  component: 'Размеры отдельного компонента.', drawer: 'Высота без дна.',
};
const fields = { width: 'ширина', height: 'высота', depth: 'глубина', travel: 'ход' };
const measures = [['width', 'Ширина'], ['height', 'Высота'], ['depth', 'Глубина']] as const;
type Model = { actual?: PhotoModel['revision']['actual']; sources?: Sources };
type ItemProps = Model & { item: KnowledgeExample };

function Sizes({ item, actual, sources }: ItemProps) {
  const { dimensions: size, limits, differences } = item;
  const uncertain = size?.orientation === 'assumed' || limits.includes('orientationUnknown');
  // Габарит изделия нельзя сопоставлять с коробом, фрагментом или частью панелей.
  const compare = item.purpose === 'product' && (item.scope === 'assembly' || item.scope === 'model')
    && size?.basis === 'panels' && !uncertain && actual && measures.every(([key]) =>
      size[key] > 0 && Number.isFinite(actual[key]) && actual[key] > 0);
  // Отличие от задания может сохраниться, даже если итоговая модель совпала с образцом.
  const changed = differences?.filter(key => key === 'travel' || !compare || actual?.[key] === size?.[key]);
  return <>
    {!size ? <p>Габариты неизвестны.</p> : compare && actual ? <>
      <table>
        <thead><tr><th scope="col">Размер, мм</th><th scope="col">В модели</th><th scope="col">В образце</th></tr></thead>
        <tbody>{measures.map(([key, title]) => <tr key={key}>
          <th scope="row">{title}</th>
          <td>{sources?.[key] === 'assumed' && '≈'}{format.format(actual[key])}</td>
          <td>{actual[key] === size[key] ? format.format(size[key]) : <strong>{format.format(size[key])}</strong>}</td>
        </tr>)}</tbody>
      </table>
      <p className="photo-knowledge-source">Глубина в модели с ручками, в образце без фурнитуры.</p>
    </> : <p>{measures.map(([key, title], index) => (index ? fields[key] : title) + ' ' + mm(size[key] || null)).join(', ')}. {measured[size.basis]}
      {uncertain && ' Ориентацию нужно проверить.'}</p>}
    {limits.includes('sizeDiffers') && (!differences || !!changed?.length) && <p><strong>{changed?.length ?
      (changed.length === 1 ? 'Отличается ' : 'Отличаются ') + changed.map(field => fields[field]).join(', ') :
      'Размеры отличаются'} от задания.</strong></p>}
  </>;
}

function Example({ item, actual, sources }: ItemProps) {
  const { dimensions: size, limits, mechanism, motion, estimated, familyHint } = item;
  const title = mechanism ? mechanisms[mechanism.kind] : item.purpose === 'drawer' ? 'Короб ящика' : familyHint ?? 'Изделие';
  return <section data-knowledge-item="">
    <h4><span>{item.confidence === 'candidate' ? 'Пример' : 'Подсказка'}</span> {title}</h4>
    <p className="photo-knowledge-source">{item.basis === 'overview'
        ? 'Гипотеза. Тип по фото не установлен.'
        : item.basis !== 'label' && scopes[item.scope] + (familyHint && familyHint !== title ? ' «' + familyHint + '»' : '') +
          ' подобран' + (item.scope === 'model' ? 'а' : '') + ' ' + basis[item.basis] + '. '}
      {mechanism && evidence[mechanism.basis]}</p>
    {motion && <p>{movement[motion.kind]}
      {motion.travel !== undefined && ', ход ' + mm(motion.travel)}
      {motion.angle !== undefined && ', угол ' + format.format(motion.angle) + '°'}.</p>}
    {limits.includes('motionUnconfirmed') && <p>Движение и связь с деталями не подтверждены.</p>}
    <Sizes item={item} actual={actual} sources={sources} />
    {limits.includes('partial') && size?.basis !== 'partial' && <p>Данные неполные.</p>}
    {(estimated?.drawers || estimated?.doors) && <p>По оценке в образце {[
      estimated.drawers && 'ящиков ' + estimated.drawers, estimated.doors && 'дверей ' + estimated.doors,
    ].filter(Boolean).join(', ')}.</p>}
    {limits.includes('countUnconfirmed') && <p>Количество ящиков и дверей нужно сверить.</p>}
    {item.drawer && <Drawer box={item.drawer} />}
    <Parts item={item} />
  </section>;
}

function summary({ status, items, unmatched, fittings }: KnowledgeBrief) {
  if (status !== 'supplied' && fittings?.status === 'unavailable') {
    return 'Каталог фурнитуры недоступен. ИИ работал без образцов.';
  }
  if (status === 'unavailable') return 'Библиотека недоступна. ИИ работал без образцов.';
  if (status === 'noMatch' && fittings?.requirementsUnverified) return 'ИИ работал без образцов. Уточните исполнение фурнитуры.';
  if (status === 'noMatch') return 'Подходящие образцы не найдены. ИИ работал без них.';
  const count = items.length;
  if (fittings?.items.length) {
    const common = count ? count + (count === 1 ? ' образец' : ' образца') + ' PERO и ' : '';
    const maker = fittings.items.length + (fittings.items.length === 1 ? ' пример' : ' примера');
    const check = fittings.requirementsUnverified || fittings.unresolved ? 'Уточните исполнение.' : 'Проверьте совместимость.';
    return 'ИИ получил ' + common + maker + ' фурнитуры. ' + check;
  }
  const attention = fittings || unmatched?.length || items.some(item => item.mechanism) ? 'Уточните фурнитуру.' :
    items.every(item => item.basis === 'overview') ? 'Уточните тип изделия.' : 'Сверьте размеры.';
  return 'ИИ получил ' + count + (count === 1 ? ' образец. ' : ' образца. ') + attention;
}

export function Approval3dKnowledge({ knowledge, actual, sources }: Model & { knowledge?: KnowledgeBrief }) {
  if (!knowledge) return null;
  // Карточка появляется внизу чата. При раскрытии оставляем заголовок и начало текста в поле зрения.
  return <details className="photo-knowledge" data-approval-knowledge="" onToggle={event => {
    const card = event.currentTarget;
    const log = card.closest('.photo-log');
    if (card.open && log) log.scrollTop += card.getBoundingClientRect().top - log.getBoundingClientRect().top;
  }}>
    <summary><strong>Образцы PERO</strong><span>{summary(knowledge)}</span></summary>
    <p>Монтаж и выпуск не подтверждены.</p>
    {knowledge.fittings && (knowledge.status === 'supplied' || knowledge.fittings.status !== 'unavailable') &&
      <Approval3dMaker fittings={knowledge.fittings} />}
    {knowledge.fittings && (!!knowledge.items.length || knowledge.unmatched) && <h4 className="photo-knowledge-group">Конструкции PERO</h4>}
    {knowledge.unmatched && <p>Нет подтверждённых примеров по {knowledge.unmatched.length === 1 ? 'запросу' : 'запросам'}{' '}
      {knowledge.unmatched.map(kind => '«' + mechanisms[kind] + '»').join(', ')}.</p>}
    {knowledge.items.map((item, index) => <Example key={index} item={item} actual={actual} sources={sources} />)}
  </details>;
}
