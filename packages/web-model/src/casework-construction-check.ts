import { rotateY, yawMatrix } from '@bazis/geometry';
import { axes, inLoop, rectangle, sample } from './contours.js';
import { readConstructionInstructions } from './construction-evidence.js';
import { verifyDrawerGripAccess } from './drawer-grip-check.js';
import type { FastPerception } from './fast-perception.js';
import { validateMilling } from './milling.js';
import { modelError, type Scene, type ScenePanel, type Vec3, type WebSpec } from './spec.js';

type Edge = 'left' | 'right' | 'top' | 'bottom';
function invalid(detail: string): never {
  throw modelError('MODEL_INVALID', detail);
}
function cutSide(panel: ScenePanel, mod: WebSpec['modules'][number], index: number): Edge | undefined {
  const [u, v] = axes[panel.plane];
  const contour = panel.contours?.[0] ?? rectangle(panel.max[u] - panel.min[u], panel.max[v] - panel.min[v]);
  const edge = contour[index];
  if (!edge || edge.type !== 'line' || panel.frame) return;
  const world = (p: number[]) => {
    const point: Vec3 = [...panel.min];
    point[u] += p[0];
    point[v] += p[1];
    return point;
  };
  const a = world(edge.start),
    b = world(edge.end),
    mid = a.map((n, i) => (n + b[i]) / 2);
  const center = panel.min.map((n, i) => (n + panel.max[i]) / 2);
  if (Math.abs(a[1] - b[1]) < 0.05) return mid[1] > center[1] ? 'top' : 'bottom';
  const dir = rotateY([1, 0, 0], yawMatrix(mod.yaw));
  return (mid[0] - center[0]) * dir[0] + (mid[2] - center[2]) * dir[2] > 0 ? 'right' : 'left';
}

function hasThroughTopNotch(panel:ScenePanel) {
  const contour=panel.contours?.[0], [u,v]=axes[panel.plane];
  if(v!==1||!contour?.some(segment=>segment.type==='arc'))return false;
  const w=panel.max[u]-panel.min[u],h=panel.max[v]-panel.min[v], path=sample(contour);
  return !inLoop([w/2,h-3],path)&&inLoop([w*.12,h-3],path)&&inLoop([w*.88,h-3],path)&&inLoop([w/2,h*.4],path);
}

/** Check the actual stock and the moving pieces, before exporting or claiming success. */
export function verifyCaseworkConstruction(
  layout: FastPerception,
  brief: string,
  spec: WebSpec,
  scene: Scene,
  resolvedWall?: boolean,
): string[] {
  const drawerProof = verifyDrawerGripAccess(layout, brief, scene);
  if (layout.blocks.length !== 1) return drawerProof;
  const block = layout.blocks[0],
    required = readConstructionInstructions(brief),
    proof: string[] = [...drawerProof];
  const handles = new Set(scene.solids?.filter((p) => p.role === 'handle').map((p) => p.id));
  for (const [kind, family] of [
    ['door', 'doors'],
    ['drawer', 'drawers'],
  ] as const) {
    const faces = block.faces.filter((f) => f.kind === kind || (kind === 'door' && f.kind === 'mirror'));
    if (!faces.length) continue;
    const sameFamily = block.faces.every(
      (f) => f.kind === 'open' || (kind === 'door' ? f.kind === 'door' || f.kind === 'mirror' : f.kind === 'drawer'),
    );
    const allFacades = /(?:все|всех|кажд\p{L}*)\s+фасад/iu.test(brief);
    const demand = [...required.pulls]
      .reverse()
      .find((r) => r.target === family || (r.target === 'faces' && (sameFamily || allFacades)));
    const visual = faces.filter((f) => f.pull?.kind === 'recessed' && f.pull.milling === 'edge-open');
    if (!demand && !visual.length) continue;
    const expected = (demand ? faces : visual).reduce((n, f) => n + (f.count ?? 1), 0);
    const expectedNotches=kind==='drawer'?faces.filter(f=>f.pull?.throughNotch).reduce((n,f)=>n+(f.count??1),0):0;
    let valid = 0,notches=0;
    for (const motion of scene.motions ?? []) {
      if (motion.kind !== kind) continue;
      const tracks = motion.tracks,
        ids = new Set(tracks.flatMap((t) => t.partIds));
      const face = scene.panels.find((p) => p.role === (kind === 'drawer' ? 'drawer-front' : 'front') && ids.has(p.id));
      if (!face || Array.from(ids).some((id) => handles.has(id))) continue;
      if(expectedNotches&&demand?.milling!=='face-groove'&&(!demand?.openEdge||demand.openEdge==='top'||demand.openEdge==='free')&&hasThroughTopNotch(face)){
        notches++;valid++;continue;
      }
      const cut = face.milling?.find((c) => c.id === 'finger-pull');
      if (!cut) continue;
      const mod = spec.modules.find((m) => m.id === face.moduleId);
      if (!mod) continue;
      if (demand?.milling === 'face-groove' && cut.boundary === 'edge-open') continue;
      if (!demand || demand.milling === 'edge-open') {
        if (cut.boundary !== 'edge-open') continue;
        const [u, v, n] = axes[face.plane];
        const edge = Array.from(
          validateMilling(
            [cut],
            face.contours ?? [rectangle(face.max[u] - face.min[u], face.max[v] - face.min[v])],
            face.max[n] - face.min[n],
            face.holes,
            face.name,
          ),
        )[0];
        const actual = cutSide(face, mod, edge);
        if (!actual) continue;
        if (demand?.openEdge === 'free') {
          const track = tracks.find((t) => t.type === 'hinge');
          if (track?.type === 'hinge') {
            const dir = rotateY([1, 0, 0], yawMatrix(mod.yaw)),
              cx = (face.max[0] + face.min[0]) / 2,
              cz = (face.max[2] + face.min[2]) / 2;
            const free = (track.pivot[0] - cx) * dir[0] + (track.pivot[2] - cz) * dir[2] > 0 ? 'left' : 'right';
            if (actual !== free) continue;
          }
        } else if (demand?.openEdge && actual !== demand.openEdge) continue;
      }
      valid++;
    }
    if (valid < expected || notches < expectedNotches)
      invalid(
        'На готовых ' +
          (kind === 'door' ? 'дверцах' : 'ящиках') +
          ' физическая выборка нужного профиля подтверждена у ' +
          valid +
          ' из ' +
          expected +
          ' фасадов.',
      );
    if(notches)proof.push('Сквозные верхние выемки проверены на '+notches+' фасадах.');
    if(valid>notches)proof.push('Фрезерованные захваты на ' + (kind === 'door' ? 'дверцах' : 'ящиках') + ' — ' + (valid-notches) + '.');
  }
  if (resolvedWall ?? (required.mounting?.support ?? block.mounting?.support) === 'wall') {
    const gap = scene.bounds.min[1];
    if (gap <= 0.1 || scene.panels.some((p) => p.role === 'plinth') || scene.solids?.some((p) => p.role === 'leg'))
      invalid('Нижняя грань подвесного корпуса должна находиться выше пола без напольной опоры.');
    proof.push('Просвет под корпусом — ' + Math.round(gap) + ' мм.');
  }
  const corners = block.frontCorners;
  if (corners?.kind === 'front-to-side' || required.frontCorners?.kind === 'front-to-side') {
    const sides = required.frontCorners?.sides ?? corners?.sides ?? ['left', 'right'];
    const profile = spec.modules.find((m) => m.frontCorners)?.frontCorners;
    if (!profile) invalid('Радиус перехода должен быть задан в конструкции корпуса.');
    const result: string[] = [];
    for (const side of sides) {
      const radius = profile.sideRadiiMm?.[side] ?? profile.radiusMm;
      const returned = scene.solids?.some(
        (p) =>
          p.role === 'front-corner' &&
          p.id.endsWith('/round-' + side) &&
          p.geometry.kind === 'extrusion' &&
          p.geometry.contours.some((loop) => loop.some((s) => s.type === 'arc' &&
            Math.abs(Math.hypot(s.start[0] - s.center[0], s.start[1] - s.center[1]) - radius) < .01)),
      );
      if (!returned) invalid('В горизонтальном сечении корпуса отсутствует заданный радиусный переход к боковине.');
      result.push(radius + ' мм ' + (side === 'left' ? 'слева' : 'справа'));
    }
    proof.push('Радиус перехода фасада к боковине — ' + (profile.sideRadiiMm ? result.join(', ') : profile.radiusMm + ' мм') + '.');
  }
  return proof;
}
