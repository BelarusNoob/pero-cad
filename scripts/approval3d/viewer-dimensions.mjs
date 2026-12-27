import { Vector2, Vector3 } from 'three';

export function sizeLabels({ size, dimensionSources }) {
  return ['width', 'height', 'depth'].map((name, i) => {
    const assumed = dimensionSources?.[name] === 'assumed';
    const value = (assumed ? '≈' : '') + String(size[i]).replace('.', ',');
    return { assumed, value, label: ['Ширина', 'Высота', 'Глубина'][i] + ' ' + value + ' мм' };
  });
}

// На каждом повороте заново выбираем три внешних ребра габаритного параллелепипеда.
export function drawDimensions(svg, camera, size, labels, width, height) {
  function add(tag, props) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(props)) node.setAttribute(k, v);
    svg.append(node);
    return node;
  }
  svg.replaceChildren();
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  const corners = Array.from({ length: 8 }, (_, code) => {
    const p = new Vector3(...size.map((v, i) => code & (1 << i) ? v : 0)).project(camera);
    return new Vector2((p.x + 1) * width / 2, (1 - p.y) * height / 2);
  });
  const narrow = width < 600;
  let hidden = 0;
  labels.forEach(({ label }, axis) => {
    const bit = 1 << axis;
    const edge = corners[bit].clone().sub(corners[0]);
    const length = edge.length();
    // В проекции строго по оси само ребро не видно.
    if (length < 14) {
      add('text', { x: width / 2, y: 17 + hidden++ * 18 }).textContent = label;
      return;
    }
    const tangent = edge.clone().normalize();
    if (tangent.x < -0.001) tangent.negate();
    const normal = new Vector2(-tangent.y, tangent.x);
    if ((axis === 0 && normal.y < 0) || (axis === 1 && normal.x > 0) || (axis === 2 && normal.y >= 0)) normal.negate();
    const a = corners.filter((_, i) => !(i & bit)).reduce((best, point) =>
      point.dot(normal) > best.dot(normal) ? point : best);
    const b = a.clone().add(edge);
    const offset = narrow ? 24 : 32;
    const out = (p, step = offset) => p.clone().addScaledVector(normal, step);
    const line = (p, q) => add('line', { x1: p.x, y1: p.y, x2: q.x, y2: q.y });
    line(out(a), out(b));
    for (const p of [a, b]) {
      line(out(p, 3), out(p, offset + 6));
      line(out(p, offset - 4).addScaledVector(tangent, -3), out(p, offset + 4).addScaledVector(tangent, 3));
    }
    const mid = out(a.clone().lerp(b, 0.5), offset + 13);
    const insetX = Math.min(width / 2, Math.abs(tangent.x) * label.length * (narrow ? 3 : 3.8) + 10);
    const insetY = Math.min(height / 2, Math.abs(tangent.y) * label.length * (narrow ? 3 : 3.8) + 10);
    mid.x = Math.min(width - insetX, Math.max(insetX, mid.x));
    mid.y = Math.min(height - insetY, Math.max(insetY, mid.y));
    const angle = Math.atan2(tangent.y, tangent.x) * 180 / Math.PI;
    add('text', { transform: `translate(${mid.x} ${mid.y}) rotate(${angle})` }).textContent = label;
  });
}
