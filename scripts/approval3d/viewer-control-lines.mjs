import { Vector2, Vector3 } from 'three';

const ink = '#16584b';
const paper = '#fff';
const number = new Intl.NumberFormat('ru-RU', { maximumSignificantDigits: 14, useGrouping: false });

export function formatControlMm(actualMm) {
  return number.format(actualMm) + ' мм';
}

function layout(a, b, edge, normal, width, height, halfWidth) {
  const mid = a.clone().lerp(b, 0.5);
  const separation = Math.abs(b.clone().sub(mid).dot(normal));
  const gap = Math.abs(normal.x) * halfWidth + Math.abs(normal.y) * 13 + 7;
  const fits = p => p.x >= 12 && p.y >= 12 && p.x <= width - 12 && p.y <= height - 12;
  // Сначала пробуем вынести подпись за обе точки. У края меняем сторону
  // или укорачиваем выноски, сохраняя исходный масштаб стрелок.
  for (const distance of [30, 16, 60, 0]) {
    for (const sign of [1, -1]) {
      const offset = distance ? separation + distance : 0;
      const center = mid.clone().addScaledVector(normal, sign * offset);
      const start = center.clone().addScaledVector(edge, -0.5);
      const end = center.clone().addScaledVector(edge, 0.5);
      if (!fits(start) || !fits(end)) continue;
      const pos = center.clone().addScaledVector(normal, sign * gap);
      pos.x = Math.min(width - halfWidth - 3, Math.max(halfWidth + 3, pos.x));
      pos.y = Math.min(height - 16, Math.max(16, pos.y));
      if (pos.clone().sub(center).dot(normal) * sign >= gap - 3) return { start, end, pos };
      // Длинная дробь на узком экране помещается между выносками.
      // Обе пары концов должны оставаться по разные стороны от подписи.
      const inside = center.clone().addScaledVector(normal, -sign * gap);
      if (inside.x < halfWidth + 3 || inside.x > width - halfWidth - 3 ||
          inside.y < 16 || inside.y > height - 16) continue;
      const tangent = edge.clone().normalize();
      const margin = Math.abs(tangent.x) * halfWidth + Math.abs(tangent.y) * 13 + 7;
      if (Math.min(edge.length(), b.clone().sub(a).dot(tangent)) >= 2 * margin) {
        return { start, end, pos: inside };
      }
    }
  }
}

export function drawControlDimension(svg, camera, dimension, width, height) {
  function project(p) {
    const { x, y } = new Vector3(...p).project(camera);
    return new Vector2((x + 1) * width / 2, (1 - y) * height / 2);
  }
  function add(tag, props) {
    const node = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(props)) node.setAttribute(k, v);
    svg.append(node);
    return node;
  }
  svg.replaceChildren();
  svg.removeAttribute('data-control-id');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  function hint(message) {
    svg.setAttribute('aria-label', message);
    add('text', { x: width / 2, y: 17, class: 'p3d-control-hint' }).textContent = message;
  }
  const a = project(dimension.start), b = project(dimension.end);
  const visible = p => p.x >= 6 && p.y >= 6 && p.x <= width - 6 && p.y <= height - 6;
  if (!visible(a) || !visible(b)) return hint('Впишите модель в экран');

  // В ортографической проекции выносим оба конца на одну прямую, параллельную
  // оси замера. Поперечные координаты влияют только на положение выносок.
  const axis = 'xyz'.indexOf(dimension.axis);
  const along = [...dimension.start];
  along[axis] = dimension.end[axis];
  const edge = project(along).sub(a);
  if (edge.length() < dimension.actualMm * camera.zoom * 0.02) return hint('Поверните модель для замера');
  if (edge.length() < 0.75) return hint('Приблизьте точки замера');
  const tangent = edge.clone().normalize();
  const normal = new Vector2(-tangent.y, tangent.x);
  if (dimension.axis === 'y' ? normal.x > 0 : normal.y > 0) normal.negate();
  const label = formatControlMm(dimension.actualMm);
  let halfWidth = label.length * 4 + 8;
  let placement = layout(a, b, edge, normal, width, height, halfWidth);
  const compact = !placement;
  if (compact) {
    // Для шрифта мобильной подписи достаточно более узкой плашки с теми же цифрами.
    halfWidth = label.length * 3.25 + 6;
    placement = layout(a, b, edge, normal, width, height, halfWidth);
  }
  if (!placement) return hint('Приблизьте или поверните');
  const { start, end, pos } = placement;
  svg.setAttribute('aria-label', dimension.label + ', ' + label);
  svg.setAttribute('data-control-id', dimension.id);

  function line(p, q, type, weight) {
    const coords = { x1: p.x, y1: p.y, x2: q.x, y2: q.y };
    add('path', { d: `M${p.x},${p.y}L${q.x},${q.y}`, stroke: paper, 'stroke-width': weight + 2 });
    const node = add('line', { ...coords, class: 'p3d-control-' + type });
    node.style.stroke = ink;
    node.style.strokeWidth = weight;
  }
  line(a, start, 'extension', 1.25);
  line(b, end, 'extension', 1.25);
  line(start, end, 'axis', 2);
  function arrow(tip, sign) {
    const base = tip.clone().addScaledVector(tangent, sign * (edge.length() < 24 ? -9 : 9));
    const wing = side => base.clone().addScaledVector(normal, side * 4);
    const points = [tip, wing(-1), wing(1)].map(p => p.x + ',' + p.y).join(' ');
    add('polygon', { points, fill: ink, stroke: paper, 'stroke-width': 2, 'paint-order': 'stroke' });
  }
  arrow(start, 1);
  arrow(end, -1);
  const radius = Math.max(1.25, Math.min(4.5, a.distanceTo(b) * 0.4));
  for (const p of [a, b]) {
    add('circle', { cx: p.x, cy: p.y, r: radius, fill: ink, stroke: paper, 'stroke-width': radius < 3 ? 1 : 2 });
  }
  add('rect', { x: pos.x - halfWidth, y: pos.y - 13, width: 2 * halfWidth, height: 26, rx: 8, fill: ink });
  const text = add('text', { x: pos.x, y: pos.y });
  if (compact) text.style.fontSize = '11px';
  text.style.fill = paper;
  text.style.stroke = 'none';
  text.textContent = label;
}
