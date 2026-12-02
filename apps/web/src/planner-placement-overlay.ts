import * as T from 'three';
import type { PlacementHint, PlacementTarget } from './planner-placement-editor-types';

const onFloor = new T.Matrix4().set(1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1);
export const placementKey = ({ kind, id }: PlacementTarget) => `${kind}:${id}`;

function geometry(hint: PlacementHint) {
  const { outline, bottomMm = 0, topMm = bottomMm } = hint;
  if (!outline || outline.length < 3 || outline.length > 32 || !Number.isFinite(bottomMm) ||
      !Number.isFinite(topMm) || topMm < bottomMm || outline.some(point => !Number.isFinite(point.xMm) || !Number.isFinite(point.zMm))) return;
  const shape = new T.Shape(outline.map(({ xMm, zMm }) => new T.Vector2(xMm * .001, -zMm * .001)));
  const body = new T.ExtrudeGeometry(shape, { depth: Math.max(topMm - bottomMm, 4) * .001, bevelEnabled: false })
    .applyMatrix4(onFloor).translate(0, bottomMm * .001, 0);
  if (!body.attributes.position.count) { body.dispose(); return; }
  return body;
}

export function createPlacementOverlay() {
  const group = new T.Group();
  group.name = 'planner-placement';
  const good = new T.MeshBasicMaterial({ color: '#62bd99', transparent: true, opacity: .43, depthWrite: false, toneMapped: false });
  const bad = new T.MeshBasicMaterial({ color: '#e86762', transparent: true, opacity: .39, depthWrite: false, toneMapped: false });
  const pending = new T.MeshBasicMaterial({ color: '#8fa9ac', transparent: true, opacity: .44, depthWrite: false, toneMapped: false });
  const goodStroke = new T.LineBasicMaterial({ color: '#41a984', transparent: true, opacity: .95, depthTest: false, depthWrite: false });
  const badStroke = new T.LineBasicMaterial({ color: '#ed706b', transparent: true, opacity: .95, depthTest: false, depthWrite: false });
  const pendingStroke = new T.LineBasicMaterial({ color: '#7b9fa3', transparent: true, opacity: .9, depthWrite: false });

  function makeGhost(body: T.BufferGeometry, fill: T.MeshBasicMaterial, stroke: T.LineBasicMaterial) {
    const mesh = new T.Mesh(body, fill);
    const edges = new T.LineSegments(body.attributes.position ? new T.EdgesGeometry(body) : new T.BufferGeometry(), stroke);
    mesh.add(edges);
    mesh.renderOrder = 2;
    edges.renderOrder = 3;
    group.add(mesh);
    return { mesh, edges };
  }
  const active = makeGhost(new T.BufferGeometry(), good, goodStroke);
  active.mesh.visible = false;
  active.mesh.name = 'planner-placement-preview';
  const saved = new Map<string, { hint: PlacementHint; ghost?: ReturnType<typeof makeGhost> }>();
  let activeKey: string | undefined, previous: readonly PlacementHint[] | undefined;

  function release(ghost: ReturnType<typeof makeGhost>) {
    ghost.mesh.removeFromParent();
    ghost.mesh.geometry.dispose();
    ghost.edges.geometry.dispose();
  }

  function setPending(hints: readonly PlacementHint[]) {
    if (previous === hints) return;
    previous = hints;
    const remaining = new Set<string>();
    for (const hint of hints) {
      if (!hint.valid) continue;
      const key = placementKey(hint.target);
      if (remaining.has(key)) continue;
      remaining.add(key);
      const existing = saved.get(key);
      if (existing?.hint === hint) continue;
      if (existing?.ghost) release(existing.ghost);
      const body = geometry(hint);
      const ghost = body && makeGhost(body, pending, pendingStroke);
      if (ghost) { ghost.mesh.name = key; ghost.mesh.visible = key !== activeKey; }
      saved.set(key, { hint, ghost });
    }
    for (const [key, state] of saved) if (!remaining.has(key)) {
      if (state.ghost) release(state.ghost);
      saved.delete(key);
    }
  }

  function setPreview(hint: PlacementHint | undefined) {
    const body = hint && geometry(hint);
    if (body && hint) {
      active.mesh.geometry.dispose();
      active.edges.geometry.dispose();
      active.mesh.geometry = body;
      active.edges.geometry = new T.EdgesGeometry(body);
      active.mesh.material = hint.valid ? good : bad;
      active.edges.material = hint.valid ? goodStroke : badStroke;
    }
    active.mesh.visible = !!body;
    activeKey = body && hint ? placementKey(hint.target) : undefined;
    for (const [key, state] of saved) if (state.ghost) state.ghost.mesh.visible = key !== activeKey;
  }

  function hiddenTargets() {
    const targets = new Set<string>();
    if (activeKey) targets.add(activeKey);
    for (const [key, state] of saved) if (state.ghost || !state.hint.outline) targets.add(key);
    return targets;
  }

  function close() {
    for (const state of saved.values()) if (state.ghost) release(state.ghost);
    saved.clear();
    release(active);
    for (const material of [good, bad, pending, goodStroke, badStroke, pendingStroke]) material.dispose();
    group.removeFromParent();
  }

  return { group, setPending, setPreview, hiddenTargets, close };
}
