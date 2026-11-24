import { groupHierarchy, sceneParts } from './geometry';
import type { Motion, MotionTrack, Panel, Part, Scene, Vec3 } from './types';

function familyParts(parts: Part[], id: string) {
  return parts.filter(part => part.id === id || part.id.startsWith(`${id}-`) || part.id.startsWith(`${id}/`));
}

function depthDirection(face: Panel, panels: Panel[]) {
  if (face.plane === 'xz') return;
  const normal = face.plane === 'xy' ? 2 : 0;
  const back = panels.find(panel => panel.role === 'back');
  const structure = panels.filter(panel => panel.role === 'side-l' || panel.role === 'side-r');
  if (!back && !structure.length) return;
  const center = (panel: Panel) => (panel.min[normal] + panel.max[normal]) / 2;
  const behind = back ? center(back) : structure.reduce((sum, panel) => sum + center(panel), 0) / structure.length;
  const sign = Math.sign(center(face) - behind);
  if (sign) return { normal, sign };
}

function legacyRound(scene: Scene, moduleId: string): Motion | undefined {
  const panels = scene.panels;
  const fascia = panels.find(panel => panel.id === `${moduleId}~fascia` && panel.bend);
  const wall = panels.find(panel => panel.id === `${moduleId}~fixed_wall` && panel.bend);
  if (!fascia?.bend || !wall?.bend) return;
  const separation = fascia.bend.center[1] - wall.bend.center[1];
  const base = Math.abs(separation) < 0.1 ? 0 : Math.abs(separation + 80) < 0.1 ? 1 : undefined;
  if (base === undefined) return;
  const parents = new Map(scene.groups?.map(group => [group.id, group.parentId]));
  const parts = sceneParts(scene).filter(part => part.moduleId === moduleId);
  const inGroup = (group: string) => parts.filter(part => groupHierarchy(parents, part.groupId).includes(`${moduleId}~${group}`)).map(part => part.id);
  const drawer = inGroup('drawer_group');
  const rails = inGroup('intermediate_group');
  if (!drawer.includes(fascia.id)) return;
  const tracks: MotionTrack[] = [{ type: 'slide', offset: [0, 0, -80], partIds: drawer }];
  if (rails.length) tracks.push({ type: 'slide', offset: [0, 0, -40], partIds: rails });
  return { id: `${moduleId}/drawer-0`, label: 'Выдвижной ящик', kind: 'drawer', base, tracks };
}

function recoverLegacy(scene: Scene): Motion[] {
  const parts = sceneParts(scene);
  return scene.modules.flatMap(module => {
    const library = legacyRound(scene, module.id);
    if (library) return [library];
    const panels = scene.panels.filter(panel => panel.moduleId === module.id);
    const moduleParts = parts.filter(part => part.moduleId === module.id);
    return panels.flatMap((face): Motion[] => {
      const key = face.id.slice(module.id.length + 1);
      if (!face.id.startsWith(`${module.id}/`) || face.frame || face.bend) return [];
      const door = face.role === 'front' && /^door-(\d+)$/.exec(key);
      const drawer = face.role === 'drawer-front' && /^drawer-(\d+)-front$/.exec(key);
      if (!door && !drawer) return [];
      const direction = depthDirection(face, panels);
      if (!direction) return [];
      const { normal, sign } = direction;
      if (drawer) {
        const id = `${module.id}/drawer-${drawer[1]}`;
        const members = familyParts(moduleParts, id);
        const sides = panels.filter(side => side.id === `${id}-left` || side.id === `${id}-right`);
        if (sides.length !== 2) return [];
        const length = Math.min(...sides.map(side => side.max[normal] - side.min[normal]));
        if (length <= 0) return [];
        const offset: Vec3 = [0, 0, 0];
        offset[normal] = sign * length;
        return [{ id, label: `Ящик ${Number(drawer[1]) + 1}`, kind: 'drawer', base: 0, tracks: [{ type: 'slide', partIds: members.map(part => part.id), offset }] }];
      }
      if (!door) return [];
      const left = Number(door[1]) % 2 === 0;
      const tangent = normal === 2 ? 0 : 2;
      const rightSign = normal === 2 ? -sign : sign;
      const pivot: Vec3 = [...face.min];
      pivot[normal] = sign < 0 ? face.min[normal] : face.max[normal];
      pivot[tangent] = left === (rightSign > 0) ? face.min[tangent] : face.max[tangent];
      const tracks: MotionTrack[] = [{ type: 'hinge', partIds: familyParts(moduleParts, face.id).map(part => part.id), axis: [0, 1, 0], pivot, angleDegrees: left ? 90 : -90 }];
      return [{ id: face.id, label: `Дверца ${Number(door[1]) + 1}`, kind: 'door', base: 0, tracks }];
    });
  });
}

export function sceneMotions(scene: Scene): Motion[] {
  const available = new Set(sceneParts(scene).map(part => part.id));
  const mapped = new Set<string>();
  const ids = new Set<string>();
  const supported = (scene.motions ?? recoverLegacy(scene)).flatMap(motion => {
    if (!motion.id || ids.has(motion.id) || (motion.base !== 0 && motion.base !== 1)) return [];
    const tracks = motion.tracks.flatMap(track => {
      const valid = track.type === 'slide' ? track.offset.every(Number.isFinite) && Math.hypot(...track.offset) > 0 :
        track.axis.every(Number.isFinite) && Math.hypot(...track.axis) > 0 && track.pivot.every(Number.isFinite) && Number.isFinite(track.angleDegrees) && track.angleDegrees !== 0;
      if (!valid) return [];
      const partIds = track.partIds.filter(id => {
        if (!available.has(id) || mapped.has(id)) return false;
        mapped.add(id);
        return true;
      });
      return partIds.length ? [{ ...track, partIds }] : [];
    });
    if (!tracks.length) return [];
    ids.add(motion.id);
    return [{ ...motion, tracks }];
  });
  const byId = new Map(supported.map(motion => [motion.id, motion]));
  const valid = new Map<string, boolean>();
  const resolving = new Set<string>();
  function canPlay(motion: Motion): boolean {
    const previous = valid.get(motion.id);
    if (previous !== undefined) return previous;
    if (resolving.has(motion.id)) return false;
    resolving.add(motion.id);
    const required = motion.requiresOpen ?? [];
    const playable = Array.isArray(required) && required.every(id => {
      const prerequisite = byId.get(id);
      return !!prerequisite && (motion.base === 0 || prerequisite.base === 1) && canPlay(prerequisite);
    });
    resolving.delete(motion.id);
    valid.set(motion.id, playable);
    return playable;
  }
  return supported.filter(canPlay);
}
