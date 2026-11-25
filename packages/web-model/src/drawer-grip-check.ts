import { readCaseworkFeedback } from './casework-feedback.js';
import { readConstructionInstructions } from './construction-evidence.js';
import { axes, rectangle, sample } from './contours.js';
import { topFingerGripDefaults as standard } from './edge-recess.js';
import type { FastPerception } from './fast-perception.js';
import { milledTriangles, type LocalTriangle } from './machining-mesh.js';
import { modelError, type Motion, type MotionTrack, type Scene, type ScenePanel, type Vec2, type Vec3 } from './spec.js';

type Box = { min: Vec3; max: Vec3 };
type Segment = [Vec2, Vec2];
type Slide = Extract<MotionTrack, { type: 'slide' }>;
const tolerance = .10;
const subtract = (a: Vec2, b: Vec2): Vec2 => [a[0] - b[0], a[1] - b[1]];
const cross = (a: Vec2, b: Vec2) => a[0] * b[1] - a[1] * b[0];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

function fail(panel: ScenePanel, text: string): never {
  throw modelError('MODEL_INVALID', panel.name + ' — ' + text);
}

/** Return all neighboring furniture to its physical closed pose, not its presentation pose. */
function closedParts(scene: Scene) {
  const openTracks = new Map<string, MotionTrack>();
  for (const motion of scene.motions ?? []) if (motion.base === 1)
    for (const track of motion.tracks) for (const id of track.partIds) openTracks.set(id, track);
  return new Map([...scene.panels, ...(scene.solids ?? [])].map(part => {
    const track = openTracks.get(part.id);
    if (!track) return [part.id, { ...part }] as const;
    if (track.type === 'slide') return [part.id, { ...part,
      min: part.min.map((value, i) => value - track.offset[i]) as Vec3,
      max: part.max.map((value, i) => value - track.offset[i]) as Vec3,
    }] as const;
    const radians = -track.angleDegrees * Math.PI / 180, cos = Math.cos(radians), sin = Math.sin(radians);
    const corners = [part.min[0], part.max[0]].flatMap(x => [part.min[1], part.max[1]].flatMap(y =>
      [part.min[2], part.max[2]].map(z => {
        const delta = [x - track.pivot[0], y - track.pivot[1], z - track.pivot[2]] as Vec3;
        const axial = dot(track.axis, delta), tangent = cross3(track.axis, delta);
        return delta.map((value, i) => track.pivot[i] + cos * value + sin * tangent[i] + (1 - cos) * axial * track.axis[i]);
      })));
    return [part.id, { ...part, min: part.min.map((_, i) => Math.min(...corners.map(corner => corner[i]))) as Vec3,
      max: part.max.map((_, i) => Math.max(...corners.map(corner => corner[i]))) as Vec3,
    }] as const;
  }));
}

function section(triangles: LocalTriangle[], x: number, height: number, horizontal: 0 | 1, depthOf: (normal: number) => number): Segment[] {
  const edges: Segment[] = [];
  const vertical = 1 - horizontal;
  for (const triangle of triangles) {
    const points: Vec2[] = [];
    for (let i = 0; i < 3; i++) {
      const a = triangle[i], b = triangle[(i + 1) % 3];
      if ((a[horizontal] > x) === (b[horizontal] > x)) continue;
      const t = (x - a[horizontal]) / (b[horizontal] - a[horizontal]);
      points.push([a[vertical] + (b[vertical] - a[vertical]) * t - height, depthOf(a[2] + (b[2] - a[2]) * t)]);
    }
    if (points.length === 2) edges.push([points[0], points[1]]);
  }
  return edges;
}

function farSide(edges: Segment[], axis: 0 | 1, through: number) {
  const fixed = axis === 0 ? 1 : 0;
  const hits = edges.flatMap(([a, b]) => {
    if ((a[fixed] > through) === (b[fixed] > through)) return [];
    return [a[axis] + (b[axis] - a[axis]) * (through - a[fixed]) / (b[fixed] - a[fixed])];
  });
  return { near: Math.min(...hits), far: Math.max(...hits) };
}

function pointDistance(p: Vec2, [a, b]: Segment) {
  const [x, y] = subtract(p, a), [dx, dy] = subtract(b, a);
  const projection = Math.max(0, Math.min(1, (x * dx + y * dy) / Math.max(1e-12, dx ** 2 + dy ** 2)));
  return Math.hypot(x - dx * projection, y - dy * projection);
}

function segmentDistance(first: Segment, second: Segment) {
  const [a, b] = first, [c, d] = second;
  const v = subtract(b, a), w = subtract(d, c), r = subtract(c, a), denominator = cross(v, w);
  if (Math.abs(denominator) > 1e-10) {
    const t = cross(r, w) / denominator, u = cross(r, v) / denominator;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return 0;
  }
  return Math.min(pointDistance(a, second), pointDistance(b, second), pointDistance(c, first), pointDistance(d, first));
}

type Stop = { label: string; floor: number; ceiling: number; front: number; back: number };
function stopEdges({ floor, ceiling, front, back }: Stop): Segment[] {
  const bounds: Vec2[] = [[floor, front], [ceiling, front], [ceiling, back], [floor, back]];
  return bounds.map((point, i) => [point, bounds[(i + 1) % bounds.length]]);
}

function gripSection(panel: ScenePanel, own: Segment[], stops: Stop[], thickness: number) {
  const radius = standard.fingerDiameter / 2;
  const lipReadings = [-4, -8, -12, -16].map(level => farSide(own, 1, level));
  const lip = Math.min(...lipReadings.map(probe => probe.far));
  const flatBack = lipReadings.every(probe => Number.isFinite(probe.far) && Math.abs(probe.far - lip) <= .25 && Math.abs(probe.near) <= tolerance);
  const drop = -farSide(own, 0, thickness - .18).far;
  if (!flatBack || lip < standard.lip - tolerance || thickness - lip < 8 - tolerance || !Number.isFinite(drop) || drop < standard.drop - tolerance)
    fail(panel, 'геометрия не образует удерживающую обратную губу и карман с задней пласти.');

  const behind = Math.max(thickness + radius + 5, lip + standard.minimumBackClearance);
  const ceiling = Math.min(...stops.filter(stop => stop.ceiling > tolerance && stop.front < behind && stop.back > 0)
    .map(stop => Math.max(0, stop.floor)));
  if (ceiling < standard.minimumGap - tolerance)
    fail(panel, 'смежный фасад или царга закрывает подход. Свободный вход ' + Math.round(ceiling * 10) / 10 + ' мм.');
  const y = Math.min(11, ceiling / 2), nose = lip + radius + .2;
  const points: Vec2[] = [[y, -radius - 8], [y, behind], [-radius, behind], [-radius, nose]];
  const route: Segment[] = points.slice(1).map((point, i) => [points[i], point]);
  const approach = route.every(move => own.every(edge => segmentDistance(move, edge) >= radius - .02));
  if (!approach) fail(panel, 'палец не проходит от фронта за обратную губу по непрерывной траектории.');
  for (const stop of stops) {
    const start = points[0];
    if (start[0] >= stop.floor && start[0] <= stop.ceiling && start[1] >= stop.front && start[1] <= stop.back ||
        route.some(move => stopEdges(stop).some(edge => segmentDistance(move, edge) < radius - .02)))
      fail(panel, 'подход за губу перекрывает деталь «' + stop.label + '».');
  }
  return { opening: Number.isFinite(ceiling) ? ceiling : 2 * y, lip };
}

function verifyPanel(panel: ScenePanel, motion: Motion | undefined, closed: ReturnType<typeof closedParts>) {
  const track = motion?.tracks.find((t): t is Slide => t.type === 'slide' && t.partIds.includes(panel.id));
  const [u, v, normal] = axes[panel.plane];
  const horizontal = u === 1 ? 1 : 0, across = horizontal === 0 ? u : v, vertical = 1;
  if (!track || panel.frame || panel.bend || normal === vertical || Math.abs(track.offset[normal]) <= 1 ||
      Math.abs(track.offset[across]) > tolerance || Math.abs(track.offset[vertical]) > tolerance)
    return fail(panel, 'нельзя подтвердить подход к обратному захвату. Проверьте плоскость фасада и направление выдвижения.');
  const cut = panel.milling?.find(item => item.id === 'finger-pull'), path = cut?.path[0];
  const frontAtMin = track.offset[normal] < 0;
  if (!cut || cut.boundary !== 'edge-open' || cut.face !== (frontAtMin ? 'max' : 'min') || cut.path.length !== 1 ||
      path?.type !== 'line' || Math.abs(path.start[1 - horizontal] - path.end[1 - horizontal]) > tolerance)
    return fail(panel, 'для обратного захвата требуется открытая верхняя обработка с задней пласти.');

  const face = closed.get(panel.id) as Box;
  const [width, height, thickness] = [across, vertical, normal].map(axis => face.max[axis] - face.min[axis]);
  const [from, to] = [path.start[horizontal], path.end[horizontal]].sort((a, b) => a - b), reach = to - from;
  if (reach < standard.minimumLength - tolerance || from < standard.minimumEnd - tolerance || width - to < standard.minimumEnd - tolerance)
    return fail(panel, 'открытая полоса слишком коротка либо не оставляет целых концов фасада.');
  const stock = (panel.contours ?? [rectangle(face.max[u] - face.min[u], face.max[v] - face.min[v])]).map(sample);
  const triangles = milledTriangles(panel, stock, thickness);
  const depth = (world: number) => frontAtMin ? world - face.min[normal] : face.max[normal] - world;
  const top = face.max[vertical];
  return [.22, .5, .78].map(fraction => {
    const x = from + reach * fraction, where = face.min[across] + x, radius = standard.fingerDiameter / 2;
    const stops = [...closed.values()].flatMap(part => {
      if (part.id === panel.id || part.max[across] < where - radius || part.min[across] > where + radius) return [];
      const floor = part.min[vertical] - top, ceiling = part.max[vertical] - top;
      const ends = [depth(part.min[normal]), depth(part.max[normal])], front = Math.min(...ends), back = Math.max(...ends);
      if (floor > 50 || ceiling < -2 * radius - 1 || front > thickness + 25 || back < -3 * radius) return [];
      // Conservatively bound nearby guides, trim and movable stock. The actual
      // retaining surface is measured on the boolean-machined panel itself.
      return [{ label: part.name, floor, ceiling, front, back }];
    });
    return gripSection(panel, section(triangles, x, height, horizontal, coordinate => frontAtMin ? coordinate : thickness - coordinate), stops, thickness);
  });
}

export function verifyDrawerGripAccess(layout: FastPerception, brief: string, scene: Scene): string[] {
  const asked = brief.split(/[.;!?\n]/u).some(clause =>
    !/(?:без\s+|не\s+(?:нуж\p{L}*|треб\p{L}*|дела\p{L}*|предусматрив\p{L}*)\s+)(?:обратн\p{L}*\s+|верхн\p{L}*\s+)?захват|захват[^.!?;\n]{0,32}\s+не\s+нуж/iu.test(clause) &&
    /обратн\p{L}*\s+(?:верхн\p{L}*\s+)?захват|захват\p{L}*\s+за\s+(?:верхн\p{L}*\s+)?губ|rear\s+(?:edge\s+)?finger[- ]?pull/iu.test(clause));
  const faces = readConstructionInstructions(brief).pulls.filter(requirement => requirement.target !== 'doors');
  const feedback = readCaseworkFeedback(brief).functionalGrip && faces.at(-1)?.milling !== 'face-groove';
  const marked = layout.blocks.filter(block => block.faces.some(face => face.kind === 'drawer' && face.pull?.evidence === 'brief' &&
    /пальц\p{L}*\s+требуется\s+захват|захват\p{L}*\s+за\s+губ/iu.test(face.pull.basis ?? '')));
  const required = asked || feedback || marked.length > 0;
  const panels = scene.panels.filter(p => p.role === 'drawer-front' && (
    p.milling?.some(cut => cut.id === 'finger-pull' && /захват\s+за\s+губ/iu.test(cut.name)) ||
    required && (!marked.length || marked.some(block => p.moduleId === block.id || p.moduleId.startsWith(block.id + '-b')))));
  if (!panels.length) {
    if (required) throw modelError('MODEL_INVALID', 'Для проверки обратного захвата нет соответствующих фасадов ящиков.');
    return [];
  }
  const closed = closedParts(scene);
  const measurements = panels.flatMap(panel => verifyPanel(panel, scene.motions?.find(m => m.kind === 'drawer' &&
    m.tracks.some(track => track.partIds.includes(panel.id))), closed));
  const round = (value: number) => Math.floor((value + 1e-4) * 10) / 10;
  return ['Обратный верхний захват проверен у ' + panels.length + ' фасадов. Свободный проход не менее ' +
    round(Math.min(...measurements.map(m => m.opening))) + ' мм, удерживающая губа не тоньше ' +
    round(Math.min(...measurements.map(m => m.lip))) + ' мм.'];
}
