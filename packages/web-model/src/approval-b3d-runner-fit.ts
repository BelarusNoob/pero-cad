import { requireAssembly as ensure } from './approval-b3d-assembly-codec.js';
import { parseJointEnvelope } from './approval-b3d-assembly-envelope.js';
import { clipAxis, roundoff, type Panel } from './approval-b3d-axes-clip.js';
import { completeBounds } from './approval-b3d-joint-clearance.js';
import { worldEnvelopeCorners } from './approval-b3d-joint-envelope.js';
import type { JointModel } from './approval-b3d-joint-model.js';
import { matches, near } from './approval-b3d-runner-sample.js';
import type { Box, Measurement, RunnerAssemblyInput } from './approval-b3d-runner-types.js';
import { framePoint } from './frames.js';
import { nativeProperties } from './native-artifact.js';
import type { Vec3 } from './spec.js';

function bounds(points: Vec3[]): Box {
  const values = [0, 1, 2].map(i => points.map(p => p[i]));
  return { min: values.map(v => Math.min(...v)) as Vec3, max: values.map(v => Math.max(...v)) as Vec3 };
}

const separate = (a: Box, b: Box) => a.min.some((lo, i) => lo >= b.max[i] - roundoff || b.min[i] >= a.max[i] - roundoff);

function panelLocation(panel: Panel) {
  const box = bounds(worldEnvelopeCorners(panel, panel));
  const normal = framePoint({ rotation: panel.rotation, origin: [0, 0, 0] }, [0, 0, 1]);
  return { ...box, panel, normal };
}

function checkOpening(input: RunnerAssemblyInput, m: Measurement, panels: Map<string, ReturnType<typeof panelLocation>>) {
  const { application: a, frame } = input.manifest;
  const { ref, scene } = input;
  const [x, y, z] = m.origin, end = x + m.widthMm;
  const frontZ = z + a.facadeOffsetZMm, rearZ = frontZ - ref.boxDepthMm;
  const id = m.motionId;
  const match = /^(.+)\.s([1-9]\d*)\.r[1-9]\d*$/u.exec(id);
  ensure(match && m.facadeId === id + '.face' && m.rearId === match[1] + '.back');
  const [, cabinet, section] = match;
  const divider = cabinet + '.s' + (Number(section) + 1) + '.divider';
  ensure(m.leftSupportId === cabinet + (section === '1' ? '.left' : '.s' + section + '.divider') &&
    m.rightSupportId === (panels.has(divider) ? divider : cabinet + '.right'));
  const motion = scene.motions.find(v => v.id === id);
  ensure(motion?.kind === 'slide' && matches(motion.delta, [0, 0, ref.travelMm]) &&
    m.proposedClipOffsetZMm === a.clipAdjustmentZMm && a.clipAdjustmentZMm === a.facadeOffsetZMm &&
    m.widthMm > ref.minWidthExclusiveMm && m.depthMm >= ref.physicalDepthMm - roundoff &&
    near(y, m.workingBottomMm + frame.baseOffsetYMm) && y + m.wallHeightMm < m.workingTopMm);
  function checked(key: string, thicknessAxis: number, motion?: string) {
    const row = panels.get(key), part = scene.parts.find(p => p.id === key);
    ensure(row && part && part.motion === motion && !row.panel.processed &&
      near(Math.abs(row.normal[thicknessAxis]), 1) && near(row.panel.max[2] - row.panel.min[2], part.size[thicknessAxis]));
    ensure(part.center.every((v, k) => near(v - part.size[k] / 2, row.min[k]) && near(v + part.size[k] / 2, row.max[k])));
    return row;
  }
  const left = checked(m.leftSupportId, 0), right = checked(m.rightSupportId, 0);
  const rear = checked(m.rearId, 2), face = checked(m.facadeId, 2, id);
  ensure(near(left.max[0], x) && near(right.min[0], end) && near(face.min[2], frontZ) &&
    near(face.max[2] - frontZ, a.facadeThicknessMm) && face.min[0] <= x + roundoff && face.max[0] >= end - roundoff);
  for (const [i, p] of [left, right].entries()) {
    ensure(near(p.max[2], z) && near(p.min[2], rear.max[2]) && p.max[2] - p.min[2] >= m.depthMm - roundoff &&
      near(p.max[0] - p.min[0], m.supportThicknessMm[i]) && a.supportThicknessMm.includes(m.supportThicknessMm[i]));
  }
  const top = y + m.wallHeightMm, l = x + a.gapMm, r = end - a.gapMm;
  const wall = checked(id + '.back', 2, id);
  const bottom = checked(id + '.bottom', 1, id);
  ensure(matches(wall.min, [l + a.wallMm, y + a.riseMm, rearZ]) && matches(wall.max, [r - a.wallMm, top, rearZ + a.wallMm]) &&
    matches(bottom.min, [wall.min[0], wall.min[1], wall.max[2]]) &&
    matches(bottom.max, [wall.max[0], wall.min[1] + a.bottomMm, frontZ]));
  for (const [key, side] of [['left', l], ['right', r - a.wallMm]] as const) {
    const p = checked(id + '.' + key, 0, id);
    ensure(matches(p.min, [side, y, rearZ]) && matches(p.max, [side + a.wallMm, top, frontZ]));
  }
  return { leftSupport: left.panel, rightSupport: right.panel, rear: wall.panel };
}

// По приёмочному профилю корпусные владельцы находятся в корне и не движутся.
// Расширяем границы на подтверждённый вручную объём, даже если в каталоге нет сетки.
export function checkRunnerFit(input: RunnerAssemblyInput, base: JointModel) {
  const { projection: p } = base;
  ensure(base.links.size > 0 && base.links.size <= 512 && completeBounds(p) && p.envelopes.size === base.links.size);
  const manual = input.envelope === undefined ? undefined : parseJointEnvelope(input.envelope);
  const occupied: Box[] = [];
  for (const [uid, box] of p.envelopes) {
    ensure(base.members.get(uid)?.parent === undefined);
    const frame = p.frames.get(uid)!;
    const points = worldEnvelopeCorners(box, frame);
    if (manual) {
      const r = manual.diameterMm / 2;
      points.push(...worldEnvelopeCorners({ min: [-manual.projectionMm, -r, -r], max: [manual.insertionMm, r, r] }, frame));
    }
    occupied.push(bounds(points));
  }
  const panels = new Map<string, ReturnType<typeof panelLocation>>();
  for (const panel of p.panels) {
    const name = nativeProperties(base.members.get(panel.uid)!.node).get('PERO_PANEL_ID');
    ensure(name && !panels.has(name));
    panels.set(name, panelLocation(panel));
  }
  const targets = input.measurements.map(m => checkOpening(input, m, panels));
  // Сравниваем непрерывные зоны хода. Контакты металла и пластика со своими
  // элементами и зацепом остаются отдельным вопросом контрольной сборки.
  const swept: { box: Box; id: string; side: string; channel: boolean }[] = [];
  const { ref } = input;
  for (const [i, m] of input.measurements.entries()) {
    for (const leaf of ref.nodes) {
      if (leaf.type === 8100) continue;
      const dx = leaf.side === 'left' ? 0 : m.widthMm - input.manifest.frame.referenceWidthMm;
      const dz = ['clip', 'rearAxis'].includes(leaf.role) ? m.proposedClipOffsetZMm : 0;
      const shift: Vec3 = [m.origin[0] + dx, m.origin[1], m.origin[2] + dz];
      const translate = (v: Vec3) => v.map((n, k) => n + shift[k]) as Vec3;
      const travel = leaf.stage === 'middle' ? ref.middleMm : leaf.stage === 'drawer' ? ref.travelMm : 0;
      let box: Box;
      if (leaf.type === 10000) {
        box = { min: translate(leaf.bounds.min), max: translate(leaf.bounds.max) };
      } else {
        const panel = targets[i][leaf.target];
        const start = translate(leaf.entry), end = translate(leaf.end);
        if (leaf.target === 'rear') {
          // Перенос по ширине и ход одинаковы у оси и зацепа своей стороны.
          // Только ось получает поправку Z. Попадание в габарит сетки
          // исключает перепутанные стороны, но не подтверждает посадку зацепа.
          const hook = ref.nodes.find(n => n.role === 'rearHook' && n.side === leaf.side);
          ensure(hook?.type === 10000);
          const { min, max } = hook.bounds;
          ensure(leaf.entry.every((v, k) => {
            const point = k === 2 ? v + dz : v;
            return point >= min[k] - roundoff && point <= max[k] + roundoff;
          }));
        }
        const axis = { ownerUid: leaf.id, index: 0, mode: leaf.drillMode, diameter: leaf.diameter, start, end };
        const hit = clipAxis({ panel, adjusted: [] }, axis);
        ensure(hit?.kind === 'crossing' && !hit.through && near(hit.length, leaf.depth));
        // Обе рабочие координаты должны иметь запас под радиус и скругления плиты.
        const along = leaf.target === 'rear' ? 2 : 0;
        const radius = leaf.diameter / 2, corner = p.corners.get(panel.uid)!;
        box = bounds([start, end]);
        for (let k = 0; k < 3; k++) {
          if (k === along) continue;
          ensure(near(start[k], end[k]));
          box.min[k] -= radius;
          box.max[k] += radius;
        }
        const target = panelLocation(panel);
        ensure(near(start[along], leaf.target === 'leftSupport' ? target.max[along] : target.min[along]) &&
          near(Math.abs(end[along] - start[along]), leaf.depth) &&
          box.min.every((v, k) => k === along || (v > target.min[k] + corner && box.max[k] < target.max[k] - corner)));
        ensure([...panels.values()].every(other => other.panel === panel || separate(other, box)) &&
          p.obstacles.every(other => separate(other, box)));
      }
      box.max[2] += travel;
      const channel = leaf.type === 3001;
      ensure(occupied.every(old => separate(old, box)) && swept.every(v =>
        (v.id === m.motionId && v.side === leaf.side && !(channel && v.channel)) || separate(v.box, box)));
      swept.push({ box, id: m.motionId, side: leaf.side, channel });
    }
  }
}
