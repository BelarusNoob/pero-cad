import { useMemo, useState } from 'react';
import { plannerWallGraphFromRectangle, plannerWallGraphSchema, plannerWallSpans } from '../../../packages/web-model/src/planner-wall-graph';
import type { PlannerWallGraph, PlannerWallVertex } from '../../../packages/web-model/src/planner-wall-graph';
import type { PlannerRoom } from '../../../packages/web-model/src/planner-room-schema';
import { actionKey } from './api';
import type { WallEditor, WallPoint } from './planner-wall-editor-types';

export const emptyWallGraph: PlannerWallGraph = { vertices: [], walls: [] };
const gridMm = 10;
type WallCursor = WallPoint & { vertexId?: string };
type WallHistory = { graph: PlannerWallGraph | undefined; start?: WallCursor };

const distance = (a: WallPoint, b: WallPoint) => Math.hypot(a.xMm - b.xMm, a.zMm - b.zMm);
const cursor = ({ id, xMm, zMm }: PlannerWallVertex): WallCursor => ({ xMm, zMm, vertexId: id });
const isClosed = (graph: PlannerWallGraph) => graph.walls.length >= 3 && graph.walls.length === graph.vertices.length;

function nearest(vertices: PlannerWallVertex[], point: WallPoint, tolerance: number) {
  let best: PlannerWallVertex | undefined;
  let smallest = tolerance;
  for (const vertex of vertices) {
    const gap = distance(vertex, point);
    if (gap > smallest) continue;
    smallest = gap;
    best = vertex;
  }
  return best;
}

function snap(graph: PlannerWallGraph, point: WallPoint, tolerance: number): WallCursor {
  const nearby = nearest(graph.vertices, point, tolerance);
  if (nearby) return cursor(nearby);
  const rounded = { xMm: Math.round(point.xMm / gridMm) * gridMm, zMm: Math.round(point.zMm / gridMm) * gridMm };
  const matching = nearest(graph.vertices, rounded, 1e-6);
  return matching ? cursor(matching) : rounded;
}

type Span = ReturnType<typeof plannerWallSpans>[number];

function pickWall(spans: Span[], point: WallPoint, tolerance: number) {
  let closest: Span | undefined;
  let gap = tolerance;
  for (const span of spans) {
    const dx = span.end.xMm - span.start.xMm, dz = span.end.zMm - span.start.zMm;
    const u = ((point.xMm - span.start.xMm) * dx + (point.zMm - span.start.zMm) * dz) / (span.lengthMm ** 2);
    const t = Math.min(1, Math.max(0, u));
    const offset = distance(point, { xMm: span.start.xMm + t * dx, zMm: span.start.zMm + t * dz });
    if (offset > gap) continue;
    gap = offset;
    closest = span;
  }
  return closest;
}

export function usePlannerWalls({ value, saved, room, blocked, attachedWallIds, onChange }: {
  value: PlannerWallGraph | undefined; saved: PlannerWallGraph | undefined;
  room: Pick<PlannerRoom, 'widthMm' | 'depthMm' | 'heightMm' | 'wallThicknessMm'>;
  blocked: boolean; attachedWallIds: ReadonlySet<string>; onChange: (graph: PlannerWallGraph | undefined) => void;
}) {
  const [active, setActive] = useState(value?.walls.length === 0);
  const [start, setStart] = useState<WallCursor>();
  const [end, setEnd] = useState<WallCursor>();
  const [selectedId, setSelectedId] = useState<string>();
  const [history, setHistory] = useState<WallHistory[]>([]);
  const [error, setError] = useState('');
  const graph = useMemo(() => value ?? plannerWallGraphFromRectangle(room), [value, room.widthMm, room.depthMm]);
  const spans = useMemo(() => plannerWallSpans(graph), [graph]);
  const closed = isClosed(graph);
  const selected = spans.find(span => span.id === selectedId);
  const graphChanged = useMemo(() => JSON.stringify(value) !== JSON.stringify(saved), [value, saved]);
  const replacing = active || graphChanged;

  function cancel() {
    setStart(undefined);
    setEnd(undefined);
    setSelectedId(undefined);
    setError('');
  }

  function toggle() {
    if (blocked) return;
    cancel();
    if (!active && !value) {
      setHistory(previous => [...previous, { graph: value }]);
      onChange(graph);
    }
    setActive(!active);
  }

  function accept(next: PlannerWallGraph, nextStart?: WallCursor) {
    const result = plannerWallGraphSchema.safeParse(next);
    if (!result.success) {
      const issue = result.error.issues[0];
      setError(issue?.code === 'custom' ? issue.message : 'Контур выходит за допустимые размеры или число стен.');
      return;
    }
    setHistory(previous => [...previous, { graph: value, start }]);
    setError('');
    setEnd(undefined);
    setSelectedId(undefined);
    setStart(isClosed(result.data) ? undefined : nextStart);
    onChange(result.data);
  }

  function commit(candidate: WallCursor) {
    if (!start || distance(start, candidate) < 1e-6) return;
    const vertices = [...graph.vertices];
    const id = (point: WallCursor) => {
      if (point.vertexId) return point.vertexId;
      const { xMm, zMm } = point;
      const vertex = { id: `v-${actionKey()}`, xMm, zMm };
      vertices.push(vertex);
      return vertex.id;
    };
    const startVertexId = id(start), endVertexId = id(candidate);
    accept({ vertices, walls: [...graph.walls, { id: `wall-${actionKey()}`, startVertexId, endVertexId }] },
      { ...candidate, vertexId: endVertexId });
  }

  function onPoint(point: WallPoint, tolerance: number) {
    if (!active || blocked) return;
    const target = snap(graph, point, tolerance);
    if (start) { commit(target); return; }
    const degree = graph.walls.filter(wall => wall.startVertexId === target.vertexId || wall.endVertexId === target.vertexId).length;
    if (!graph.walls.length || degree === 1) {
      setSelectedId(undefined);
      setStart(target);
      setEnd(undefined);
      setError('');
      return;
    }
    setSelectedId(pickWall(spans, point, tolerance)?.id);
    setError('');
  }

  function onSetLength(lengthMm: number) {
    if (!active || blocked || !start || !end) return;
    const current = distance(start, end);
    if (!current || !(lengthMm > 0) || !Number.isFinite(lengthMm)) return;
    const scale = lengthMm / current;
    const exact = { xMm: start.xMm + (end.xMm - start.xMm) * scale, zMm: start.zMm + (end.zMm - start.zMm) * scale };
    const existing = nearest(graph.vertices, exact, 1e-6);
    commit(existing ? cursor(existing) : exact);
  }

  function undo() {
    const previous = history.at(-1);
    if (blocked || !previous) return;
    const restored = previous.graph ?? plannerWallGraphFromRectangle(room);
    const retained = new Set(restored.walls.map(wall => wall.id));
    if ([...attachedWallIds].some(id => !retained.has(id))) {
      setError('Сначала переместите объекты с этой стены.');
      return;
    }
    setHistory(history.slice(0, -1));
    setError('');
    setStart(previous.start);
    setEnd(undefined);
    setSelectedId(undefined);
    onChange(previous.graph);
  }

  function remove() {
    if (blocked || !selected) return;
    if (attachedWallIds.has(selected.id)) {
      setError('Перенесите или удалите проёмы и блоки на этой стене.');
      return;
    }
    const walls = graph.walls.filter(wall => wall.id !== selected.id);
    const connected = new Set(walls.flatMap(wall => [wall.startVertexId, wall.endVertexId]));
    accept({ walls, vertices: graph.vertices.filter(vertex => connected.has(vertex.id)) });
  }

  function reset() { cancel(); setHistory([]); }

  const editor: WallEditor | undefined = replacing || !graph.walls.length ? {
    active, graph, heightMm: room.heightMm, wallThicknessMm: room.wallThicknessMm,
    replaceWalls: replacing, draft: start && end && distance(start, end) > 1e-6 ? { start, end } : undefined,
    selectedWallId: selectedId, onPoint,
    onHover(point, tolerance) { if (!blocked && start && point) setEnd(snap(graph, point, tolerance)); },
    onCancel: cancel, onSetLength,
  } : undefined;
  const guide = start ? 'Укажите конец стены.' : closed ? 'Контур замкнут. Выберите стену для правки.' :
    graph.walls.length ? 'Выберите конец стены, чтобы продолжить.' : 'Укажите начало стены.';
  return { editor, active, graph, closed, start, selected, guide, error, canUndo: !!history.length, toggle, undo, remove, reset };
}
