import type { KnowledgeFittings } from '../../../scripts/approval3d/knowledge-brief.js';
import type { MakerKind, MakerRole, MakerSummary, MakerVariants } from '../../../scripts/approval3d/knowledge-maker.js';

const names: Record<MakerKind, string> = {
  runner: 'Направляющие', concealed: 'Скрытые направляющие', hinge: 'Петля', lift: 'Подъёмник',
  gas: 'Газлифт', handle: 'Ручка', support: 'Опора', lock: 'Замок', hanger: 'Навес',
  shelfHolder: 'Полкодержатель', basket: 'Корзина', hook: 'Крючок', connector: 'Соединитель',
  push: 'Открывание нажатием', damper: 'Демпфер', dishRack: 'Сушка для посуды', stabilizer: 'Стабилизатор',
  fold: 'Система складной двери', slide: 'Система раздвижной двери',
};
const roles: Record<MakerRole, string> = {
  drawer: 'В составе ящика', pair: 'Пара направляющих', assembly: 'В сборке', component: 'Отдельный компонент',
};
const numbers = new Intl.NumberFormat('ru-RU', { useGrouping: false, maximumSignificantDigits: 15 });
const list = new Intl.ListFormat('ru-RU');

function selection(item: MakerSummary, requested: KnowledgeFittings['requested'][number]) {
  const given: string[] = [];
  const examples: string[] = [];
  (requested.brand ? given : examples).push('марка');
  if (item.code) (requested.code ? given : examples).push('артикул');
  if (item.nominal) (requested.nominal ? given : examples).push('номинал');
  const verb = given.length > 1 ? 'указаны' : requested.brand ? 'указана' : 'указан';
  const matched = given.length ? 'В задании ' + verb + ' ' + list.format(given) + '.' : '';
  if (!examples.length) return matched;
  const text = list.format(examples);
  return (matched && matched + ' ') + text[0].toUpperCase() + text.slice(1) + ' для сравнения.';
}

function variant(value: MakerVariants) {
  if ('heightCode' in value) {
    return 'Маркировка H' + value.heightCode + (value.plus ? '+' : '') +
      (value.inner ? ', внутренний ящик' : ', обычный ящик') +
      (value.sync ? ' с синхронизацией.' : ' без отметки о синхронизации.');
  }
  if ('plateHeight' in value) return 'Высота ответной планки ' + value.plateHeight + ' мм.';
  if ('noPlate' in value) return 'Без ответной планки.';
  if ('side' in value) return value.side === 'left' ? 'Левое исполнение.' : 'Правое исполнение.';
  return 'Закрытое положение.';
}

function Motion({ item }: { item: MakerSummary }) {
  const { motion, kind } = item;
  if (motion?.kind === 'rotation') {
    return <p>Поворот чашки в анимации образца <strong>{numbers.format(motion.angle)}°</strong>. Угол открывания двери нужно проверить.</p>;
  }
  if (motion?.kind === 'extension') {
    return <p>Ход {motion.scope === 'drawer' ? 'ящика' : 'пары направляющих'} в анимации образца <strong>{numbers.format(motion.travel)} мм</strong>.</p>;
  }
  if (kind === 'runner' || kind === 'concealed') return <p>Ход не подтверждён.</p>;
  if (kind === 'hinge') return <p>Угол поворота не подтверждён.</p>;
  if (kind === 'lift' || kind === 'gas' || kind === 'fold' || kind === 'slide') return <p>Траектория не подтверждена.</p>;
  return <p>Движение не подтверждено.</p>;
}

function MakerItem({ item, requested }: { item: MakerSummary; requested: KnowledgeFittings['requested'][number] }) {
  const partial = item.limits.includes('partial');
  const count = (value: number) => value === 0 ? 'не подтверждено' : (partial ? 'не менее ' : '') + value;
  return <section data-maker-item="">
    <h4><span>{item.brand}</span> {names[item.kind]}</h4>
    <p>{roles[item.role]}. {item.code ? <>Артикул <strong>{item.code}</strong>{' '}
      {item.sourceClass === 'marked' ? 'по маркировке' : 'по каталогу'}.</> : 'Артикул не указан.'}</p>
    <p className="photo-knowledge-source">{selection(item, requested)}</p>
    {(item.kind === 'runner' || item.kind === 'concealed') && <p>{item.nominal === undefined ?
      'Номинальная длина не указана.' : <>Номинальная длина <strong>{item.nominal} мм</strong>.</>}</p>}
    <Motion item={item} />
    {item.variants && <p>{variant(item.variants)}</p>}
    <details className="photo-knowledge-parts">
      <summary>{partial ? 'Неполные данные образца' : 'Данные образца'}</summary>
      <p>Размещений с 3D-геометрией {count(item.meshes)}.
        Описаний осей сверления {count(item.axisDefinitions)}.</p>
      <p>По этим данным нельзя определить состав комплекта и число отверстий в панелях.</p>
    </details>
  </section>;
}

export function Approval3dMaker({ fittings }: { fittings: KnowledgeFittings }) {
  if (fittings.status === 'unavailable') return <p>Каталог фурнитуры недоступен.</p>;
  const warning = fittings.requirementsUnverified
    ? 'Не все параметры фурнитуры можно проверить по каталогу. Уточните исполнение.'
    : fittings.unresolved ? 'Для части условий примеров нет.' : undefined;
  if (fittings.status === 'noMatch') {
    return <p>{warning ?? 'Фурнитура по заданным условиям не найдена. Уточните марку, артикул или размер.'}</p>;
  }
  return <>
    <h4 className="photo-knowledge-group">Фурнитура из каталогов</h4>
    <p className="photo-knowledge-source">Работу механизма в вашей модели нужно проверить отдельно.</p>
    {warning && <p>{warning}</p>}
    {fittings.items.map((item, index) => <MakerItem key={index} item={item} requested={fittings.requested[index]} />)}
  </>;
}
