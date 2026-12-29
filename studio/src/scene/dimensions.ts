import { Vector2, Vector3, type PerspectiveCamera } from 'three';

// Выносные линии привязаны к габариту закрытого изделия. При вращении
// выбираем край силуэта для каждой оси, вырожденные проекции не рисуем.
export function dimensionLines(canvas: HTMLCanvasElement, camera: PerspectiveCamera, dark: boolean,
  size = new Vector3(1400, 800, 450)) {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const compact = width < 610 || height < 460;
  ctx.font = '500 ' + (compact ? 11 : 13) + 'px "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const corners = Array.from({ length: 8 }, (_, i) => {
    const p = new Vector3((i & 1 ? 1 : -1) * size.x / 2, i & 2 ? size.y : 0,
      (i & 4 ? 1 : -1) * size.z / 2).project(camera);
    return new Vector2((1 + p.x) * width / 2, (1 - p.y) * height / 2);
  });
  const center = corners.reduce((sum, p) => sum.add(p), new Vector2()).divideScalar(8);
  for (const [bit, lengthMm] of [[1, size.x], [2, size.y], [4, size.z]]) {
    const label = lengthMm.toLocaleString('ru-RU', { maximumFractionDigits: 2 }) + ' мм';
    for (const [i, start] of corners.entries()) {
      if (i & bit) continue;
      const end = corners[i | bit];
      const delta = end.clone().sub(start), length = delta.length();
      if (length < (compact ? 30 : 55)) continue;
      const mid = start.clone().lerp(end, 0.5);
      const n = new Vector2(-delta.y, delta.x).normalize();
      if (center.dot(n) > mid.dot(n)) n.negate();
      if (corners.some(p => p.dot(n) > mid.dot(n) + 0.1)) continue;
      if ((bit === 1 && n.y > 0) || (bit === 2 && n.x > 0)) continue;
      if (bit === 4 && height < 460 && n.y > 0.1) continue;
      const offset = compact ? 18 : 30;
      const a = start.clone().addScaledVector(n, offset), b = end.clone().addScaledVector(n, offset);
      ctx.strokeStyle = dark ? '#c1c3ba' : '#686c66';
      ctx.beginPath();
      for (const p of [start, end]) {
        ctx.moveTo(p.x + n.x * 5, p.y + n.y * 5);
        ctx.lineTo(p.x + n.x * (offset + 6), p.y + n.y * (offset + 6));
      }
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.save();
      const size = ctx.measureText(label).width + 10;
      const p = mid.addScaledVector(n, offset + (length < size ? 10 : 0));
      ctx.translate(p.x, p.y);
      const flip = Math.abs(delta.x) < Math.abs(delta.y) * 0.1 ? delta.y > 0 : delta.x < 0;
      ctx.rotate(Math.atan2(delta.y, delta.x) + (flip ? Math.PI : 0));
      ctx.fillStyle = dark ? '#2c2d2c' : '#f4f3ef';
      ctx.fillRect(-size / 2, -10, size, 20);
      ctx.fillStyle = dark ? '#f2f0e9' : '#353730';
      ctx.fillText(label, 0, -0.5);
      ctx.restore();
      break;
    }
  }
}
