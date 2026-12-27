import { axesStage } from './axes-stage.mjs';
import './axes-view.css';

const { sha256, projection } = JSON.parse(document.querySelector('#data').textContent);
const { counts, hits, axes, panels, warnings, coverage, nativeSource } = projection;
const get = id => document.getElementById(id);
const root = document.querySelector('main');
// Разметка неизменна. Внешние значения попадают в документ только как текст.
root.innerHTML = `
  <header>
    <strong>PERO</strong>
    <h1>Оси крепежа</h1>
    <button id="about" aria-haspopup="dialog">Об отчёте</button>
    <div class="summary"><b id="coverage"></b><span id="panels"></span><span id="axes"></span></div>
  </header>
  <section id="source" aria-label="Источник дополнений" hidden>
    <b>Положения групп из БАЗИСа</b>
    <span id="side"></span><span id="groups"></span>
    <b id="comparison"></b>
  </section>
  <div class="layout">
    <article>
      <section id="stage" aria-label="Схема сборки">
        <div id="viewport">
          <canvas tabindex="0" aria-label="Трёхмерная схема. Поворот стрелками или перетаскиванием"></canvas>
          <svg aria-hidden="true">
            <g id="axis"><path id="track"/><use href="#track"/><circle id="start" r="2.5"/></g>
            <g id="hit"><path id="inside"/><rect id="exit" x="-4" y="-4" width="8" height="8"/><circle id="entry" r="5"/></g>
            <g id="scale"><path/><text y="-10"></text></g>
          </svg>
        </div>
        <nav aria-label="Вид модели">
          <button id="home">Общий вид</button>
          <button id="isolate" aria-pressed="false">Только панель</button>
          <button id="focus">К оси</button>
          <button id="minus" aria-label="Отдалить">−</button>
          <button id="plus" aria-label="Приблизить">+</button>
        </nav>
        <p id="failure" role="alert" hidden>3D-схема недоступна. Откройте файл заново в браузере с WebGL 2. Числа доступны в таблице.</p>
      </section>
      <section id="detail" aria-live="polite">
        <div class="bar"><h2 id="kind"></h2><button id="prev" aria-label="Предыдущая запись">←</button>
          <button id="next" aria-label="Следующая запись">→</button></div>
        <div id="values">
          <dl id="metrics"></dl>
          <div id="positions"><table><caption></caption>
            <thead><tr></tr></thead><tbody></tbody></table>
            <p id="reference"></p></div>
        </div>
        <p id="note"></p>
      </section>
    </article>
    <aside aria-label="Выбор записи">
      <div class="bar"><h2>Записи</h2><span id="count" role="status"></span></div>
      <div class="filters">
        <input type="search" id="search" placeholder="Поиск по UID" aria-label="Поиск по UID панели или владельца" maxlength="24">
        <select id="filter" aria-label="Вид записи"></select>
      </div>
      <div id="labels"><span>Панель</span><span>Владелец</span><span>Ось</span><span>Результат</span></div>
      <div id="rows"></div>
      <nav id="pages" aria-label="Страницы записей">
        <button id="back" aria-label="Предыдущая страница">←</button><span id="page"></span>
        <button id="forward" aria-label="Следующая страница">→</button>
      </nav>
    </aside>
  </div>
  <footer>Геометрия до обработки. Для проверки присадки и соединений сверьте карту с БАЗИСом и чертежами.</footer>
  <dialog aria-labelledby="heading">
    <div class="bar"><h2 id="heading">Об отчёте</h2><button id="close">Закрыть</button></div>
    <section id="protocol" hidden>
      <h3 id="copy"></h3>
      <p id="result"></p>
      <table>
        <caption>Охват расчёта</caption>
        <thead><tr><th>Показатель</th><th>Только B3D</th><th>С протоколом</th></tr></thead>
        <tbody id="changes"></tbody>
      </table>
      <p>В снимке БАЗИСа зафиксированы координаты и ориентация объектов при повторном открытии этой копии. Для расчёта из снимка берутся только недостающие положения групп. Файл B3D не изменён.</p>
      <p>Карта показывает исходные контуры до обработки. Она не подтверждает присадку, связи деталей или готовность к изготовлению. Протокол не удостоверяет личность оператора.</p>
    </section>
    <p id="profile"></p><code id="digest"></code>
    <h3>Как читать карту</h3>
    <p>Потяните схему или используйте стрелки на клавиатуре. Меняйте масштаб колесом, кнопками или двумя пальцами.</p>
    <p>Показаны прямоугольные панели и отрезки осей в мировых координатах. Вверх направлена ось Y. Пунктир показывает ход оси, сплошной цветной участок — отрезок в выбранной панели. Круг отмечает вход или касание, квадрат отмечает выход. Толщина линий и размер меток условны.</p>
    <p>Точки заданы по направлению оси. Одна из них может лежать внутри панели. Если метки совпадают на экране, нажмите «К оси» или поверните схему.</p>
    <p>Номер оси у владельца начинается с нуля. Одна ось может пересекать несколько панелей. Разные оси могут совпадать. По числу пересечений нельзя определить число отверстий.</p>
    <p>Размеры округлены до 0,001 мм. Проход оценивается по осевой линии до обработки. Карта не подтверждает сверление, связи деталей или готовность к изготовлению.</p>
    <h3 id="limitations">Охват расчёта</h3><p id="totals"></p><ul id="warnings"></ul>
  </dialog>`;

function element(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}

const decimals = new Intl.NumberFormat('ru', { maximumFractionDigits: 3, useGrouping: false });
const mm = value => value !== 0 && Math.abs(value) < 0.0005 ? value.toExponential(2).replace('.', ',') : decimals.format(value);
const axisId = r => r.ownerUid + '/' + r.index;
const panelMap = new Map(panels.map(p => [p.uid, p]));
const axisMap = new Map(axes.map(a => [axisId(a), a]));
const paired = new Set(hits.map(axisId));
const used = new Set(hits.map(h => h.panelUid));
const records = [
  ...hits.map(hit => ({ kind: hit.kind, hit, axis: axisMap.get(axisId(hit)), panel: panelMap.get(hit.panelUid) })),
  ...axes.filter(a => !paired.has(axisId(a))).map(axis => ({ kind: 'missed', axis })),
  ...panels.filter(p => !used.has(p.uid)).map(panel => ({ kind: 'panel', panel })),
];

const names = { crossing: 'Пересечение', touch: 'Касание', uncertain: 'Уточнить', missed: 'Ось без пары', panel: 'Без пары' };
const partial = coverage !== 'complete';
get('coverage').textContent = partial ? 'Неполный охват' : 'Полный охват проекции';
get('coverage').classList.toggle('partial', partial);
get('panels').textContent = `Панели ${counts.usedPanels} из ${counts.panels}`;
get('axes').textContent = `Оси ${counts.usedAxes} из ${counts.axes}`;
get('profile').textContent = 'Профиль B3D ' + projection.profile;
get('digest').textContent = 'SHA-256 файла B3D\n' + sha256;
if (nativeSource) {
  const { side, confirmedGroups, comparison, original } = nativeSource;
  const source = get('source');
  source.hidden = get('protocol').hidden = false;
  source.dataset.comparison = comparison;
  const copy = side === 'reference' ? 'Эталонная копия' : 'Проверяемая копия';
  const result = {
    matched: 'Проверенные поля пары совпали с учётом задания',
    different: 'При сверке копий найдены различия',
    incomplete: 'Сверка копий неполная',
  }[comparison];
  get('side').textContent = copy;
  get('groups').textContent = `Дополнено групп ${confirmedGroups}`;
  get('comparison').textContent = result;
  get('copy').textContent = copy;
  get('result').textContent = result + '.';
  function compareRow(label, direct, supplemented) {
    const row = get('changes').insertRow();
    row.append(element('th', label), element('td', direct), element('td', supplemented));
  }
  compareRow('Положения из снимка', 0, confirmedGroups);
  for (const [field, label] of [
    ['usedPanels', 'Учтено панелей'], ['usedAxes', 'Учтено осей'], ['crossings', 'Пересечения'],
    ['touches', 'Касания'], ['uncertain', 'Спорные случаи'], ['missed', 'Оси без пары'],
  ]) {
    compareRow(label, original[field], counts[field]);
  }
  compareRow('Пропущено панелей', counts.panels - original.usedPanels, counts.panels - counts.usedPanels);
  compareRow('Пропущено осей', counts.axes - original.usedAxes, counts.axes - counts.usedAxes);
  get('totals').hidden = true;
  get('limitations').textContent = 'Ограничения расчёта';
  get('limitations').hidden = !warnings.length;
  // При выборе записи на узком экране панель источника не должна закрывать схему.
  new ResizeObserver(() => {
    document.documentElement.style.scrollPaddingTop = source.offsetHeight + 'px';
  }).observe(source);
} else {
  get('totals').textContent = `Пересечений ${counts.crossings}, касаний ${counts.touches}, спорных случаев ${counts.uncertain}. Оси без пары на учтённых панелях — ${counts.missed}.`;
}
for (const warning of warnings) get('warnings').append(element('li', warning));
get('about').onclick = () => get('heading').closest('dialog').showModal();
get('close').onclick = () => get('heading').closest('dialog').close();

let stage;
function fail() {
  get('stage').querySelector('nav').hidden = get('viewport').hidden = true;
  get('failure').hidden = false;
  stage = undefined;
}
try {
  stage = axesStage(get('stage'), projection, fail);
} catch {
  fail();
}
get('home').onclick = () => {
  get('isolate').setAttribute('aria-pressed', 'false');
  stage?.home();
};
get('focus').onclick = () => stage?.focus();
get('isolate').onclick = () => {
  const active = get('isolate').getAttribute('aria-pressed') !== 'true';
  get('isolate').setAttribute('aria-pressed', String(active));
  stage?.isolate(active);
};
get('plus').onclick = () => stage?.zoom(1.35);
get('minus').onclick = () => stage?.zoom(1 / 1.35);

function metric(label, value) {
  get('metrics').append(element('dt', label), element('dd', value));
}

function coordinates({ axis, panel, hit }) {
  const table = get('positions').querySelector('table');
  table.caption.textContent = axis && !panel ? 'Мировые координаты, мм' : 'Координаты панели, мм';
  const labels = axis && !panel ? ['X', 'Y', 'Z'] : ['U', 'V', 'W'];
  const head = table.rows[0];
  head.replaceChildren(element('th', 'Ось'));
  const body = table.tBodies[0];
  body.replaceChildren();
  for (const label of labels) body.insertRow().append(element('th', label));
  function column(label, values, mark = '') {
    const name = element('th', label);
    name.className = mark;
    head.append(name);
    values.forEach((n, i) => body.rows[i].append(element('td', mm(n))));
  }
  if (hit) {
    if (hit.kind === 'touch') column('Касание', hit.entry, 'entry');
    else {
      column('Вход', hit.entry, 'entry');
      column('Выход', hit.exit, 'exit');
    }
  } else if (axis) {
    column('Начало', axis.start);
    column('Конец', axis.end);
  } else {
    column('Минимум', panel.min);
    column('Максимум', panel.max);
  }
  get('reference').textContent = panel ? 'От исходного нуля панели. U и V вдоль пласти, W по толщине.' : 'От начала координат сборки.';
}

function describe(record) {
  const { axis, panel, hit, kind } = record ?? {};
  get('stage').dataset.kind = get('detail').dataset.kind = kind ?? '';
  get('kind').textContent = names[kind] ?? 'Ничего не найдено';
  get('values').hidden = !record;
  get('metrics').replaceChildren();
  get('focus').disabled = !axis;
  get('isolate').disabled = !panel;
  if (!panel) get('isolate').setAttribute('aria-pressed', 'false');
  stage?.show(record ?? {});
  if (!record) {
    get('note').textContent = 'Измените UID или вид записи. На схеме показан общий вид.';
    return;
  }
  if (panel) metric('UID панели', panel.uid);
  if (axis) {
    metric('UID владельца', axis.ownerUid);
    metric('Номер оси', axis.index);
    metric('Диаметр', mm(axis.diameter) + ' мм');
    metric('Ход оси', mm(Math.hypot(...axis.end.map((n, i) => n - axis.start[i]))) + ' мм');
  }
  if (hit) metric(kind === 'uncertain' ? 'Участок' : 'В панели', mm(hit.length) + ' мм');
  if (panel && !axis) metric('Толщина', mm(panel.max[2]) + ' мм');
  coordinates(record);
  const notes = [];
  if (!hits.length) notes.push('На учтённых панелях пересечений и касаний не найдено.');
  if (kind === 'panel') notes.push('У этой панели нет пары с учтёнными осями.');
  if (kind === 'missed') notes.push('Отсутствие пары не исключает сверления.');
  if (kind === 'touch') notes.push('Контакт в одной точке.');
  if (kind === 'uncertain') notes.push('Характер прохода требует проверки.');
  if (kind === 'crossing') {
    const side = hit.entry.findIndex((n, i) => n === panel.min[i] || n === panel.max[i]);
    notes.push(side < 0 ? 'Начало оси внутри панели.' : side === 2 ? 'Вход через пласть.' : 'Вход через торец.');
  }
  if (hit?.through !== undefined) notes.push(hit.through ? 'Сквозной проход оси.' : 'Частичный заход оси.');
  if (panel?.processed) notes.push('Размеры панели до обработки.');
  get('note').textContent = notes.join(' ');
}

const pageSize = 8;
let rows, index;
const filter = get('filter');
filter.add(new Option('Все записи', ''));
for (const [kind, label] of Object.entries(names)) {
  const count = records.filter(record => record.kind === kind).length;
  if (count) filter.add(new Option(label + ' (' + count + ')', kind));
}

function choose(position, focusRow = false) {
  index = position;
  const start = Math.floor(index / pageSize) * pageSize;
  const end = Math.min(start + pageSize, rows.length);
  const list = get('rows');
  list.replaceChildren();
  for (let i = start; i < end; i++) {
    const { panel, axis, kind } = rows[i];
    const button = document.createElement('button');
    for (const value of [panel?.uid, axis?.ownerUid, axis?.index, names[kind]]) {
      button.append(element('span', value ?? '—'));
    }
    button.setAttribute('aria-label', [panel && 'Панель ' + panel.uid, axis && 'Владелец ' + axis.ownerUid,
      axis && 'Ось ' + axis.index, names[kind]].filter(Boolean).join(', '));
    button.dataset.kind = kind;
    button.setAttribute('aria-pressed', String(index === i));
    button.onclick = () => {
      choose(i, true);
      if (matchMedia('(max-width: 860px)').matches) {
        get('stage').scrollIntoView();
        get('kind').focus({ preventScroll: true });
      }
    };
    list.append(button);
  }
  if (focusRow) list.children[index - start]?.focus({ preventScroll: true });
  get('page').textContent = `${start + 1}–${end} из ${rows.length}`;
  get('pages').hidden = rows.length <= pageSize;
  get('count').textContent = String(rows.length);
  get('prev').disabled = index === 0;
  get('next').disabled = index + 1 >= rows.length;
  get('back').disabled = start === 0;
  get('forward').disabled = end === rows.length;
  describe(rows[index]);
}

function search() {
  const uid = get('search').value.trim();
  rows = records.filter(({ kind, axis, panel }) => (!filter.value || filter.value === kind)
    && (!uid || panel?.uid.toString().includes(uid) || axis?.ownerUid.toString().includes(uid)));
  choose(0);
}
get('kind').tabIndex = -1;
get('prev').onclick = () => choose(index - 1);
get('next').onclick = () => choose(index + 1);
get('back').onclick = () => choose((Math.floor(index / pageSize) - 1) * pageSize);
get('forward').onclick = () => choose((Math.floor(index / pageSize) + 1) * pageSize);
get('search').oninput = filter.onchange = search;
search();
