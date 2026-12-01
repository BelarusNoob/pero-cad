import { useRef } from 'react';
import type { PointerEvent } from 'react';
import { millimetres } from './format';
import { horizontalWall } from './planner-blocks';
import { plannerBlockPlacement } from '../../../packages/web-model/src/planner-layout-types';
import type { PlannerBlockInstance } from '../../../packages/web-model/src/planner-layout-types';
import { openingLabels, wallNames } from './planner-room-form';
import type { Opening, Wall } from './planner-room-form';
import type { PlannerRoom } from '../../../packages/web-model/src/planner-room-schema';

const walls: Wall[] = ['back', 'left', 'right', 'front'];
type WallStrip = { horizontal: boolean; edge: number; start: number; end: number };
type Interval = { start: number; end: number };

function wallStrips(room: PlannerRoom): Record<Wall, WallStrip> {
  const { widthMm: width, depthMm: depth, wallThicknessMm: thickness } = room;
  return {
    back: { horizontal: true, edge: -thickness, start: -thickness, end: width + thickness },
    left: { horizontal: false, edge: -thickness, start: 0, end: depth },
    right: { horizontal: false, edge: width, start: 0, end: depth },
    front: { horizontal: true, edge: depth, start: -thickness, end: width + thickness },
  };
}

function openingPosition(room: PlannerRoom, opening: Opening): Interval {
  const { offsetMm, widthMm } = opening;
  // Положение на чертеже отсчитывается от заднего левого угла помещения.
  const referenceLength = opening.wall === 'front' ? room.widthMm : room.depthMm;
  const fromFarCorner = opening.wall === 'front' || opening.wall === 'left';
  const start = fromFarCorner ? referenceLength - offsetMm - widthMm : offsetMm;
  return { start, end: start + widthMm };
}

function solidIntervals(strip: WallStrip, holes: Interval[]) {
  const intervals = [];
  let at = strip.start;
  for (const cut of holes.sort((left, right) => left.start - right.start)) {
    if (cut.start > at) intervals.push({ start: at, end: cut.start });
    at = Math.max(at, cut.end);
  }
  if (at < strip.end) intervals.push({ start: at, end: strip.end });
  return intervals;
}

function rectangle(strip: WallStrip, { start, end }: Interval, thickness: number) {
  return strip.horizontal
    ? { x: start, y: strip.edge, width: end - start, height: thickness }
    : { x: strip.edge, y: start, width: thickness, height: end - start };
}

export type VisiblePlannerBlock = { block: PlannerBlockInstance; number: number; invalid: boolean };

type Drag = { id: string; pointer: number; coordinate: number; offset: number; moved: boolean };

function wallCoordinate(event: PointerEvent<SVGRectElement>, wall: Wall) {
  const transform = event.currentTarget.ownerSVGElement?.getScreenCTM();
  if (!transform) return;
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse());
  const coordinate = horizontalWall(wall) ? point.x : point.y;
  return wall === 'front' || wall === 'left' ? -coordinate : coordinate;
}

export function RoomPlan({ room, selected, onSelect, blocks, selectedBlock, onSelectBlock, onMoveBlock }: {
  room: PlannerRoom;
  selected?: string;
  onSelect?: (id: string) => void;
  blocks: readonly VisiblePlannerBlock[];
  selectedBlock?: string;
  onSelectBlock?: (id: string) => void;
  onMoveBlock?: (id: string, offsetMm: number) => void;
}) {
  const drag = useRef<Drag | null>(null);
  const { widthMm: width, depthMm: depth, wallThicknessMm: thickness } = room;
  const band = Math.max(width, depth) * .12;
  const textSize = band * .245;
  const padding = thickness + band;
  const strips = wallStrips(room);
  const names = openingLabels(room.openings);
  const apertures = room.openings.map(opening => ({ opening, ...openingPosition(room, opening) }));
  return <div className="planner-plan-frame">
    <svg className="planner-plan" role="group" aria-label="План помещения 2D"
      viewBox={`${-padding} ${-padding} ${width + 2 * padding} ${depth + 2 * padding}`}>
      <rect x={0} y={0} width={width} height={depth} className="planner-floor" />
      {walls.map(wall => <g key={wall} data-planner-wall={wall}>
        {solidIntervals(strips[wall], apertures.filter(item => item.opening.wall === wall)).map(interval =>
          <rect key={interval.start} {...rectangle(strips[wall], interval, thickness)} className="planner-wall" />)}
      </g>)}
      {apertures.map(aperture => {
        const { opening } = aperture;
        return <rect key={opening.id} {...rectangle(strips[opening.wall], aperture, thickness)}
          className={`planner-opening planner-opening-${opening.kind}`} role={onSelect ? 'button' : undefined}
          tabIndex={onSelect ? 0 : undefined}
          aria-label={`${names.get(opening.id)}, стена ${wallNames[opening.wall].toLowerCase()}`}
          aria-pressed={onSelect ? selected === opening.id : undefined}
          data-planner-opening={opening.kind} data-wall={opening.wall}
          onClick={onSelect && (() => onSelect(opening.id))}
          onKeyDown={event => {
            if (onSelect && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault();
              onSelect(opening.id);
            }
          }}>
          <title>{names.get(opening.id)} · {millimetres(opening.widthMm)} × {millimetres(opening.heightMm)} мм</title>
        </rect>;
      })}
      {blocks.map(({ block, number, invalid }) => {
        const { min, max } = plannerBlockPlacement(room, block);
        const x = min[0], y = depth - max[2], w = max[0] - min[0], h = max[2] - min[2];
        if (![x, y, w, h].every(Number.isFinite)) return null;
        const wallLength = horizontalWall(block.wall) ? width : depth;
        const maxOffset = wallLength - block.dimensions.widthMm;

        function moveWithinWall(offsetMm: number) {
          if (!onMoveBlock || maxOffset < 0 || !Number.isFinite(offsetMm)) return;
          const bounded = Math.min(maxOffset, Math.max(0, offsetMm));
          if (bounded !== block.offsetMm) onMoveBlock(block.id, bounded);
        }
        return <g key={block.id}>
          <rect x={x} y={y} width={w} height={h} className="planner-block"
            role={onSelectBlock ? 'button' : undefined} tabIndex={onSelectBlock ? 0 : undefined}
            aria-label={`Блок ${number}, стена ${wallNames[block.wall].toLowerCase()}`}
            aria-pressed={onSelectBlock ? selectedBlock === block.id : undefined} data-planner-block={block.id} data-wall={block.wall}
            data-elevated={block.elevationMm > 0} data-invalid={invalid}
            onPointerDown={event => {
              if (!onMoveBlock || maxOffset < 0 || event.button !== 0 || !event.isPrimary) return;
              const coordinate = wallCoordinate(event, block.wall);
              if (coordinate === undefined) return;
              drag.current = { id: block.id, pointer: event.pointerId, coordinate, offset: block.offsetMm, moved: false };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={event => {
              const active = drag.current;
              if (!onMoveBlock || active?.id !== block.id || active.pointer !== event.pointerId) return;
              const coordinate = wallCoordinate(event, block.wall);
              if (coordinate === undefined) return;
              const delta = coordinate - active.coordinate;
              if (!active.moved && Math.abs(delta) < 3) return;
              active.moved = true;
              const offset = Math.abs(delta) < 3 ? active.offset : Math.round((active.offset + delta) / 10) * 10;
              moveWithinWall(offset);
            }}
            onLostPointerCapture={() => { drag.current = null; }}
            onClick={onSelectBlock && (() => onSelectBlock(block.id))}
            onKeyDown={event => {
              if (onSelectBlock && (event.key === 'Enter' || event.key === ' ')) {
                event.preventDefault();
                onSelectBlock(block.id);
              }
              if (!onMoveBlock) return;
              const [negative, positive] = horizontalWall(block.wall) ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
              if (event.key !== negative && event.key !== positive) return;
              event.preventDefault();
              const facing = block.wall === 'front' || block.wall === 'left' ? -1 : 1;
              const distance = event.shiftKey ? 1 : 10;
              moveWithinWall(block.offsetMm + facing * distance * (event.key === positive ? 1 : -1));
            }}>
            <title>Блок {number} · {millimetres(block.dimensions.widthMm)} × {millimetres(block.dimensions.depthMm)} мм</title>
          </rect>
          <text x={x + w / 2} y={y + h / 2} className="planner-block-number" fontSize={textSize * .85}
            textAnchor="middle" dominantBaseline="central" aria-hidden="true">{number}</text>
        </g>;
      })}
      <g className="planner-dimension-lines">
        <path d={`M0,${-thickness - band * .60} H${width} M0,${-thickness - band * .69} V${-thickness - band * .51} M${width},${-thickness - band * .69} V${-thickness - band * .51}`}
          vectorEffect="non-scaling-stroke" />
        <path d={`M${-thickness - band * .59},0 V${depth} M${-thickness - band * .68},0 H${-thickness - band * .50} M${-thickness - band * .68},${depth} H${-thickness - band * .50}`}
          vectorEffect="non-scaling-stroke" />
      </g>
      <g className="planner-dimension-labels" fontSize={textSize} textAnchor="middle">
        <text x={width / 2} y={-thickness - band * .68}>{millimetres(width)} мм</text>
        <text transform={`translate(${-thickness - band * .68} ${depth / 2}) rotate(-90)`}>{millimetres(depth)} мм</text>
      </g>
      <text className="planner-wall-label" x={width / 2} y={depth + thickness + band * .48} textAnchor="middle" fontSize={textSize}>
        Передняя стена
      </text>
    </svg>
    <div className="planner-plan-legend">
      <span><i className="planner-opening-door" />Дверь</span>
      <span><i className="planner-opening-window" />Окно</span>
      {blocks.length > 0 && <span><i className="planner-block-key" />Мебель</span>}
    </div>
  </div>;
}
