import { Box3, Group, Matrix4, Object3D, Vector3 } from 'three';
import type { Motion, MotionTrack, Part } from './types';

export type MotionTargets = ReadonlyMap<string, 0 | 1>;

const duration = 320;

function requestedPoses(motions: Motion[], targets: MotionTargets) {
  const byId = new Map(motions.map(motion => [motion.id, motion]));
  const poses = new Map(motions.map(motion => [motion.id, targets.get(motion.id) ?? motion.base]));
  const visited = new Set<string>();
  function open(motion: Motion) {
    if (visited.has(motion.id)) return;
    visited.add(motion.id);
    poses.set(motion.id, 1);
    for (const id of motion.requiresOpen ?? []) {
      const prerequisite = byId.get(id);
      if (prerequisite) open(prerequisite);
    }
  }
  for (const motion of motions) if (poses.get(motion.id) === 1) open(motion);
  return poses;
}

export function setMechanismOpen(motions: Motion[], targets: MotionTargets, id: string, opened: 0 | 1): MotionTargets {
  const poses = requestedPoses(motions, targets);
  if (opened) return requestedPoses(motions, poses.set(id, 1));

  const byId = new Map(motions.map(motion => [motion.id, motion]));
  const followers = new Map<string, string[]>();
  for (const motion of motions) for (const required of motion.requiresOpen ?? []) {
    const list = followers.get(required) ?? [];
    list.push(motion.id);
    followers.set(required, list);
  }
  const closed = new Set<string>();
  function close(key: string) {
    if (closed.has(key)) return;
    closed.add(key);
    poses.set(key, 0);
    for (const follower of followers.get(key) ?? []) close(follower);
  }
  function stowPrerequisites(motion: Motion) {
    for (const key of motion.requiresOpen ?? []) {
      const parent = byId.get(key);
      if (!parent || parent.base === 1 || closed.has(key) || (followers.get(key) ?? []).some(child => poses.get(child) === 1)) continue;
      close(key);
      stowPrerequisites(parent);
    }
  }
  const motion = byId.get(id);
  if (motion) {
    close(id);
    stowPrerequisites(motion);
  }
  return poses;
}

function trackPose(track: MotionTrack) {
  if (track.type === 'slide') {
    const [x, y, z] = track.offset.map(value => value / 1000);
    return (matrix: Matrix4, progress: number) => matrix.makeTranslation(x * progress, y * progress, z * progress);
  }
  const axis = new Vector3(...track.axis).normalize();
  const pivot = new Vector3(...track.pivot).multiplyScalar(.001);
  const translation = new Vector3();
  const angle = track.angleDegrees * Math.PI / 180;
  return (matrix: Matrix4, progress: number) => {
    matrix.makeRotationAxis(axis, angle * progress);
    translation.copy(pivot).applyMatrix4(matrix).negate().add(pivot);
    return matrix.setPosition(translation);
  };
}

interface Track {
  partIds: string[];
  pose: ReturnType<typeof trackPose>;
  group?: Group;
}

interface Mechanism {
  id: string;
  base: 0 | 1;
  value: number;
  target: 0 | 1;
  from: number;
  start?: number;
  tracks: Track[];
  prerequisites: Mechanism[];
  followers: Mechanism[];
}

export class MotionPlayer {
  private readonly mechanisms: Mechanism[];

  constructor(private readonly motions: Motion[], initial: MotionTargets) {
    const poses = requestedPoses(motions, initial);
    this.mechanisms = motions.map(motion => {
      const target = poses.get(motion.id)!;
      return { id: motion.id, base: motion.base, value: target, target, from: target,
        tracks: motion.tracks.map(track => ({ partIds: track.partIds, pose: trackPose(track) })), prerequisites: [], followers: [] };
    });
    const byId = new Map(this.mechanisms.map(mechanism => [mechanism.id, mechanism]));
    for (const motion of motions) {
      const mechanism = byId.get(motion.id)!;
      for (const id of motion.requiresOpen ?? []) {
        const required = byId.get(id);
        if (!required) continue;
        mechanism.prerequisites.push(required);
        required.followers.push(mechanism);
      }
    }
  }

  get settled() {
    return this.mechanisms.every(motion => motion.value === motion.target);
  }

  get atBase() {
    return this.mechanisms.every(motion => motion.value === motion.base);
  }

  get openMotionIds() {
    return this.mechanisms.filter(motion => motion.value === 1).map(motion => motion.id);
  }

  updateWorldMatrices() {
    for (const mechanism of this.mechanisms) for (const { group } of mechanism.tracks) {
      if (group?.matrixWorldNeedsUpdate) group.updateMatrixWorld();
    }
  }

  /** Fit a fixed frame to the entire motion, keeping camera and dimensions still during playback. */
  envelope(initial: Box3, parts: Part[]) {
    const result = initial.clone();
    const source = new Map(parts.map(part => [part.id, part]));
    const position = new Matrix4();
    const partBox = new Box3();
    for (const mechanism of this.mechanisms) for (const track of mechanism.tracks) {
      for (const value of [0, .25, .5, .75, 1]) {
        track.pose(position, value - mechanism.base);
        for (const id of track.partIds) {
          const part = source.get(id);
          if (!part) continue;
          partBox.min.set(...part.min).multiplyScalar(.001);
          partBox.max.set(...part.max).multiplyScalar(.001);
          result.union(partBox.applyMatrix4(position));
        }
      }
    }
    return result;
  }

  bind(frame: Object3D, root: Object3D, parts: Map<string, Set<Object3D>>) {
    if (!this.mechanisms.length) return;
    root.updateWorldMatrix(true, true);
    const cadFromWorld = frame.matrixWorld.clone().invert();
    const authored = new Map<Object3D, Matrix4>();
    for (const mechanism of this.mechanisms) for (const track of mechanism.tracks) {
      for (const id of track.partIds) for (const part of parts.get(id) ?? []) {
        authored.set(part, new Matrix4().multiplyMatrices(cadFromWorld, part.matrixWorld));
      }
    }
    for (const mechanism of this.mechanisms) {
      for (const track of mechanism.tracks) {
        const group = new Group();
        group.matrixAutoUpdate = false;
        root.add(group);
        track.group = group;
        for (const id of track.partIds) for (const part of parts.get(id) ?? []) {
          group.add(part);
          part.matrixAutoUpdate = false;
          part.matrix.copy(authored.get(part)!);
          part.matrixWorldNeedsUpdate = true;
        }
      }
      this.apply(mechanism);
    }
  }

  setTargets(targets: MotionTargets, now: number, reducedMotion: boolean) {
    let changed = this.advance(now);
    const poses = requestedPoses(this.motions, targets);
    for (const mechanism of this.mechanisms) {
      const target = poses.get(mechanism.id)!;
      if (target === mechanism.target) continue;
      changed = true;
      mechanism.target = target;
      mechanism.start = undefined;
    }
    if (reducedMotion) {
      let settled = false;
      while (!settled) {
        settled = true;
        for (const mechanism of this.mechanisms) {
          if (!this.ready(mechanism)) continue;
          settled = false;
          changed = true;
          mechanism.value = mechanism.target;
          mechanism.start = undefined;
          this.apply(mechanism);
        }
      }
    } else this.startReady(now);
    return changed;
  }

  private ready(mechanism: Mechanism) {
    if (mechanism.value === mechanism.target) return false;
    return mechanism.target === 1
      ? mechanism.prerequisites.every(required => required.value === 1 && required.target === 1)
      : mechanism.followers.every(follower => follower.value === 0 && follower.target === 0);
  }

  private startReady(now: number) {
    for (const mechanism of this.mechanisms) {
      if (mechanism.start === undefined && this.ready(mechanism)) {
        mechanism.from = mechanism.value;
        mechanism.start = now;
      }
    }
  }

  advance(now: number) {
    let changed = false;
    for (const mechanism of this.mechanisms) {
      if (mechanism.start === undefined) continue;
      const fraction = Math.min(1, Math.max((now - mechanism.start) / duration, 0));
      const eased = fraction * fraction * (3 - 2 * fraction);
      const value = fraction === 1 ? mechanism.target : mechanism.from + (mechanism.target - mechanism.from) * eased;
      if (fraction === 1) mechanism.start = undefined;
      if (value === mechanism.value) continue;
      mechanism.value = value;
      this.apply(mechanism);
      changed = true;
    }
    this.startReady(now);
    return changed;
  }

  private apply(mechanism: Mechanism) {
    for (const { group, pose } of mechanism.tracks) {
      if (!group) continue;
      pose(group.matrix, mechanism.value - mechanism.base);
      group.matrixWorldNeedsUpdate = true;
    }
  }
}
