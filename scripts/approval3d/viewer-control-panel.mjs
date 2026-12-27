import { measureControlDimensions } from './geometry-controls.mjs';
import { formatControlMm } from './viewer-control-lines.mjs';

const sources = { drawing: 'С чертежа', calculated: 'Расчёт', confirmed: 'Подтверждено' };
const faces = { x: ['Левая', 'Правая'], y: ['Нижняя', 'Верхняя'], z: ['Задняя', 'Передняя'] };

export function controlOptions(scene) {
  const dimensions = measureControlDimensions(scene);
  const counts = new Map();
  for (const { name } of scene.parts) counts.set(name, (counts.get(name) ?? 0) + 1);
  const names = new Map(scene.parts.map(({ id, name }) =>
    [id, counts.get(name) > 1 ? `«${name}» (${id})` : `«${name}»`]));
  function point(anchor, axis) {
    if (anchor.seam) {
      const [a, b] = anchor.seam;
      return `Середина шва между ${names.get(a)} и ${names.get(b)}`;
    }
    return `${faces[axis][anchor.edge === 'min' ? 0 : 1]} грань ${names.get(anchor.part)}`;
  }
  return dimensions.map(d => ({
    dimension: d, source: sources[d.source], value: formatControlMm(d.actualMm),
    start: point(d.from, d.axis), end: point(d.to, d.axis),
  }));
}

export function mountControlPanel(scene, root, button, stage, onEnter) {
  let items;
  try {
    items = controlOptions(scene);
  } catch {
    const warning = document.createElement('p');
    warning.setAttribute('role', 'status');
    warning.textContent = 'Замеры недоступны. Проверьте контрольные размеры модели.';
    root.querySelector('header div').append(warning);
    return null;
  }
  if (!items.length) return null;
  const footer = root.querySelector('footer');
  const zoom = root.querySelector('.p3d-zoom');
  const canvas = root.querySelector('canvas');
  canvas.tabIndex = -1;
  const panel = document.createElement('section');
  panel.className = 'p3d-control-panel';
  // Клик по подписи оставляет Escape в этом просмотре.
  panel.tabIndex = -1;
  panel.setAttribute('aria-label', 'Выбранный замер');
  panel.hidden = true;
  panel.innerHTML = `
    <div class="p3d-control-switch">
      ${button('previous', 'Предыдущий замер', true)}
      <label><span aria-hidden="true"></span><b aria-hidden="true"></b><select aria-label="Выберите замер"></select></label>
      ${button('next', 'Следующий замер', true)}
    </div>
    <div class="p3d-control-reading" role="status" aria-atomic="true">
      <div class="p3d-control-meta"><strong></strong><span></span><small></small></div>
      <div class="p3d-control-points"><b></b><p></p><p></p></div>
    </div>
    ${button('dismiss', 'Закрыть замеры', true)}`;
  footer.prepend(panel);
  root.querySelector('[data-tool=measure]').insertAdjacentHTML('afterend',
    button('control', 'Контрольные размеры', false, 'Замеры'));
  const trigger = root.querySelector('[data-tool=control]');
  trigger.setAttribute('aria-pressed', 'false');
  const select = panel.querySelector('select');
  const reading = panel.querySelector('.p3d-control-reading');
  const points = panel.querySelector('.p3d-control-points');
  for (const [i, { dimension }] of items.entries()) {
    select.add(new Option(`${i + 1}.\u00a0${dimension.label}`, dimension.id));
  }

  function choose(index) {
    select.selectedIndex = (index + items.length) % items.length;
    const { dimension, source, value, start, end } = items[select.selectedIndex];
    root.dataset.controlActive = dimension.id;
    panel.querySelector('label span').textContent = select.selectedOptions[0].text;
    panel.querySelector('label b').textContent = `${select.selectedIndex + 1} из ${items.length}`;
    reading.querySelector('strong').textContent = value;
    reading.querySelector('span').textContent = source;
    reading.querySelector('small').textContent = 'Ось ' + dimension.axis.toUpperCase();
    points.querySelector('b').textContent = dimension.label;
    points.querySelector('p').textContent = start;
    points.lastElementChild.textContent = end;
    points.scrollTop = 0;
    stage.control(dimension);
  }
  function close(restoreFocus = false) {
    if (panel.hidden) return;
    delete root.dataset.controlActive;
    trigger.setAttribute('aria-pressed', 'false');
    footer.before(zoom);
    panel.hidden = true;
    stage.control(null);
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }
  trigger.onclick = () => {
    if (!panel.hidden) return close();
    onEnter();
    panel.hidden = false;
    trigger.setAttribute('aria-pressed', 'true');
    reading.after(zoom);
    choose(select.selectedIndex);
    select.focus({ preventScroll: true });
  };
  select.onchange = () => choose(select.selectedIndex);
  for (const [key, step] of [['previous', -1], ['next', 1]]) {
    const move = panel.querySelector(`[data-tool=${key}]`);
    move.disabled = items.length === 1;
    move.onclick = () => choose(select.selectedIndex + step);
  }
  panel.querySelector('[data-tool=dismiss]').onclick = () => close(true);
  return { close };
}
