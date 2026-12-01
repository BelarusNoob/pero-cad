import { millimetres } from './format';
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

export function RoomPlan({ room, selected, onSelect }: {
  room: PlannerRoom;
  selected?: string;
  onSelect: (id: string) => void;
}) {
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
          className={`planner-opening planner-opening-${opening.kind}`} role="button" tabIndex={0}
          aria-label={`${names.get(opening.id)}, стена ${wallNames[opening.wall].toLowerCase()}`}
          aria-pressed={selected === opening.id}
          data-planner-opening={opening.kind} data-wall={opening.wall}
          onClick={() => onSelect(opening.id)}
          onKeyDown={event => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              onSelect(opening.id);
            }
          }}>
          <title>{names.get(opening.id)} · {millimetres(opening.widthMm)} × {millimetres(opening.heightMm)} мм</title>
        </rect>;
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
    </div>
  </div>;
}
