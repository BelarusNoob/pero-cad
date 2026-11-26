import { rotateY, yawMatrix } from '@bazis/geometry';
import { modelError, type Scene, type WebSpec } from './spec.js';

type Bay = {
  kind: string; name: string; zones?: readonly unknown[]; equipment?: unknown;
  drawers?: number; doors?: number; front?: string;
};

const cargoName = /(?<!\p{L})(?:карго|(?:выдвижн|выкатн)\p{L}*\s+(?:высок\p{L}*\s+)?(?:колонн|пенал)\p{L}*|tall\s+pull[- ]?out)(?!\p{L})/iu;
const identifiedName = /карго|выдвижн\p{L}*\s+(?:высок\p{L}*\s+)?колонн|tall\s+pull[- ]?out/iu;

export function wholeKitchenPullout(bay: Bay) {
  return bay.kind === 'pullout' && !bay.zones && !bay.equipment;
}

/** A solid single front in a tall bay can conceal the stipulated pull-out. */
function namedKitchenPullout(bay: Bay) {
  return bay.kind === 'doors' && cargoName.test(bay.name) && !bay.zones && !bay.equipment && !bay.drawers &&
    (bay.doors ?? 1) === 1 && bay.front !== 'glass' && bay.front !== 'lift';
}

export function selectKitchenPullout<T extends Bay>(bays: readonly T[]): T | undefined {
  const typed = bays.filter(wholeKitchenPullout);
  const proven = typed.length ? typed : bays.filter(namedKitchenPullout);
  return proven.length === 1 ? proven[0] : undefined;
}

export function kitchenCargoTitle(name: string) {
  return identifiedName.test(name) ? name : `Карго · ${name}`.slice(0, 140);
}

/** Verify the nominal width against exported body planes and the actual moving carriage. */
export function verifyKitchenCargo(spec: WebSpec, scene: Scene, width?: number, runId?: string) {
  if (width === undefined) return;
  const candidates = spec.modules.filter(module => module.kitchenRow?.kind === 'tall' &&
    (runId === undefined || module.kitchenRow.id === runId) && Math.abs(module.width - width) < .05);
  const verified = candidates.some(module => {
    const panels = scene.panels.filter(panel => panel.moduleId === module.id);
    const sides = panels.filter(panel => panel.role === 'side-l' || panel.role === 'side-r');
    const fronts = panels.filter(panel => panel.role === 'front');
    const trays = panels.filter(panel => panel.role === 'shelf');
    if (sides.length !== 2 || new Set(sides.map(side => side.role)).size !== 2 || fronts.length !== 1 || !trays.length) return false;
    const axis = module.yaw % 180 === 0 ? 0 : 2;
    const actual = Math.max(...sides.map(side => side.max[axis])) - Math.min(...sides.map(side => side.min[axis]));
    if (Math.abs(actual - width) >= .05) return false;
    const front = fronts[0], height = front.max[1] - front.min[1];
    if (height < module.height - module.plinth - (module.worktopThickness ?? 0) - 4.05) return false;
    const required = [front.id, ...trays.map(tray => tray.id)];
    const fixed = panels.filter(panel => panel.role === 'side-l' || panel.role === 'side-r' ||
      panel.role === 'top' || panel.role === 'bottom' || panel.role === 'back');
    const motions = (scene.motions ?? []).filter(motion => motion.tracks.some(track => track.partIds.includes(front.id)));
    if (motions.length !== 1 || motions[0].kind !== 'drawer') return false;
    return motions[0].tracks.some(track => {
      if (track.type !== 'slide' || !required.every(id => track.partIds.includes(id)) || fixed.some(panel => track.partIds.includes(panel.id))) return false;
      const [x, y, z] = rotateY(track.offset, yawMatrix(((360 - module.yaw) % 360) as typeof module.yaw));
      return Math.abs(x) < .05 && Math.abs(y) < .05 && z < -.05;
    });
  });
  if (!verified) throw Object.assign(modelError('MODEL_INVALID',
    `В CAD не подтверждена высокая колонна карго шириной ${width} мм с общим выдвижением фасада и лотков.`), runId && { runId });
}
