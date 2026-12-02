import { sweep } from './contours.js';
import type { DrawingOperation, DrawingPoint, DrawingSegment, PanelDrawing } from './part-drawing-types.js';

const pageWidth = 1200;
const margin = 52;
const diagramWidth = 960;
const maxDiagramHeight = 500;
const length = new Intl.NumberFormat('ru-BY', { maximumFractionDigits: 2 });
const symbols: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

function xml(value: string) {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, '�')
    .replace(/[&<>"']/gu, symbol => symbols[symbol]);
}

function text(value: string, x: number, y: number, className = '', attributes = '') {
  return `<text x="${x}" y="${y}" class="${className}"${attributes}>${xml(value)}</text>`;
}

function wrap(value: string, limit: number) {
  const lines: string[] = [];
  let line = '';
  for (const word of value.split(/\s+/u).filter(Boolean)) {
    const characters = Array.from(word);
    if (characters.length > limit) {
      if (line) lines.push(line);
      for (let start = 0; start < characters.length; start += limit) {
        lines.push(characters.slice(start, start + limit).join(''));
      }
      line = lines.pop() ?? '';
    } else if (line && line.length + word.length + 1 > limit) {
      lines.push(line);
      line = word;
    } else line = line ? line + ' ' + word : word;
  }
  if (line) lines.push(line);
  return lines;
}

const svgNumber = (value: number) => Number(value.toFixed(5)).toString();
const mm = (value: number) => `${length.format(value)} мм`;
type Projection = (point: DrawingPoint) => DrawingPoint;

function pathCommands(segments: DrawingSegment[], project: Projection, scale: number, closed: boolean) {
  const position = (point: DrawingPoint) => project(point).map(svgNumber).join(' ');
  const commands: string[] = [];
  let previous: DrawingPoint | undefined;
  for (const segment of segments) {
    if (segment.type === 'circle') {
      const [x, y] = segment.center;
      const right = position([x + segment.radius, y]);
      const left = position([x - segment.radius, y]);
      const radius = svgNumber(segment.radius * scale);
      commands.push(`M ${right} A ${radius} ${radius} 0 0 0 ${left} A ${radius} ${radius} 0 0 0 ${right} Z`);
      previous = undefined;
      continue;
    }
    if (!previous || previous[0] !== segment.start[0] || previous[1] !== segment.start[1]) {
      commands.push(`M ${position(segment.start)}`);
    }
    if (segment.type === 'line') commands.push(`L ${position(segment.end)}`);
    else {
      const radius = svgNumber(Math.hypot(segment.start[0] - segment.center[0], segment.start[1] - segment.center[1]) * scale);
      const longArc = Math.abs(sweep(segment)) > Math.PI ? 1 : 0;
      commands.push(`A ${radius} ${radius} 0 ${longArc} ${Number(segment.clockwise)} ${position(segment.end)}`);
    }
    previous = segment.end;
  }
  if (closed && previous) commands.push('Z');
  return commands.join(' ');
}

function drawingPath(path: PanelDrawing['paths'][number], project: Projection, scale: number) {
  const operation = path.operation === undefined ? '' : ` data-operation="${path.operation}"`;
  const attributes = `class="geometry ${path.kind}" data-path-kind="${path.kind}"${operation}`;
  const first = path.segments[0];
  if (!first) return '';
  if (path.segments.length === 1 && first.type === 'circle') {
    const [x, y] = project(first.center).map(svgNumber);
    return `<circle cx="${x}" cy="${y}" r="${svgNumber(first.radius * scale)}" ${attributes}/>`;
  }
  const body = `<path d="${pathCommands(path.segments, project, scale, path.kind !== 'milling')}" ${attributes}/>`;
  if (path.operation === undefined) return body;
  const [x, y] = project(first.type === 'circle' ? first.center : first.start);
  return body + mark(path.operation, x + 17, y - 11);
}

function mark(number: number, x: number, y: number) {
  return text(String(number), x, y, 'operation-mark', ' text-anchor="middle"');
}

function dimensions(x: number, y: number, width: number, height: number, widthMm: number, heightMm: number) {
  const right = x + width;
  const bottom = y + height;
  const horizontal = y - 24;
  const vertical = x - 28;
  const middleY = y + height / 2;
  return `<path class="extension" d="M ${x} ${y - 4} V ${horizontal - 6} M ${right} ${y - 4} V ${horizontal - 6}
    M ${x - 4} ${y} H ${vertical - 6} M ${x - 4} ${bottom} H ${vertical - 6}"/>
    <path class="dimension" d="M ${x} ${horizontal} H ${right}"/>
    <path class="dimension" d="M ${vertical} ${y} V ${bottom}"/>
    ${text(mm(widthMm), x + width / 2, horizontal - 8, 'measure', ' text-anchor="middle"')}
    ${text(mm(heightMm), vertical - 12, middleY, 'measure', ` text-anchor="middle" transform="rotate(-90 ${vertical - 12} ${middleY})"`)}`;
}

const coordinates = ([u, v]: DrawingPoint) => `U ${mm(u)} · V ${mm(v)}`;
type StraightPath = Extract<DrawingSegment, { type: 'line' }>;

function operationLabels(operation: DrawingOperation, center?: DrawingPoint, path?: StraightPath) {
  const name = operation.kind === 'milling' ? (operation.through ? 'Сквозная фрезеровка' : 'Фрезеровка')
    : operation.through ? 'Сквозное отверстие' : 'Глухое отверстие';
  const diameter = operation.diameterMm === undefined ? '' : ` Ø${mm(operation.diameterMm)}`;
  const side = operation.through ? 'Общая для обеих пластей' : `Пласть ${operation.face}`;
  const edge = operation.edgeIndex === undefined ? '' : ` · Торец ${operation.edgeIndex + 1}`;
  const label = `№ ${operation.number} · ${name}${diameter} · ${side}${edge} · Глубина ${mm(operation.depthMm)}`;
  const location = center ? `Центр ${coordinates(center)}` : path
    ? `Начало ${coordinates(path.start)} · Конец ${coordinates(path.end)}` : undefined;
  const profile = operation.profile?.map(([offset, depth]) => `(${length.format(offset)}; ${length.format(depth)})`).join(' · ');
  return [label, ...(location ? wrap(location, 92) : []), ...(profile ? wrap(`Профиль в мм ${profile}`, 92) : [])];
}

export function renderPartDrawingSvg(drawing: PanelDrawing, revision: { id: string; number: number }): string {
  const { entry, title, view, widthMm, heightMm } = drawing;
  const name = `№ ${entry.number} · ${entry.name}`;
  const header = [
    ...wrap(name, 63).map(value => ({ value, kind: 'heading', step: 34 })),
    ...wrap(`Редакция ${String(revision.number).padStart(2, '0')} · ${entry.materialName}`, 89)
      .map(value => ({ value, kind: 'meta', step: 28 })),
    { value: `${title} · Размеры в мм`, kind: 'subtitle', step: 30 },
  ];
  let cursor = 55;
  const headerMarkup = header.map(({ value, kind, step }) => {
    const label = text(value, margin, cursor, kind);
    cursor += step;
    return label;
  }).join('');

  const scale = Math.min(diagramWidth / widthMm, maxDiagramHeight / heightMm);
  const width = widthMm * scale;
  const height = heightMm * scale;
  const x = (pageWidth - width) / 2;
  const y = cursor + 38;
  const project: Projection = ([u, v]) => [x + u * scale, y + height - v * scale];
  const paths = drawing.paths.map(path => drawingPath(path, project, scale)).join('');
  const holes = drawing.holes.map(hole => {
    const [cx, cy] = project(hole.center);
    const radius = hole.diameterMm * scale / 2;
    return `<circle cx="${svgNumber(cx)}" cy="${svgNumber(cy)}" r="${svgNumber(radius)}"
      class="geometry ${hole.through ? 'through' : 'blind'}" data-operation="${hole.operation}"/>`
      + mark(hole.operation, cx + radius + 14, cy - radius - 7);
  }).join('');

  const centers = new Map(drawing.holes.map(hole => [hole.operation, hole.center]));
  const trajectories = new Map<number, StraightPath>();
  const radii = new Set<string>();
  for (const path of drawing.paths) {
    if (path.kind === 'milling' && path.operation !== undefined && path.segments.length === 1 && path.segments[0].type === 'line') {
      trajectories.set(path.operation, path.segments[0]);
    }
    if (path.kind === 'milling') continue;
    for (const segment of path.segments) {
      if (segment.type === 'circle') radii.add(`R${mm(segment.radius)}`);
      if (segment.type === 'arc') radii.add(`R${mm(Math.hypot(segment.start[0] - segment.center[0], segment.start[1] - segment.center[1]))}`);
    }
  }
  cursor = y + height + 58;
  const figures = [
    ...(radii.size ? wrap(`Радиусы контуров ${[...radii].join(' · ')}`, 92) : []),
    ...(centers.size || trajectories.size ? ['Нуль U и V в нижнем левом углу вида.'] : []),
  ].map(label => {
    const line = text(label, margin, cursor, 'meta');
    cursor += 25;
    return line;
  }).join('');
  const section = drawing.operations.length ? text('Операции', margin, cursor, 'subtitle') : '';
  if (section) cursor += 32;
  const rows = drawing.operations.map(operation => {
    const labels = operationLabels(operation, centers.get(operation.number), trajectories.get(operation.number));
    const row = labels.map((label, index) => {
      const line = text(label, margin + (index ? 18 : 0), cursor, index ? 'meta' : 'body');
      cursor += 26;
      return line;
    }).join('');
    cursor += 10;
    return row;
  }).join('');
  const notes = drawing.notes.flatMap(note => wrap(note, 94)).map(note => {
    const line = text(note, margin, cursor, 'meta');
    cursor += 25;
    return line;
  }).join('');
  const pageHeight = Math.ceil(cursor + 28);

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${pageWidth}" height="${pageHeight}" viewBox="0 0 ${pageWidth} ${pageHeight}"
     role="img" aria-labelledby="drawing-title drawing-description" data-revision-id="${xml(revision.id)}" data-view="${view}">
  <title id="drawing-title">${xml(name + ' · ' + title)}</title>
  <desc id="drawing-description">Контур, операции и размеры детали в миллиметрах.</desc>
  <defs>
    <marker id="arrow" markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto-start-reverse">
      <path d="M 0 0 L 6 3 L 0 6 Z" fill="#435a4e"/>
    </marker>
  </defs>
  <style>
    text { font-family: system-ui, 'Segoe UI', sans-serif; fill: #202821; }
    .heading { font-size: 30px; font-weight: 680; }
    .subtitle { font-size: 23px; font-weight: 640; }
    .body { font-size: 21px; }
    .meta { font-size: 19px; fill: #505b54; }
    .measure, .operation-mark { font-size: 16px; font-weight: 630; fill: #304a3d; }
    .operation-mark { stroke: white; stroke-width: 4px; paint-order: stroke; }
    .geometry { fill: none; stroke: #202821; stroke-width: 2px; }
    .milling { stroke: #385e4c; stroke-dasharray: 8 5; }
    .blind { stroke-dasharray: 4 3; }
    .extension, .dimension { fill: none; stroke: #435a4e; stroke-width: 1.05px; }
    .dimension { marker-start: url(#arrow); marker-end: url(#arrow); }
  </style>
  <rect width="${pageWidth}" height="${pageHeight}" fill="white"/>
  ${headerMarkup}
  ${dimensions(x, y, width, height, widthMm, heightMm)}
  ${paths}${holes}
  ${figures}${section}${rows}${notes}
</svg>`;
}
