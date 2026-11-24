import { framedPanelBounds, framePoint, geometryBounds, multiplyRotation, unitQuaternion } from './frames.js';
import { modelError, type Frame, type Hole, type Scene, type Vec2, type Vec3 } from './spec.js';

type Geometry = Pick<Scene, 'panels' | 'solids'>;
const handleGroups = new Set(['handle', 'handle_bolt_8', 'handle_bolt_20']);
const fasciaBores = new Set(['handle_wood_8', 'handle_wood_20']);
const radians = (degrees: number) => degrees * Math.PI / 180;
const boreName = (hole: Hole) => 'name' in hole && typeof hole.name === 'string' ? hole.name : '';

function incomplete(reason: string): never {
  throw modelError('MODEL_INVALID', 'Инженерная сборка круглой тумбы — ' + reason);
}

function curvedFront(geometry: Geometry) {
  const panel = geometry.panels.find((p) => p.id === 'fascia');
  if (!panel?.bend) incomplete('гнутый фасад недоступен.');
  return { panel, bend: panel.bend };
}

export function centerRoundDrawerHandle<T extends Geometry>(pose: T, closed: Geometry, open: Geometry): T {
  const { panel: fascia, bend } = curvedFront(pose);
  const closedCenter = curvedFront(closed).bend.center;
  const openCenter = curvedFront(open).bend.center;
  const dx = openCenter[0] - closedCenter[0], dz = openCenter[1] - closedCenter[1];
  if (Math.hypot(dx, dz) < 1e-6) incomplete('по двум положениям не удалось определить ось хода ящика.');

  const mounting = fascia.holes.filter((hole) => fasciaBores.has(boreName(hole)));
  const foot = pose.panels.find((panel) => panel.id === 'handle.foot');
  const bodies = (pose.solids ?? []).filter((solid) => handleGroups.has(solid.groupId ?? ''));
  if (mounting.length !== fasciaBores.size ||
      Math.abs(mounting[0].center[0] - mounting[1].center[0]) > 1e-6 ||
      !foot?.frame || !foot.contours?.length || bodies.length !== 6)
    incomplete('неполный узел ручки или её крепёжных отверстий.');

  const sourceAngle = radians(bend.startDegrees) + mounting[0].center[0] / bend.outerRadius;
  const angleDifference = Math.atan2(dz, dx) - sourceAngle;
  const sweep = Math.atan2(Math.sin(angleDifference), Math.cos(angleDifference));
  const travelOnFace = bend.outerRadius * sweep;
  const developedWidth = bend.outerRadius * radians(bend.arcDegrees);
  const movedBores = new Map(mounting.map((hole) => {
    const u = hole.center[0] + travelOnFace;
    if (u < hole.diameter / 2 || u > developedWidth - hole.diameter / 2)
      incomplete('новая присадка проходит за границей гнутого фасада.');
    return [boreName(hole), { ...hole, center: [u, hole.center[1]] as Vec2 }];
  }));

  // The developed angle grows from +X toward +Z, opposite a right-handed Y rotation.
  const turn: Frame = { origin: [0, 0, 0], rotation: [0, -Math.sin(sweep / 2), 0, Math.cos(sweep / 2)] };
  const [cx, cz] = bend.center;
  function rotateFrame<F extends Frame>(frame: F): F {
    const [x, y, z] = frame.origin;
    const relative = framePoint(turn, [x - cx, y, z - cz]);
    const origin: Vec3 = [relative[0] + cx, relative[1], relative[2] + cz];
    const rotation = unitQuaternion(multiplyRotation(turn.rotation, frame.rotation), 'Ручка');
    return { ...frame, origin, rotation };
  }

  const footFrame = rotateFrame(foot.frame);
  const movedFoot = { ...foot, frame: footFrame, ...framedPanelBounds(foot.contours, footFrame.thickness, footFrame) };
  const movedFront = { ...fascia, holes: fascia.holes.map((hole) => movedBores.get(boreName(hole)) ?? hole) };
  // The lower fascia bracket retains its own two bores and its two centered screws.
  return {
    ...pose,
    panels: pose.panels.map((panel) => panel === foot ? movedFoot : panel === fascia ? movedFront : panel),
    solids: pose.solids?.map((solid) => {
      if (!handleGroups.has(solid.groupId ?? '')) return solid;
      const frame = rotateFrame(solid.frame);
      return { ...solid, frame, ...geometryBounds(solid.geometry, frame) };
    }),
  };
}
