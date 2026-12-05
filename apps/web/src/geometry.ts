import type { Panel, Part, PreviewPart, Scene, Segment, Solid, Vec3 } from './types';

export type View = 'iso' | 'perspective' | 'front' | 'back' | 'left' | 'side' | 'top' | 'bottom';

export const views: { id: View; label: string }[] = [
  { id: 'perspective', label: 'Перспектива' },
  { id: 'front', label: 'Спереди' },
  { id: 'back', label: 'Сзади' },
  { id: 'left', label: 'Слева' },
  { id: 'side', label: 'Справа' },
  { id: 'top', label: 'Сверху' },
  { id: 'bottom', label: 'Снизу' },
  { id: 'iso', label: 'Изометрия' },
];

type ScenePart = Panel | Solid | PreviewPart;

export const sceneParts = (scene: Scene): ScenePart[] => [...scene.panels, ...(scene.solids ?? []), ...(scene.previewParts ?? [])];

const roomContextId = 'room-context';

export function roomEnvironmentPartIds(parts: readonly Pick<Part, 'id' | 'moduleId' | 'role'>[]) {
  return new Set(parts.filter(part => part.moduleId === roomContextId &&
    (part.role === 'room-wall' || part.role === 'room-floor')).map(part => part.id));
}

export function displayRoomWalls(parts: readonly Pick<Part, 'id' | 'moduleId' | 'role'>[], hidden: Set<string>, visible?: boolean) {
  const wallIds = new Set(parts.filter(part => part.moduleId === roomContextId && part.role === 'room-wall').map(part => part.id));
  const wallsVisible = !wallIds.size || (visible ?? parts.every(part => part.moduleId === roomContextId));
  return { wallIds, wallsVisible, displayHidden: wallsVisible ? hidden : new Set([...hidden, ...wallIds]) };
}

export function bounds(scene: Scene) {
  const min: Vec3 = scene.bounds?.min ?? [Infinity, Infinity, Infinity];
  const max: Vec3 = scene.bounds?.max ?? [-Infinity, -Infinity, -Infinity];
  if (!scene.bounds) {
    for (const panel of sceneParts(scene)) {
      for (let axis = 0; axis < 3; axis++) {
        min[axis] = Math.min(min[axis], panel.min[axis]);
        max[axis] = Math.max(max[axis], panel.max[axis]);
      }
    }
  }
  const size: Vec3 = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  return { min, max, size };
}

export function floorY(scene: Scene, bottom: number): number {
  return Number.isFinite(scene.floorY) ? scene.floorY! : Math.min(0, bottom);
}

export function viewerDepthSign(scene?: Scene) {
  if (scene?.referenceView) return scene.referenceView.flipDepth === false ? 1 : -1;
  return scene?.previewParts?.length && !scene.previewParts.some(part => part.source === 'b3d') &&
    !scene.panels.length && !scene.solids?.length ? 1 : -1;
}

export function cameraDirection(scene: Scene, view: View): Vec3 {
  const depthSign = viewerDepthSign(scene);
  const front = -depthSign;
  if (view === 'front') return [0, 0, front];
  if (view === 'back') return [0, 0, -front];
  if (view === 'left') return [-1, 0, 0];
  if (view === 'side') return [1, 0, 0];
  // Полюс OrbitControls требует направления, немного отклонённого от оси вверх.
  if (view === 'top') return [0, 1, front * .00001];
  if (view === 'bottom') return [0, -1, front * .00001];
  const referenceView = scene.referenceView;
  if (referenceView && (!referenceView.perspectiveOnly || view === 'perspective')) {
    const [x, y, z] = referenceView.direction;
    return [x,y,z * depthSign];
  }
  const round = scene.panels.find(panel => (panel.bend?.arcDegrees ?? 0) > 180 &&
    scene.solids?.some(solid => solid.moduleId === panel.moduleId && solid.geometry.kind !== 'extrusion'));
  if (round?.bend) {
    const drawer = scene.motions?.find(motion => motion.kind === 'drawer' && motion.tracks.some(track => track.partIds.includes(round.id)));
    const wall = scene.panels.find(panel => panel.id === `${round.moduleId}~fixed_wall` && panel.bend);
    const savedOpen = drawer ? drawer.base === 1 : !!wall?.bend && Math.abs(round.bend.center[1] - wall.bend.center[1]) > 40;
    const azimuth = (savedOpen ? 25 : -24) * Math.PI / 180;
    const elevation = (savedOpen ? 13 : 11) * Math.PI / 180;
    return [Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation), Math.cos(azimuth) * Math.cos(elevation)];
  }
  const bottom = bounds(scene).min[1];
  return bottom - floorY(scene, bottom) > 1 ? [-.83, .68, 1.57] : [1.13, .78, 1.57];
}

export const panelAxes = (plane: Panel['plane']): [number, number, number] =>
  plane === 'xy' ? [0, 1, 2] : plane === 'xz' ? [0, 2, 1] : [1, 2, 0];

export const maxGeometryMm = 2_000_000;

export function panelLocalSize(panel: Panel): Vec3 | undefined {
  let size: Vec3;
  if (panel.bend) {
    size = [panel.bend.outerRadius * Math.abs(panel.bend.arcDegrees) * Math.PI / 180,
      panel.max[1] - panel.min[1], panel.bend.thickness];
  } else if (panel.frame) {
    size = [panel.frame.width, panel.frame.height, panel.frame.thickness];
  } else {
    if (panel.plane !== 'xy' && panel.plane !== 'xz' && panel.plane !== 'yz') return;
    const [u, v, t] = panelAxes(panel.plane);
    size = [panel.max[u] - panel.min[u], panel.max[v] - panel.min[v], panel.max[t] - panel.min[t]];
  }
  return size.every(value => Number.isFinite(value) && value > 0 && value <= maxGeometryMm) ? size : undefined;
}

export function partGroup(part: ScenePart, scene: Scene): 'board' | 'front' | 'back' | 'component' {
  const materialKind = scene.materials.find(material => material.id === part.materialId)?.kind;
  if ('geometry' in part || 'appearanceEditable' in part) return 'component';
  if (materialKind === 'front' || ['facade', 'front', 'door', 'drawer-front'].includes(part.role ?? '')) return 'front';
  if (materialKind === 'back' || part.role === 'back' || part.role === 'back_panel') return 'back';
  return 'board';
}

export function groupHierarchy(parents: ReadonlyMap<string, string | undefined>, id: string | undefined): string[] {
  const hierarchy = new Set<string>();
  while (id && !hierarchy.has(id)) {
    hierarchy.add(id);
    id = parents.get(id);
  }
  return [...hierarchy];
}

export function arcAngles(segment: Extract<Segment, { type: 'arc' }>) {
  const [x, y] = segment.center;
  const start = Math.atan2(segment.start[1] - y, segment.start[0] - x);
  const end = Math.atan2(segment.end[1] - y, segment.end[0] - x);
  const radius = Math.hypot(segment.start[0] - x, segment.start[1] - y);
  const period = 2 * Math.PI;
  const magnitude = segment.clockwise ? (start - end + period) % period : (end - start + period) % period;
  const sweep = (magnitude || period) * (segment.clockwise ? -1 : 1);
  return { start, end: start + sweep, radius, sweep };
}
