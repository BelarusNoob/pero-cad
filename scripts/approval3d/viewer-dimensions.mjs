import { Box3, Euler, Matrix4, Vector2, Vector3 } from 'three';
import { prismBounds } from './geometry-contour.mjs';

// Те же границы закрытых деталей, что у inspect, без расчёта столкновений и хода механизмов.
function depthBounds(parts) {
  if (!parts?.some(part => part.role === 'handle')) return;
  const body = new Box3(), total = new Box3();
  for (const part of parts) {
    const turn = new Euler(...(part.rotation ?? [0, 0, 0]));
    const matrix = new Matrix4().makeRotationFromEuler(turn).setPosition(...part.center);
    const half = new Vector3(...part.size).multiplyScalar(0.5);
    const bounds = new Box3(half.clone().negate(), half).applyMatrix4(matrix);
    if (part.shape === 'prism') prismBounds(part, matrix, bounds);
    total.union(bounds);
    if (part.role !== 'handle') body.union(bounds);
  }
  const bare = body.max.z - body.min.z;
  const overall = total.max.z - total.min.z;
  if (!body.isEmpty() && overall > bare + 0.01) return { bare, overall, total };
}

export function sizeLabels({ size, dimensionSources, parts }) {
  const depth = depthBounds(parts);
  return ['width', 'height', 'depth'].map((name, i) => {
    const assumed = dimensionSources?.[name] === 'assumed';
    const format = n => (assumed ? '≈' : '') + String(Math.round(n * 100) / 100).replace('.', ',');
    let start = 0, end = size[i], title = ['Ширина', 'Высота', 'Глубина'][i], note;
    if (name === 'depth' && depth) {
      const confirmed = dimensionSources?.depth === 'confirmed';
      if (confirmed) {
        title = 'Глубина без ручек';
      } else {
        start = depth.total.min.z;
        end = depth.total.max.z;
        title = 'Глубина с ручками';
      }
      const bare = confirmed ? size[i] : depth.bare;
      note = `Глубина без ручек ${format(bare)} мм, с ручками ${format(depth.overall)} мм`;
    }
    const value = format(end - start);
    return { assumed, value, label: `${title} ${value} мм`, start, end, note };
  });
}

// На каждом повороте заново выбираем три внешних ребра габаритного параллелепипеда.
export function drawDimensions(svg, camera, labels, width, height) {
  function add(tag, props) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(props)) node.setAttribute(k, v);
    svg.append(node);
    return node;
  }
  svg.replaceChildren();
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  const corners = Array.from({ length: 8 }, (_, code) => {
    const p = new Vector3(...labels.map(({ start, end }, i) => code & (1 << i) ? end : start)).project(camera);
    return new Vector2((p.x + 1) * width / 2, (1 - p.y) * height / 2);
  });
  const narrow = width < 600;
  let hidden = 0;
  const layout = labels.map(({ label }, axis) => {
    const bit = 1 << axis;
    const edge = corners[bit].clone().sub(corners[0]);
    const length = edge.length();
    // В проекции строго по оси само ребро не видно.
    if (length < 14) {
      // В боковой проекции верхняя строка занята размером глубины.
      const y = axis === 0 && length < 1e-6 ? height - 17 : 17 + hidden++ * 18;
      return { label, y };
    }
    const tangent = edge.clone().normalize();
    if (tangent.x < -0.001) tangent.negate();
    const normal = new Vector2(-tangent.y, tangent.x);
    if ((axis === 0 && normal.y < 0) || (axis === 1 && normal.x > 0) || (axis === 2 && normal.y >= 0)) normal.negate();
    const a = corners.filter((_, i) => !(i & bit)).reduce((best, point) =>
      point.dot(normal) > best.dot(normal) ? point : best);
    const b = a.clone().add(edge);
    const preferred = narrow ? 24 : 32;
    const center = a.clone().lerp(b, 0.5);
    const mid = center.clone().addScaledVector(normal, preferred + 13);
    const insetX = Math.min(width / 2, Math.abs(tangent.x) * label.length * (narrow ? 3 : 3.8) + 10);
    const insetY = Math.min(height / 2, Math.abs(tangent.y) * label.length * (narrow ? 3 : 3.8) + 10);
    mid.x = Math.min(width - insetX, Math.max(insetX, mid.x));
    mid.y = Math.min(height - insetY, Math.max(insetY, mid.y));
    return { label, a, b, tangent, normal, center, mid, insetX, insetY, preferred };
  });
  // На низком холсте длинная подпись глубины может пересечь высоту.
  // Используем свободное место слева и переносим подпись вместе с её размерной линией.
  const vertical = layout[1];
  if (width > height && vertical.mid && vertical.normal.x < -0.999) {
    for (const other of [layout[0], layout[2]]) {
      if (!other.mid || Math.abs(vertical.mid.y - other.mid.y) >= vertical.insetY + other.insetY ||
        Math.abs(vertical.mid.x - other.mid.x) >= vertical.insetX + other.insetX) continue;
      const left = Math.max(vertical.insetX, other.mid.x - other.insetX - vertical.insetX - 12);
      vertical.preferred += vertical.mid.x - left;
      vertical.mid.x = left;
    }
  }
  for (const { label, a, b, tangent, normal, center, mid, preferred, y } of layout) {
    if (!mid) {
      add('text', { x: width / 2, y }).textContent = label;
      continue;
    }
    // У края экрана длинная подпись смещается внутрь. Оставляем место и для самой линии.
    const room = mid.clone().sub(center).dot(normal);
    const offset = Math.max(9, Math.min(preferred, room - 12));
    const out = (p, step = offset) => p.clone().addScaledVector(normal, step);
    const line = (p, q) => add('line', { x1: p.x, y1: p.y, x2: q.x, y2: q.y });
    line(out(a), out(b));
    for (const p of [a, b]) {
      line(out(p, 3), out(p, offset + 6));
      line(out(p, offset - 4).addScaledVector(tangent, -3), out(p, offset + 4).addScaledVector(tangent, 3));
    }
    const angle = Math.atan2(tangent.y, tangent.x) * 180 / Math.PI;
    add('text', { transform: `translate(${mid.x} ${mid.y}) rotate(${angle})` }).textContent = label;
  }
}
