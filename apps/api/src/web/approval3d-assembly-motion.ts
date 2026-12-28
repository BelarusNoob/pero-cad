import type { Vec3 } from '../../../../packages/web-model/src/spec.js';
import type { ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';

export type AssemblyBox = { uid: number; min: Vec3; max: Vec3 };
type Moving = AssemblyBox & { motion: ApprovalScene['motions'][number] };

const margin = 1e-6;
const separate = (low: number, high: number, mount: AssemblyBox, i: number) =>
  high < mount.min[i] - margin || low > mount.max[i] + margin;

export function checkAssemblyMotion(parts: readonly Moving[], mounts: readonly AssemblyBox[]): string[] {
  let budget = 1_000_000;
  const issues: string[] = [];
  function clear({ min, max, motion }: Moving, mount: AssemblyBox) {
    if (--budget < 0) return false;
    if (motion.kind === 'slide') return motion.delta.some((delta, i) =>
      separate(min[i] + Math.min(delta, 0), max[i] + Math.max(delta, 0), mount, i));
    if (separate(min[1], max[1], mount, 1)) return true;
    const [x, , z] = motion.pivot;
    const dx = (max[0] - min[0]) / 2, dz = (max[2] - min[2]) / 2;
    const cx = min[0] + dx - x, cz = min[2] + dz - z;
    const radius = Math.hypot(Math.abs(cx) + dx, Math.abs(cz) + dz);
    // Вся дуга каждой точки лежит в пределах хорды от среднего положения
    // до конца интервала. При сомнении сужаем интервал, вплоть до отказа.
    function arc(mid: number, half: number, depth: number): boolean {
      if (--budget < 0) return false;
      const s = Math.sin(mid), c = Math.cos(mid);
      const pad = 2 * radius * Math.sin(Math.abs(half) / 2);
      const u = x + c * cx + s * cz, v = z - s * cx + c * cz;
      const a = Math.abs(c) * dx + Math.abs(s) * dz + pad;
      const b = Math.abs(s) * dx + Math.abs(c) * dz + pad;
      if (separate(u - a, u + a, mount, 0) || separate(v - b, v + b, mount, 2)) return true;
      return depth > 0 && arc(mid - half / 2, half / 2, depth - 1) && arc(mid + half / 2, half / 2, depth - 1);
    }
    return arc(motion.angle / 2, motion.angle / 2, 18);
  }
  for (const mount of mounts) for (const part of parts) {
    if (clear(part, mount)) continue;
    if (budget < 0) return [...issues, 'Превышен предел проверок хода деталей возле крепежа.'];
    issues.push('Крепёж ' + mount.uid + '. Не подтверждён свободный ход детали ' + part.uid + '.');
    break;
  }
  return issues;
}
