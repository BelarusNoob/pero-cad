import { rotateY, yawMatrix } from '@bazis/geometry';
import {
  modelError, type Motion, type MotionTrack, type MotionWarning, type Scene, type ScenePanel, type Vec3, type WebSpec,
} from './spec.js';

type Part = Pick<ScenePanel, 'id' | 'groupId' | 'min' | 'max' | 'moduleId' | 'name' | 'role'>;
const worldAxes: Vec3[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const move = (a: Vec3, b: Vec3, t = 1): Vec3 =>
  [a[0] + t * b[0], a[1] + t * b[1], a[2] + t * b[2]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 =>
  [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (p: Vec3): Vec3 => {
  const norm = Math.hypot(...p);
  return p.map((n) => n / norm) as Vec3;
};
const center = ({ min, max }: Part): Vec3 =>
  [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
const round = (p: Vec3): Vec3 => p.map((v) => Math.abs(v) < 1e-9 ? 0 : v) as Vec3;

function libraryMotions(scene: Scene, parts: Part[]): Motion[] {
  const groups = scene.groups ?? [], groupMap = new Map(groups.map((g) => [g.id, g]));
  function subtree(root: string): string[] {
    return parts.filter((part) => {
      let parent = part.groupId, remaining = groups.length;
      while (parent && remaining-- >= 0) {
        if (parent === root) return true;
        parent = groupMap.get(parent)?.parentId;
      }
      return false;
    }).map((part) => part.id);
  }
  return groups.flatMap((group): Motion[] => {
    if (group.properties?.BAZIS_AUTO_ROLE !== 'drawer' || !/(?:^|~)drawer_group$/.test(group.id)) return [];
    const frame = scene.solids?.find((s) =>
      s.moduleId === group.moduleId && /(?:^|~)base$/.test(s.id))?.frame;
    if (!frame || !group.translation) return [];
    const ids = subtree(group.id);
    if (!ids.length) return [];
    const currentTravel = frame.origin[2] - group.translation[2];
    if (Math.abs(currentTravel) > 0.1 && Math.abs(currentTravel - 80) > 0.1) return [];
    const tracks: MotionTrack[] = [{ type: 'slide', offset: [0, 0, -80], partIds: ids }];
    const intermediate = groups.find((g) =>
      g.moduleId === group.moduleId && /(?:^|~)intermediate_group$/.test(g.id));
    const intermediateIds = intermediate ? subtree(intermediate.id) : [];
    if (intermediateIds.length)
      tracks.push({ type: 'slide', offset: [0, 0, -40], partIds: intermediateIds });
    const label = scene.modules.find((module) => module.id === group.moduleId)?.name;
    return [{ id: group.id.replace(/drawer_group$/, 'drawer-motion'), label: label ? label + ' · ящик' : 'Ящик',
      kind: 'drawer', base: currentTravel > 40 ? 1 : 0, tracks }];
  });
}

// Существующие ревизии можно проигрывать без перестроения или замены их деталей.
export function deriveMotions(scene: Scene, spec?: WebSpec): Motion[] {
  if (scene.motions?.length) return scene.motions;
  const parts: Part[] = [...scene.panels, ...(scene.solids ?? [])].map((p) => ({ ...p, role: p.role ?? '' }));
  const byModule = new Map<string, Part[]>();
  for (const part of parts) {
    const list = byModule.get(part.moduleId) ?? [];
    list.push(part);
    byModule.set(part.moduleId, list);
  }
  const modules = new Map(spec?.modules.map((module) => [module.id, module]) ?? []);
  const result: Motion[] = libraryMotions(scene, parts);
  for (const front of scene.panels) {
    const drawer = front.role === 'drawer-front', door = front.role === 'front';
    const index = new RegExp(drawer ? '/drawer-(\\d+)-front$' : '/door-(\\d+)$').exec(front.id)?.[1];
    if ((!drawer && !door) || index === undefined) continue;
    const siblings = byModule.get(front.moduleId)!;
    const module = modules.get(front.moduleId), yaw = module ? yawMatrix(module.yaw) : undefined;
    const normalAxis = front.plane === 'xy' ? 2 : front.plane === 'yz' ? 0 : 1;
    if (normalAxis === 1) continue;
    const fixed = siblings.find((part) => part.role === 'back') ??
      siblings.find((part) => part.role === 'bottom' || part.role === 'side-l');
    if (!yaw && !fixed) continue;
    const depthSign = fixed && center(front)[normalAxis] > center(fixed)[normalAxis] ? 1 : -1;
    const outward = yaw ? rotateY([0, 0, -1], yaw) : move([0, 0, 0], worldAxes[normalAxis], depthSign);
    const lateral = cross([0, 1, 0], outward).map((n) => -n) as Vec3;
    const stableId = front.moduleId + '/' + (drawer ? 'drawer-' : 'door-') + index;
    if (drawer) {
      const attached = siblings.filter((part) => part.id.startsWith(stableId + '-'));
      const moving = attached.filter((part) => !/-runners\/(?:fixed|intermediate)-/.test(part.id));
      const intermediate = attached.filter((part) => part.id.includes('-runners/intermediate-'));
      const runner = module?.drawerBox?.runner;
      const drawerSide = moving.find((part) => part.id === stableId + '-left');
      const travel = runner?.travel ?? runner?.nominalLength ??
        (drawerSide ? drawerSide.max[normalAxis] - drawerSide.min[normalAxis] : 0);
      if (!travel) continue;
      const slide = (parts: Part[], distance: number): MotionTrack => ({
        type: 'slide', partIds: parts.map((p) => p.id), offset: round(move([0, 0, 0], outward, distance)),
      });
      const tracks = [slide(moving, travel)];
      if (intermediate.length) tracks.push(slide(intermediate, travel / 2));
      result.push({ id: stableId, label: front.name, kind: 'drawer', base: 0, tracks });
      continue;
    }
    const handed = module?.hingeSides?.[Number(index)] ??
      (Number(index) % 2 === 0 ? 'left' : 'right');
    const hingeSign = handed === 'left' ? 1 : -1;
    const trim = siblings.find(part=>part.id===front.id+'-rim'&&part.role==='front-trim'&&part.groupId===front.groupId);
    const leaf = trim??front, pivot = center(leaf);
    const wideAxis = normalAxis === 2 ? 0 : 2;
    pivot[normalAxis] = outward[normalAxis] > 0 ? leaf.max[normalAxis] : leaf.min[normalAxis];
    const towardLeaf = lateral[wideAxis] * hingeSign > 0;
    pivot[wideAxis] = towardLeaf ? leaf.min[wideAxis] : leaf.max[wideAxis];
    pivot[1] = leaf.min[1];
    const handle = siblings.filter(part=>part.id.startsWith(front.id+'-handle/'));
    let openingAngle=module?.doorAngle??90;
    if(module?.insetDoors&&(handed==='left'?Number(index)>0:Number(index)<module.doors-1)){
      const halfGap=module.insetDoors.meetingGap/2-.1;
      for(const part of handle){
        const reach=outward[normalAxis]>0?part.max[normalAxis]-pivot[normalAxis]:pivot[normalAxis]-part.min[normalAxis];
        if(reach<=halfGap)continue;
        const side=towardLeaf?part.min[wideAxis]-pivot[wideAxis]:pivot[wideAxis]-part.max[wideAxis];
        // Every adjoining handle stays on its own side of the air gap,
        // including when the other door is already open.
        const angle=Math.acos(-halfGap/Math.hypot(side,reach))-Math.atan2(reach,side);
        openingAngle=Math.min(openingAngle,Math.floor(angle*1800/Math.PI)/10);
      }
    }
    result.push({
      id: stableId, label: front.name, kind: 'door', base: 0,
      tracks: [{ type: 'hinge', partIds: [front.id, ...(trim?[trim.id]:[]), ...handle.map(part=>part.id)],
        axis: [0, 1, 0], pivot, angleDegrees: hingeSign*openingAngle }],
    });
  }
  return result;
}

export function attachMotions(scene: Scene, spec: WebSpec, curated: Motion[]) {
  const ids = new Set([...scene.panels, ...(scene.solids ?? [])].map((part) => part.id));
  const declared = new Map<string, Motion>();
  const assigned = new Set<string>();
  for (const motion of spec.motions ?? []) {
    if (declared.has(motion.id))
      throw modelError('MODEL_INVALID', 'Повтор идентификатора механизма: ' + motion.id);
    const tracks = motion.tracks.map((track): MotionTrack => {
      for (const part of track.partIds) {
        if (!ids.has(part) || assigned.has(part))
          throw modelError('MODEL_INVALID', 'Неизвестная или уже назначенная деталь механизма: ' + part);
        assigned.add(part);
      }
      if (track.type === 'slide') {
        if (Math.hypot(...track.offset) < 0.01 || Math.hypot(...track.offset) > 12000)
          throw modelError('MODEL_INVALID', motion.label + ' — проверьте длину хода.');
        return track;
      }
      if (Math.hypot(...track.axis) < 1e-8 || !Number.isFinite(Math.hypot(...track.axis)) ||
          Math.abs(track.angleDegrees) < 0.1 || track.pivot.some((coordinate) => Math.abs(coordinate) > 50000))
        throw modelError('MODEL_INVALID', motion.label + ' — проверьте ось, центр и угол поворота.');
      return { ...track, axis: unit(track.axis) };
    });
    declared.set(motion.id, { ...motion, tracks });
  }
  const automatic = new Map(deriveMotions(scene, spec).map((motion) => [motion.id, motion]));
  for (const motion of curated) automatic.set(motion.id, motion);
  const result = [...automatic.values()].filter((motion) =>
    !declared.has(motion.id) && !motion.tracks.some((track) => track.partIds.some((id) => assigned.has(id))));
  const motions = [...result, ...declared.values()];
  prerequisiteIds(motions);
  return motions;
}

function prerequisiteIds(motions: Motion[]) {
  const byId = new Map(motions.map(m => [m.id, m]));
  const prerequisites = new Map<string, Set<string>>();
  const pending = new Set<string>();
  function collect(motion: Motion): Set<string> {
    const known = prerequisites.get(motion.id);
    if (known) return known;
    if (pending.has(motion.id)) throw modelError('MODEL_INVALID', `Циклическая зависимость механизма «${motion.label}».`);
    pending.add(motion.id);
    const ids = new Set<string>();
    const direct = motion.requiresOpen ?? [];
    if (new Set(direct).size !== direct.length) throw modelError('MODEL_INVALID', `Повторяется опорный механизм «${motion.label}».`);
    for (const id of direct) {
      const required = byId.get(id);
      if (!required) throw modelError('MODEL_INVALID', `Механизму «${motion.label}» требуется неизвестный механизм «${id}».`);
      if (motion.base === 1 && required.base !== 1)
        throw modelError('MODEL_INVALID', `Исходная поза «${motion.label}» требует открытого механизма «${required.label}».`);
      ids.add(id);
      for (const ancestor of collect(required)) ids.add(ancestor);
    }
    pending.delete(motion.id);
    prerequisites.set(motion.id, ids);
    return ids;
  }
  for (const motion of motions) collect(motion);
  return prerequisites;
}

const TOLERANCE = 0.2;
function overlaps(a: Part, b: Part) {
  return a.min.every((lo, i) => Math.min(a.max[i], b.max[i]) - Math.max(lo, b.min[i]) > TOLERANCE);
}

function slideContact(part: Part, target: Part, travel: Vec3): number | undefined {
  let start = 0, stop = 1;
  for (let i = 0; i < 3; i++) {
    if (Math.min(part.max[i] - part.min[i], target.max[i] - target.min[i]) <= TOLERANCE) return;
    if (Math.abs(travel[i]) < 1e-8) {
      if (Math.min(part.max[i], target.max[i]) - Math.max(part.min[i], target.min[i]) <= TOLERANCE) return;
      continue;
    }
    const a = (target.min[i] + TOLERANCE - part.max[i]) / travel[i];
    const b = (target.max[i] - TOLERANCE - part.min[i]) / travel[i];
    start = Math.max(start, Math.min(a, b));
    stop = Math.min(stop, Math.max(a, b));
    if (start >= stop) return;
  }
  return start;
}

function rotation(axis: Vec3, theta: number) {
  const cos = Math.cos(theta), sin = Math.sin(theta);
  return (v: Vec3): Vec3 => move(move(move([0, 0, 0], v, cos), cross(axis, v), sin), axis, dot(axis, v) * (1 - cos));
}

function hingedContact(part: Part, target: Part, track: Extract<MotionTrack, { type: 'hinge' }>, base: number) {
  if (Math.abs(track.axis[1]) > 1 - 1e-8 &&
      Math.min(part.max[1], target.max[1]) - Math.max(part.min[1], target.min[1]) <= TOLERANCE) return;
  const middle = center(part), targetCenter = center(target);
  const radius = Math.hypot(...part.min.map((lo, i) =>
    Math.max(Math.abs(lo - track.pivot[i]), Math.abs(part.max[i] - track.pivot[i]))));
  if (target.min.some((lo, i) => lo > track.pivot[i] + radius || target.max[i] < track.pivot[i] - radius)) return;
  const half = part.min.map((lo, i) => (part.max[i] - lo) / 2);
  const other = target.min.map((lo, i) => (target.max[i] - lo) / 2);
  const steps = Math.ceil(Math.abs(track.angleDegrees) / 4);
  for (let i = 1; i <= steps; i++) {
    const progress = base === 0 ? i / steps : 1 - i / steps;
    const rot = rotation(track.axis, (progress - base) * track.angleDegrees * Math.PI / 180);
    const middleMoved = move(track.pivot, rot(move(middle, track.pivot, -1)));
    const delta = move(middleMoved, targetCenter, -1);
    const basis = worldAxes.map(rot);
    const separationAxes = [...worldAxes, ...basis, ...basis.flatMap((x) => worldAxes.map((y) => cross(x, y)))];
    if (separationAxes.every((a) => {
      if (Math.hypot(...a) < 1e-7) return true;
      const v = unit(a);
      const reach = basis.reduce((sum, n, j) => sum + Math.abs(dot(v, n)) * half[j] + Math.abs(v[j]) * other[j], 0);
      return reach - Math.abs(dot(v, delta)) > TOLERANCE;
    })) return progress;
  }
}

type OrientedBox = { center: Vec3; axes: Vec3[]; half: Vec3 };
function boxPose(part: Part, track: MotionTrack, delta: number): OrientedBox {
  const half = part.min.map((lo, i) => (part.max[i] - lo) / 2) as Vec3;
  const middle = center(part);
  if (track.type === 'slide') return { center: move(middle, track.offset, delta), axes: worldAxes, half };
  const rotate = rotation(track.axis, track.angleDegrees * delta * Math.PI / 180);
  return { center: move(track.pivot, rotate(move(middle, track.pivot, -1))), axes: worldAxes.map(rotate), half };
}

function separatingDirections(a: OrientedBox, b: OrientedBox) {
  return [...a.axes, ...b.axes, ...a.axes.flatMap(x => b.axes.map(y => cross(x, y)))].filter(axis => Math.hypot(...axis) > 1e-7).map(unit);
}

function projectionRadius(box: OrientedBox, axis: Vec3) {
  return box.axes.reduce((sum, direction, i) => sum + Math.abs(dot(direction, axis)) * box.half[i], 0);
}

function conditionalContact(part: Part, target: OrientedBox, track: MotionTrack, base: number): number | undefined {
  if (track.type === 'hinge') {
    const steps = Math.ceil(Math.abs(track.angleDegrees));
    for (let i = 0; i <= steps; i++) {
      const progress = base === 0 ? i / steps : 1 - i / steps;
      const box = boxPose(part, track, progress - base);
      const delta = move(box.center, target.center, -1);
      if (separatingDirections(box, target).every(axis =>
        projectionRadius(box, axis) + projectionRadius(target, axis) - Math.abs(dot(delta, axis)) > TOLERANCE)) return progress;
    }
    return;
  }

  const box = boxPose(part, track, 0);
  const delta = move(box.center, target.center, -1);
  const travel = move([0, 0, 0], track.offset, base ? -1 : 1);
  let first = 0, last = 1;
  for (const axis of separatingDirections(box, target)) {
    const limit = projectionRadius(box, axis) + projectionRadius(target, axis) - TOLERANCE;
    if (limit <= 0) return;
    const offset = dot(delta, axis), velocity = dot(travel, axis);
    if (Math.abs(velocity) < 1e-8) {
      if (Math.abs(offset) >= limit) return;
      continue;
    }
    const a = (-limit - offset) / velocity, b = (limit - offset) / velocity;
    first = Math.max(first, Math.min(a, b));
    last = Math.min(last, Math.max(a, b));
    if (first >= last) return;
  }
  return Math.abs(base - first);
}

export function diagnoseMotions(scene: Scene): MotionWarning[] {
  const parts: Part[] = [...scene.panels, ...(scene.solids ?? [])].map((p) => ({ ...p, role: p.role ?? '' }));
  const byId = new Map(parts.map((part) => [part.id, part]));
  const warnings: MotionWarning[] = [];
  const motions = scene.motions ?? [];
  const prerequisites = prerequisiteIds(motions);
  const partMotions = new Map<string, { motion: Motion; track: MotionTrack }>();
  for (const motion of motions) for (const track of motion.tracks) for (const id of track.partIds) partMotions.set(id, { motion, track });
  for (const motion of motions) {
    const moving = new Set(motion.tracks.flatMap((t) => t.partIds));
    let closest: MotionWarning | undefined;
    const library = motion.id.endsWith('~drawer-motion');
    for (const track of motion.tracks) {
      for (const id of track.partIds) {
        const part = byId.get(id);
        if (!part) continue;
        for (const target of parts) {
          if (moving.has(target.id)) continue;
          const linked = partMotions.get(target.id);
          // Prerequisites stay open during the follower's travel; followers stay closed while they move.
          const pose = linked && (prerequisites.get(motion.id)?.has(linked.motion.id) ? 1
            : prerequisites.get(linked.motion.id)?.has(motion.id) ? 0 : undefined);
          let at: number | undefined;
          if (linked && pose !== undefined) {
            at = conditionalContact(part, boxPose(target, linked.track, pose - linked.motion.base), track, motion.base);
          } else {
            if ((library && target.moduleId === part.moduleId) || (part.groupId && part.groupId === target.groupId) || overlaps(part, target)) continue;
            const slide = track.type === 'slide'
              ? slideContact(part, target, move([0, 0, 0], track.offset, motion.base ? -1 : 1)) : undefined;
            at = track.type === 'hinge' ? hingedContact(part, target, track, motion.base) :
              slide === undefined ? undefined : Math.abs(motion.base - slide);
          }
          if (at === undefined || (closest && Math.abs(at - motion.base) >= Math.abs(closest.at - motion.base))) continue;
          closest = { motionId: motion.id, partId: part.id, againstId: target.id, at,
            message: `При движении «${part.name}» пересекается с «${target.name}».` };
        }
      }
    }
    if (closest) warnings.push(closest);
  }
  return warnings;
}
