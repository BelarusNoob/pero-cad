import { createStage } from './viewer-stage.mjs';
import { sizeLabels } from './viewer-dimensions.mjs';
import { mountControlPanel } from './viewer-control-panel.mjs';
import './viewer.css';

const icons = {
  draft: 'M6 3h8l4 4v14H6z M14 3v5h4 M9 12h6 M9 16h4',
  home: 'm12 2 9 5v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10',
  front: 'M3 4h18v16H3z M12 4v16 M9 11v2 M15 11v2',
  measure: 'M2 5v14 M22 5v14 M2 12h20 M6 8l-4 4 4 4 M18 8l4 4-4 4',
  control: 'M3 15 15 3l6 6L9 21z M7 11l3 3 M11 7l2 2',
  previous: 'm15 6-6 6 6 6',
  next: 'm9 6 6 6-6 6',
  dismiss: 'M6 6l12 12 M18 6 6 18',
  open: 'M5 5h14v14H5z M12 5v14 M8 3 2 1v22l6-2 M16 3l6-2v22l-6-2',
  list: 'm6 15 6-6 6 6',
  plus: 'M5 12h14 M12 5v14',
  minus: 'M5 12h14',
  fit: 'M3 9V3h6 M15 3h6v6 M21 15v6h-6 M9 21H3v-6',
  close: 'M6 6l12 12 M18 6 6 18',
};

function button(key, title, iconOnly = false, caption = title) {
  return `<button type="button" data-tool="${key}" aria-label="${title}" title="${title}">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[key]}"/></svg>
    ${iconOnly ? '' : `<span>${caption}</span>`}</button>`;
}

function draft(dialog, scene, labels) {
  const assumptions = [...(scene.assumptions ?? [])];
  const estimated = labels.filter(x => x.assumed).map(x => x.label.toLowerCase());
  if (estimated.length) assumptions.unshift('Оценка по изображению — ' + estimated.join(', ') + '.');
  for (const [heading, lines] of [['Что уточнить', scene.questions ?? []], ['Допущения', assumptions]]) {
    if (!lines.length) continue;
    const h = document.createElement('h3');
    h.textContent = heading;
    dialog.append(h);
    for (const line of lines) {
      const row = document.createElement('p');
      row.textContent = line;
      dialog.append(row);
    }
  }
}

/** Монтирует просмотр в контейнер заданной высоты. При размонтировании вызовите возвращённую функцию. */
export function renderViewer(scene, element, { guest = false } = {}) {
  const root = document.createElement('article');
  root.className = 'p3d';
  // Только постоянная разметка. Любые пользовательские значения назначаются через textContent.
  root.innerHTML = `
    <header>
      <div><strong>PERO</strong><h1></h1>
        <div class="p3d-summary"><span>Эскиз для согласования</span><p></p></div>
      </div>
      ${button('draft', 'Черновик')}
    </header>
    <div class="p3d-stage">
      <canvas aria-label="Трёхмерная модель"></canvas>
      <svg class="p3d-lines" aria-label="Габариты"></svg>
    </div>
    <div class="p3d-zoom">${button('plus', 'Приблизить', true)}${button('minus', 'Отдалить', true)}${button('fit', 'Вписать в экран', true)}</div>
    <footer>
      <nav aria-label="Управление моделью">
        ${button('home', '3/4')}${button('front', 'Фасад')}${button('measure', 'Размеры')}
        <div class="p3d-motions">
          ${button('open', 'Открыть всё')}${button('list', 'Двери и ящики', true)}
          <div class="p3d-list" hidden></div>
        </div>
      </nav>
      <p class="p3d-hint"></p>
    </footer>
    <dialog aria-label="Черновик модели">
      ${button('close', 'Закрыть', true)}
      <h2>Черновик</h2><p>Эскиз показывает внешний вид и габариты изделия.</p>
      <p>Перед изготовлением отдельно проверьте конструкцию, детали и фурнитуру.</p>
    </dialog>`;
  element.replaceChildren(root);
  const get = selector => root.querySelector(selector);
  const tool = key => get(`[data-tool="${key}"]`);
  const pressed = (key, active) => tool(key).setAttribute('aria-pressed', String(active));
  const labels = sizeLabels(scene);
  get('h1').textContent = scene.name;
  get('header p').textContent = [0, 2, 1].map(i => labels[i].value).join(' × ') + ' мм (Ш × Г × В)';
  if (labels[2].note) {
    const depth = document.createElement('p');
    depth.textContent = labels[2].note;
    get('header div').append(depth);
  }
  const dialog = get('dialog');
  if (guest) {
    tool('draft').remove();
    dialog.remove();
  } else {
    draft(dialog, scene, labels);
    tool('draft').onclick = () => dialog.showModal();
    tool('close').onclick = () => dialog.close();
    dialog.onclick = e => { if (e.target === dialog && !dialog.matches(':hover')) dialog.close(); };
  }

  const opened = new Set();
  const buttons = new Map();
  const list = get('.p3d-list');
  function showList(visible) {
    list.hidden = !visible;
    tool('list').setAttribute('aria-expanded', String(visible));
  }
  function selectView(key) {
    pressed('home', key === 'home');
    pressed('front', key === 'front');
  }
  const stage = createStage(scene, labels, get('canvas'), get('.p3d-lines'), toggle, () => selectView(null));
  if (!stage) {
    get('.p3d-stage').textContent = 'Для просмотра модели откройте файл в браузере с поддержкой WebGL 2 и аппаратным ускорением.';
    get('.p3d-zoom').hidden = get('footer').hidden = true;
    return () => root.remove();
  }
  selectView('home');
  for (const view of ['home', 'front']) {
    tool(view).onclick = () => {
      selectView(view);
      stage.preset(view === 'front');
    };
  }
  tool('plus').onclick = () => stage.zoom(1.25);
  tool('minus').onclick = () => stage.zoom(0.8);
  tool('fit').onclick = stage.fit;
  const panel = !guest && scene.controlDimensions !== undefined
    ? mountControlPanel(scene, root, button, stage, () => {
      showList(false);
      opened.clear();
      syncButtons();
      pressed('measure', false);
    }) : null;
  pressed('measure', false);
  function measure(value) {
    pressed('measure', value);
    stage.measure(value);
  }
  tool('measure').onclick = () => {
    panel?.close();
    const active = tool('measure').getAttribute('aria-pressed') !== 'true';
    if (active && opened.size) {
      opened.clear();
      update();
    }
    measure(active);
  };

  function syncButtons() {
    const title = opened.size ? 'Закрыть всё' : 'Открыть всё';
    tool('open').setAttribute('aria-label', title);
    tool('open').title = title;
    tool('open').querySelector('span').textContent = title;
    for (const [id, btn] of buttons) btn.setAttribute('aria-pressed', String(opened.has(id)));
  }
  function update() {
    panel?.close();
    if (opened.size) measure(false);
    syncButtons();
    stage.open(opened);
  }
  function toggle(id) {
    if (opened.has(id)) opened.delete(id);
    else opened.add(id);
    update();
  }
  for (const motion of scene.motions) {
    const row = document.createElement('button');
    row.type = 'button';
    row.textContent = motion.name;
    row.setAttribute('aria-pressed', 'false');
    row.onclick = () => toggle(motion.id);
    buttons.set(motion.id, row);
    list.append(row);
  }
  get('.p3d-hint').textContent = buttons.size
    ? 'Потяните для поворота. Нажмите на фасад, чтобы открыть или закрыть.'
    : 'Потяните для поворота. Измените масштаб колесом мыши или двумя пальцами.';
  get('.p3d-motions').hidden = !buttons.size;
  tool('list').hidden = buttons.size < 2;
  showList(false);
  tool('list').onclick = () => showList(list.hidden);
  tool('open').onclick = () => {
    if (opened.size) opened.clear();
    else for (const key of buttons.keys()) opened.add(key);
    showList(false);
    update();
  };
  root.onpointerdown = e => { if (!e.target.closest('.p3d-motions')) showList(false); };
  root.onkeydown = e => {
    if (e.key !== 'Escape' || dialog.open) return;
    if (!list.hidden) {
      showList(false);
      tool('list').focus();
    } else {
      panel?.close(true);
    }
  };
  return () => {
    stage.dispose();
    root.remove();
  };
}
